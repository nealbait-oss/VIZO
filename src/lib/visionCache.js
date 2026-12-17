import { normalizeBarcodeValue } from './barcodeScanner.js';

export const MAX_REFERENCE_ANGLES = 4;
export const MAX_LIGHT_VARIANTS_PER_ANGLE = 2;
export const MAX_BASE_EMBEDDINGS =
  MAX_REFERENCE_ANGLES * (1 + MAX_LIGHT_VARIANTS_PER_ANGLE); // 4 lados x (1 original + 2 luz sintética) = 12
export const MAX_ADAPTIVE_SAMPLES = 4;
export const MAX_TOTAL_EMBEDDINGS = MAX_BASE_EMBEDDINGS + MAX_ADAPTIVE_SAMPLES; // 16 vectores
export const ADAPTIVE_MIN_SIM = 0.72;
export const ADAPTIVE_MAX_SIM = 0.93;
export const IDENTIFY_THRESHOLD = 0.72;
export const CAPTURE_MAX_SAME_ANGLE_SIM = 0.94;
export const REQUIRED_STABLE_MS = 1000;

export const PHOTO_ANGLES = [
  {
    index: 0,
    title: 'Frontal',
    degrees: '0°',
    label: 'Frontal (0°)',
    instruction: 'Paso 1/4: Enfoca el frente del producto (0°)',
  },
  {
    index: 1,
    title: 'Derecho',
    degrees: '90°',
    label: 'Lateral Derecho (90°)',
    instruction: 'Paso 2/4: Gira el producto 90° a la derecha',
  },
  {
    index: 2,
    title: 'Reverso',
    degrees: '180°',
    label: 'Reverso (180°)',
    instruction: 'Paso 3/4: Gira el producto al reverso (180°)',
  },
  {
    index: 3,
    title: 'Izquierdo',
    degrees: '270°',
    label: 'Lateral Izquierdo (270°)',
    instruction: 'Paso 4/4: Gira 270° hacia el lateral izquierdo',
  },
];

const LOCAL_EMBEDDINGS_CACHE_KEY = 'vizo_product_embeddings_cache_v1';
const SPACE_EMBEDDINGS_INDEX_KEY = 'vizo_space_embeddings_index_v1';
const OCR_MAX_KEYWORDS = 24;

export const OCR_INTERMEDIATE_MIN = 0.6;
export const OCR_INTERMEDIATE_MAX = 0.76;
export const OCR_CONFIDENCE_BONUS = 0.15;

const OCR_STOP_WORDS = new Set([
  'con',
  'del',
  'desde',
  'donde',
  'entre',
  'esta',
  'este',
  'estos',
  'estas',
  'for',
  'from',
  'las',
  'los',
  'mas',
  'net',
  'neto',
  'para',
  'peso',
  'por',
  'que',
  'sin',
  'sobre',
  'sus',
  'the',
  'una',
  'uno',
  'unos',
  'unas',
  'with',
  'uso',
  'modo',
  'lote',
  'venc',
  'exp',
]);

/**
 * Normaliza texto libre a palabras clave alfanuméricas limpias (> 2 caracteres).
 */
export function normalizeOcrTokens(rawText) {
  if (!rawText) return [];
  const list = Array.isArray(rawText) ? rawText.join(' ') : String(rawText);
  const cleaned = list
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

  const matches = cleaned.match(/[a-z0-9]+/g) || [];
  const seen = new Set();
  const tokens = [];

  for (const raw of matches) {
    if (raw.length <= 2) continue;
    if (OCR_STOP_WORDS.has(raw)) continue;
    if (/^\d{10,}$/.test(raw)) continue;
    if (!seen.has(raw)) {
      seen.add(raw);
      tokens.push(raw);
      if (tokens.length >= OCR_MAX_KEYWORDS) break;
    }
  }

  return tokens;
}

/**
 * Obtiene todas las palabras clave de referencia de un producto (nombre, SKU y ocr_keywords guardados).
 */
