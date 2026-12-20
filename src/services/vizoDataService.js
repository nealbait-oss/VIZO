import { supabase } from '../lib/supabaseClient';
import {
  MAX_REFERENCE_ANGLES,
  MAX_LIGHT_VARIANTS_PER_ANGLE,
  MAX_ADAPTIVE_SAMPLES,
  MAX_TOTAL_EMBEDDINGS,
  collectEmbeddingsFromSamples,
  reinforceProductFromScan as reinforceProductCache,
  clearAllCachedProductEmbeddings,
  getCachedProductEmbeddings,
  readEmbeddingsCacheMap,
  saveCachedProductEmbeddings,
  saveCachedProductEmbeddingsBatch,
  removeCachedProductEmbeddings,
  pruneSpaceCachedProductEmbeddings,
  normalizeOcrTokens,
} from '../lib/visionCache';

export const MAX_SPACES_PER_USER = 3;

export function generateClientUuid() {
  try {
    if (typeof globalThis !== 'undefined' && typeof globalThis.crypto?.randomUUID === 'function') {
      return globalThis.crypto.randomUUID();
    }
    if (typeof globalThis !== 'undefined' && typeof globalThis.crypto?.getRandomValues === 'function') {
      const bytes = new Uint8Array(16);
      globalThis.crypto.getRandomValues(bytes);
      bytes[6] = (bytes[6] & 0x0f) | 0x40;
      bytes[8] = (bytes[8] & 0x3f) | 0x80;
      const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    }
  } catch {
    // Fallback
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function scheduleIdleTask(task, timeoutMs = 1200) {
  if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
    window.requestIdleCallback(() => {
      try {
        task();
      } catch {
        // Ignorar errores en mantenimiento diferido
      }
    }, { timeout: timeoutMs });
    return;
  }
  setTimeout(() => {
    try {
      task();
    } catch {
      // Ignorar errores en mantenimiento diferido
    }
  }, timeoutMs);
}

const SPACES_CACHE_PREFIX = 'vizo_spaces_snapshot_v1_';
const SPACE_DATA_CACHE_PREFIX = 'vizo_space_data_snapshot_v1_';

function devLog(...args) {
  if (import.meta.env.DEV) {
    console.log(...args);
  }
}

function devWarn(...args) {
  if (import.meta.env.DEV) {
    console.warn(...args);
  }
}

function extractEmbeddingVectorsFromSamples(samples = [], explicitEmbedding) {
  if (Array.isArray(explicitEmbedding) && explicitEmbedding.length > 0) {
    if (typeof explicitEmbedding[0] === 'number') {
      return [explicitEmbedding];
    }
    return explicitEmbedding
      .filter((v) => Array.isArray(v) && v.length > 0)
      .slice(0, MAX_TOTAL_EMBEDDINGS);
  }
  return collectEmbeddingsFromSamples(samples);
}

function sanitizePerspectiveMeta(meta) {
  if (!meta || typeof meta !== 'object') return null;
  const cleanQuad = Array.isArray(meta.quad) && meta.quad.length === 4
    ? meta.quad
        .filter((p) => p && Number.isFinite(p.x) && Number.isFinite(p.y))
        .map((p) => ({
          x: Math.round(p.x * 1000) / 1000,
          y: Math.round(p.y * 1000) / 1000,
        }))
    : null;
  const cleanBox =
    meta.box &&
    typeof meta.box === 'object' &&
    Number.isFinite(meta.box.width) &&
    Number.isFinite(meta.box.height)
      ? {
          x: Math.round((meta.box.x || 0) * 1000) / 1000,
          y: Math.round((meta.box.y || 0) * 1000) / 1000,
          width: Math.round(meta.box.width * 1000) / 1000,
          height: Math.round(meta.box.height * 1000) / 1000,
        }
      : null;
  return {
    method: String(meta.method || 'contour_bbox'),
    skew_deg: Number.isFinite(meta.skew_deg) ? Math.round(meta.skew_deg * 10) / 10 : 0,
    sharpness: Number.isFinite(meta.sharpness) ? Math.round(meta.sharpness * 10) / 10 : 0,
    avg_luma: Number.isFinite(meta.avg_luma) ? Math.round(meta.avg_luma) : 128,
    ...(Number.isFinite(meta.hand_area)
      ? { hand_area: Math.round(meta.hand_area * 1000) / 1000 }
      : {}),
    clahe_applied: Boolean(meta.clahe_applied ?? true),
    ...(cleanQuad && cleanQuad.length === 4 ? { quad: cleanQuad } : {}),
    ...(cleanBox ? { box: cleanBox } : {}),
  };
}

/**
 * Normaliza muestras visuales (hasta 4 anclas base con miniatura + variantes de luz sintética + 4 adaptativos LRU).
 */
function sanitizeVisualSamples(samples = []) {
  if (!Array.isArray(samples)) return [];
  const base = samples
    .filter((s) => s && !s.adaptive)
    .slice(0, MAX_REFERENCE_ANGLES)
    .map((sample) => {
      const thumb = sample.thumb || sample.image_data || '';
      const clean = {
        ...sample,
        thumb,
      };
      delete clean.image_data;
      delete clean._fullFrameThumb;
      delete clean._cropMode;
      delete clean._debugNormalizedThumb;
      if (Array.isArray(sample.light_embeddings)) {
        clean.light_embeddings = sample.light_embeddings
          .filter((v) => Array.isArray(v) && v.length > 0)
          .slice(0, MAX_LIGHT_VARIANTS_PER_ANGLE);
      }
      if (Array.isArray(sample.structural_vec)) {
        clean.structural_vec = sample.structural_vec.filter(
          (n) => typeof n === 'number' && Number.isFinite(n)
        );
      }
      if (Array.isArray(sample.orb_sig) && sample.orb_sig.length === 4) {
        const cleanOrb = sample.orb_sig.map((u) => (Number(u) || 0) >>> 0);
        if (cleanOrb.length === 4) {
          clean.orb_sig = cleanOrb;
        }
      } else {
        delete clean.orb_sig;
      }
      if (sample.perspective_meta) {
        const cleanMeta = sanitizePerspectiveMeta(sample.perspective_meta);
        if (cleanMeta) {
          clean.perspective_meta = cleanMeta;
        } else {
          delete clean.perspective_meta;
        }
      }
      if (Array.isArray(sample.ocr_keywords) && sample.ocr_keywords.length > 0) {
        clean.ocr_keywords = normalizeOcrTokens(sample.ocr_keywords);
      }
      return clean;
    });

  const adaptive = samples
    .filter(
      (s) =>
        s &&
        s.adaptive &&
        (Array.isArray(s.embedding) || Array.isArray(s.vector))
    )
    .slice(0, MAX_ADAPTIVE_SAMPLES)
    .map((sample) => ({
      id: sample.id,
      adaptive: true,
      embedding: sample.embedding || sample.vector,
      hits: Number(sample.hits || 1),
      last_used: Number(sample.last_used || Date.now()),
      created_at: sample.created_at || new Date().toISOString(),
    }));

  return [...base, ...adaptive];
}

function extractOcrKeywords(rawProduct, explicitKeywords) {
  const parts = [];
  if (Array.isArray(explicitKeywords)) {
    parts.push(...explicitKeywords);
  }
  if (Array.isArray(rawProduct?.ocr_keywords)) {
    parts.push(...rawProduct.ocr_keywords);
  }
  if (Array.isArray(rawProduct?.visual_samples)) {
    for (const s of rawProduct.visual_samples) {
      if (Array.isArray(s?.ocr_keywords)) {
        parts.push(...s.ocr_keywords);
      }
    }
  }
  return normalizeOcrTokens(parts);
}

export function hydrateProductWithEmbeddings(
  rawProduct,
  sharedCacheMap = null,
  pendingBatchWrites = null,
  emptyProductIds = null
) {
  if (!rawProduct) return rawProduct;
  const hasEmbeddingCol = Object.prototype.hasOwnProperty.call(
    rawProduct,
    'embedding'
  );
  const hasSamplesCol = Object.prototype.hasOwnProperty.call(
    rawProduct,
    'visual_samples'
  );
  const serverOmittedColumns = !hasEmbeddingCol && !hasSamplesCol;

  const fromColumn = extractEmbeddingVectorsFromSamples([], rawProduct.embedding);
  const fromSamples = extractEmbeddingVectorsFromSamples(rawProduct.visual_samples);
  const fromCache = serverOmittedColumns
    ? sharedCacheMap
      ? Array.isArray(sharedCacheMap[rawProduct.id])
        ? sharedCacheMap[rawProduct.id]
        : []
      : getCachedProductEmbeddings(rawProduct.id)
    : [];

  const mergedEmbeddings =
    fromColumn.length > 0
      ? fromColumn
      : fromSamples.length > 0
      ? fromSamples
      : serverOmittedColumns
      ? fromCache
      : [];

  if (rawProduct.id && !serverOmittedColumns) {
    if (mergedEmbeddings.length === 0 && emptyProductIds) {
      emptyProductIds.push(rawProduct.id);
    }
    if (pendingBatchWrites) {
      pendingBatchWrites.push({
        productId: rawProduct.id,
        embeddings: mergedEmbeddings,
      });
    } else {
      saveCachedProductEmbeddings(rawProduct.id, mergedEmbeddings);
    }
  }

  const sanitizedSamples = sanitizeVisualSamples(rawProduct.visual_samples);
  const ocrKeywords = extractOcrKeywords(rawProduct);

  return {
    ...rawProduct,
    visual_samples: sanitizedSamples,
    embedding: mergedEmbeddings,
    ocr_keywords: ocrKeywords,
  };
}

function isMissingColumnError(error, columnName) {
  const msg = String(error?.message || '').toLowerCase();
  return (
    msg.includes(columnName) &&
    (msg.includes('column') || msg.includes('schema cache'))
  );
}

function isMissingRpcFunctionError(error, fnName) {
  const msg = String(error?.message || '').toLowerCase();
  const code = String(error?.code || '');
  return (
    code === 'PGRST202' ||
    (msg.includes(fnName.toLowerCase()) &&
      (msg.includes('could not find') || msg.includes('does not exist')))
  );
}

function normalizeSpace(raw) {
  if (!raw) return null;
  const code = raw.warehouse_code || raw.join_code || '';
  return {
    ...raw,
    id: raw.id || raw.space_id,
    warehouse_code: code,
    join_code: code,
    public_key: raw.public_key || '',
    allowed_domain: raw.allowed_domain || '',
  };
}

/**
 * Ejecuta INSERT/UPDATE en `vizo_space_products` tolerando bases sin migración de `embedding` u `ocr_keywords`.
 */
async function executeProductWriteWithColumnFallback(execFn, baseRow) {
  const attempt = { ...baseRow };
  let { data, error } = await execFn(attempt);

  if (error && isMissingColumnError(error, 'ocr_keywords')) {
    devWarn(
      '[VIZO][DB] Columna ocr_keywords no existe aún en Supabase; respaldando en visual_samples.'
    );
    delete attempt.ocr_keywords;
    const retry = await execFn(attempt);
    data = retry.data;
    error = retry.error;
  }

  if (error && isMissingColumnError(error, 'embedding')) {
    devWarn(
      '[VIZO][DB] Columna embedding aún no existe en Supabase; usando visual_samples + caché local.'
    );
    delete attempt.embedding;
    const retry = await execFn(attempt);
    data = retry.data;
    error = retry.error;
  }

  return { data, error };
}

/**
 * Helpers de caché offline (snapshots) para evitar pantalla en blanco sin red.
 */
const SPACE_NOTIF_PREFS_PREFIX = 'vizo_space_notif_prefs_v1_';

export function readCachedSpaceNotificationPrefs(userId) {
  if (!userId) return {};
  try {
    if (typeof localStorage === 'undefined') return {};
    const raw = localStorage.getItem(`${SPACE_NOTIF_PREFS_PREFIX}${userId}`);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed
      : {};
  } catch {
    return {};
  }
}

export function writeCachedSpaceNotificationPrefs(userId, prefsMap = {}) {
  if (!userId) return {};
  const clean =
    prefsMap && typeof prefsMap === 'object' && !Array.isArray(prefsMap)
      ? prefsMap
      : {};
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(
        `${SPACE_NOTIF_PREFS_PREFIX}${userId}`,
        JSON.stringify(clean)
      );
    }
  } catch {
    // Ignorar error de cuota
  }
  return clean;
}

