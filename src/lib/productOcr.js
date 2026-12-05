import {
  normalizeOcrTokens,
  OCR_INTERMEDIATE_MIN,
  OCR_INTERMEDIATE_MAX,
  OCR_CONFIDENCE_BONUS,
  getProductOcrKeywords,
  computeOcrMatchBonus,
} from './visionCache';

export {
  normalizeOcrTokens,
  OCR_INTERMEDIATE_MIN,
  OCR_INTERMEDIATE_MAX,
  OCR_CONFIDENCE_BONUS,
  getProductOcrKeywords,
  computeOcrMatchBonus,
};

const OCR_MAX_SIDE = 384;
const OCR_CENTER_ROI_RATIO = 0.68;

let ocrWorkerInstance = null;
let ocrWorkerPromise = null;
let ocrQueue = Promise.resolve();
let ocrPrepCanvas = null;
let ocrJobCanvas = null;

function getOriginBase() {
  if (typeof window !== 'undefined' && window.location?.origin) {
    return window.location.origin;
  }
  return '';
}

function ensureCanvas(ref, width, height) {
  const c = ref || document.createElement('canvas');
  if (c.width !== width) c.width = width;
  if (c.height !== height) c.height = height;
  return c;
}

/**
 * Detecta soporte WASM SIMD (evita depender de relaxed-simd o cores no empaquetados).
 */
function supportsWasmSimd() {
  try {
    if (typeof WebAssembly?.validate !== 'function') return false;
    return WebAssembly.validate(
      new Uint8Array([
        0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10,
        1, 8, 0, 65, 0, 253, 15, 253, 98, 11,
      ])
    );
  } catch {
    return false;
  }
}

/**
 * Inicializa Tesseract Worker (`spa+eng`) bajo demanda mediante import() dinámico.
 */
export async function getOcrWorker() {
  if (ocrWorkerInstance) return ocrWorkerInstance;
  if (ocrWorkerPromise) return ocrWorkerPromise;

  const origin = getOriginBase();
  const coreFile = supportsWasmSimd()
    ? 'tesseract-core-simd-lstm.wasm.js'
    : 'tesseract-core-lstm.wasm.js';

  ocrWorkerPromise = (async () => {
    try {
      const { createWorker, OEM, PSM } = await import('tesseract.js');
      const worker = await createWorker(['spa', 'eng'], OEM.LSTM_ONLY, {
        workerPath: `${origin}/ocr/worker.min.js`,
        corePath: `${origin}/ocr/core/${coreFile}`,
        langPath: `${origin}/ocr/lang`,
        workerBlobURL: false,
        gzip: true,
        cacheMethod: 'write',
      });
      await worker.setParameters({
        tessedit_pageseg_mode: PSM.SPARSE_TEXT,
      });
      ocrWorkerInstance = worker;
      if (typeof window !== 'undefined') {
        window.__vizoDisposeOcrWorker = disposeOcrWorker;
      }
      return worker;
    } catch (err) {
      if (import.meta.env.DEV) {
        console.warn('[VIZO][OCR] Error inicializando Tesseract:', err);
      }
      ocrWorkerPromise = null;
      return null;
    }
  })();

  return ocrWorkerPromise;
}

/**
 * Captura la fuente en una copia aislada de ImageData para que trabajos en cola no corrompan el buffer compartido.
 */
function prepareOcrImageData(sourceEl) {
  if (!sourceEl) return null;
  const sw =
    sourceEl.videoWidth || sourceEl.naturalWidth || sourceEl.width || 0;
  const sh =
    sourceEl.videoHeight || sourceEl.naturalHeight || sourceEl.height || 0;
  if (sw < 16 || sh < 16) return null;

  const roiSide = Math.max(16, Math.round(Math.min(sw, sh) * OCR_CENTER_ROI_RATIO));
  const sx = Math.max(0, Math.round((sw - roiSide) * 0.5));
  const sy = Math.max(0, Math.round((sh - roiSide) * 0.5));

  const targetSide = Math.max(64, Math.min(OCR_MAX_SIDE, roiSide));
  const dw = targetSide;
  const dh = targetSide;

  ocrPrepCanvas = ensureCanvas(ocrPrepCanvas, dw, dh);
  const ctx = ocrPrepCanvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;

  try {
    ctx.drawImage(sourceEl, sx, sy, roiSide, roiSide, 0, 0, dw, dh);
    const imgData = ctx.getImageData(0, 0, dw, dh);
    const copy = new Uint8ClampedArray(imgData.data);

    for (let i = 0; i < copy.length; i += 4) {
      const lum = (copy[i] * 77 + copy[i + 1] * 150 + copy[i + 2] * 29) >> 8;
      const contrasted = Math.max(0, Math.min(255, (lum - 128) * 1.25 + 128));
      copy[i] = contrasted;
      copy[i + 1] = contrasted;
      copy[i + 2] = contrasted;
    }

    return {
      width: dw,
      height: dh,
      imageData: new ImageData(copy, dw, dh),
    };
  } catch {
    return null;
  }
}

/**
 * Ejecuta OCR de forma serializada con snapshot propio por tarea y timeout seguro.
 */
export async function extractOcrKeywordsFromSource(
  sourceEl,
  { timeoutMs = 4500 } = {}
) {
  const snapshot = prepareOcrImageData(sourceEl);
  if (!snapshot) return [];

  const runJob = async () => {
    const worker = await getOcrWorker();
    if (!worker) return [];

    let timerId = null;
    try {
      ocrJobCanvas = ensureCanvas(ocrJobCanvas, snapshot.width, snapshot.height);
      const jobCtx = ocrJobCanvas.getContext('2d', { willReadFrequently: true });
      if (!jobCtx) return [];
      jobCtx.putImageData(snapshot.imageData, 0, 0);

      const recognizePromise = worker.recognize(ocrJobCanvas);
      const timeoutPromise = new Promise((resolve) => {
        timerId = setTimeout(() => resolve(null), timeoutMs);
      });

      const result = await Promise.race([recognizePromise, timeoutPromise]);
      if (!result?.data?.text) return [];
      return normalizeOcrTokens(result.data.text);
    } catch {
      return [];
    } finally {
      if (timerId) clearTimeout(timerId);
    }
  };

  const job = ocrQueue.then(runJob, runJob);
  ocrQueue = job.catch(() => {});
  return job;
}

/**
 * Libera el worker WASM de Tesseract para ahorrar memoria en Android al salir de cámara.
 */
export async function disposeOcrWorker() {
  const current = ocrWorkerInstance;
  ocrWorkerInstance = null;
  ocrWorkerPromise = null;
  ocrPrepCanvas = null;
  ocrJobCanvas = null;
  if (typeof window !== 'undefined' && window.__vizoDisposeOcrWorker) {
    window.__vizoDisposeOcrWorker = null;
  }
  if (current) {
    try {
      await current.terminate();
    } catch {
      // Ignorar si ya fue terminado
    }
  }
}