export function getProductOcrKeywords(product) {
  if (!product) return [];
  const rawParts = [product.name || '', product.sku || ''];

  if (Array.isArray(product.ocr_keywords)) {
    rawParts.push(product.ocr_keywords.join(' '));
  }
  if (Array.isArray(product.visual_samples)) {
    for (const sample of product.visual_samples) {
      if (Array.isArray(sample?.ocr_keywords)) {
        rawParts.push(sample.ocr_keywords.join(' '));
      }
    }
  }

  return normalizeOcrTokens(rawParts.join(' '));
}

/**
 * Calcula si el texto detectado en cámara coincide con el producto para sumar +0.15 al score híbrido.
 */
export function computeOcrMatchBonus(liveOcrTokens = [], product) {
  if (!Array.isArray(liveOcrTokens) || liveOcrTokens.length === 0 || !product) {
    return { matched: false, bonus: 0, matchedTokens: [] };
  }

  const productTokens = getProductOcrKeywords(product);
  if (productTokens.length === 0) {
    return { matched: false, bonus: 0, matchedTokens: [] };
  }

  const productSet = new Set(productTokens);
  const matchedTokens = [];

  for (const token of liveOcrTokens) {
    if (productSet.has(token)) {
      matchedTokens.push(token);
      continue;
    }
    if (token.length >= 4) {
      const partial = productTokens.find(
        (pt) => pt.length >= 4 && (pt.includes(token) || token.includes(pt))
      );
      if (partial) {
        matchedTokens.push(token);
      }
    }
  }

  if (matchedTokens.length === 0) {
    return { matched: false, bonus: 0, matchedTokens: [] };
  }

  return {
    matched: true,
    bonus: OCR_CONFIDENCE_BONUS,
    matchedTokens,
  };
}

/**
 * Producto punto rápido entre vectores L2-normalizados (`Float32Array` o array-like).
 * Sin asignaciones, sin `Number()` ni `Math.sqrt`. Devuelve valor acotado en [0..1].
 */
export function dotProductFloat32(vecA, vecB) {
  if (!vecA || !vecB) return 0;
  const len = vecA.length;
  if (len === 0 || len !== vecB.length) return 0;
  let dot = 0;
  for (let i = 0; i < len; i += 1) {
    dot += vecA[i] * vecB[i];
  }
  if (dot <= 0) return 0;
  if (dot >= 1) return 1;
  return dot;
}

/**
 * Convierte cualquier vector numérico (Array o TypedArray) a un `Float32Array` L2-normalizado.
 */
export function toNormalizedFloat32Array(vec) {
  if (!vec || typeof vec.length !== 'number' || vec.length === 0) return null;
  const len = vec.length;
  const out = new Float32Array(len);
  let sumSq = 0;
  for (let i = 0; i < len; i += 1) {
    const v = vec[i] || 0;
    out[i] = v;
    sumSq += v * v;
  }
  if (sumSq <= 1e-12) return null;
  if (Math.abs(sumSq - 1) > 1e-3) {
    const inv = 1 / Math.sqrt(sumSq);
    for (let i = 0; i < len; i += 1) {
      out[i] *= inv;
    }
  }
  return out;
}

/**
 * Normaliza L2 un vector numérico con aritmética directa (sin strings intermedios).
 */