export function isSpaceNotificationEnabled(prefsMap, spaceId) {
  if (!spaceId || !prefsMap || typeof prefsMap !== 'object') return true;
  return prefsMap[spaceId] !== false;
}

export function readCachedUserSpaces(userId) {
  if (!userId) return [];
  try {
    if (typeof localStorage === 'undefined') return [];
    const raw = localStorage.getItem(`${SPACES_CACHE_PREFIX}${userId}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function writeCachedUserSpaces(userId, spaces = []) {
  if (!userId) return;
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(
      `${SPACES_CACHE_PREFIX}${userId}`,
      JSON.stringify(Array.isArray(spaces) ? spaces : [])
    );
  } catch {
    // Ignorar límite de cuota
  }
}

export function readCachedSpaceData(spaceId) {
  if (!spaceId) return null;
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(`${SPACE_DATA_CACHE_PREFIX}${spaceId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      products: Array.isArray(parsed.products) ? parsed.products : [],
      orders: Array.isArray(parsed.orders) ? parsed.orders : [],
    };
  } catch {
    return null;
  }
}

export function writeCachedSpaceData(spaceId, { products = [], orders = [] }) {
  if (!spaceId) return;
  try {
    if (typeof localStorage === 'undefined') return;
    // Omitir embedding duplicado y variantes sintéticas/estructurales pesados
    // (ya residen en vizo_product_embeddings_cache_v1 o en el servidor)
    const compactProducts = (Array.isArray(products) ? products : []).map((p) => {
      const { embedding: _rootEmb, ...restProduct } = p || {};
      return {
        ...restProduct,
        visual_samples: Array.isArray(p?.visual_samples)
          ? p.visual_samples.map(
              ({
                embedding: _e,
                vector: _v,
                light_embeddings: _le,
                structural_vec: _sv,
                image_data: _i,
                ...rest
              }) => rest
            )
          : [],
      };
    });
    localStorage.setItem(
      `${SPACE_DATA_CACHE_PREFIX}${spaceId}`,
      JSON.stringify({
        products: compactProducts,
        orders: Array.isArray(orders) ? orders : [],
        savedAt: Date.now(),
      })
    );
  } catch {
    // Ignorar límite de cuota
  }
}

export function clearAllOfflineCaches(activeSpaceStorageKey = 'vizo_active_space_id_v1') {
  clearAllCachedProductEmbeddings();
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.removeItem(activeSpaceStorageKey);
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i);
      if (
        key &&
        (key.startsWith(SPACES_CACHE_PREFIX) ||
          key.startsWith(SPACE_DATA_CACHE_PREFIX))
      ) {
        localStorage.removeItem(key);
      }
    }
  } catch {
    // Ignorar errores de almacenamiento
  }
}

