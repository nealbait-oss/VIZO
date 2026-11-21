import {
  MAX_REFERENCE_ANGLES,
  MAX_LIGHT_VARIANTS_PER_ANGLE,
  MAX_BASE_EMBEDDINGS,
  MAX_ADAPTIVE_SAMPLES,
  MAX_TOTAL_EMBEDDINGS,
  ADAPTIVE_MIN_SIM,
  ADAPTIVE_MAX_SIM,
  IDENTIFY_THRESHOLD,
  CAPTURE_MAX_SAME_ANGLE_SIM,
  REQUIRED_STABLE_MS,
  PHOTO_ANGLES,
  OCR_INTERMEDIATE_MIN,
  OCR_INTERMEDIATE_MAX,
  computeOcrMatchBonus,
  l2Normalize,
  cosineSimilarity,
  collectEmbeddingsFromSamples,
  getProductReferenceEmbeddings,
  getProductStructuralVectors,
  partitionProductEmbeddings,
  reinforceProductFromScan,
  readEmbeddingsCacheMap,
  getCachedProductEmbeddings,
  saveCachedProductEmbeddings,
  saveCachedProductEmbeddingsBatch,
  removeCachedProductEmbeddings,
  pruneSpaceCachedProductEmbeddings,
  clearAllCachedProductEmbeddings,
} from './visionCache';
import {
  VISION_INPUT_SIZE,
  LOW_LIGHT_LUMA_THRESHOLD,
  LOW_LIGHT_THRESHOLD_DELTA,
  computeAverageLuminance,
  preprocessFrameForVision,
  applySyntheticExposureVariant,
} from '../utils/visionPreprocess';

export {
  MAX_REFERENCE_ANGLES,
  MAX_LIGHT_VARIANTS_PER_ANGLE,
  MAX_BASE_EMBEDDINGS,
  MAX_ADAPTIVE_SAMPLES,
  MAX_TOTAL_EMBEDDINGS,
  ADAPTIVE_MIN_SIM,
  ADAPTIVE_MAX_SIM,
  IDENTIFY_THRESHOLD,
  CAPTURE_MAX_SAME_ANGLE_SIM,
  REQUIRED_STABLE_MS,
  PHOTO_ANGLES,
  LOW_LIGHT_LUMA_THRESHOLD,
  LOW_LIGHT_THRESHOLD_DELTA,
  l2Normalize,
  cosineSimilarity,
  collectEmbeddingsFromSamples,
  getProductReferenceEmbeddings,
  getProductStructuralVectors,
  partitionProductEmbeddings,
  reinforceProductFromScan,
  readEmbeddingsCacheMap,
  getCachedProductEmbeddings,
  saveCachedProductEmbeddings,
  saveCachedProductEmbeddingsBatch,
  removeCachedProductEmbeddings,
  pruneSpaceCachedProductEmbeddings,
  clearAllCachedProductEmbeddings,
};

export const CROP_SIZE = VISION_INPUT_SIZE; // 224x224
export const THUMB_QUALITY = 0.72;
export const NEUTRAL_BG_RGB = [128, 128, 128];
export const NEUTRAL_BG_HEX = '#808080';

export const SOBEL_ROI_SIZE = 64;
export const MIN_SOBEL_EDGE_SCORE = 11.5;
export const MAX_STABLE_MOTION_DIFF = 6.8;
export const ABORT_COUNTDOWN_MOTION_DIFF = 10.5;

const STRUCTURAL_BLEND_WEIGHT = 0.16;
const VISUAL_BLEND_WEIGHT = 1 - STRUCTURAL_BLEND_WEIGHT;

let visionPkgPromise = null;
function loadVisionPkg() {
  if (!visionPkgPromise) {
    visionPkgPromise = import('@mediapipe/tasks-vision');
  }
  return visionPkgPromise;
}

function getOriginBase() {
  if (typeof window !== 'undefined' && window.location?.origin) {
    return window.location.origin;
  }
  return '';
}

function getWasmBaseUrls() {
  const origin = getOriginBase();
  const urls = [];
  if (origin) {
    urls.push(`${origin}/vision/wasm`);
  }
  urls.push(
    '/vision/wasm',
    'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.21/wasm',
    'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision/wasm'
  );
  return urls;
}

function getModelCandidatePaths(localPath, remoteUrl) {
  const origin = getOriginBase();
  const paths = [];
  if (origin) {
    paths.push(`${origin}${localPath}`);
  }
  paths.push(localPath, remoteUrl);
  return paths;
}

const OBJECT_DETECTOR_REMOTE =
  'https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite0/float16/1/efficientdet_lite0.tflite';
const IMAGE_EMBEDDER_REMOTE =
  'https://storage.googleapis.com/mediapipe-models/image_embedder/mobilenet_v3_small/float32/1/mobilenet_v3_small.tflite';
const SEGMENTER_REMOTE =
  'https://storage.googleapis.com/mediapipe-models/interactive_segmenter/magic_touch/float32/1/magic_touch.tflite';

let visionFilesetPromise = null;
let detectorInstance = null;
let detectorPromise = null;
let embedderInstance = null;
let embedderPromise = null;
let segmenterInstance = null;
let segmenterPromise = null;

// Canvases ocultos preasignados y contextos cacheados (Zero-GC, alpha: false)
let workCanvas = null;
let workCtx = null;
let cropCanvas = null;
let cropCtx = null;
let variantCanvas = null;
let variantCtx = null;
let variantImgDataBuf = null;
let rawSnapshotBuf = null;
let focusCanvas = null;
let focusCtx = null;
let motionCanvas = null;
let motionCtx = null;
let maskMotionCanvas = null;
let maskMotionCtx = null;

// Arreglos tipados preasignados fuera del ciclo de inferencia (Zero-GC)
const SOBEL_PIXELS = SOBEL_ROI_SIZE * SOBEL_ROI_SIZE;
const focusGrayBuf = new Uint8Array(SOBEL_PIXELS);
const motionGrayBufA = new Uint8Array(SOBEL_PIXELS);
const motionGrayBufB = new Uint8Array(SOBEL_PIXELS);
let useMotionBufA = true;
const maskThumbBufA = new Uint8Array(256);
const maskThumbBufB = new Uint8Array(256);
let useMaskThumbA = true;

// Caché ligera de la última máscara válida de InteractiveSegmenter para evitar inferencia redundante
let lastSegMaskState = null;
let liveSegSeq = 0;

function getWorkCanvasAndCtx(width, height) {
  if (!workCanvas) {
    workCanvas = document.createElement('canvas');
    workCanvas.width = width;
    workCanvas.height = height;
    workCtx = workCanvas.getContext('2d', {
      willReadFrequently: true,
      alpha: false,
    });
  } else if (workCanvas.width !== width || workCanvas.height !== height) {
    workCanvas.width = width;
    workCanvas.height = height;
  }
  return { canvas: workCanvas, ctx: workCtx };
}

function getCropCanvasAndCtx() {
  if (!cropCanvas) {
    cropCanvas = document.createElement('canvas');
    cropCanvas.width = CROP_SIZE;
    cropCanvas.height = CROP_SIZE;
    cropCtx = cropCanvas.getContext('2d', {
      willReadFrequently: true,
      alpha: false,
    });
  }
  return { canvas: cropCanvas, ctx: cropCtx };
}