export function l2Normalize(vec) {
  if (!vec || typeof vec.length !== 'number' || vec.length === 0) return [];
  let sumSq = 0;
  const len = vec.length;
  for (let i = 0; i < len; i++) {
    const v = Number(vec[i]) || 0;
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  if (norm < 1e-9) return new Array(len).fill(0);
  const inv = 1 / norm;
  const out = new Array(len);
  for (let i = 0; i < len; i++) {
    out[i] = Math.round((Number(vec[i]) || 0) * inv * 1e4) / 1e4;
  }
  return out;
}

/**
 * Similitud del Coseno entre dos vectores [0..1].
 */
export function cosineSimilarity(vecA, vecB) {
  if (
    !vecA ||
    !vecB ||
    typeof vecA.length !== 'number' ||
    typeof vecB.length !== 'number' ||
    vecA.length === 0 ||
    vecA.length !== vecB.length
  ) {
    return 0;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < vecA.length; i++) {
    const a = vecA[i] || 0;
    const b = vecB[i] || 0;
    dot += a * b;
    normA += a * a;
    normB += b * b;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (denom < 1e-9) return 0;
  return Math.max(0, Math.min(1, dot / denom));
}

function getVectorFingerprint(vec) {
  const len = vec.length;
  const mid = len >> 1;
  return `${len}:${Math.round((Number(vec[0]) || 0) * 1e4)}:${Math.round(
    (Number(vec[mid]) || 0) * 1e4
  )}:${Math.round((Number(vec[len - 1]) || 0) * 1e4)}`;
}

function bytesToBase64(bytes) {
  if (typeof btoa === 'function') {
    let bin = '';
    const chunk = 0x4000;
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode.apply(
        null,
        bytes.subarray(i, Math.min(bytes.length, i + chunk))
      );
    }
    return btoa(bin);
  }
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString(
      'base64'
    );
  }
  return '';
}

function base64ToBytes(b64) {
  if (typeof atob === 'function') {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  }
  if (typeof Buffer !== 'undefined') {
    const buf = Buffer.from(b64, 'base64');
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  return new Uint8Array(0);
}

/**
 * Serializa un vector L2-normalizado en Base64 Int16 (`i16:...`, ~70% menor tamaño que JSON)
 * o Float32 (`f32:...`) si supera el rango [-1, 1].
 */
export function encodeCompactVector(vec) {
  if (!vec || typeof vec.length !== 'number' || vec.length === 0) return null;
  let maxAbs = 0;
  for (let i = 0; i < vec.length; i += 1) {
    const a = Math.abs(Number(vec[i]) || 0);
    if (a > maxAbs) maxAbs = a;
  }

  if (maxAbs <= 1.0005) {
    const i16 = new Int16Array(vec.length);
    for (let i = 0; i < vec.length; i += 1) {
      const v = Math.max(-1, Math.min(1, Number(vec[i]) || 0));
      i16[i] = Math.round(v * 32767);
    }
    const bytes = new Uint8Array(i16.buffer, i16.byteOffset, i16.byteLength);
    const encoded = bytesToBase64(bytes);
    return encoded ? `i16:${encoded}` : Array.from(vec);
  }

  const f32 = Float32Array.from(vec);
  const bytes = new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength);
  const encoded = bytesToBase64(bytes);
  return encoded ? `f32:${encoded}` : Array.from(vec);
}

/**
 * Decodifica un vector compacto (`i16:...` / `f32:...`) o un Array JSON heredado a `number[]`.
 */
export function decodeCompactVector(raw) {
  if (Array.isArray(raw)) {
    return raw.length > 0 && typeof raw[0] === 'number' ? raw : [];
  }
  if (typeof raw !== 'string') return [];

  if (raw.startsWith('i16:')) {
    const bytes = base64ToBytes(raw.slice(4));
    if (bytes.byteLength < 2 || bytes.byteLength % 2 !== 0) return [];
    const aligned =
      bytes.byteOffset % 2 === 0
        ? new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 2)
        : new Int16Array(bytes.slice().buffer);
    const out = new Array(aligned.length);
    for (let i = 0; i < aligned.length; i += 1) {
      out[i] = Math.round((aligned[i] / 32767) * 1e4) / 1e4;
    }
    return out;
  }

  if (raw.startsWith('f32:')) {
    const bytes = base64ToBytes(raw.slice(4));
    if (bytes.byteLength < 4 || bytes.byteLength % 4 !== 0) return [];
    const aligned =
      bytes.byteOffset % 4 === 0
        ? new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4)
        : new Float32Array(bytes.slice().buffer);
    return Array.from(aligned);
  }

  return [];
}

/**
 * Caché local en RAM + respaldo persistente compacto (Base64 Int16/Float32, debounced 300 ms)
 * en localStorage para evitar cuota excedida o bloqueos durante escaneos continuos.
 */