/**
 * 1. Obtiene los espacios reales de Supabase donde el usuario autenticado es miembro (`vizo_space_members` -> `vizo_spaces`)
 */
export async function fetchUserSpaces(user) {
  if (!user?.id) return [];

  const { data: memberships, error: memErr } = await supabase
    .from('vizo_space_members')
    .select('space_id, vizo_spaces(*)')
    .eq('user_id', user.id);

  if (memErr) {
    throw new Error(memErr.message);
  }

  if (Array.isArray(memberships) && memberships.length > 0) {
    const mapped = memberships
      .map((m) => normalizeSpace(m.vizo_spaces))
      .filter((s) => s && s.id);
    if (mapped.length > 0) {
      return mapped;
    }
  }

  // Fallback seguro filtrado explícitamente por propietario si aún no se creó la fila en vizo_space_members
  const { data: ownedSpaces, error: ownerErr } = await supabase
    .from('vizo_spaces')
    .select('*')
    .eq('owner_id', user.id)
    .order('created_at', { ascending: false });

  if (ownerErr) {
    throw new Error(ownerErr.message);
  }

  return Array.isArray(ownedSpaces)
    ? ownedSpaces.map(normalizeSpace).filter(Boolean)
    : [];
}

/**
 * 2. Crea un nuevo almacén real en Supabase (`create_warehouse_space`) iniciando con 0 productos y 0 pedidos
 */
export async function createWarehouseSpace({ name, location }) {
  const cleanName = (name || '').trim();
  const cleanLocation = (location || '').trim() || 'Principal';

  if (!cleanName) {
    throw new Error('Escribe el nombre de tu negocio');
  }

  const { data: rpcData, error: rpcError } = await supabase.rpc(
    'create_warehouse_space',
    {
      p_name: cleanName,
      p_location: cleanLocation,
    }
  );

  if (rpcError) {
    throw new Error(rpcError.message);
  }

  const result = Array.isArray(rpcData) ? rpcData[0] : rpcData;
  if (result?.ok === false) {
    throw new Error(result.error || 'No se pudo crear el almacén');
  }

  const spaceId = result?.id || result?.space_id;
  if (spaceId) {
    const { data: fullSpace } = await supabase
      .from('vizo_spaces')
      .select('*')
      .eq('id', spaceId)
      .maybeSingle();

    if (fullSpace) {
      return normalizeSpace(fullSpace);
    }
  }

  return normalizeSpace({
    id: spaceId,
    name: result?.name || cleanName,
    location: result?.location || cleanLocation,
    warehouse_code: result?.warehouse_code || result?.join_code || '',
    public_key: result?.public_key || '',
    allowed_domain: '',
  });
}

/**
 * 3. Une al usuario autenticado a un almacén existente en Supabase mediante su código ALM-XXXX (`join_warehouse_space`)
 */