function getVariantCanvasAndCtx() {
  if (!variantCanvas) {
    variantCanvas = document.createElement('canvas');
    variantCanvas.width = CROP_SIZE;
    variantCanvas.height = CROP_SIZE;
    variantCtx = variantCanvas.getContext('2d', {
      willReadFrequently: true,
      alpha: false,
    });
    if (variantCtx) {
      variantImgDataBuf = variantCtx.createImageData(CROP_SIZE, CROP_SIZE);
      rawSnapshotBuf = variantCtx.createImageData(CROP_SIZE, CROP_SIZE);
    }
  }
  return {
    canvas: variantCanvas,
    ctx: variantCtx,
    variantImgData: variantImgDataBuf,
    rawSnapshotImgData: rawSnapshotBuf,
  };
}

function getFocusCanvasAndCtx() {
  if (!focusCanvas) {
    focusCanvas = document.createElement('canvas');
    focusCanvas.width = SOBEL_ROI_SIZE;
    focusCanvas.height = SOBEL_ROI_SIZE;
    focusCtx = focusCanvas.getContext('2d', {
      willReadFrequently: true,
      alpha: false,
    });
  }
  return { canvas: focusCanvas, ctx: focusCtx };
}

function getMotionCanvasAndCtx() {
  if (!motionCanvas) {
    motionCanvas = document.createElement('canvas');
    motionCanvas.width = SOBEL_ROI_SIZE;
    motionCanvas.height = SOBEL_ROI_SIZE;
    motionCtx = motionCanvas.getContext('2d', {
      willReadFrequently: true,
      alpha: false,
    });
  }
  return { canvas: motionCanvas, ctx: motionCtx };
}

function getMaskMotionCanvasAndCtx() {
  if (!maskMotionCanvas) {
    maskMotionCanvas = document.createElement('canvas');
    maskMotionCanvas.width = 16;
    maskMotionCanvas.height = 16;
    maskMotionCtx = maskMotionCanvas.getContext('2d', {
      willReadFrequently: true,
      alpha: false,
    });
  }
  return { canvas: maskMotionCanvas, ctx: maskMotionCtx };
}

/**
 * Resuelve el runtime WASM de MediaPipe Vision Tasks (primero local offline en `/vision/wasm`).
 */
async function getVisionFileset() {
  if (visionFilesetPromise) return visionFilesetPromise;

  visionFilesetPromise = (async () => {
    const { FilesetResolver } = await loadVisionPkg();
    for (const url of getWasmBaseUrls()) {
      try {
        const checkUrl = `${url.replace(/\/$/, '')}/vision_wasm_internal.js`;
        if (
          url.startsWith('/') ||
          (getOriginBase() && url.startsWith(getOriginBase()))
        ) {
          const probe = await fetch(checkUrl, { method: 'HEAD' }).catch(
            () => null
          );
          const ct = String(
            probe?.headers?.get('content-type') || ''
          ).toLowerCase();
          if (!probe || !probe.ok || ct.includes('text/html')) continue;
        }
        const fileset = await FilesetResolver.forVisionTasks(url);
        if (fileset) return fileset;
      } catch {
        // Probar siguiente ruta
      }
    }
    visionFilesetPromise = null;
    return null;
  })();

  return visionFilesetPromise;
}

/**
 * Crea una instancia MediaPipe priorizando delegado GPU (WebGL) con respaldo automático CPU (WASM).
 */
async function createTaskWithOfflineFallback(
  factory,
  vision,
  modelPaths,
  options
) {
  let lastError = null;
  for (const modelAssetPath of modelPaths) {
    for (const delegate of ['GPU', 'CPU']) {
      try {
        const instance = await factory(vision, {
          ...options,
          baseOptions: {
            ...options.baseOptions,
            modelAssetPath,
            delegate,
          },
        });
        if (instance) return instance;
      } catch (err) {
        lastError = err;
      }
    }
  }
  throw lastError || new Error('No se pudo cargar el modelo MediaPipe');
}

/**
 * Inicializa ObjectDetector (`efficientdet_lite0.tflite`) como singleton con reintento seguro.
 */
export async function getObjectDetector() {
  if (detectorInstance) return detectorInstance;
  if (detectorPromise) return detectorPromise;

  detectorPromise = (async () => {
    try {
      const [{ ObjectDetector }, vision] = await Promise.all([
        loadVisionPkg(),
        getVisionFileset(),
      ]);
      if (!vision) {
        detectorPromise = null;
        return null;
      }

      detectorInstance = await createTaskWithOfflineFallback(
        ObjectDetector.createFromOptions.bind(ObjectDetector),
        vision,
        getModelCandidatePaths(
          '/vision/models/efficientdet_lite0.tflite',
          OBJECT_DETECTOR_REMOTE
        ),
        {
          baseOptions: {},
          runningMode: 'IMAGE',
          scoreThreshold: 0.32,
          maxResults: 6,
        }
      );
      return detectorInstance;
    } catch (err) {
      if (import.meta.env.DEV) {
        console.warn('[VIZO][Vision] No se pudo inicializar ObjectDetector:', err);
      }
      visionFilesetPromise = null;
      detectorPromise = null;
      return null;
    }
  })();

  return detectorPromise;
}

/**
 * Inicializa ImageEmbedder (`mobilenet_v3_small.tflite`) como singleton con reintento seguro.
 */
export async function getImageEmbedder() {
  if (embedderInstance) return embedderInstance;
  if (embedderPromise) return embedderPromise;

  embedderPromise = (async () => {
    try {
      const [{ ImageEmbedder }, vision] = await Promise.all([
        loadVisionPkg(),
        getVisionFileset(),
      ]);
      if (!vision) {
        embedderPromise = null;
        return null;
      }

      embedderInstance = await createTaskWithOfflineFallback(
        ImageEmbedder.createFromOptions.bind(ImageEmbedder),
        vision,
        getModelCandidatePaths(
          '/vision/models/mobilenet_v3_small.tflite',
          IMAGE_EMBEDDER_REMOTE
        ),
        {
          baseOptions: {},
          runningMode: 'IMAGE',
          l2Normalize: true,
          quantize: false,
        }
      );
      return embedderInstance;
    } catch (err) {
      if (import.meta.env.DEV) {
        console.warn('[VIZO][Vision] No se pudo inicializar ImageEmbedder:', err);
      }
      visionFilesetPromise = null;
      embedderPromise = null;
      return null;
    }
  })();

  return embedderPromise;
}

/**
 * Inicializa InteractiveSegmenterLegacy (`magic_touch.tflite`) para extraer la silueta exacta sin fondo.
 */
