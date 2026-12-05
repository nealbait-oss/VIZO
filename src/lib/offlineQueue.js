/**
 * Cola persistente de mutaciones offline en localStorage.
 * Garantiza que entradas/salidas de stock y cambios de estado de pedidos
 * no se pierdan al cerrar la app sin internet y se compacten por producto/pedido.
 */

const OFFLINE_QUEUE_PREFIX = 'vizo_offline_mutations_v1_';
const MAX_QUEUE_ITEMS = 250;

function getStorageKey(spaceId) {
  return `${OFFLINE_QUEUE_PREFIX}${spaceId}`;
}

function getSafeStorage(storageOverride) {
  if (storageOverride) return storageOverride;
  if (typeof localStorage !== 'undefined') return localStorage;
  return null;
}

/**
 * Determina si un error corresponde probablemente a falta de conectividad o fallo temporal de red/servidor
 * (y NO a un error lógico/de validación como stock insuficiente o permisos RLS).
 */
export function isLikelyNetworkError(err) {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return true;
  }
  if (!err) return false;

  const status = Number(err.status ?? err.statusCode ?? err.code);
  if (status === 0 || status === 408 || status === 429 || (status >= 500 && status <= 599)) {
    return true;
  }

  const msg = String(
    err.message || err.details || err.hint || err.error_description || err
  ).toLowerCase();

  return (
    msg.includes('failed to fetch') ||
    msg.includes('networkerror') ||
    msg.includes('network request failed') ||
    msg.includes('load failed') ||
    msg.includes('fetch error') ||
    msg.includes('offline') ||
    msg.includes('timeout') ||
    msg.includes('timed out') ||
    msg.includes('econnrefused') ||
    msg.includes('enotfound') ||
    msg.includes('err_internet_disconnected') ||
    msg.includes('err_network_changed') ||
    msg.includes('socket')
  );
}

export function readOfflineQueue(spaceId, storageOverride = null) {
  if (!spaceId) return [];
  const storage = getSafeStorage(storageOverride);
  if (!storage) return [];

  try {
    const raw = storage.getItem(getStorageKey(spaceId));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function writeOfflineQueue(spaceId, items, storageOverride = null) {
  if (!spaceId) return [];
  const storage = getSafeStorage(storageOverride);
  const sanitized = Array.isArray(items)
    ? items.slice(0, MAX_QUEUE_ITEMS)
    : [];

  if (!storage) return sanitized;
  try {
    if (sanitized.length === 0) {
      storage.removeItem(getStorageKey(spaceId));
    } else {
      storage.setItem(getStorageKey(spaceId), JSON.stringify(sanitized));
    }
  } catch {
    // Ignorar error de cuota sin romper el flujo operativo
  }
  return sanitized;
}

export function getOfflineQueueCount(spaceId, storageOverride = null) {
  return readOfflineQueue(spaceId, storageOverride).length;
}

/**
 * Encola una mutación ('stock_delta' o 'order_status') compactando duplicados pendientes:
 * - stock_delta para el mismo productId suma los deltas; si da 0, elimina la mutación pendiente.
 * - order_status para el mismo orderId conserva la transición más reciente.
 */
export function enqueueOfflineMutation(spaceId, mutation, storageOverride = null) {
  if (!spaceId || !mutation || !mutation.type) return [];

  const now = Date.now();
  const current = readOfflineQueue(spaceId, storageOverride);
  const next = [...current];

  if (mutation.type === 'stock_delta') {
    const productId = mutation.productId;
    const delta = Math.trunc(Number(mutation.delta) || 0);
    if (!productId || delta === 0) return next;

    const existingIdx = next.findIndex(
      (item) => item.type === 'stock_delta' && item.productId === productId
    );

    if (existingIdx >= 0) {
      const mergedDelta = Math.trunc(Number(next[existingIdx].delta) || 0) + delta;
      if (mergedDelta === 0) {
        next.splice(existingIdx, 1);
      } else {
        next[existingIdx] = {
          ...next[existingIdx],
          delta: mergedDelta,
          productName: mutation.productName || next[existingIdx].productName || null,
          updatedAt: now,
        };
      }
    } else {
      next.push({
        id:
          mutation.id ||
          `stk_${productId}_${now}_${Math.random().toString(36).slice(2, 7)}`,
        type: 'stock_delta',
        productId,
        productName: mutation.productName || null,
        delta,
        createdAt: now,
        updatedAt: now,
      });
    }

    return writeOfflineQueue(spaceId, next, storageOverride);
  }

  if (mutation.type === 'order_status') {
    const orderId = mutation.orderId;
    const nextStatus = mutation.nextStatus;
    if (!orderId || !nextStatus) return next;

    const existingIdx = next.findIndex(
      (item) => item.type === 'order_status' && item.orderId === orderId
    );

    const payload = {
      id:
        existingIdx >= 0
          ? next[existingIdx].id
          : mutation.id ||
            `ord_${orderId}_${now}_${Math.random().toString(36).slice(2, 7)}`,
      type: 'order_status',
      orderId,
      nextStatus,
      stockAdjustments: Array.isArray(mutation.stockAdjustments)
        ? mutation.stockAdjustments
        : [],
      createdAt: existingIdx >= 0 ? next[existingIdx].createdAt : now,
      updatedAt: now,
    };

    if (existingIdx >= 0) {
      next[existingIdx] = payload;
    } else {
      next.push(payload);
    }

    return writeOfflineQueue(spaceId, next, storageOverride);
  }

  return next;
}

export function removeOfflineMutation(spaceId, mutationId, storageOverride = null) {
  if (!spaceId || !mutationId) return [];
  const current = readOfflineQueue(spaceId, storageOverride);
  const filtered = current.filter((item) => item.id !== mutationId);
  return writeOfflineQueue(spaceId, filtered, storageOverride);
}

export function clearOfflineQueue(spaceId, storageOverride = null) {
  return writeOfflineQueue(spaceId, [], storageOverride);
}