const EMBEDDINGS_FLUSH_DEBOUNCE_MS = 300;
let memoryEmbeddingsCache = null;
let flushTimerId = null;
let embeddingsCacheRevision = 0;
let lastCompiledProductsRef = null;
let lastCompiledRevision = -1;
let lastCompiledIndex = null;

function flushEmbeddingsCacheToStorage() {
  if (flushTimerId) {
    clearTimeout(flushTimerId);
    flushTimerId = null;
  }
  if (!memoryEmbeddingsCache) return;
  try {
    if (typeof localStorage === 'undefined') return;
    const packed = {};
    for (const [productId, vecList] of Object.entries(memoryEmbeddingsCache)) {
      if (!Array.isArray(vecList) || vecList.length === 0) continue;
      const compactList = vecList.map(encodeCompactVector).filter(Boolean);
      if (compactList.length > 0) {
        packed[productId] = compactList;
      }
    }
    localStorage.setItem(LOCAL_EMBEDDINGS_CACHE_KEY, JSON.stringify(packed));
  } catch {
    // Ignorar si almacenamiento lleno
  }
}

function scheduleEmbeddingsCacheFlush() {
  if (flushTimerId) {
    clearTimeout(flushTimerId);
  }
  flushTimerId = setTimeout(() => {
    flushTimerId = null;
    flushEmbeddingsCacheToStorage();
  }, EMBEDDINGS_FLUSH_DEBOUNCE_MS);
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('pagehide', flushEmbeddingsCacheToStorage);
}

export function flushEmbeddingsCacheNow() {
  flushEmbeddingsCacheToStorage();
}

export function readEmbeddingsCacheMap() {
  if (memoryEmbeddingsCache !== null) {
    return memoryEmbeddingsCache;
  }
  try {
    if (typeof localStorage === 'undefined') {
      memoryEmbeddingsCache = {};
      return memoryEmbeddingsCache;
    }
    const raw = localStorage.getItem(LOCAL_EMBEDDINGS_CACHE_KEY);
    if (!raw) {
      memoryEmbeddingsCache = {};
      return memoryEmbeddingsCache;
    }
    const parsed = JSON.parse(raw);
    const decoded = {};
    if (parsed && typeof parsed === 'object') {
      for (const [productId, list] of Object.entries(parsed)) {
        if (!Array.isArray(list)) continue;
        const vecs = list
          .map(decodeCompactVector)
          .filter((v) => Array.isArray(v) && v.length > 0);
        if (vecs.length > 0) {
          decoded[productId] = vecs;
        }
      }
    }
    memoryEmbeddingsCache = decoded;
    return memoryEmbeddingsCache;
  } catch {
    memoryEmbeddingsCache = {};
    return memoryEmbeddingsCache;
  }
}

export function getCachedProductEmbeddings(productId) {
  if (!productId) return [];
  const map = readEmbeddingsCacheMap();
  const entry = map[productId];
  return Array.isArray(entry) ? entry : [];
}

export function saveCachedProductEmbeddings(productId, embeddings = []) {
  if (!productId) return;
  const map = readEmbeddingsCacheMap();
  const cleaned = (Array.isArray(embeddings) ? embeddings : [])
    .filter((v) => Array.isArray(v) && v.length > 0)
    .slice(0, MAX_TOTAL_EMBEDDINGS);

  if (cleaned.length === 0) {
    if (Object.prototype.hasOwnProperty.call(map, productId)) {
      delete map[productId];
      embeddingsCacheRevision += 1;
      scheduleEmbeddingsCacheFlush();
    }
    return;
  }

  map[productId] = cleaned;
  embeddingsCacheRevision += 1;
  scheduleEmbeddingsCacheFlush();
}

/**
 * Escritura por lotes O(N) en RAM + flush inmediato de respaldo en localStorage.
 */