export async function getSegmenter() {
  if (segmenterInstance) return segmenterInstance;
  if (segmenterPromise) return segmenterPromise;

  segmenterPromise = (async () => {
    try {
      const [{ InteractiveSegmenterLegacy }, vision] = await Promise.all([
        loadVisionPkg(),
        getVisionFileset(),
      ]);
      if (!vision) {
        segmenterPromise = null;
        return null;
      }

      segmenterInstance = await createTaskWithOfflineFallback(
        InteractiveSegmenterLegacy.createFromOptions.bind(
          InteractiveSegmenterLegacy
        ),
        vision,
        getModelCandidatePaths(
          '/vision/models/magic_touch.tflite',
          SEGMENTER_REMOTE
        ),
        {
          baseOptions: {},
          outputCategoryMask: false,
          outputConfidenceMasks: true,
        }
      );
      return segmenterInstance;
    } catch (err) {
      if (import.meta.env.DEV) {
        console.warn(
          '[VIZO][Vision] InteractiveSegmenterLegacy no disponible, usando recorte limpio:',
          err
        );
      }
      visionFilesetPromise = null;
      segmenterPromise = null;
      return null;
    }
  })();

  return segmenterPromise;
}

/**
 * Precalienta ObjectDetector, ImageEmbedder y el segmentador de silueta en paralelo.
 */
export async function initProductVision() {
  const [detector, embedder, segmenter] = await Promise.all([
    getObjectDetector(),
    getImageEmbedder(),
    getSegmenter(),
  ]);
  return {
    ready: Boolean(embedder),
    hasDetector: Boolean(detector),
    hasEmbedder: Boolean(embedder),
    hasSegmenter: Boolean(segmenter),
  };
}

/**
 * Libera instancias WebGL/WASM de MediaPipe y worker OCR al salir de pestañas con cámara.
 */
export function disposeProductVision() {
  try {
    detectorInstance?.close?.();
  } catch {
    // Ignorar error de cierre
  }
  try {
    embedderInstance?.close?.();
  } catch {
    // Ignorar error de cierre
  }
  try {
    segmenterInstance?.close?.();
  } catch {
    // Ignorar error de cierre
  }

  detectorInstance = null;
  detectorPromise = null;
  embedderInstance = null;
  embedderPromise = null;
  segmenterInstance = null;
  segmenterPromise = null;
  visionFilesetPromise = null;
  lastSegMaskState = null;
  liveSegSeq = 0;

  if (
    typeof window !== 'undefined' &&
    typeof window.__vizoDisposeOcrWorker === 'function'
  ) {
    window.__vizoDisposeOcrWorker();
  }
}

/**
 * Dibuja un <video> o <img> en un canvas de trabajo reutilizable (máx 384px)
 * y mide la luminancia ambiental real Y_avg del frame.
 */
function drawSourceToFrameCanvas(sourceEl) {
  if (!sourceEl) return null;
  const sw =
    sourceEl.videoWidth || sourceEl.naturalWidth || sourceEl.width || 0;
  const sh =
    sourceEl.videoHeight || sourceEl.naturalHeight || sourceEl.height || 0;
  if (sw <= 0 || sh <= 0) return null;

  const maxSide = 384;
  const scale = Math.min(1, maxSide / Math.max(sw, sh));
  const dw = Math.max(32, Math.round(sw * scale));
  const dh = Math.max(32, Math.round(sh * scale));

  const { canvas, ctx } = getWorkCanvasAndCtx(dw, dh);
  if (!ctx) return null;

  try {
    ctx.drawImage(sourceEl, 0, 0, dw, dh);
    const frameImgData = ctx.getImageData(0, 0, dw, dh);
    const avgLuminance = computeAverageLuminance(frameImgData, { stride: 4 });
    return { canvas, width: dw, height: dh, avgLuminance };
  } catch {
    return null;
  }
}

/**
 * Selecciona la detección más relevante de un objeto/producto (ignorando 'person').
 */
function pickPrimaryObjectDetection(detections = [], frameWidth, frameHeight) {
  if (!Array.isArray(detections) || detections.length === 0) return null;

  const frameCx = frameWidth / 2;
  const frameCy = frameHeight / 2;
  const maxDist = Math.hypot(frameCx, frameCy) || 1;

  const candidates = detections
    .filter((d) => {
      const box = d?.boundingBox;
      if (!box || box.width < 16 || box.height < 16) return false;
      const cat = (d.categories?.[0]?.categoryName || '').toLowerCase();
      return cat !== 'person';
    })
    .map((d) => {
      const box = d.boundingBox;
      const score = Number(d.categories?.[0]?.score || 0);
      const cx = box.originX + box.width / 2;
      const cy = box.originY + box.height / 2;
      const centerBonus = 1 - Math.hypot(cx - frameCx, cy - frameCy) / maxDist;
      const areaRatio = (box.width * box.height) / (frameWidth * frameHeight);
      const sizePenalty = areaRatio > 0.92 ? 0.75 : 1;
      const rank = (score * 0.65 + centerBonus * 0.35) * sizePenalty;
      return { detection: d, rank };
    })
    .sort((a, b) => b.rank - a.rank);

  return candidates[0]?.detection || null;
}

/**
 * Dibuja una región directamente en el único canvas fijo 224x224 con letterbox #808080 (Zero-GC).
 */
function letterboxRegionToCropCanvas(sourceCanvas, x, y, w, h) {
  const { canvas: out, ctx } = getCropCanvasAndCtx();
  ctx.fillStyle = NEUTRAL_BG_HEX;
  ctx.fillRect(0, 0, CROP_SIZE, CROP_SIZE);

  const scale = Math.min(CROP_SIZE / w, CROP_SIZE / h);
  const targetW = Math.max(1, Math.round(w * scale));
  const targetH = Math.max(1, Math.round(h * scale));
  const dx = Math.floor((CROP_SIZE - targetW) / 2);
  const dy = Math.floor((CROP_SIZE - targetH) / 2);

  ctx.drawImage(sourceCanvas, x, y, w, h, dx, dy, targetW, targetH);

  return {
    cropCanvas: out,
    cropCtx: ctx,
    contentRect: { dx, dy, dw: targetW, dh: targetH },
  };
}

function cropBoundingBoxToCanvas(frameCanvas, box, frameW, frameH) {
  const padX = box.width * 0.06;
  const padY = box.height * 0.06;

  const x = Math.max(0, Math.floor(box.originX - padX));
  const y = Math.max(0, Math.floor(box.originY - padY));
  const right = Math.min(frameW, Math.ceil(box.originX + box.width + padX));
  const bottom = Math.min(frameH, Math.ceil(box.originY + box.height + padY));
  const w = Math.max(16, right - x);
  const h = Math.max(16, bottom - y);

  const res = letterboxRegionToCropCanvas(frameCanvas, x, y, w, h);

  return {
    ...res,
    normalizedBox: {
      x: x / frameW,
      y: y / frameH,
      width: w / frameW,
      height: h / frameH,
    },
  };
}

function cropCenterFallbackToCanvas(frameCanvas, frameW, frameH, ratio = 0.6) {
  const minSide = Math.min(frameW, frameH);
  const side = Math.max(24, Math.floor(minSide * ratio));
  const x = Math.floor((frameW - side) / 2);
  const y = Math.floor((frameH - side) / 2);

  const res = letterboxRegionToCropCanvas(frameCanvas, x, y, side, side);

  return {
    ...res,
    normalizedBox: {
      x: x / frameW,
      y: y / frameH,
      width: side / frameW,
      height: side / frameH,
    },
  };
}