export async function joinWarehouseSpace({ joinCode }) {
  const cleanCode = (joinCode || '').trim().toUpperCase();
  if (!cleanCode) {
    throw new Error('Escribe el código de equipo');
  }

  const { data: rpcData, error: rpcError } = await supabase.rpc(
    'join_warehouse_space',
    {
      p_join_code: cleanCode,
    }
  );

  if (rpcError) {
    throw new Error(rpcError.message);
  }

  const result = Array.isArray(rpcData) ? rpcData[0] : rpcData;
  if (result?.ok === false) {
    throw new Error(
      result.error || 'No se encontró ningún almacén con ese código'
    );
  }

  const spaceId = result?.id || result?.space_id;
  if (spaceId) {
    const { data: fullSpace } = await supabase
      .from('vizo_spaces')
      .select('*')
      .eq('id', spaceId)
      .maybeSingle();

    if (fullSpace) {
      return normalizeSpace(fullSpace);
    }
  }

  return normalizeSpace({
    id: spaceId,
    name: result?.name || 'Almacén',
    location: result?.location || 'Principal',
    join_code: result?.join_code || result?.warehouse_code || cleanCode,
    warehouse_code: result?.warehouse_code || result?.join_code || cleanCode,
    public_key: result?.public_key || '',
  });
}

/**
 * 4. Guarda el allowed_domain de la tienda web en Supabase (`vizo_spaces`)
 */