export function saveCachedProductEmbeddingsBatch(entries = []) {
  if (!Array.isArray(entries) || entries.length === 0) return;
  const map = readEmbeddingsCacheMap();
  let changed = false;

  for (const entry of entries) {
    if (!entry?.productId) continue;
    const cleaned = (Array.isArray(entry.embeddings) ? entry.embeddings : [])
      .filter((v) => Array.isArray(v) && v.length > 0)
      .slice(0, MAX_TOTAL_EMBEDDINGS);
    if (cleaned.length > 0) {
      map[entry.productId] = cleaned;
      changed = true;
    } else if (Object.prototype.hasOwnProperty.call(map, entry.productId)) {
      delete map[entry.productId];
      changed = true;
    }
  }

  if (changed) {
    embeddingsCacheRevision += 1;
    flushEmbeddingsCacheToStorage();
  }
}

export function removeCachedProductEmbeddings(productIds = []) {
  const list = Array.isArray(productIds)
    ? productIds
    : productIds
    ? [productIds]
    : [];
  if (list.length === 0) return;
  const map = readEmbeddingsCacheMap();
  let changed = false;
  for (const id of list) {
    if (id && Object.prototype.hasOwnProperty.call(map, id)) {
      delete map[id];
      changed = true;
    }
  }
  if (changed) {
    embeddingsCacheRevision += 1;
    flushEmbeddingsCacheToStorage();
  }
}

/**
 * Purga de localStorage los embeddings de productos eliminados del espacio o que ya no tienen huellas.
 */
export function pruneSpaceCachedProductEmbeddings(
  spaceId,
  activeProductIds = [],
  emptyProductIds = []
) {
  if (!spaceId) return;
  try {
    if (typeof localStorage === 'undefined') return;
    const rawIdx = localStorage.getItem(SPACE_EMBEDDINGS_INDEX_KEY);
    const spaceIndex =
      rawIdx && typeof rawIdx === 'string' ? JSON.parse(rawIdx) || {} : {};
    const prevIds = Array.isArray(spaceIndex[spaceId]) ? spaceIndex[spaceId] : [];
    const activeSet = new Set(activeProductIds.filter(Boolean));
    const staleIds = prevIds.filter((id) => !activeSet.has(id));
    const toRemove = [...new Set([...staleIds, ...emptyProductIds.filter(Boolean)])];

    if (toRemove.length > 0) {
      removeCachedProductEmbeddings(toRemove);
    }

    spaceIndex[spaceId] = Array.from(activeSet);
    localStorage.setItem(SPACE_EMBEDDINGS_INDEX_KEY, JSON.stringify(spaceIndex));
  } catch {
    // Ignorar errores de cuota
  }
}

export function clearAllCachedProductEmbeddings() {
  if (flushTimerId) {
    clearTimeout(flushTimerId);
    flushTimerId = null;
  }
  memoryEmbeddingsCache = {};
  embeddingsCacheRevision += 1;
  lastCompiledIndex = null;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(LOCAL_EMBEDDINGS_CACHE_KEY);
      localStorage.removeItem(SPACE_EMBEDDINGS_INDEX_KEY);
    }
  } catch {
    // Ignorar
  }
}

/**
 * Extrae y deduplica todos los vectores de una lista de visual_samples
 * (vector principal + 2 variantes sintéticas de iluminación por lado + adaptativos).
 */
export function collectEmbeddingsFromSamples(samples = []) {
  if (!Array.isArray(samples) || samples.length === 0) return [];
  const vectors = [];
  const seen = new Set();

  const pushVec = (vec) => {
    if (!Array.isArray(vec) || vec.length === 0 || typeof vec[0] !== 'number') {
      return;
    }
    const fp = getVectorFingerprint(vec);
    if (!seen.has(fp)) {
      seen.add(fp);
      vectors.push(vec);
    }
  };

  for (const sample of samples) {
    if (!sample) continue;
    pushVec(sample.embedding || sample.vector);
    if (Array.isArray(sample.light_embeddings)) {
      for (const variantVec of sample.light_embeddings.slice(
        0,
        MAX_LIGHT_VARIANTS_PER_ANGLE
      )) {
        pushVec(variantVec);
      }
    }
    if (vectors.length >= MAX_TOTAL_EMBEDDINGS) break;
  }

  return vectors.slice(0, MAX_TOTAL_EMBEDDINGS);
}