function isBoxSimilar(boxA, boxB, frameW, frameH) {
  if (!boxA || !boxB) return false;
  const cxA = (boxA.originX + boxA.width / 2) / frameW;
  const cyA = (boxA.originY + boxA.height / 2) / frameH;
  const cxB = (boxB.originX + boxB.width / 2) / frameW;
  const cyB = (boxB.originY + boxB.height / 2) / frameH;
  const wA = boxA.width / frameW;
  const hA = boxA.height / frameH;
  const wB = boxB.width / frameW;
  const hB = boxB.height / frameH;

  return (
    Math.abs(cxA - cxB) <= 0.045 &&
    Math.abs(cyA - cyB) <= 0.045 &&
    Math.abs(wA - wB) <= 0.1 &&
    Math.abs(hA - hB) <= 0.1
  );
}

function computeFastMaskThumb(frameCanvas, frameW, frameH) {
  const { ctx } = getMaskMotionCanvasAndCtx();
  if (!ctx) return null;
  ctx.drawImage(frameCanvas, 0, 0, frameW, frameH, 0, 0, 16, 16);
  const { data } = ctx.getImageData(0, 0, 16, 16);
  const out = useMaskThumbA ? maskThumbBufA : maskThumbBufB;
  useMaskThumbA = !useMaskThumbA;
  for (let i = 0; i < 256; i++) {
    const p = i * 4;
    out[i] = (data[p] * 77 + data[p + 1] * 150 + data[p + 2] * 29) >> 8;
  }
  return out;
}

function computeThumbDiff(thumbA, thumbB) {
  if (!thumbA || !thumbB || thumbA.length !== thumbB.length) return 999;
  let sum = 0;
  for (let i = 0; i < thumbA.length; i++) {
    sum += Math.abs(thumbA[i] - thumbB[i]);
  }
  return sum / thumbA.length;
}

/**
 * Aplica la máscara de confianza directamente sobre el único canvas fijo 224x224 (Zero-GC, sin redimensionar canvases).
 */
function applyForegroundMaskToFrame(
  fgData,
  maskW,
  maskH,
  frameCanvas,
  frameW,
  frameH,
  detectionBox = null
) {
  const winX0 = detectionBox
    ? Math.max(
        0,
        Math.floor(
          ((detectionBox.originX - detectionBox.width * 0.14) / frameW) * maskW
        )
      )
    : Math.floor(maskW * 0.04);
  const winY0 = detectionBox
    ? Math.max(
        0,
        Math.floor(
          ((detectionBox.originY - detectionBox.height * 0.14) / frameH) * maskH
        )
      )
    : Math.floor(maskH * 0.04);
  const winX1 = detectionBox
    ? Math.min(
        maskW - 1,
        Math.ceil(
          ((detectionBox.originX + detectionBox.width * 1.14) / frameW) * maskW
        )
      )
    : Math.ceil(maskW * 0.96);
  const winY1 = detectionBox
    ? Math.min(
        maskH - 1,
        Math.ceil(
          ((detectionBox.originY + detectionBox.height * 1.14) / frameH) * maskH
        )
      )
    : Math.ceil(maskH * 0.96);

  let minMx = maskW;
  let minMy = maskH;
  let maxMx = -1;
  let maxMy = -1;
  let fgCount = 0;
  const totalWindow = Math.max(1, (winX1 - winX0 + 1) * (winY1 - winY0 + 1));

  for (let my = winY0; my <= winY1; my++) {
    const row = my * maskW;
    for (let mx = winX0; mx <= winX1; mx++) {
      if (fgData[row + mx] >= 0.42) {
        fgCount++;
        if (mx < minMx) minMx = mx;
        if (mx > maxMx) maxMx = mx;
        if (my < minMy) minMy = my;
        if (my > maxMy) maxMy = my;
      }
    }
  }

  const fgRatio = fgCount / totalWindow;
  if (
    fgRatio < 0.015 ||
    fgRatio > 0.96 ||
    maxMx - minMx < 6 ||
    maxMy - minMy < 6
  ) {
    return null;
  }

  const scaleToFrameX = frameW / maskW;
  const scaleToFrameY = frameH / maskH;

  const fx0 = Math.max(0, Math.floor(minMx * scaleToFrameX) - 2);
  const fy0 = Math.max(0, Math.floor(minMy * scaleToFrameY) - 2);
  const fx1 = Math.min(frameW, Math.ceil((maxMx + 1) * scaleToFrameX) + 2);
  const fy1 = Math.min(frameH, Math.ceil((maxMy + 1) * scaleToFrameY) + 2);
  const bw = Math.max(16, fx1 - fx0);
  const bh = Math.max(16, fy1 - fy0);

  const { canvas: out, ctx: outCtx } = getCropCanvasAndCtx();
  outCtx.fillStyle = NEUTRAL_BG_HEX;
  outCtx.fillRect(0, 0, CROP_SIZE, CROP_SIZE);

  const scale = Math.min(CROP_SIZE / bw, CROP_SIZE / bh);
  const dw = Math.max(1, Math.round(bw * scale));
  const dh = Math.max(1, Math.round(bh * scale));
  const dx = Math.floor((CROP_SIZE - dw) / 2);
  const dy = Math.floor((CROP_SIZE - dh) / 2);

  outCtx.drawImage(frameCanvas, fx0, fy0, bw, bh, dx, dy, dw, dh);

  const imgData = outCtx.getImageData(0, 0, CROP_SIZE, CROP_SIZE);
  const rgba = imgData.data;
  const [bgR, bgG, bgB] = NEUTRAL_BG_RGB;

  for (let cy = dy; cy < dy + dh; cy++) {
    const normY = (fy0 + ((cy - dy) / dh) * bh) / frameH;
    const my = Math.max(0, Math.min(maskH - 1, Math.floor(normY * maskH)));
    const maskRow = my * maskW;
    const rowOffset = cy * CROP_SIZE * 4;

    for (let cx = dx; cx < dx + dw; cx++) {
      const normX = (fx0 + ((cx - dx) / dw) * bw) / frameW;
      const mx = Math.max(0, Math.min(maskW - 1, Math.floor(normX * maskW)));
      const conf = fgData[maskRow + mx];
      const p = rowOffset + cx * 4;

      if (conf < 0.28) {
        rgba[p] = bgR;
        rgba[p + 1] = bgG;
        rgba[p + 2] = bgB;
      } else if (conf < 0.48) {
        const alpha = (conf - 0.28) / 0.2;
        rgba[p] = Math.round(rgba[p] * alpha + bgR * (1 - alpha));
        rgba[p + 1] = Math.round(rgba[p + 1] * alpha + bgG * (1 - alpha));
        rgba[p + 2] = Math.round(rgba[p + 2] * alpha + bgB * (1 - alpha));
      }
      rgba[p + 3] = 255;
    }
  }

  outCtx.putImageData(imgData, 0, 0);

  return {
    cropCanvas: out,
    cropCtx: outCtx,
    contentRect: { dx, dy, dw, dh },
    normalizedBox: {
      x: fx0 / frameW,
      y: fy0 / frameH,
      width: bw / frameW,
      height: bh / frameH,
    },
    segmented: true,
  };
}

/**
 * Segmenta la silueta exacta del objeto con InteractiveSegmenterLegacy (`magic_touch.tflite`),
 * reutilizando la máscara cuando el encuadre es estable para ahorrar GPU/CPU.
 */
