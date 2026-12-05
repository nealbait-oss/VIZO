/**
 * Registro local persistente de movimientos diarios de inventario (Entradas, Salidas y Despachos).
 * Almacena hasta 150 movimientos recientes por espacio para auditoría instantánea sin coste de red.
 */

const ACTIVITY_STORAGE_PREFIX = 'vizo_daily_activity_v1_';
const MAX_ACTIVITY_ENTRIES = 150;

function getStorageKey(spaceId) {
  return `${ACTIVITY_STORAGE_PREFIX}${spaceId}`;
}

function getSafeStorage(storageOverride) {
  if (storageOverride) return storageOverride;
  if (typeof localStorage !== 'undefined') return localStorage;
  return null;
}

export function getLocalDayKey(dateInput = Date.now()) {
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function readActivityLog(spaceId, storageOverride = null) {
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

function writeActivityLog(spaceId, entries, storageOverride = null) {
  if (!spaceId) return [];
  const storage = getSafeStorage(storageOverride);
  const bounded = Array.isArray(entries)
    ? entries.slice(0, MAX_ACTIVITY_ENTRIES)
    : [];
  if (!storage) return bounded;
  try {
    storage.setItem(getStorageKey(spaceId), JSON.stringify(bounded));
  } catch {
    // Si hay límite de almacenamiento, conservar solo los últimos 60 registros
    try {
      storage.setItem(getStorageKey(spaceId), JSON.stringify(bounded.slice(0, 60)));
    } catch {
      // Ignorar
    }
  }
  return bounded;
}

export function appendActivityEntry(spaceId, entry, storageOverride = null) {
  if (!spaceId || !entry) return [];
  const delta = Math.trunc(Number(entry.delta) || 0);
  if (delta === 0) return readActivityLog(spaceId, storageOverride);

  const timestamp = Number(entry.timestamp) || Date.now();
  const record = {
    id:
      entry.id ||
      `act_${timestamp}_${Math.random().toString(36).slice(2, 7)}`,
    timestamp,
    dayKey: entry.dayKey || getLocalDayKey(timestamp),
    productId: entry.productId || null,
    productName: entry.productName || 'Producto',
    sku: entry.sku || null,
    delta,
    direction: delta > 0 ? 'in' : 'out',
    source: entry.source || 'scanner',
    note: entry.note || null,
    offlinePending: Boolean(entry.offlinePending),
  };

  const current = readActivityLog(spaceId, storageOverride);
  return writeActivityLog(spaceId, [record, ...current], storageOverride);
}

/**
 * Elimina el último movimiento coincidente de un producto cuando el usuario pulsa Deshacer,
 * manteniendo exactos los totales de Entrada y Salida del día.
 */
export function revertLastActivityForProduct(
  spaceId,
  productId,
  expectedDelta = null,
  storageOverride = null
) {
  if (!spaceId || !productId) return readActivityLog(spaceId, storageOverride);
  const current = readActivityLog(spaceId, storageOverride);
  const idx = current.findIndex((item) => {
    if (item.productId !== productId) return false;
    if (expectedDelta != null && Number(item.delta) !== Number(expectedDelta)) {
      return false;
    }
    return true;
  });
  if (idx < 0) return current;

  const next = [...current];
  next.splice(idx, 1);
  return writeActivityLog(spaceId, next, storageOverride);
}

export function getTodayActivitySummary(entries = []) {
  const todayKey = getLocalDayKey();
  const entriesToday = [];
  let totalInUnits = 0;
  let totalOutUnits = 0;

  for (const item of Array.isArray(entries) ? entries : []) {
    const itemDay = item?.dayKey || getLocalDayKey(item?.timestamp || 0);
    if (itemDay !== todayKey) continue;
    entriesToday.push(item);
    const delta = Math.trunc(Number(item?.delta) || 0);
    if (delta > 0) totalInUnits += delta;
    else if (delta < 0) totalOutUnits += Math.abs(delta);
  }

  return {
    todayKey,
    entriesToday,
    totalInUnits,
    totalOutUnits,
    movementsCount: entriesToday.length,
  };
}