/**
 * Normaliza y deduplica los embeddings guardados en un producto (hasta 16 vectores:
 * 4 lados x 3 exposiciones + hasta 4 adaptativos por uso real).
 */
export function getProductReferenceEmbeddings(product) {
  if (!product) return [];

  const vectors = [];
  const seenFingerprints = new Set();

  const pushVec = (v) => {
    let arr = null;
    if (Array.isArray(v) && v.length > 0 && typeof v[0] === 'number') {
      arr = v;
    } else if (v && typeof v === 'object' && Array.isArray(v.vector)) {
      arr = v.vector;
    } else if (v && typeof v === 'object' && Array.isArray(v.embedding)) {
      arr = v.embedding;
    }
    if (!arr || arr.length === 0) return;

    const fp = getVectorFingerprint(arr);
    if (!seenFingerprints.has(fp)) {
      seenFingerprints.add(fp);
      vectors.push(arr);
    }
  };

  if (Array.isArray(product.visual_samples)) {
    for (const sample of product.visual_samples) {
      pushVec(sample);
      if (Array.isArray(sample?.light_embeddings)) {
        for (const variantVec of sample.light_embeddings) {
          pushVec(variantVec);
        }
      }
    }
  }

  if (Array.isArray(product.embedding)) {
    if (product.embedding.length > 0 && typeof product.embedding[0] === 'number') {
      pushVec(product.embedding);
    } else {
      for (const item of product.embedding) {
        pushVec(item);
      }
    }
  }

  if (vectors.length === 0 && product.id) {
    const cached = getCachedProductEmbeddings(product.id);
    for (const item of cached) {
      pushVec(item);
    }
  }

  return vectors.slice(0, MAX_TOTAL_EMBEDDINGS);
}

/**
 * Obtiene los descriptores estructurales+cromáticos (64 dims, bordes + H/S) del producto.
 */
export function getProductStructuralVectors(product) {
  if (!product || !Array.isArray(product.visual_samples)) return [];
  const list = [];
  for (const sample of product.visual_samples) {
    if (Array.isArray(sample?.structural_vec) && sample.structural_vec.length > 0) {
      list.push(sample.structural_vec);
    }
  }
  return list;
}

/**
 * Obtiene las firmas espaciales binarias ORB/BRIEF-Lite de 128 bits (`Uint32Array(4)`)
 * almacenadas en las muestras visuales del producto.
 */
export function getProductOrbSignatures(product) {
  if (!product || !Array.isArray(product.visual_samples)) return [];
  const list = [];
  for (const sample of product.visual_samples) {
    const raw = sample?.orb_sig;
    if (raw && raw.length === 4) {
      const sig = new Uint32Array(4);
      let valid = true;
      for (let i = 0; i < 4; i += 1) {
        const val = Number(raw[i]);
        if (!Number.isFinite(val)) {
          valid = false;
          break;
        }
        sig[i] = val >>> 0;
      }
      if (valid) list.push(sig);
    }
  }
  return list;
}

/**
 * Divide las referencias del producto en hasta 4 anclas base (con sus variantes sintéticas de luz)
 * y hasta 4 vectores adaptativos.
 */