function segmentSilhouetteToCanvas(
  segmenter,
  frameCanvas,
  frameW,
  frameH,
  detectionBox = null,
  { reuseMask = false } = {}
) {
  if (!segmenter) return null;

  const now = Date.now();
  const frameThumb = reuseMask
    ? computeFastMaskThumb(frameCanvas, frameW, frameH)
    : null;
  if (reuseMask) {
    liveSegSeq = (liveSegSeq + 1) % 100000;
  }

  if (
    reuseMask &&
    lastSegMaskState &&
    lastSegMaskState.frameWidth === frameW &&
    lastSegMaskState.frameHeight === frameH
  ) {
    const ageMs = now - lastSegMaskState.timestamp;
    const bothHaveBoxes = Boolean(detectionBox && lastSegMaskState.box);
    const neitherHasBox = !detectionBox && !lastSegMaskState.box;
    const thumbDiff = computeThumbDiff(frameThumb, lastSegMaskState.lumaThumb);

    const stableWithBox =
      bothHaveBoxes &&
      isBoxSimilar(detectionBox, lastSegMaskState.box, frameW, frameH) &&
      thumbDiff <= 10.5 &&
      ageMs < 1100;

    const stableCenterOnly =
      neitherHasBox &&
      thumbDiff <= 6.8 &&
      ageMs < 700 &&
      liveSegSeq % 2 === 0;

    if (stableWithBox || stableCenterOnly) {
      const reused = applyForegroundMaskToFrame(
        lastSegMaskState.fgData,
        lastSegMaskState.maskW,
        lastSegMaskState.maskH,
        frameCanvas,
        frameW,
        frameH,
        detectionBox || lastSegMaskState.box
      );
      if (reused) return reused;
    }
  }

  const anchorX = detectionBox
    ? (detectionBox.originX + detectionBox.width / 2) / frameW
    : 0.5;
  const anchorY = detectionBox
    ? (detectionBox.originY + detectionBox.height / 2) / frameH
    : 0.5;

  const keypoint = {
    x: Math.max(0.05, Math.min(0.95, anchorX)),
    y: Math.max(0.05, Math.min(0.95, anchorY)),
  };

  let segResult = null;
  try {
    segResult = segmenter.segment(frameCanvas, { keypoint });
    const masks = segResult?.confidenceMasks;
    if (!Array.isArray(masks) || masks.length === 0) {
      return null;
    }

    const maskW = masks[0].width;
    const maskH = masks[0].height;
    if (!maskW || !maskH) return null;

    const kpMx = Math.max(
      0,
      Math.min(maskW - 1, Math.round(keypoint.x * (maskW - 1)))
    );
    const kpMy = Math.max(
      0,
      Math.min(maskH - 1, Math.round(keypoint.y * (maskH - 1)))
    );
    const kpIdx = kpMy * maskW + kpMx;

    let rawFgData = null;
    if (masks.length === 1) {
      rawFgData = masks[0].getAsFloat32Array();
    } else {
      const m0 = masks[0].getAsFloat32Array();
      const m1 = masks[1].getAsFloat32Array();
      rawFgData = m1[kpIdx] >= m0[kpIdx] ? m1 : m0;
    }

    const applied = applyForegroundMaskToFrame(
      rawFgData,
      maskW,
      maskH,
      frameCanvas,
      frameW,
      frameH,
      detectionBox
    );

    if (applied && reuseMask) {
      const reuseArr =
        lastSegMaskState && lastSegMaskState.fgData.length === rawFgData.length
          ? lastSegMaskState.fgData
          : new Float32Array(rawFgData.length);
      reuseArr.set(rawFgData);
      const savedThumb =
        lastSegMaskState?.lumaThumb || new Uint8Array(256);
      if (frameThumb) savedThumb.set(frameThumb);

      lastSegMaskState = {
        fgData: reuseArr,
        maskW,
        maskH,
        box: detectionBox ? { ...detectionBox } : null,
        lumaThumb: savedThumb,
        frameWidth: frameW,
        frameHeight: frameH,
        timestamp: now,
      };
    }

    return applied;
  } catch {
    return null;
  } finally {
    try {
      segResult?.close?.();
    } catch {
      // Ignorar
    }
  }
}

/**
 * Pipeline unificado de aislamiento visual: ObjectDetector -> InteractiveSegmenterLegacy (#808080)
 * -> fallback limpio al 60% central con letterboxing directo sobre 224x224.
 */
function isolateProductCropFromFrame(
  detector,
  segmenter,
  frame,
  { reuseMask = false } = {}
) {
  let primaryDetection = null;
  if (detector) {
    let detResult = null;
    try {
      detResult = detector.detect(frame.canvas);
      primaryDetection = pickPrimaryObjectDetection(
        detResult?.detections,
        frame.width,
        frame.height
      );
    } catch {
      primaryDetection = null;
    } finally {
      try {
        detResult?.close?.();
      } catch {
        // Ignorar
      }
    }
  }

  const isolatedByDetector = Boolean(primaryDetection?.boundingBox);
  const segCropped = segmentSilhouetteToCanvas(
    segmenter,
    frame.canvas,
    frame.width,
    frame.height,
    primaryDetection?.boundingBox || null,
    { reuseMask }
  );

  if (segCropped) {
    return {
      ...segCropped,
      isolatedByDetector,
    };
  }

  if (isolatedByDetector) {
    const detCrop = cropBoundingBoxToCanvas(
      frame.canvas,
      primaryDetection.boundingBox,
      frame.width,
      frame.height
    );
    return {
      ...detCrop,
      isolatedByDetector: true,
      segmented: false,
    };
  }

  const centerCrop = cropCenterFallbackToCanvas(
    frame.canvas,
    frame.width,
    frame.height,
    0.6
  );
  return {
    ...centerCrop,
    isolatedByDetector: false,
    segmented: false,
  };
}

/**
 * Calcula nitidez mediante operador Sobel 3x3 y estabilidad temporal con buffers tipados Zero-GC.
 */