export async function updateSpaceAllowedDomain(spaceId, allowedDomain) {
  const cleanDomain = (allowedDomain || '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '');

  const { data, error } = await supabase
    .from('vizo_spaces')
    .update({ allowed_domain: cleanDomain })
    .eq('id', spaceId)
    .select()
    .single();

  if (error) {
    throw new Error(error.message);
  }

  return normalizeSpace(data);
}

/**
 * 5. Obtiene los productos reales del almacén desde Supabase (`vizo_space_products`)
 * con hidratación de caché por lotes O(N).
 */
export async function fetchSpaceProducts(spaceId) {
  if (!spaceId) return [];

  const { data, error } = await supabase
    .from('vizo_space_products')
    .select('*')
    .eq('space_id', spaceId)
    .order('created_at', { ascending: false });

  if (error) {
    throw new Error(error.message);
  }

  if (!Array.isArray(data)) return [];

  const cacheMap = readEmbeddingsCacheMap();
  const pendingWrites = [];
  const emptyProductIds = [];
  const activeIds = [];
  const hydrated = data.map((row) => {
    if (row?.id) activeIds.push(row.id);
    return hydrateProductWithEmbeddings(
      row,
      cacheMap,
      pendingWrites,
      emptyProductIds
    );
  });
  saveCachedProductEmbeddingsBatch(pendingWrites);
  scheduleIdleTask(() => {
    pruneSpaceCachedProductEmbeddings(spaceId, activeIds, emptyProductIds);
  });
  return hydrated;
}

/**
 * 6. Registra un producto nuevo en Supabase (`vizo_space_products`) con UUID definitivo de cliente
 */
export async function registerSpaceProduct(spaceId, payload) {
  const realSamples = sanitizeVisualSamples(payload.visual_samples);
  const embeddingVectors = extractEmbeddingVectorsFromSamples(
    realSamples,
    payload.embedding
  );
  const ocrKeywords = extractOcrKeywords(
    { ocr_keywords: payload.ocr_keywords, visual_samples: realSamples },
    payload.ocr_keywords
  );

  if (realSamples[0] && ocrKeywords.length > 0 && !realSamples[0].ocr_keywords) {
    realSamples[0] = { ...realSamples[0], ocr_keywords: ocrKeywords };
  }

  const clientId = payload.id || generateClientUuid();

  const insertRow = {
    id: clientId,
    space_id: spaceId,
    sku: (payload.sku || `VZ-${Date.now().toString().slice(-4)}`)
      .trim()
      .toUpperCase(),
    name: (payload.name || '').trim(),
    category: (payload.category || 'General').trim(),
    price: Number(Number(payload.price || 0).toFixed(2)),
    stock: Math.max(0, Number.parseInt(payload.stock ?? 0, 10) || 0),
    image_url: payload.image_url || realSamples[0]?.thumb || '',
    show_in_store: Boolean(payload.show_in_store ?? true),
    visual_samples: realSamples,
    embedding: embeddingVectors,
    ocr_keywords: ocrKeywords,
  };

  const { data, error } = await executeProductWriteWithColumnFallback(
    (row) => supabase.from('vizo_space_products').insert([row]).select().single(),
    insertRow
  );

  if (error) {
    throw new Error(error.message);
  }

  if (data?.id && embeddingVectors.length > 0) {
    saveCachedProductEmbeddings(data.id, embeddingVectors);
  }

  return hydrateProductWithEmbeddings({
    ...data,
    embedding:
      Array.isArray(data?.embedding) && data.embedding.length > 0
        ? data.embedding
        : embeddingVectors,
    ocr_keywords:
      Array.isArray(data?.ocr_keywords) && data.ocr_keywords.length > 0
        ? data.ocr_keywords
        : ocrKeywords,
  });
}

/**
 * 7. Actualiza un producto real en Supabase (`vizo_space_products`) sin duplicar Base64
 */
export async function updateSpaceProduct(productId, updates) {
  const nextUpdates = { ...updates };

  if (updates.visual_samples !== undefined) {
    nextUpdates.visual_samples = sanitizeVisualSamples(updates.visual_samples);
  }

  const derivedEmbeddings =
    updates.embedding !== undefined || updates.visual_samples !== undefined
      ? extractEmbeddingVectorsFromSamples(
          nextUpdates.visual_samples,
          updates.embedding
        )
      : null;

  if (derivedEmbeddings !== null) {
    nextUpdates.embedding = derivedEmbeddings;
  }

  const derivedOcr =
    updates.ocr_keywords !== undefined || updates.visual_samples !== undefined
      ? extractOcrKeywords(
          {
            ocr_keywords: updates.ocr_keywords,
            visual_samples: nextUpdates.visual_samples,
          },
          updates.ocr_keywords
        )
      : null;

  if (derivedOcr !== null) {
    nextUpdates.ocr_keywords = derivedOcr;
    if (
      Array.isArray(nextUpdates.visual_samples) &&
      nextUpdates.visual_samples[0] &&
      derivedOcr.length > 0
    ) {
      nextUpdates.visual_samples[0] = {
        ...nextUpdates.visual_samples[0],
        ocr_keywords: derivedOcr,
      };
    }
  }

  const { data, error } = await executeProductWriteWithColumnFallback(
    (row) =>
      supabase
        .from('vizo_space_products')
        .update(row)
        .eq('id', productId)
        .select()
        .single(),
    nextUpdates
  );

  if (error) {
    throw new Error(error.message);
  }

  if (derivedEmbeddings !== null && productId) {
    saveCachedProductEmbeddings(productId, derivedEmbeddings);
  }

  return hydrateProductWithEmbeddings({
    ...data,
    ...(derivedEmbeddings !== null &&
    (!Array.isArray(data?.embedding) || data.embedding.length === 0)
      ? { embedding: derivedEmbeddings }
      : {}),
    ...(derivedOcr !== null &&
    (!Array.isArray(data?.ocr_keywords) || data.ocr_keywords.length === 0)
      ? { ocr_keywords: derivedOcr }
      : {}),
  });
}

function getVecFingerprintFast(vec) {
  if (!Array.isArray(vec) || vec.length === 0) return '';
  const len = vec.length;
  const mid = len >> 1;
  return `${len}:${Math.round((Number(vec[0]) || 0) * 1e4)}:${Math.round(
    (Number(vec[mid]) || 0) * 1e4
  )}:${Math.round((Number(vec[len - 1]) || 0) * 1e4)}`;
}

function areEmbeddingArraysEquivalent(a, b) {
  const listA = extractEmbeddingVectorsFromSamples([], a);
  const listB = extractEmbeddingVectorsFromSamples([], b);
  if (listA.length !== listB.length) return false;
  for (let i = 0; i < listA.length; i++) {
    if (getVecFingerprintFast(listA[i]) !== getVecFingerprintFast(listB[i])) {
      return false;
    }
  }
  return true;
}

function areVisualSamplesEquivalent(a, b) {
  const arrA = Array.isArray(a) ? a : [];
  const arrB = Array.isArray(b) ? b : [];
  if (arrA.length !== arrB.length) return false;
  for (let i = 0; i < arrA.length; i++) {
    if ((arrA[i]?.id || '') !== (arrB[i]?.id || '')) return false;
    if (Boolean(arrA[i]?.adaptive) !== Boolean(arrB[i]?.adaptive)) {
      return false;
    }
  }
  return true;
}

/**
 * Determina en O(1) si un evento Realtime UPDATE solo modificó stock/updated_at (evita hidratación pesada).
 */
export function isProductStockOnlyPatch(existingProduct, incomingRow) {
  if (
    !existingProduct ||
    !incomingRow ||
    existingProduct.id !== incomingRow.id
  ) {
    return false;
  }
  if ((existingProduct.name || '') !== (incomingRow.name || '')) return false;
  if ((existingProduct.sku || '') !== (incomingRow.sku || '')) return false;
  if ((existingProduct.category || '') !== (incomingRow.category || '')) {
    return false;
  }
  if (Number(existingProduct.price || 0) !== Number(incomingRow.price || 0)) {
    return false;
  }
  if (
    Boolean(existingProduct.show_in_store) !==
    Boolean(incomingRow.show_in_store)
  ) {
    return false;
  }
  if ((existingProduct.image_url || '') !== (incomingRow.image_url || '')) {
    return false;
  }

  if (
    Object.prototype.hasOwnProperty.call(incomingRow, 'visual_samples') &&
    !areVisualSamplesEquivalent(
      existingProduct.visual_samples,
      incomingRow.visual_samples
    )
  ) {
    return false;
  }
  if (
    Object.prototype.hasOwnProperty.call(incomingRow, 'embedding') &&
    !areEmbeddingArraysEquivalent(
      existingProduct.embedding,
      incomingRow.embedding
    )
  ) {
    return false;
  }
  return true;
}

/**
 * 7b. Ajuste atómico de stock (+1 / -1) vía RPC ligera `adjust_product_stock` ({ id, stock, updated_at }).
 */
export async function adjustProductStock(productId, delta) {
  const safeDelta = Number.parseInt(delta, 10) || 0;
  if (!productId || safeDelta === 0) return null;

  const { data: rpcData, error: rpcError } = await supabase.rpc(
    'adjust_product_stock',
    {
      p_product_id: productId,
      p_delta: safeDelta,
    }
  );

  if (!rpcError && rpcData) {
    const row = Array.isArray(rpcData) ? rpcData[0] : rpcData;
    return {
      id: row?.id || productId,
      stock: Number(row?.stock ?? 0),
      updated_at: row?.updated_at || new Date().toISOString(),
    };
  }

  if (rpcError && !isMissingRpcFunctionError(rpcError, 'adjust_product_stock')) {
    throw new Error(rpcError.message);
  }

  console.warn(
    '[VIZO][DB] Fallback activo (PGRST202): RPC adjust_product_stock no encontrada en Supabase; leyendo y actualizando stock vía SELECT + UPDATE.'
  );

  const { data: latestRow, error: fetchErr } = await supabase
    .from('vizo_space_products')
    .select('id, stock')
    .eq('id', productId)
    .single();

  if (fetchErr) {
    throw new Error(fetchErr.message);
  }

  const nextStock = Math.max(0, Number(latestRow?.stock || 0) + safeDelta);
  const { data: updated, error: updErr } = await supabase
    .from('vizo_space_products')
    .update({ stock: nextStock })
    .eq('id', productId)
    .select('id, stock, updated_at')
    .single();

  if (updErr) {
    throw new Error(updErr.message);
  }

  return {
    id: updated?.id || productId,
    stock: Number(updated?.stock ?? nextStock),
    updated_at: updated?.updated_at || new Date().toISOString(),
  };
}

/**
 * 7c. Refuerza la memoria adaptativa de un producto en segundo plano:
 * actualiza localStorage al instante y sincroniza SOLO `embedding` en Supabase (sin reenviar Base64).
 */
export async function reinforceProductFromScan(
  product,
  scanEmbedding,
  { onLocalPatch } = {}
) {
  const result = reinforceProductCache(product, scanEmbedding);
  if (!result?.changed || !result?.productPatch) {
    return {
      updated: false,
      changed: false,
      hitsUpdated: Boolean(result?.hitsUpdated),
      product,
      patch: null,
    };
  }

  onLocalPatch?.({
    productId: product.id,
    patch: result.productPatch,
    changed: true,
  });

  const nextEmbeddings = result.productPatch.embedding;
  const { error: rpcError } = await supabase.rpc(
    'update_product_embeddings_only',
    {
      p_product_id: product.id,
      p_embedding: nextEmbeddings,
    }
  );

  let syncError = rpcError;
  if (
    rpcError &&
    isMissingRpcFunctionError(rpcError, 'update_product_embeddings_only')
  ) {
    console.warn(
      '[VIZO][DB] Fallback activo (PGRST202): RPC update_product_embeddings_only no encontrada en Supabase; actualizando solo columna embedding sin .select().'
    );
    const fallbackRes = await supabase
      .from('vizo_space_products')
      .update({ embedding: nextEmbeddings })
      .eq('id', product.id);
    syncError = fallbackRes.error;
  }

  if (syncError) {
    devWarn(
      '[VIZO][DB] No se pudo sincronizar huella adaptativa en Supabase (se conserva en caché local):',
      syncError.message
    );
    return {
      updated: false,
      changed: true,
      product: {
        ...product,
        ...result.productPatch,
      },
      patch: result.productPatch,
    };
  }

  return {
    updated: true,
    changed: true,
    product: {
      ...product,
      ...result.productPatch,
    },
    patch: result.productPatch,
  };
}

/**
 * 8. Obtiene los pedidos reales del almacén desde Supabase (`vizo_space_orders`)
 */
export async function fetchSpaceOrders(spaceId) {
  if (!spaceId) return [];

  const { data, error } = await supabase
    .from('vizo_space_orders')
    .select('*')
    .eq('space_id', spaceId)
    .order('created_at', { ascending: false });

  if (error) {
    throw new Error(error.message);
  }

  return Array.isArray(data) ? data : [];
}

/**
 * 9. Actualiza el estado de un pedido real en Supabase (`vizo_space_orders`)
 */
export async function updateSpaceOrderStatus(orderId, newStatus) {
  const { data, error } = await supabase
    .from('vizo_space_orders')
    .update({
      status: newStatus,
    })
    .eq('id', orderId)
    .select()
    .single();

  if (error) {
    throw new Error(error.message);
  }

  return data;
}

/**
 * 9b. Despacho transaccional atómico vía RPC `dispatch_order_and_deduct_stock`.
 */
export async function dispatchOrderAndDeductStock(
  orderId,
  nextStatus,
  fallbackAdjustments = []
) {
  const { data: rpcData, error: rpcError } = await supabase.rpc(
    'dispatch_order_and_deduct_stock',
    {
      p_order_id: orderId,
      p_next_status: nextStatus,
    }
  );

  if (!rpcError && rpcData) {
    const res = Array.isArray(rpcData) ? rpcData[0] : rpcData;
    if (res?.ok === false) {
      throw new Error(res.error || 'No se pudo actualizar el pedido');
    }
    return {
      already_updated: Boolean(res?.already_updated),
      order: res?.order || null,
      updated_stocks: Array.isArray(res?.updated_stocks)
        ? res.updated_stocks
        : [],
    };
  }

  if (
    rpcError &&
    !isMissingRpcFunctionError(rpcError, 'dispatch_order_and_deduct_stock')
  ) {
    throw new Error(rpcError.message);
  }

  console.warn(
    '[VIZO][DB] Fallback activo (PGRST202): RPC dispatch_order_and_deduct_stock no encontrada en Supabase; usando actualización secuencial.'
  );

  const updatedOrder = await updateSpaceOrderStatus(orderId, nextStatus);
  const updatedStocks = [];
  for (const adj of fallbackAdjustments) {
    if (!adj?.productId || !adj.delta) continue;
    const updatedProduct = await adjustProductStock(adj.productId, adj.delta);
    if (updatedProduct?.id) {
      updatedStocks.push({
        id: updatedProduct.id,
        stock: updatedProduct.stock,
        updated_at: updatedProduct.updated_at,
      });
    }
  }

  return {
    already_updated: false,
    order: updatedOrder,
    updated_stocks: updatedStocks,
  };
}

/**
 * 10. Suscripción Realtime a `vizo_space_orders` y `vizo_space_products` (`space_id=eq.${spaceId}`)
 */
export function subscribeToSpaceRealtime(
  spaceId,
  {
    onNewOrder,
    onOrderUpdated,
    onProductUpserted,
    onProductDeleted,
    onSubscribed,
  }
) {
  if (!spaceId) return () => {};

  let hasSubscribedOnce = false;
  let wasDisconnected = false;

  const realtimeChannel = supabase
    .channel(`vizo_space_sync_${spaceId}`)
    .on(
      'postgres_changes',
      {
        event: 'INSERT',
        schema: 'public',
        table: 'vizo_space_orders',
        filter: `space_id=eq.${spaceId}`,
      },
      (payload) => {
        if (payload.new) {
          onNewOrder?.(payload.new);
        }
      }
    )
    .on(
      'postgres_changes',
      {
        event: 'UPDATE',
        schema: 'public',
        table: 'vizo_space_orders',
        filter: `space_id=eq.${spaceId}`,
      },
      (payload) => {
        if (payload.new) {
          onOrderUpdated?.(payload.new);
        }
      }
    )
    .on(
      'postgres_changes',
      {
        event: 'INSERT',
        schema: 'public',
        table: 'vizo_space_products',
        filter: `space_id=eq.${spaceId}`,
      },
      (payload) => {
        if (payload.new) {
          onProductUpserted?.(payload.new, { eventType: 'INSERT' });
        }
      }
    )
    .on(
      'postgres_changes',
      {
        event: 'UPDATE',
        schema: 'public',
        table: 'vizo_space_products',
        filter: `space_id=eq.${spaceId}`,
      },
      (payload) => {
        if (payload.new) {
          onProductUpserted?.(payload.new, { eventType: 'UPDATE' });
        }
      }
    )
    .on(
      'postgres_changes',
      {
        event: 'DELETE',
        schema: 'public',
        table: 'vizo_space_products',
        filter: `space_id=eq.${spaceId}`,
      },
      (payload) => {
        const deletedId = payload.old?.id;
        if (deletedId) {
          removeCachedProductEmbeddings([deletedId]);
          onProductDeleted?.(deletedId);
        }
      }
    )
    .subscribe((status, err) => {
      if (err) {
        wasDisconnected = true;
        console.error(
          `[VIZO][Realtime] Error en canal vizo_space_sync_${spaceId}:`,
          status,
          err
        );
      } else {
        devLog(
          `[VIZO][Realtime] Estado canal vizo_space_sync_${spaceId}:`,
          status
        );
        if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
          wasDisconnected = true;
        } else if (status === 'SUBSCRIBED') {
          const isReconnect = hasSubscribedOnce && wasDisconnected;
          hasSubscribedOnce = true;
          wasDisconnected = false;
          onSubscribed?.(isReconnect);
        }
      }
    });

  return () => {
    supabase.removeChannel(realtimeChannel);
  };
}