export function partitionProductEmbeddings(product) {
  const allSamples = Array.isArray(product?.visual_samples)
    ? product.visual_samples.filter(Boolean)
    : [];

  const baseSamples = allSamples
    .filter((s) => !s.adaptive)
    .slice(0, MAX_REFERENCE_ANGLES);

  const adaptiveSamples = allSamples
    .filter(
      (s) =>
        s.adaptive &&
        (Array.isArray(s.embedding) || Array.isArray(s.vector))
    )
    .slice(0, MAX_ADAPTIVE_SAMPLES)
    .map((s, idx) => ({
      id: s.id || `adp_${idx}`,
      adaptive: true,
      embedding: s.embedding || s.vector,
      hits: Number(s.hits || 1),
      last_used: Number(s.last_used || 0),
      created_at: s.created_at || new Date().toISOString(),
    }));

  const baseVecs = collectEmbeddingsFromSamples(baseSamples).slice(
    0,
    MAX_BASE_EMBEDDINGS
  );

  if (baseVecs.length === 0 && Array.isArray(product?.embedding)) {
    const rawList =
      typeof product.embedding[0] === 'number'
        ? [product.embedding]
        : product.embedding.filter((v) => Array.isArray(v) && v.length > 0);
    for (const vec of rawList.slice(0, MAX_BASE_EMBEDDINGS)) {
      baseVecs.push(vec);
    }
  }

  // Recuperar vectores adaptativos persistidos únicamente en `product.embedding` (vía update_product_embeddings_only)
  if (
    adaptiveSamples.length < MAX_ADAPTIVE_SAMPLES &&
    Array.isArray(product?.embedding) &&
    typeof product.embedding[0] !== 'number'
  ) {
    const knownFingerprints = new Set([
      ...baseVecs.map(getVectorFingerprint),
      ...adaptiveSamples.map((a) => getVectorFingerprint(a.embedding)),
    ]);
    for (let i = 0; i < product.embedding.length; i++) {
      if (adaptiveSamples.length >= MAX_ADAPTIVE_SAMPLES) break;
      const vec = product.embedding[i];
      if (!Array.isArray(vec) || vec.length === 0) continue;
      const fp = getVectorFingerprint(vec);
      if (!knownFingerprints.has(fp)) {
        knownFingerprints.add(fp);
        adaptiveSamples.push({
          id: `adp_col_${i}`,
          adaptive: true,
          embedding: vec,
          hits: 1,
          last_used: 0,
          created_at: new Date().toISOString(),
        });
      }
    }
  }

  return {
    baseSamples,
    baseVecs,
    adaptiveSamples,
  };
}

/**
 * Aprendizaje continuo por uso real (4 anclas base + hasta 4 adaptativos LRU):
 * Devuelve `productPatch: null` cuando `changed === false` para evitar re-renders innecesarios.
 */