export function analyzeCropFocusAndStability(
  sourceCanvas,
  prevGrayRef = null,
  stabilityCanvas = null
) {
  if (!sourceCanvas) return null;

  const totalPixels = SOBEL_PIXELS;

  // 1. Estabilidad temporal sobre ROI fijo del frame (ping-pong Zero-GC)
  const motionSrc = stabilityCanvas || sourceCanvas;
  const { ctx: mCtx } = getMotionCanvasAndCtx();
  const mw = motionSrc.width || SOBEL_ROI_SIZE;
  const mh = motionSrc.height || SOBEL_ROI_SIZE;
  const side = Math.min(mw, mh) * 0.6;
  const sx = Math.max(0, (mw - side) / 2);
  const sy = Math.max(0, (mh - side) / 2);
  mCtx.drawImage(
    motionSrc,
    sx,
    sy,
    Math.max(16, side),
    Math.max(16, side),
    0,
    0,
    SOBEL_ROI_SIZE,
    SOBEL_ROI_SIZE
  );

  const motionPixels = mCtx.getImageData(
    0,
    0,
    SOBEL_ROI_SIZE,
    SOBEL_ROI_SIZE
  ).data;
  const currentMotionGray = useMotionBufA ? motionGrayBufA : motionGrayBufB;
  useMotionBufA = !useMotionBufA;

  let motionSum = 0;
  const prevGray = prevGrayRef?.current || null;

  for (let i = 0; i < totalPixels; i++) {
    const p = i * 4;
    const luma =
      (motionPixels[p] * 77 +
        motionPixels[p + 1] * 150 +
        motionPixels[p + 2] * 29) >>
      8;
    currentMotionGray[i] = luma;
    if (prevGray && prevGray.length === totalPixels) {
      motionSum += Math.abs(luma - prevGray[i]);
    }
  }

  if (prevGrayRef) {
    prevGrayRef.current = currentMotionGray;
  }

  const motionDiff =
    prevGray && prevGray.length === totalPixels ? motionSum / totalPixels : 999;

  // 2. Nitidez Sobel 3x3 sobre el recorte real del producto (Zero-GC)
  const { ctx } = getFocusCanvasAndCtx();
  ctx.drawImage(sourceCanvas, 0, 0, SOBEL_ROI_SIZE, SOBEL_ROI_SIZE);

  const { data } = ctx.getImageData(0, 0, SOBEL_ROI_SIZE, SOBEL_ROI_SIZE);
  for (let i = 0; i < totalPixels; i++) {
    const p = i * 4;
    focusGrayBuf[i] =
      (data[p] * 77 + data[p + 1] * 150 + data[p + 2] * 29) >> 8;
  }

  let edgeSum = 0;
  let edgeCount = 0;
  for (let y = 1; y < SOBEL_ROI_SIZE - 1; y++) {
    const rowOffset = y * SOBEL_ROI_SIZE;
    for (let x = 1; x < SOBEL_ROI_SIZE - 1; x++) {
      const idx = rowOffset + x;
      const gx =
        -focusGrayBuf[idx - SOBEL_ROI_SIZE - 1] +
        focusGrayBuf[idx - SOBEL_ROI_SIZE + 1] -
        2 * focusGrayBuf[idx - 1] +
        2 * focusGrayBuf[idx + 1] -
        focusGrayBuf[idx + SOBEL_ROI_SIZE - 1] +
        focusGrayBuf[idx + SOBEL_ROI_SIZE + 1];

      const gy =
        -focusGrayBuf[idx - SOBEL_ROI_SIZE - 1] -
        2 * focusGrayBuf[idx - SOBEL_ROI_SIZE] -
        focusGrayBuf[idx - SOBEL_ROI_SIZE + 1] +
        focusGrayBuf[idx + SOBEL_ROI_SIZE - 1] +
        2 * focusGrayBuf[idx + SOBEL_ROI_SIZE] +
        focusGrayBuf[idx + SOBEL_ROI_SIZE + 1];

      edgeSum += (Math.abs(gx) + Math.abs(gy)) * 0.125;
      edgeCount++;
    }
  }

  const edgeScore = edgeCount > 0 ? edgeSum / edgeCount : 0;

  return {
    edgeScore,
    motionDiff,
    isFocused: edgeScore >= MIN_SOBEL_EDGE_SCORE,
    isSteady: motionDiff <= MAX_STABLE_MOTION_DIFF,
    isBrusqueMotion: motionDiff > ABORT_COUNTDOWN_MOTION_DIFF,
  };
}

function extractEmbeddingVector(embedder, canvasEl) {
  let embResult = null;
  try {
    embResult = embedder.embed(canvasEl);
    const raw = embResult?.embeddings?.[0]?.floatEmbedding;
    return Array.isArray(raw) && raw.length > 0 ? l2Normalize(raw) : null;
  } finally {
    try {
      embResult?.close?.();
    } catch {
      // Ignorar
    }
  }
}

/**
 * Aplica `preprocessFrameForVision(imageData)` directamente sobre `cropCanvas` (224x224)
 * y extrae el vector MobileNetV3 + descriptor estructural/cromático (bordes + H/S).
 */
function preprocessAndExtractLiveFeatures(embedder, cropCanvasEl, cropCtxEl) {
  const imgData = cropCtxEl.getImageData(0, 0, CROP_SIZE, CROP_SIZE);
  const prep = preprocessFrameForVision(imgData, {
    ignoreNeutralBg: true,
    computeStructural: true,
  });
  cropCtxEl.putImageData(prep.imageData, 0, 0);
  const vector = extractEmbeddingVector(embedder, cropCanvasEl);
  return {
    vector,
    structuralVector: prep.structuralVector,
    cropLuminance: prep.avgLuminance,
    isLowLight: prep.isLowLight,
  };
}

/**
 * Extrae para un lado capturado en `Aprender` / `Almacén`:
 * - Miniatura limpia natural (antes de Z-Score)
 * - Embedding principal normalizado (`preprocessFrameForVision`) + `structural_vec` (bordes + H/S)
 * - 2 variantes sintéticas de iluminación en memoria ('dark' sombra y 'bright' sobreexposición),
 *   cada una pasada por la misma función `preprocessFrameForVision`, sin pedir fotos extra.
 */
function extractAugmentedReferenceBundle(embedder, cropCanvasEl, cropCtxEl) {
  const thumb = encodeThumbFromCanvas(cropCanvasEl);
  const rawCropImgData = cropCtxEl.getImageData(0, 0, CROP_SIZE, CROP_SIZE);
  const {
    canvas: varCanvas,
    ctx: varCtx,
    variantImgData,
    rawSnapshotImgData,
  } = getVariantCanvasAndCtx();

  // Guardar copia limpia del recorte antes de preprocesar in-place para derivar variantes dark/bright
  if (rawSnapshotImgData) {
    rawSnapshotImgData.data.set(rawCropImgData.data);
  }

  // 1. Embedding principal tras preprocesamiento invariante a luz
  const mainPrep = preprocessFrameForVision(rawCropImgData, {
    ignoreNeutralBg: true,
    computeStructural: true,
  });
  cropCtxEl.putImageData(mainPrep.imageData, 0, 0);
  const primaryVector = extractEmbeddingVector(embedder, cropCanvasEl);
  if (!primaryVector) return null;

  // 2. Generar 2 variantes sintéticas de exposición en memoria (sombra y alta luz)
  const lightEmbeddings = [];
  if (varCtx && variantImgData && rawSnapshotImgData) {
    for (const variant of ['dark', 'bright']) {
      try {
        applySyntheticExposureVariant(
          rawSnapshotImgData,
          variantImgData,
          variant,
          { ignoreNeutralBg: true }
        );
        preprocessFrameForVision(variantImgData, {
          ignoreNeutralBg: true,
          computeStructural: false,
        });
        varCtx.putImageData(variantImgData, 0, 0);
        const variantVec = extractEmbeddingVector(embedder, varCanvas);
        if (variantVec) {
          lightEmbeddings.push(variantVec);
        }
      } catch {
        // Mantener vector principal si una variante falla
      }
    }
  }

  return {
    embedding: primaryVector,
    light_embeddings: lightEmbeddings,
    structural_vec: mainPrep.structuralVector || null,
    thumb,
  };
}

function encodeThumbFromCanvas(canvasEl) {
  try {
    let thumb = canvasEl.toDataURL('image/webp', THUMB_QUALITY);
    if (!thumb.startsWith('data:image/webp')) {
      thumb = canvasEl.toDataURL('image/jpeg', THUMB_QUALITY);
    }
    return thumb;
  } catch {
    return '';
  }
}