export const subscribeToSpaceOrders = subscribeToSpaceRealtime;

/**
 * 10b. Elimina un producto real en Supabase (`vizo_space_products`) validando RLS (.select('id'))
 * y purga al instante sus embeddings y muestras cacheadas del dispositivo.
 */
export async function deleteProduct(productId, { spaceId = null } = {}) {
  if (!productId) {
    throw new Error('Identificador de producto inválido');
  }

  const { data: deletedRows, error } = await supabase
    .from('vizo_space_products')
    .delete()
    .eq('id', productId)
    .select('id, space_id');

  if (error) {
    throw new Error(error.message);
  }

  if (!Array.isArray(deletedRows) || deletedRows.length === 0) {
    throw new Error(
      'Supabase bloqueó la eliminación del producto (política RLS FOR DELETE). Verifica supabase/enable_delete_space.sql en tu SQL Editor.'
    );
  }

  removeCachedProductEmbeddings(productId);

  const resolvedSpaceId = spaceId || deletedRows[0]?.space_id;
  if (resolvedSpaceId) {
    const cached = readCachedSpaceData(resolvedSpaceId);
    if (cached) {
      writeCachedSpaceData(resolvedSpaceId, {
        products: cached.products.filter((p) => p.id !== productId),
        orders: cached.orders,
      });
    }
  }

  return { ok: true, id: productId };
}