export function reinforceProductFromScan(product, scanEmbedding) {
  if (
    !product?.id ||
    !scanEmbedding ||
    typeof scanEmbedding.length !== 'number' ||
    scanEmbedding.length === 0
  ) {
    return { changed: false, productPatch: null, mergedVectors: [] };
  }

  const normalizedScan = l2Normalize(scanEmbedding);
  const { baseSamples, baseVecs, adaptiveSamples } =
    partitionProductEmbeddings(product);

  if (baseVecs.length === 0 && adaptiveSamples.length === 0) {
    return { changed: false, productPatch: null, mergedVectors: [] };
  }

  let maxSim = 0;
  for (const vec of baseVecs) {
    const sim = cosineSimilarity(normalizedScan, vec);
    if (sim > maxSim) maxSim = sim;
  }

  let bestAdaptiveIdx = -1;
  let bestAdaptiveSim = 0;
  for (let i = 0; i < adaptiveSamples.length; i++) {
    const sim = cosineSimilarity(normalizedScan, adaptiveSamples[i].embedding);
    if (sim > bestAdaptiveSim) {
      bestAdaptiveSim = sim;
      bestAdaptiveIdx = i;
    }
    if (sim > maxSim) maxSim = sim;
  }

  const shouldLearnNewAngle =
    maxSim >= ADAPTIVE_MIN_SIM && maxSim <= ADAPTIVE_MAX_SIM;

  if (!shouldLearnNewAngle) {
    const unchangedVectors = [
      ...baseVecs,
      ...adaptiveSamples.map((a) => a.embedding),
    ].slice(0, MAX_TOTAL_EMBEDDINGS);
    return {
      changed: false,
      hitsUpdated: bestAdaptiveIdx !== -1 && bestAdaptiveSim >= ADAPTIVE_MIN_SIM,
      productPatch: null,
      mergedVectors: unchangedVectors,
      maxSimilarity: maxSim,
    };
  }

  const now = Date.now();
  const nextAdaptive = adaptiveSamples.map((item, idx) =>
    idx === bestAdaptiveIdx && bestAdaptiveSim >= ADAPTIVE_MIN_SIM
      ? { ...item, hits: (item.hits || 1) + 1, last_used: now }
      : { ...item }
  );

  const newEntry = {
    id: `adp_${now}_${Math.random().toString(36).slice(2, 6)}`,
    adaptive: true,
    embedding: normalizedScan,
    hits: 1,
    last_used: now,
    created_at: new Date().toISOString(),
  };

  if (nextAdaptive.length < MAX_ADAPTIVE_SAMPLES) {
    nextAdaptive.push(newEntry);
  } else {
    let victimIdx = 0;
    for (let i = 1; i < nextAdaptive.length; i++) {
      const a = nextAdaptive[i];
      const b = nextAdaptive[victimIdx];
      const aHits = a.hits || 1;
      const bHits = b.hits || 1;
      if (
        aHits < bHits ||
        (aHits === bHits && (a.last_used || 0) < (b.last_used || 0))
      ) {
        victimIdx = i;
      }
    }
    nextAdaptive[victimIdx] = newEntry;
  }

  const nextVisualSamples = [...baseSamples, ...nextAdaptive];
  const nextEmbeddings = [
    ...baseVecs,
    ...nextAdaptive.map((a) => a.embedding),
  ].slice(0, MAX_TOTAL_EMBEDDINGS);

  saveCachedProductEmbeddings(product.id, nextEmbeddings);

  return {
    changed: true,
    productPatch: {
      visual_samples: nextVisualSamples,
      embedding: nextEmbeddings,
    },
    mergedVectors: nextEmbeddings,
    maxSimilarity: maxSim,
  };
}

/**
 * Compila e indexa el catálogo en RAM una única vez por versión de catálogo/embeddings:
 * - `barcodeMap`: Map O(1) para lectura instantánea Nivel 1 (SKU / EAN / QR).
 * - `entries`: listas planas de `Float32Array` ya normalizados para `dotProductFloat32` + `ocrTokenSet`.
 */
export function buildCatalogVisionIndex(products = []) {
  if (
    lastCompiledIndex &&
    lastCompiledProductsRef === products &&
    lastCompiledRevision === embeddingsCacheRevision
  ) {
    return lastCompiledIndex;
  }

  const barcodeMap = new Map();
  const entries = [];
  const list = Array.isArray(products) ? products : [];

  for (const product of list) {
    if (!product || !product.id) continue;

    const normalizedSku = normalizeBarcodeValue(product.sku);
    if (normalizedSku.length >= 2 && !barcodeMap.has(normalizedSku)) {
      barcodeMap.set(normalizedSku, product);
    }

    const rawRefVectors = getProductReferenceEmbeddings(product);
    const refVectors = [];
    for (const vec of rawRefVectors) {
      const f32 = toNormalizedFloat32Array(vec);
      if (f32) refVectors.push(f32);
    }

    const rawStructVectors = getProductStructuralVectors(product);
    const structVectors = [];
    for (const sVec of rawStructVectors) {
      const f32 = toNormalizedFloat32Array(sVec);
      if (f32) structVectors.push(f32);
    }

    const orbVectors = getProductOrbSignatures(product);

    if (
      refVectors.length > 0 ||
      structVectors.length > 0 ||
      orbVectors.length > 0
    ) {
      const keywords = getProductOcrKeywords(product);
      entries.push({
        product,
        refVectors,
        structVectors,
        orbVectors,
        ocrTokenSet: new Set(keywords),
      });
    }
  }

  lastCompiledProductsRef = products;
  lastCompiledRevision = embeddingsCacheRevision;
  lastCompiledIndex = {
    barcodeMap,
    entries,
  };

  return lastCompiledIndex;
}