/**
 * Extrae el embedding visual (original normalizado + 2 variantes sintéticas de luz + descriptor estructural)
 * de una foto o toma aislada sin fondo.
 */
export async function extractProductReferenceFromSource(
  sourceEl,
  { angle = 'Frontal (0°)' } = {}
) {
  const frame = drawSourceToFrameCanvas(sourceEl);
  if (!frame) return null;

  const [detector, embedder, segmenter] = await Promise.all([
    getObjectDetector(),
    getImageEmbedder(),
    getSegmenter(),
  ]);

  if (!embedder) return null;

  const cropped = isolateProductCropFromFrame(detector, segmenter, frame, {
    reuseMask: false,
  });

  let bundle = null;
  try {
    bundle = extractAugmentedReferenceBundle(
      embedder,
      cropped.cropCanvas,
      cropped.cropCtx
    );
  } catch (err) {
    if (import.meta.env.DEV) {
      console.warn('[VIZO][Vision] Error extrayendo embedding:', err);
    }
    return null;
  }

  if (!bundle?.embedding) return null;

  return {
    id: `ref_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    angle,
    embedding: bundle.embedding,
    light_embeddings: bundle.light_embeddings,
    ...(bundle.structural_vec ? { structural_vec: bundle.structural_vec } : {}),
    thumb: bundle.thumb,
    isolated: cropped.isolatedByDetector,
    segmented: cropped.segmented,
    created_at: new Date().toISOString(),
  };
}

/**
 * Analiza un frame de <video> o <img> en vivo:
 * 1) Aísla silueta directamente sobre el canvas preasignado 224x224 (#808080).
 * 2) Aplica `preprocessFrameForVision` (gamma adaptativa + Z-Score RGB + bordes/cromaticidad H/S).
 * 3) Calcula similitud coseno contra anclas base, variantes sintéticas de luz y adaptativos,
 *    combinando peso estructural/cromático y bono OCR en zona intermedia.
 * 4) Ajusta umbral en -0.03 automáticamente si Y_avg < 75 (penumbra).
 */
export async function analyzeFrameForProduct(
  videoElement,
  catalogProducts = [],
  { ocrTokens = [] } = {}
) {
  const emptyResult = {
    bestMatch: null,
    boundingBox: null,
    visualScore: 0,
    hybridScore: 0,
    confidence: 0,
    ocrMatched: false,
    needsOcrAssist: false,
    liveEmbedding: null,
    avgLuminance: 128,
    isLowLight: false,
    effectiveThreshold: IDENTIFY_THRESHOLD,
  };

  const frame = drawSourceToFrameCanvas(videoElement);
  if (!frame) return emptyResult;

  const avgLuminance = frame.avgLuminance;
  const isLowLight = avgLuminance < LOW_LIGHT_LUMA_THRESHOLD;
  const effectiveThreshold = isLowLight
    ? IDENTIFY_THRESHOLD - LOW_LIGHT_THRESHOLD_DELTA
    : IDENTIFY_THRESHOLD;

  const [detector, embedder, segmenter] = await Promise.all([
    getObjectDetector(),
    getImageEmbedder(),
    getSegmenter(),
  ]);

  if (!embedder) {
    return {
      ...emptyResult,
      avgLuminance,
      isLowLight,
      effectiveThreshold,
    };
  }

  const cropped = isolateProductCropFromFrame(detector, segmenter, frame, {
    reuseMask: true,
  });
  const displayBox =
    cropped.isolatedByDetector || cropped.segmented
      ? cropped.normalizedBox
      : null;

  if (!Array.isArray(catalogProducts) || catalogProducts.length === 0) {
    return {
      ...emptyResult,
      boundingBox: displayBox,
      avgLuminance,
      isLowLight,
      effectiveThreshold,
    };
  }

  let liveVector = null;
  let liveStructuralVec = null;
  try {
    const liveFeatures = preprocessAndExtractLiveFeatures(
      embedder,
      cropped.cropCanvas,
      cropped.cropCtx
    );
    liveVector = liveFeatures.vector;
    liveStructuralVec = liveFeatures.structuralVector;
  } catch {
    return {
      ...emptyResult,
      boundingBox: displayBox,
      avgLuminance,
      isLowLight,
      effectiveThreshold,
    };
  }

  if (!liveVector) {
    return {
      ...emptyResult,
      boundingBox: displayBox,
      avgLuminance,
      isLowLight,
      effectiveThreshold,
    };
  }

  let bestProduct = null;
  let bestVisualScore = 0;
  let bestHybridScore = 0;
  let bestOcrMatched = false;
  let topRawVisual = 0;

  for (const product of catalogProducts) {
    const refs = getProductReferenceEmbeddings(product);
    if (refs.length === 0) continue;

    let productMax = 0;
    for (const refVec of refs) {
      const sim = cosineSimilarity(liveVector, refVec);
      if (sim > productMax) {
        productMax = sim;
      }
    }

    // Priorizar estructura de bordes + cromaticidad H/S cuando el producto tiene descriptores estructurales
    let blendedVisual = productMax;
    if (liveStructuralVec) {
      const structRefs = getProductStructuralVectors(product);
      if (structRefs.length > 0) {
        let bestStructSim = 0;
        for (const sVec of structRefs) {
          const sSim = cosineSimilarity(liveStructuralVec, sVec);
          if (sSim > bestStructSim) bestStructSim = sSim;
        }
        blendedVisual =
          productMax * VISUAL_BLEND_WEIGHT +
          bestStructSim * STRUCTURAL_BLEND_WEIGHT;
      }
    }

    if (blendedVisual > topRawVisual) {
      topRawVisual = blendedVisual;
    }

    let hybrid = blendedVisual;
    let ocrMatched = false;

    if (
      Array.isArray(ocrTokens) &&
      ocrTokens.length > 0 &&
      blendedVisual >= OCR_INTERMEDIATE_MIN &&
      blendedVisual <= OCR_INTERMEDIATE_MAX
    ) {
      const ocrRes = computeOcrMatchBonus(ocrTokens, product);
      if (ocrRes.matched) {
        hybrid = Math.min(1, blendedVisual + ocrRes.bonus);
        ocrMatched = true;
      }
    }

    if (hybrid > bestHybridScore) {
      bestHybridScore = hybrid;
      bestVisualScore = blendedVisual;
      bestProduct = product;
      bestOcrMatched = ocrMatched;
    }
  }

  const needsOcrAssist =
    topRawVisual >= OCR_INTERMEDIATE_MIN &&
    topRawVisual <= OCR_INTERMEDIATE_MAX;

  if (!bestProduct || bestHybridScore < effectiveThreshold) {
    return {
      bestMatch: null,
      boundingBox: displayBox,
      visualScore: topRawVisual,
      hybridScore: bestHybridScore,
      confidence: bestHybridScore,
      ocrMatched: false,
      needsOcrAssist,
      liveEmbedding: null,
      avgLuminance,
      isLowLight,
      effectiveThreshold,
    };
  }

  return {
    bestMatch: bestProduct,
    boundingBox: displayBox,
    visualScore: bestVisualScore,
    hybridScore: bestHybridScore,
    confidence: bestHybridScore,
    ocrMatched: bestOcrMatched,
    needsOcrAssist,
    liveEmbedding: liveVector,
    avgLuminance,
    isLowLight,
    effectiveThreshold,
  };
}

/**
 * Helper simplificado de identificación directa.
 */
export async function identifyProduct(
  videoElement,
  catalogProducts = [],
  options = {}
) {
  const { bestMatch } = await analyzeFrameForProduct(
    videoElement,
    catalogProducts,
    options
  );
  return bestMatch;
}

/**
 * Evalúa si un frame en vivo cumple silueta/encuadre, Sobel 3x3, estabilidad y diferencia angular.
 */
export async function evaluateCaptureCandidate(
  videoElement,
  previousEmbeddings = [],
  {
    maxSimilarity = CAPTURE_MAX_SAME_ANGLE_SIM,
    angleLabel = 'Frontal (0°)',
    prevGrayRef = null,
    skipSimilarityCheck = false,
    skipEmbedding = false,
    skipThumb = false,
  } = {}
) {
  const frame = drawSourceToFrameCanvas(videoElement);
  if (!frame) {
    return {
      status: 'no_frame',
      boundingBox: null,
      focusMetrics: null,
      sample: null,
      avgLuminance: 128,
      isLowLight: false,
    };
  }

  const avgLuminance = frame.avgLuminance;
  const isLowLight = avgLuminance < LOW_LIGHT_LUMA_THRESHOLD;

  const [detector, embedder, segmenter] = await Promise.all([
    getObjectDetector(),
    getImageEmbedder(),
    getSegmenter(),
  ]);

  if (!embedder) {
    return {
      status: 'loading',
      boundingBox: null,
      focusMetrics: null,
      sample: null,
      avgLuminance,
      isLowLight,
    };
  }

  const cropped = isolateProductCropFromFrame(detector, segmenter, frame, {
    reuseMask: true,
  });
  const nb = cropped.normalizedBox;
  const visibleBox =
    cropped.isolatedByDetector || cropped.segmented ? nb : null;

  if (
    cropped.isolatedByDetector &&
    (nb.width < 0.14 ||
      nb.height < 0.14 ||
      (nb.width > 0.96 && nb.height > 0.96))
  ) {
    const focusMetrics = analyzeCropFocusAndStability(
      cropped.cropCanvas,
      prevGrayRef,
      frame.canvas
    );
    return {
      status: 'bad_framing',
      boundingBox: visibleBox,
      isolatedByDetector: true,
      focusMetrics,
      sample: null,
      avgLuminance,
      isLowLight,
    };
  }

  const focusMetrics = analyzeCropFocusAndStability(
    cropped.cropCanvas,
    prevGrayRef,
    frame.canvas
  );

  if (focusMetrics && !focusMetrics.isFocused) {
    return {
      status: 'unfocused',
      boundingBox: visibleBox,
      isolatedByDetector: cropped.isolatedByDetector,
      focusMetrics,
      sample: null,
      avgLuminance,
      isLowLight,
    };
  }

  if (focusMetrics && !focusMetrics.isSteady) {
    return {
      status: 'unstable',
      boundingBox: visibleBox,
      isolatedByDetector: cropped.isolatedByDetector,
      focusMetrics,
      sample: null,
      avgLuminance,
      isLowLight,
    };
  }

  if (skipEmbedding) {
    return {
      status: 'ready',
      boundingBox: visibleBox,
      isolatedByDetector: cropped.isolatedByDetector,
      focusMetrics,
      vector: null,
      sample: null,
      avgLuminance,
      isLowLight,
    };
  }

  let vector = null;
  let bundle = null;
  try {
    if (skipThumb) {
      const liveFeatures = preprocessAndExtractLiveFeatures(
        embedder,
        cropped.cropCanvas,
        cropped.cropCtx
      );
      vector = liveFeatures.vector;
    } else {
      bundle = extractAugmentedReferenceBundle(
        embedder,
        cropped.cropCanvas,
        cropped.cropCtx
      );
      vector = bundle?.embedding || null;
    }
  } catch {
    return {
      status: 'no_object',
      boundingBox: visibleBox,
      isolatedByDetector: cropped.isolatedByDetector,
      focusMetrics,
      sample: null,
      avgLuminance,
      isLowLight,
    };
  }

  if (!vector) {
    return {
      status: 'no_object',
      boundingBox: visibleBox,
      isolatedByDetector: cropped.isolatedByDetector,
      focusMetrics,
      sample: null,
      avgLuminance,
      isLowLight,
    };
  }

  if (
    !skipSimilarityCheck &&
    Array.isArray(previousEmbeddings) &&
    previousEmbeddings.length > 0
  ) {
    let highestSim = 0;
    for (const prev of previousEmbeddings) {
      if (!Array.isArray(prev) || prev.length === 0) continue;
      const sim = cosineSimilarity(vector, prev);
      if (sim > highestSim) highestSim = sim;
    }
    if (highestSim >= maxSimilarity) {
      return {
        status: 'same_angle',
        boundingBox: visibleBox,
        isolatedByDetector: cropped.isolatedByDetector,
        focusMetrics,
        vector,
        sample: null,
        avgLuminance,
        isLowLight,
      };
    }
  }

  return {
    status: 'ready',
    boundingBox: visibleBox,
    isolatedByDetector: cropped.isolatedByDetector,
    focusMetrics,
    vector,
    avgLuminance,
    isLowLight,
    sample:
      skipThumb || !bundle
        ? null
        : {
            id: `ref_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            angle: angleLabel,
            embedding: bundle.embedding,
            light_embeddings: bundle.light_embeddings,
            ...(bundle.structural_vec
              ? { structural_vec: bundle.structural_vec }
              : {}),
            thumb: bundle.thumb,
            isolated: cropped.isolatedByDetector,
            segmented: cropped.segmented,
            created_at: new Date().toISOString(),
          },
  };
}