/**
 * 11. Elimina un espacio en Supabase (`vizo_spaces` y registros asociados) y limpia su caché local
 */
export async function deleteSpace(
  spaceId,
  { activeSpaceStorageKey = 'vizo_active_space_id_v1' } = {}
) {
  if (!spaceId) {
    throw new Error('Identificador de espacio inválido');
  }

  let productIds = [];
  try {
    const { data: spaceProducts } = await supabase
      .from('vizo_space_products')
      .select('id')
      .eq('space_id', spaceId);
    if (Array.isArray(spaceProducts)) {
      productIds = spaceProducts.map((p) => p.id).filter(Boolean);
    }
  } catch {
    // Continuar con el borrado
  }

  const { error: ordersErr } = await supabase
    .from('vizo_space_orders')
    .delete()
    .eq('space_id', spaceId);
  if (ordersErr) {
    devWarn('[VIZO][DB] Aviso al limpiar pedidos del espacio:', ordersErr.message);
  }

  const { error: productsErr } = await supabase
    .from('vizo_space_products')
    .delete()
    .eq('space_id', spaceId);
  if (productsErr) {
    devWarn('[VIZO][DB] Aviso al limpiar productos del espacio:', productsErr.message);
  }

  const { error: membersErr } = await supabase
    .from('vizo_space_members')
    .delete()
    .eq('space_id', spaceId);
  if (membersErr) {
    devWarn('[VIZO][DB] Aviso al limpiar miembros del espacio:', membersErr.message);
  }

  const { data: deletedRows, error: spaceErr } = await supabase
    .from('vizo_spaces')
    .delete()
    .eq('id', spaceId)
    .select('id');

  if (spaceErr) {
    throw new Error(spaceErr.message);
  }

  if (!Array.isArray(deletedRows) || deletedRows.length === 0) {
    throw new Error(
      'Supabase bloqueó la eliminación del espacio (política RLS FOR DELETE). Ejecuta supabase/enable_delete_space.sql en tu SQL Editor.'
    );
  }

  removeCachedProductEmbeddings(productIds);
  try {
    if (typeof localStorage !== 'undefined') {
      if (localStorage.getItem(activeSpaceStorageKey) === spaceId) {
        localStorage.removeItem(activeSpaceStorageKey);
      }
      localStorage.removeItem(`${SPACE_DATA_CACHE_PREFIX}${spaceId}`);
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const key = localStorage.key(i);
        if (
          key &&
          !key.includes('supabase_auth') &&
          key.includes(spaceId)
        ) {
          localStorage.removeItem(key);
        }
      }
    }
  } catch {
    // Ignorar errores de almacenamiento local
  }

  return { ok: true, id: spaceId, removedProductIds: productIds };
}

async function upsertTokenDirectSafe({
  spaceId,
  userId,
  token,
  platform = 'android',
  deviceName = '',
  notificationsEnabled = true,
}) {
  const rowWithPref = {
    space_id: spaceId,
    user_id: userId,
    token,
    platform,
    device_name: deviceName,
    notifications_enabled: Boolean(notificationsEnabled),
    updated_at: new Date().toISOString(),
  };

  const first = await supabase
    .from('vizo_device_tokens')
    .upsert(rowWithPref, { onConflict: 'space_id,token' });

  if (!first.error) {
    return { ok: true };
  }

  if (isMissingColumnError(first.error, 'notifications_enabled')) {
    if (!notificationsEnabled) {
      await supabase
        .from('vizo_device_tokens')
        .delete()
        .eq('space_id', spaceId)
        .eq('token', token);
      return { ok: true };
    }
    const { notifications_enabled: _omit, ...fallbackRow } = rowWithPref;
    const second = await supabase
      .from('vizo_device_tokens')
      .upsert(fallbackRow, { onConflict: 'space_id,token' });
    return second.error
      ? { ok: false, error: second.error.message }
      : { ok: true };
  }

  return { ok: false, error: first.error.message };
}

/**
 * 12. Registra o actualiza el token FCM del dispositivo en Supabase (`vizo_device_tokens`)
 * respetando múltiples almacenes y la preferencia individual `notifications_enabled`.
 */
