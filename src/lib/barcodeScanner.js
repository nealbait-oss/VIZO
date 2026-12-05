/**
 * Escáner determinista Nivel 1 mediante la Web BarcodeDetector API nativa de Chromium/Android WebView.
 * Cero dependencias externas, latencia típica < 25 ms y degradación segura cuando no está soportado.
 */

const DESIRED_BARCODE_FORMATS = [
  'ean_13',
  'ean_8',
  'upc_a',
  'upc_e',
  'code_128',
  'code_39',
  'qr_code',
];

let detectorPromise = null;
let detectorUnavailable = false;
let detectionInFlight = false;

export function normalizeBarcodeValue(raw) {
  if (raw == null) return '';
  return String(raw)
    .trim()
    .replace(/\s+/g, '')
    .toUpperCase();
}

export function isBarcodeDetectorSupported() {
  return (
    !detectorUnavailable &&
    typeof globalThis !== 'undefined' &&
    typeof globalThis.BarcodeDetector === 'function'
  );
}

async function getBarcodeDetector() {
  if (!isBarcodeDetectorSupported()) return null;
  if (detectorPromise) return detectorPromise;

  detectorPromise = (async () => {
    try {
      const DetectorClass = globalThis.BarcodeDetector;
      let formats = DESIRED_BARCODE_FORMATS;

      if (typeof DetectorClass.getSupportedFormats === 'function') {
        const supported = await DetectorClass.getSupportedFormats();
        if (Array.isArray(supported) && supported.length > 0) {
          const supportedSet = new Set(supported);
          const filtered = DESIRED_BARCODE_FORMATS.filter((f) =>
            supportedSet.has(f)
          );
          formats = filtered.length > 0 ? filtered : supported;
        }
      }

      return new DetectorClass({ formats });
    } catch {
      // Algunos WebViews lanzan si se pasan formatos concretos; reintentar constructor vacío
      try {
        return new globalThis.BarcodeDetector();
      } catch {
        detectorUnavailable = true;
        detectorPromise = null;
        return null;
      }
    }
  })();

  return detectorPromise;
}

/**
 * Detecta un código de barras/QR en un elemento <video>, <canvas> o ImageBitmap.
 * Devuelve { rawValue, normalized, format, boundingBox } o null.
 */
export async function detectBarcodeInSource(source) {
  if (!source || detectionInFlight || !isBarcodeDetectorSupported()) {
    return null;
  }

  const width =
    source.videoWidth || source.naturalWidth || source.width || 0;
  const height =
    source.videoHeight || source.naturalHeight || source.height || 0;
  if (width < 16 || height < 16) return null;

  const detector = await getBarcodeDetector();
  if (!detector) return null;

  detectionInFlight = true;
  try {
    const detections = await detector.detect(source);
    if (!Array.isArray(detections) || detections.length === 0) {
      return null;
    }

    for (const item of detections) {
      const rawValue = typeof item?.rawValue === 'string' ? item.rawValue.trim() : '';
      const normalized = normalizeBarcodeValue(rawValue);
      if (normalized.length >= 2) {
        return {
          rawValue,
          normalized,
          format: item?.format || 'unknown',
          boundingBox: item?.boundingBox || null,
        };
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    detectionInFlight = false;
  }
}

export function resetBarcodeDetectorCacheForTests() {
  detectorPromise = null;
  detectorUnavailable = false;
  detectionInFlight = false;
}