/**
 * Captura manual/automática de un lado en `Aprender`: aísla silueta + preprocesa luz
 * + extrae embedding normalizado y 2 variantes sintéticas de exposición (sombra y alta luz).
 */
export async function captureManualReferenceShot(
  videoElement,
  { angleLabel = 'Frontal (0°)' } = {}
) {
  const frame = drawSourceToFrameCanvas(videoElement);
  if (!frame) return null;

  const [detector, embedder, segmenter] = await Promise.all([
    getObjectDetector(),
    getImageEmbedder(),
    getSegmenter(),
  ]);

  if (!embedder) return null;

  const cropped = isolateProductCropFromFrame(detector, segmenter, frame, {
    reuseMask: false,
  });

  let bundle = null;
  try {
    bundle = extractAugmentedReferenceBundle(
      embedder,
      cropped.cropCanvas,
      cropped.cropCtx
    );
  } catch {
    return null;
  }

  if (!bundle?.embedding) return null;

  return {
    id: `ref_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    angle: angleLabel,
    embedding: bundle.embedding,
    light_embeddings: bundle.light_embeddings,
    ...(bundle.structural_vec ? { structural_vec: bundle.structural_vec } : {}),
    thumb: bundle.thumb,
    isolated: cropped.isolatedByDetector,
    segmented: cropped.segmented,
    created_at: new Date().toISOString(),
  };
}