export async function saveDevicePushToken({
  spaceId,
  userId,
  token,
  platform = 'android',
  deviceName = '',
  notificationsEnabled = null,
}) {
  const cleanToken = typeof token === 'string' ? token.trim() : '';
  if (!spaceId || !cleanToken || !userId) {
    return { ok: false, skipped: true };
  }

  const cachedPrefs = readCachedSpaceNotificationPrefs(userId);
  const resolvedEnabled =
    typeof notificationsEnabled === 'boolean'
      ? notificationsEnabled
      : isSpaceNotificationEnabled(cachedPrefs, spaceId);

  try {
    if (!resolvedEnabled) {
      return await upsertTokenDirectSafe({
        spaceId,
        userId,
        token: cleanToken,
        platform,
        deviceName,
        notificationsEnabled: false,
      });
    }

    return await upsertTokenDirectSafe({
      spaceId,
      userId,
      token: cleanToken,
      platform,
      deviceName,
      notificationsEnabled: true,
    });
  } catch (err) {
    devWarn('[VIZO][Push] Error guardando token FCM:', err?.message || err);
    return { ok: false, error: err?.message || String(err) };
  }
}

/**
 * 12b. Sincroniza el token FCM actual para TODOS los almacenes vinculados del usuario.
 */
export async function syncSpacesPushTokens({
  spaces = [],
  prefsMap = {},
  userId,
  token,
  platform = 'android',
  deviceName = '',
}) {
  const cleanToken = typeof token === 'string' ? token.trim() : '';
  if (!userId || !cleanToken || !Array.isArray(spaces) || spaces.length === 0) {
    return { ok: false, skipped: true };
  }

  await Promise.allSettled(
    spaces
      .filter((s) => s?.id)
      .map((s) =>
        saveDevicePushToken({
          spaceId: s.id,
          userId,
          token: cleanToken,
          platform,
          deviceName,
          notificationsEnabled: isSpaceNotificationEnabled(prefsMap, s.id),
        })
      )
  );
  return { ok: true };
}

/**
 * 12c. Obtiene preferencias por almacén (`notifications_enabled`) combinando caché local + Supabase.
 */
export async function fetchSpaceNotificationPrefs(userId, token = '') {
  if (!userId) return {};
  const merged = { ...readCachedSpaceNotificationPrefs(userId) };
  const cleanToken = typeof token === 'string' ? token.trim() : '';

  try {
    const [{ data: memberRows }, { data: tokenRows }] = await Promise.all([
      supabase
        .from('vizo_space_members')
        .select('*')
        .eq('user_id', userId),
      supabase
        .from('vizo_device_tokens')
        .select('*')
        .eq('user_id', userId),
    ]);

    if (Array.isArray(memberRows)) {
      for (const m of memberRows) {
        if (m?.space_id && typeof m.notifications_enabled === 'boolean') {
          merged[m.space_id] = m.notifications_enabled;
        }
      }
    }

    if (Array.isArray(tokenRows)) {
      // Dar prioridad a la fila del dispositivo actual si existe
      for (const t of tokenRows) {
        if (
          t?.space_id &&
          typeof t.notifications_enabled === 'boolean' &&
          (!cleanToken || t.token === cleanToken)
        ) {
          merged[t.space_id] = t.notifications_enabled;
        }
      }
    }

    writeCachedSpaceNotificationPrefs(userId, merged);
  } catch {
    // Conservar caché local sin romper si hay fallo de red
  }

  return merged;
}

/**
 * 12d. Activa o desactiva notificaciones para un almacén específico (local + Supabase + FCM).
 */
export async function setSpaceNotificationPreference({
  spaceId,
  userId,
  enabled,
  token = '',
  platform = 'android',
  deviceName = '',
}) {
  if (!spaceId) return { ok: false, error: 'spaceId requerido' };
  const cleanEnabled = Boolean(enabled);
  const cleanToken = typeof token === 'string' ? token.trim() : '';

  if (userId) {
    const prev = readCachedSpaceNotificationPrefs(userId);
    writeCachedSpaceNotificationPrefs(userId, {
      ...prev,
      [spaceId]: cleanEnabled,
    });
  }

  try {
    const { data, error } = await supabase.rpc(
      'set_space_notification_preference',
      {
        p_space_id: spaceId,
        p_enabled: cleanEnabled,
        p_token: cleanToken,
      }
    );

    if (!error) {
      return { ok: true, enabled: cleanEnabled, data };
    }
  } catch {
    // Usar fallback directo debajo
  }

  // Fallback seguro si la RPC no está desplegada aún
  if (userId) {
    await supabase
      .from('vizo_space_members')
      .update({ notifications_enabled: cleanEnabled })
      .eq('space_id', spaceId)
      .eq('user_id', userId)
      .catch(() => {});

    if (cleanToken) {
      await upsertTokenDirectSafe({
        spaceId,
        userId,
        token: cleanToken,
        platform,
        deviceName,
        notificationsEnabled: cleanEnabled,
      });
    } else if (!cleanEnabled) {
      const upd = await supabase
        .from('vizo_device_tokens')
        .update({
          notifications_enabled: false,
          updated_at: new Date().toISOString(),
        })
        .eq('space_id', spaceId)
        .eq('user_id', userId);

      if (
        upd?.error &&
        isMissingColumnError(upd.error, 'notifications_enabled')
      ) {
        await supabase
          .from('vizo_device_tokens')
          .delete()
          .eq('space_id', spaceId)
          .eq('user_id', userId);
      }
    }
  }

  return { ok: true, enabled: cleanEnabled };
}

/**
 * 13. Elimina el token FCM del dispositivo en Supabase al cerrar sesión
 */
export async function removeDevicePushToken(token, userId = null) {
  const cleanToken = typeof token === 'string' ? token.trim() : '';
  if (!cleanToken) return { ok: true };

  try {
    const { error } = await supabase.rpc('remove_vizo_device_token', {
      p_token: cleanToken,
    });

    if (!error) {
      return { ok: true };
    }

    if (userId) {
      await supabase
        .from('vizo_device_tokens')
        .delete()
        .eq('token', cleanToken)
        .eq('user_id', userId);
    }
    return { ok: true };
  } catch (err) {
    devWarn('[VIZO][Push] Error eliminando token FCM:', err?.message || err);
    return { ok: false, error: err?.message || String(err) };
  }
}
