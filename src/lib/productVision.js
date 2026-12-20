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
  OCR_CONFIDENCE_BONUS,
  l2Normalize,
  cosineSimilarity,
  dotProductFloat32,
  toNormalizedFloat32Array,
  buildCatalogVisionIndex,
  collectEmbeddingsFromSamples,
  getProductReferenceEmbeddings,
  getProductStructuralVectors,
  getProductOrbSignatures,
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
import { detectBarcodeInSource } from './barcodeScanner';
import {
  VISION_INPUT_SIZE,
  LOW_LIGHT_LUMA_THRESHOLD,
  LOW_LIGHT_THRESHOLD_DELTA,
  DEFAULT_MIN_SHARPNESS_SCORE,
  computeAverageLuminance,
  computeRoiSharpnessMetrics,
  computeDynamicOcclusionWeights,
  hammingSimilarity128,
  preprocessFrameForVision,
  applySyntheticExposureVariant,
  autoCropFocusedObject,
  suppressResidualBackground,
} from '../utils/visionPreprocess';
import {
  detectAndRectifyProductView,
  inspectLiveGeometryPreview,
  suppressHandPixelsInCrop,
} from '../utils/visionPerspective';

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
  dotProductFloat32,
  buildCatalogVisionIndex,
  collectEmbeddingsFromSamples,
  getProductReferenceEmbeddings,
  getProductStructuralVectors,
  getProductOrbSignatures,
  partitionProductEmbeddings,
  reinforceProductFromScan,
  readEmbeddingsCacheMap,
  getCachedProductEmbeddings,
  saveCachedProductEmbeddings,
  saveCachedProductEmbeddingsBatch,
  removeCachedProductEmbeddings,
  pruneSpaceCachedProductEmbeddings,
  clearAllCachedProductEmbeddings,
  inspectLiveGeometryPreview,
};

export const CROP_SIZE = VISION_INPUT_SIZE; // 224x224
export const GUIDED_ROI_RATIO = 0.62;
export const LEARN_CAPTURE_ROI_RATIO = 0.74;
export const FALLBACK_ROI_RATIO = 0.68;
export const TIGHT_OCCLUSION_ROI_RATIO = 0.50;
export const HAND_GRIP_WARNING_BORDER_RATIO = 0.27;
export const THUMB_QUALITY = 0.74;

export const FOCUS_ROI_SIZE = 96;
export const SOBEL_ROI_SIZE = 64;
export const MIN_SOBEL_EDGE_SCORE = DEFAULT_MIN_SHARPNESS_SCORE;
export const MAX_STABLE_MOTION_DIFF = 6.8;
export const ABORT_COUNTDOWN_MOTION_DIFF = 10.5;

const VISUAL_W_FULL = 0.78;
const STRUCT_W_FULL = 0.14;
const ORB_W_FULL = 0.08;
const VISUAL_W_LEGACY = 0.84;
const STRUCT_W_LEGACY = 0.16;
const MULTI_VIEW_BONUS = 0.02;
const MULTI_VIEW_SECOND_SIM_MIN = 0.67;
const AMBIGUITY_MARGIN_MIN = 0.022;
const AMBIGUITY_BYPASS_SCORE = 0.80;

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

const IMAGE_EMBEDDER_REMOTE =
  'https://storage.googleapis.com/mediapipe-models/image_embedder/mobilenet_v3_small/float32/1/mobilenet_v3_small.tflite';

let visionFilesetPromise = null;
let embedderInstance = null;
let embedderPromise = null;

// Canvases ocultos mínimos preasignados Zero-GC (alpha: false)
let cropCanvas = null;
let cropCtx = null;
let fallbackCropCanvas = null;
let fallbackCropCtx = null;
let fullSnapshotCanvas = null;
let fullSnapshotCtx = null;
let variantCanvas = null;
let variantCtx = null;
let variantImgDataBuf = null;
let rawSnapshotBuf = null;
let focusCanvas = null;
let focusCtx = null;
let motionCanvas = null;
let motionCtx = null;

const MOTION_PIXELS = SOBEL_ROI_SIZE * SOBEL_ROI_SIZE;
const motionGrayBufA = new Uint8Array(MOTION_PIXELS);
const motionGrayBufB = new Uint8Array(MOTION_PIXELS);
let useMotionBufA = true;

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

function getFallbackCropCanvasAndCtx() {
  if (!fallbackCropCanvas) {
    fallbackCropCanvas = document.createElement('canvas');
    fallbackCropCanvas.width = CROP_SIZE;
    fallbackCropCanvas.height = CROP_SIZE;
    fallbackCropCtx = fallbackCropCanvas.getContext('2d', {
      willReadFrequently: true,
      alpha: false,
    });
  }
  return { canvas: fallbackCropCanvas, ctx: fallbackCropCtx };
}

function getFullSnapshotCanvasAndCtx() {
  if (!fullSnapshotCanvas) {
    fullSnapshotCanvas = document.createElement('canvas');
    fullSnapshotCanvas.width = CROP_SIZE;
    fullSnapshotCanvas.height = CROP_SIZE;
    fullSnapshotCtx = fullSnapshotCanvas.getContext('2d', {
      willReadFrequently: true,
      alpha: false,
    });
  }
  return { canvas: fullSnapshotCanvas, ctx: fullSnapshotCtx };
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
    focusCanvas.width = FOCUS_ROI_SIZE;
    focusCanvas.height = FOCUS_ROI_SIZE;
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
 * Crea la instancia MediaPipe priorizando delegado GPU (WebGL) con respaldo CPU (WASM).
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
  throw lastError || new Error('No se pudo cargar MobileNetV3 ImageEmbedder');
}

/**
 * Inicializa únicamente ImageEmbedder (`mobilenet_v3_small.tflite`, 4.12 MB) como singleton.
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
 * Precalienta exclusivamente MobileNetV3 ImageEmbedder.
 */
export async function initProductVision() {
  const embedder = await getImageEmbedder();
  return {
    ready: Boolean(embedder),
    hasDetector: false,
    hasEmbedder: Boolean(embedder),
    hasSegmenter: false,
  };
}

/**
 * Libera la instancia WebGL/WASM al salir de pestañas con cámara.
 */
export function disposeProductVision() {
  try {
    embedderInstance?.close?.();
  } catch {
    // Ignorar error de cierre
  }
  embedderInstance = null;
  embedderPromise = null;
  visionFilesetPromise = null;
}

/**
 * Extrae y dibuja el recorte cuadrado central guiado (`GUIDED_ROI_RATIO = 0.62` en video en vivo
 * o `0.88` en imágenes cargadas de galería) directamente hacia el canvas único 224x224.
 */
function cropGuidedRoiToCanvas(
  sourceEl,
  { roiRatio = null, targetPair = null } = {}
) {
  if (!sourceEl) return null;
  const sw =
    sourceEl.videoWidth || sourceEl.naturalWidth || sourceEl.width || 0;
  const sh =
    sourceEl.videoHeight || sourceEl.naturalHeight || sourceEl.height || 0;
  if (sw < 16 || sh < 16) return null;

  const isVideo = Boolean(sourceEl.videoWidth);
  const ratio =
    typeof roiRatio === 'number' && roiRatio > 0.1 && roiRatio <= 1
      ? roiRatio
      : isVideo
      ? GUIDED_ROI_RATIO
      : 0.88;

  const roiSide = Math.max(16, Math.round(Math.min(sw, sh) * ratio));
  const sx = Math.max(0, Math.round((sw - roiSide) * 0.5));
  const sy = Math.max(0, Math.round((sh - roiSide) * 0.5));

  const { canvas: cCanvas, ctx: cCtx } = targetPair || getCropCanvasAndCtx();
  if (!cCtx) return null;

  try {
    cCtx.drawImage(sourceEl, sx, sy, roiSide, roiSide, 0, 0, CROP_SIZE, CROP_SIZE);
  } catch {
    return null;
  }

  return {
    cropCanvas: cCanvas,
    cropCtx: cCtx,
    sourceWidth: sw,
    sourceHeight: sh,
    normalizedBox: {
      originX: sx / sw,
      originY: sy / sh,
      width: roiSide / sw,
      height: roiSide / sh,
    },
  };
}

function measureCanvasSharpness(canvasEl) {
  const { ctx: fCtx } = getFocusCanvasAndCtx();
  if (!fCtx || !canvasEl) {
    return {
      sharpnessScore: 0,
      laplacianVar: 0,
      tenengradScore: 0,
      meanGray: 128,
      isFocused: false,
    };
  }
  fCtx.drawImage(canvasEl, 0, 0, FOCUS_ROI_SIZE, FOCUS_ROI_SIZE);
  const imgData = fCtx.getImageData(0, 0, FOCUS_ROI_SIZE, FOCUS_ROI_SIZE);
  return computeRoiSharpnessMetrics(imgData, {
    centralRatio: 0.70,
    minSharpness: DEFAULT_MIN_SHARPNESS_SCORE,
  });
}

/**
 * Calcula estabilidad temporal (Zero-GC ping-pong 64x64) y nitidez real normalizada
 * por exposición en el ROI central (Varianza del Laplaciano + Tenengrad sobre 96x96).
 */
export function analyzeCropFocusAndStability(
  cropCanvasEl,
  prevGrayRef = null
) {
  if (!cropCanvasEl) return null;
  const totalPixels = MOTION_PIXELS;

  // 1. Estabilidad temporal sobre el ROI central
  const { ctx: mCtx } = getMotionCanvasAndCtx();
  const currentMotionGray = useMotionBufA ? motionGrayBufA : motionGrayBufB;
  useMotionBufA = !useMotionBufA;

  let motionDiff = 999;
  if (mCtx) {
    mCtx.drawImage(cropCanvasEl, 0, 0, SOBEL_ROI_SIZE, SOBEL_ROI_SIZE);
    const motionPixels = mCtx.getImageData(
      0,
      0,
      SOBEL_ROI_SIZE,
      SOBEL_ROI_SIZE
    ).data;

    let motionSum = 0;
    const prevGray = prevGrayRef?.current || null;
    for (let i = 0; i < totalPixels; i += 1) {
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
    if (prevGray && prevGray.length === totalPixels) {
      motionDiff = motionSum / totalPixels;
    }
  }

  // 2. Nitidez real en ROI central (Laplaciano + Tenengrad normalizados por luminancia)
  const sharp = measureCanvasSharpness(cropCanvasEl);

  return {
    edgeScore: sharp.sharpnessScore,
    sharpnessScore: sharp.sharpnessScore,
    laplacianVar: sharp.laplacianVar,
    tenengradScore: sharp.tenengradScore,
    meanGray: sharp.meanGray,
    motionDiff,
    isFocused: sharp.isFocused,
    isSteady: motionDiff <= MAX_STABLE_MOTION_DIFF,
    isBrusqueMotion: motionDiff > ABORT_COUNTDOWN_MOTION_DIFF,
  };
}

function extractEmbeddingFloat32(embedder, canvasEl) {
  let embResult = null;
  try {
    embResult = embedder.embed(canvasEl);
    const raw = embResult?.embeddings?.[0]?.floatEmbedding;
    return toNormalizedFloat32Array(raw);
  } finally {
    try {
      embResult?.close?.();
    } catch {
      // Ignorar
    }
  }
}

function encodeThumbFromCanvas(canvasEl, quality = THUMB_QUALITY) {
  try {
    let thumb = canvasEl.toDataURL('image/webp', quality);
    if (!thumb.startsWith('data:image/webp')) {
      thumb = canvasEl.toDataURL('image/jpeg', quality);
    }
    return thumb;
  } catch {
    return '';
  }
}

/**
 * Un único `getImageData` sobre `cropCanvas` (224x224) + supresión suave de esquinas si aplica
 * + CLAHE en CIELAB + vector MobileNetV3 Float32Array + descriptor 64D + firma ORB-128.
 */
function preprocessAndExtractLiveFeatures(
  embedder,
  cropCanvasEl,
  cropCtxEl,
  { saliencyInfo = null, wasWarped = false, capturePreview = false } = {}
) {
  const imgData = cropCtxEl.getImageData(0, 0, CROP_SIZE, CROP_SIZE);
  let handInCropRatio = 0;
  if (saliencyInfo && (saliencyInfo.handAreaRatio || 0) > 0.004) {
    handInCropRatio = suppressHandPixelsInCrop(imgData, saliencyInfo, {
      alpha: 1.0,
    });
  }
  if (saliencyInfo && !saliencyInfo.isLowSaliency && !wasWarped) {
    suppressResidualBackground(imgData, saliencyInfo);
  }
  const hasNeutralPadding = wasWarped || handInCropRatio > 0;
  const prep = preprocessFrameForVision(imgData, {
    ignoreNeutralBg: hasNeutralPadding,
    computeStructural: true,
    computeOrb: true,
  });
  cropCtxEl.putImageData(prep.imageData, 0, 0);

  const normalizedPreviewUrl = capturePreview
    ? encodeThumbFromCanvas(cropCanvasEl, 0.55)
    : null;

  const vectorF32 = extractEmbeddingFloat32(embedder, cropCanvasEl);
  return {
    vectorF32,
    structuralVector: prep.structuralVector,
    orbSignature: prep.orbSignature,
    avgLuminance: prep.avgLuminance,
    isLowLight: prep.isLowLight,
    thresholdDelta: prep.thresholdDelta,
    edgeEnergy: prep.edgeEnergy,
    handInCropRatio,
    normalizedPreviewUrl,
  };
}

/**
 * Extrae para un lado capturado en `Aprender` / `Almacén`:
 * - Miniatura WebP limpia (ya rectificada en perspectiva y con bordes de mano atenuados)
 * - Neutralización total de píxeles de mano + CLAHE CIELAB + embedding MobileNetV3
 * - Descriptor cromático/estructural 64D + firma binaria ORB-128 libres de color piel
 * - 2 variantes sintéticas realistas ('dark' sombra diagonal y 'bright' contraluz suave)
 */
function extractAugmentedReferenceBundle(
  embedder,
  cropCanvasEl,
  cropCtxEl,
  { saliencyInfo = null, wasWarped = false, captureDebugPreview = false } = {}
) {
  const sharp = measureCanvasSharpness(cropCanvasEl);
  const thumb = encodeThumbFromCanvas(cropCanvasEl);
  const rawCropImgData = cropCtxEl.getImageData(0, 0, CROP_SIZE, CROP_SIZE);
  let handInCropRatio = 0;
  if (saliencyInfo && (saliencyInfo.handAreaRatio || 0) > 0.004) {
    handInCropRatio = suppressHandPixelsInCrop(rawCropImgData, saliencyInfo, {
      alpha: 1.0,
    });
  }
  if (saliencyInfo && !saliencyInfo.isLowSaliency && !wasWarped) {
    suppressResidualBackground(rawCropImgData, saliencyInfo);
  }
  const hasNeutralPadding = wasWarped || handInCropRatio > 0;

  const {
    canvas: varCanvas,
    ctx: varCtx,
    variantImgData,
    rawSnapshotImgData,
  } = getVariantCanvasAndCtx();

  if (rawSnapshotImgData) {
    rawSnapshotImgData.data.set(rawCropImgData.data);
  }

  const mainPrep = preprocessFrameForVision(rawCropImgData, {
    ignoreNeutralBg: hasNeutralPadding,
    computeStructural: true,
    computeOrb: true,
  });
  cropCtxEl.putImageData(mainPrep.imageData, 0, 0);

  const debugNormalizedThumb = captureDebugPreview
    ? encodeThumbFromCanvas(cropCanvasEl, 0.55)
    : '';

  const primaryF32 = extractEmbeddingFloat32(embedder, cropCanvasEl);
  if (!primaryF32) return null;
  const primaryVector = l2Normalize(primaryF32);

  const lightEmbeddings = [];
  if (varCtx && variantImgData && rawSnapshotImgData) {
    for (const variant of ['dark', 'bright']) {
      try {
        applySyntheticExposureVariant(
          rawSnapshotImgData,
          variantImgData,
          variant,
          { ignoreNeutralBg: hasNeutralPadding }
        );
        preprocessFrameForVision(variantImgData, {
          ignoreNeutralBg: hasNeutralPadding,
          computeStructural: false,
          computeOrb: false,
        });
        varCtx.putImageData(variantImgData, 0, 0);
        const variantF32 = extractEmbeddingFloat32(embedder, varCanvas);
        if (variantF32) {
          lightEmbeddings.push(l2Normalize(variantF32));
        }
      } catch {
        // Conservar vector principal si falla alguna variante
      }
    }
  }

  return {
    embedding: primaryVector,
    light_embeddings: lightEmbeddings,
    structural_vec: mainPrep.structuralVector
      ? Array.from(mainPrep.structuralVector, (v) => Math.round(v * 1e4) / 1e4)
      : null,
    orb_sig: mainPrep.orbSignature
      ? Array.from(mainPrep.orbSignature, (u) => u >>> 0)
      : null,
    thumb,
    avgLuminance: mainPrep.avgLuminance,
    isLowLight: mainPrep.isLowLight,
    sharpnessScore: sharp.sharpnessScore,
    laplacianVar: sharp.laplacianVar,
    tenengradScore: sharp.tenengradScore,
    debugNormalizedThumb,
  };
}

/**
 * Construye una muestra visual rectificada en perspectiva (o encuadre completo)
 * conservando `_fullFrameThumb` en RAM para permitir alternar recorte/completo sin recapturar.
 */
async function buildReferenceSampleFromSource(
  sourceEl,
  { angle = 'Frontal (0°)', cropMode = 'auto', existingFullThumb = null } = {}
) {
  const fullSnap = cropGuidedRoiToCanvas(sourceEl, {
    roiRatio: 1.0,
    targetPair: getFullSnapshotCanvasAndCtx(),
  });
  if (!fullSnap) return null;

  const fullFrameThumb =
    existingFullThumb || encodeThumbFromCanvas(fullSnap.cropCanvas);

  const embedder = await getImageEmbedder();
  if (!embedder) return null;

  const { canvas: cCanvas, ctx: cCtx } = getCropCanvasAndCtx();
  if (!cCtx) return null;

  const isVideo = Boolean(sourceEl?.videoWidth);
  let rectRes = null;
  let saliencyInfo = null;
  let autoCroppedFlag = false;

  if (cropMode === 'full') {
    cCtx.drawImage(fullSnap.cropCanvas, 0, 0, CROP_SIZE, CROP_SIZE);
  } else {
    rectRes = detectAndRectifyProductView(sourceEl, {
      outCanvas: cCanvas,
      outCtx: cCtx,
      roiRatio: isVideo ? LEARN_CAPTURE_ROI_RATIO : 0.94,
      fastLiveMode: false,
      cleanThumbHandEdges: true,
    });
    if (!rectRes) return null;
    saliencyInfo = rectRes.saliencyInfo;
    autoCroppedFlag = rectRes.method !== 'guided_center';
  }

  const captureDebugPreview = Boolean(import.meta.env?.DEV);

  let bundle = null;
  try {
    bundle = extractAugmentedReferenceBundle(embedder, cCanvas, cCtx, {
      saliencyInfo,
      wasWarped: Boolean(rectRes?.wasWarped),
      captureDebugPreview,
    });
  } catch (err) {
    if (import.meta.env.DEV) {
      console.warn('[VIZO][Vision] Error extrayendo embedding:', err);
    }
    return null;
  }

  if (!bundle?.embedding) return null;

  const perspectiveMeta =
    cropMode === 'full'
      ? {
          method: 'full_frame',
          skew_deg: 0,
          sharpness: Math.round((bundle.sharpnessScore || 0) * 10) / 10,
          avg_luma: Math.round(bundle.avgLuminance || 128),
          clahe_applied: true,
          quad: null,
          box: { x: 0, y: 0, width: 1, height: 1 },
        }
      : {
          method: rectRes?.method || 'contour_bbox',
          skew_deg: Math.round((rectRes?.skewDeg || 0) * 10) / 10,
          sharpness: Math.round((bundle.sharpnessScore || 0) * 10) / 10,
          avg_luma: Math.round(bundle.avgLuminance || 128),
          hand_area: Math.round((rectRes?.handAreaRatio || 0) * 1000) / 1000,
          clahe_applied: true,
          quad: Array.isArray(rectRes?.quadNormalized)
            ? rectRes.quadNormalized.map((p) => ({
                x: Math.round(p.x * 1000) / 1000,
                y: Math.round(p.y * 1000) / 1000,
              }))
            : null,
          box: rectRes?.cropBox
            ? {
                x: Math.round(rectRes.cropBox.x * 1000) / 1000,
                y: Math.round(rectRes.cropBox.y * 1000) / 1000,
                width: Math.round(rectRes.cropBox.width * 1000) / 1000,
                height: Math.round(rectRes.cropBox.height * 1000) / 1000,
              }
            : null,
        };

  return {
    id: `ref_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    angle,
    embedding: bundle.embedding,
    light_embeddings: bundle.light_embeddings,
    ...(bundle.structural_vec ? { structural_vec: bundle.structural_vec } : {}),
    ...(bundle.orb_sig ? { orb_sig: bundle.orb_sig } : {}),
    perspective_meta: perspectiveMeta,
    thumb: bundle.thumb,
    isolated: autoCroppedFlag,
    segmented: Boolean(rectRes?.wasWarped),
    _cropMode: cropMode === 'full' ? 'full' : 'auto',
    _fullFrameThumb: fullFrameThumb,
    ...(bundle.debugNormalizedThumb
      ? { _debugNormalizedThumb: bundle.debugNormalizedThumb }
      : {}),
    created_at: new Date().toISOString(),
  };
}

/**
 * Extrae una muestra visual completa desde una imagen subida o video (auto-recorte + perspectiva).
 */
export async function extractProductReferenceFromSource(
  sourceEl,
  { angle = 'Frontal (0°)', cropMode = 'auto' } = {}
) {
  return buildReferenceSampleFromSource(sourceEl, { angle, cropMode });
}

/**
 * Recalcula embeddings, variantes sintéticas de luz y miniatura al alternar
 * entre 'auto' (perspectiva/contorno) y 'full' (encuadre completo) sin volver a tomar la foto.
 */
export async function rebuildReferenceSampleFromSnapshot(
  fullFrameDataUrl,
  { angleLabel = 'Frontal (0°)', cropMode = 'auto' } = {}
) {
  if (!fullFrameDataUrl || typeof Image === 'undefined') return null;

  const img = new Image();
  img.src = fullFrameDataUrl;
  await new Promise((resolve, reject) => {
    img.onload = resolve;
    img.onerror = reject;
  });

  return buildReferenceSampleFromSource(img, {
    angle: angleLabel,
    cropMode,
    existingFullThumb: fullFrameDataUrl,
  });
}

/**
 * Comparador multi-señal Few-Shot contra índice compilado:
 * - Similitud semántica MobileNetV3 (0.78) + LAB Chroma/HOG 64D (0.14) + ORB-128 Hamming (0.08)
 * - Bono por consenso multi-ángulo (`>= 4` vectores del mismo producto por encima de `0.67`)
 * - Bono OCR en banda intermedia (`OCR_INTERMEDIATE_MIN..OCR_INTERMEDIATE_MAX`)
 * - Guardia de margen respecto al 2.º mejor producto (`AMBIGUITY_MARGIN_MIN`)
 */
function scoreCompiledCatalog(
  compiledIndex,
  liveVectorF32,
  liveStructuralF32,
  liveOrbSig,
  ocrTokens,
  effectiveThreshold,
  { handOcclusionScore = 0 } = {}
) {
  const dynWeights = computeDynamicOcclusionWeights(handOcclusionScore);
  const hasOcr = Array.isArray(ocrTokens) && ocrTokens.length > 0;
  let bestProduct = null;
  let bestScore = 0;
  let bestRawScore = 0;
  let bestVisualSim = 0;
  let bestStructSim = 0;
  let bestOrbSim = 0;
  let bestOcrBoosted = false;

  let secondBestProduct = null;
  let secondBestScore = 0;

  for (let eIdx = 0; eIdx < compiledIndex.entries.length; eIdx += 1) {
    const entry = compiledIndex.entries[eIdx];
    const refVectors = entry.refVectors;
    let maxVisualSim = 0;
    let consensusHits = 0;

    for (let i = 0; i < refVectors.length; i += 1) {
      const sim = dotProductFloat32(liveVectorF32, refVectors[i]);
      if (sim > maxVisualSim) maxVisualSim = sim;
      if (sim >= MULTI_VIEW_SECOND_SIM_MIN) consensusHits += 1;
    }

    let maxStructSim = 0;
    if (liveStructuralF32 && entry.structVectors.length > 0) {
      for (let i = 0; i < entry.structVectors.length; i += 1) {
        const sSim = dotProductFloat32(liveStructuralF32, entry.structVectors[i]);
        if (sSim > maxStructSim) maxStructSim = sSim;
      }
    }

    let maxOrbSim = 0;
    if (liveOrbSig && entry.orbVectors && entry.orbVectors.length > 0) {
      for (let i = 0; i < entry.orbVectors.length; i += 1) {
        const oSim = hammingSimilarity128(liveOrbSig, entry.orbVectors[i]);
        if (oSim > maxOrbSim) maxOrbSim = oSim;
      }
    }

    let combinedVisual = maxVisualSim;
    if (maxStructSim > 0 && maxOrbSim > 0) {
      combinedVisual =
        dynWeights.visualWeight * maxVisualSim +
        dynWeights.structuralWeight * maxStructSim +
        dynWeights.orbWeight * maxOrbSim;
    } else if (maxStructSim > 0) {
      combinedVisual =
        dynWeights.visualLegacyWeight * maxVisualSim +
        dynWeights.structuralLegacyWeight * maxStructSim;
    }

    // Consenso multi-vista (> 3 vectores equivalen a >= 2 lados reales coincidiendo)
    if (consensusHits >= 4) {
      combinedVisual = Math.min(0.985, combinedVisual + MULTI_VIEW_BONUS);
    }

    let finalScore = combinedVisual;
    let ocrBoosted = false;
    if (
      hasOcr &&
      entry.ocrTokenSet.size > 0 &&
      combinedVisual >= OCR_INTERMEDIATE_MIN &&
      combinedVisual <= OCR_INTERMEDIATE_MAX
    ) {
      let matches = 0;
      for (let t = 0; t < ocrTokens.length; t += 1) {
        const tok = ocrTokens[t];
        if (tok && entry.ocrTokenSet.has(tok)) {
          matches += 1;
          if (matches >= 2) break;
        }
      }
      if (matches > 0) {
        const bonus =
          matches >= 2
            ? OCR_CONFIDENCE_BONUS
            : Math.round(OCR_CONFIDENCE_BONUS * 0.7 * 100) / 100;
        finalScore = Math.min(0.99, combinedVisual + bonus);
        ocrBoosted = true;
      }
    }

    if (finalScore > bestScore) {
      secondBestScore = bestScore;
      secondBestProduct = bestProduct;

      bestScore = finalScore;
      bestRawScore = combinedVisual;
      bestVisualSim = maxVisualSim;
      bestStructSim = maxStructSim;
      bestOrbSim = maxOrbSim;
      bestProduct = entry.product;
      bestOcrBoosted = ocrBoosted;
    } else if (finalScore > secondBestScore) {
      secondBestScore = finalScore;
      secondBestProduct = entry.product;
    }
  }

  const margin = compiledIndex.entries.length >= 2 ? bestScore - secondBestScore : 1;
  const ambiguousMargin =
    compiledIndex.entries.length >= 2 &&
    bestScore >= effectiveThreshold &&
    bestScore < AMBIGUITY_BYPASS_SCORE &&
    !bestOcrBoosted &&
    margin < AMBIGUITY_MARGIN_MIN;

  const matchedProduct =
    bestProduct && bestScore >= effectiveThreshold && !ambiguousMargin
      ? bestProduct
      : null;

  return {
    matchedProduct,
    bestProduct,
    bestScore,
    bestRawScore,
    bestVisualSim,
    bestStructSim,
    bestOrbSim,
    secondBestProduct,
    secondBestScore,
    margin,
    ambiguousMargin,
    bestOcrBoosted,
  };
}

/**
 * Pipeline híbrido simétrico en vivo (< 45 ms):
 * - Nivel 1 determinista: `BarcodeDetector` nativo O(1) contra SKU.
 * - Nivel 2 Pasada 1: Contorno + rectificación de perspectiva (`detectAndRectifyProductView`)
 *   + CLAHE CIELAB + MobileNetV3 + 64D LAB/HOG + ORB-128.
 * - Nivel 2 Pasada 2: Fallback central (`FALLBACK_ROI_RATIO = 0.68`) cuando baja saliencia o sin match.
 */
export async function analyzeFrameForProduct(
  videoElement,
  catalogProducts = [],
  { ocrTokens = [], debug = false } = {}
) {
  if (!videoElement) {
    return {
      matchedProduct: null,
      confidence: 0,
      boundingBox: null,
      isAutoCropped: false,
      matchSource: null,
      detectedBarcode: null,
      unregisteredBarcode: null,
      liveEmbedding: null,
      ocrBoosted: false,
      avgLuminance: 128,
      isLowLight: false,
      effectiveThreshold: IDENTIFY_THRESHOLD,
      debugInfo: null,
    };
  }

  const t0 =
    typeof performance !== 'undefined' ? performance.now() : Date.now();
  const compiledIndex = buildCatalogVisionIndex(catalogProducts);

  // 1) Nivel 1: Lectura nativa ultrarrápida de código de barras / QR
  const barcodeHit = await detectBarcodeInSource(videoElement);
  if (barcodeHit) {
    const skuMatch = compiledIndex.barcodeMap.get(barcodeHit.normalized) || null;
    if (skuMatch) {
      const box = {
        originX: (1 - GUIDED_ROI_RATIO) * 0.5,
        originY: (1 - GUIDED_ROI_RATIO) * 0.5,
        width: GUIDED_ROI_RATIO,
        height: GUIDED_ROI_RATIO,
      };
      return {
        matchedProduct: skuMatch,
        confidence: 0.99,
        rawVisualScore: 0.99,
        boundingBox: box,
        isAutoCropped: false,
        matchSource: 'barcode',
        detectedBarcode: barcodeHit,
        unregisteredBarcode: null,
        liveEmbedding: null,
        ocrBoosted: false,
        avgLuminance: 128,
        isLowLight: false,
        effectiveThreshold: IDENTIFY_THRESHOLD,
        debugInfo: debug
          ? {
              latencyMs: Math.round(
                (typeof performance !== 'undefined'
                  ? performance.now()
                  : Date.now()) - t0
              ),
              method: 'barcode',
              quadInSource: null,
              boundingBox: box,
              sharpnessScore: 100,
              avgLuminance: 128,
              semanticSim: 0.99,
              structuralSim: 0,
              orbSim: 0,
              secondBestName: null,
              margin: 1,
              ambiguousMargin: false,
              normalizedPreviewUrl: null,
            }
          : null,
      };
    }
  }

  // 2) Nivel 2 Pasada 1: Detección geométrica / rectificación + máscara de mano + CLAHE CIELAB
  const { canvas: cCanvas, ctx: cCtx } = getCropCanvasAndCtx();
  const rectRes = detectAndRectifyProductView(videoElement, {
    outCanvas: cCanvas,
    outCtx: cCtx,
    roiRatio: LEARN_CAPTURE_ROI_RATIO,
    fastLiveMode: true,
    includeHandOverlay: debug,
  });

  if (!rectRes) {
    return {
      matchedProduct: null,
      confidence: 0,
      boundingBox: null,
      isAutoCropped: false,
      matchSource: null,
      detectedBarcode: null,
      unregisteredBarcode: barcodeHit || null,
      liveEmbedding: null,
      ocrBoosted: false,
      avgLuminance: 128,
      isLowLight: false,
      effectiveThreshold: IDENTIFY_THRESHOLD,
      debugInfo: null,
    };
  }

  const sharpInfo = debug ? measureCanvasSharpness(cCanvas) : null;

  const embedder = await getImageEmbedder();
  if (!embedder || compiledIndex.entries.length === 0) {
    const quickImg = cCtx.getImageData(0, 0, CROP_SIZE, CROP_SIZE);
    const avgLuma = computeAverageLuminance(quickImg, {
      stride: 8,
      ignoreNeutralBg: rectRes.wasWarped,
    });
    return {
      matchedProduct: null,
      confidence: 0,
      boundingBox: rectRes.normalizedSourceBox,
      isAutoCropped: rectRes.method !== 'guided_center',
      matchSource: null,
      detectedBarcode: null,
      unregisteredBarcode: barcodeHit || null,
      liveEmbedding: null,
      ocrBoosted: false,
      avgLuminance: avgLuma,
      isLowLight: avgLuma < LOW_LIGHT_LUMA_THRESHOLD,
      effectiveThreshold:
        IDENTIFY_THRESHOLD +
        (avgLuma < LOW_LIGHT_LUMA_THRESHOLD ? -LOW_LIGHT_THRESHOLD_DELTA : 0),
      debugInfo: debug
        ? {
            latencyMs: Math.round(
              (typeof performance !== 'undefined'
                ? performance.now()
                : Date.now()) - t0
            ),
            method: rectRes.method,
            quadInSource: rectRes.quadInSource,
            quadInRoi: rectRes.quadNormalized,
            cropBoxInRoi: rectRes.cropBox,
            boundingBox: rectRes.normalizedSourceBox,
            sharpnessScore: sharpInfo?.sharpnessScore ?? 0,
            avgLuminance: avgLuma,
            handAreaRatio: rectRes.handAreaRatio || 0,
            handBorderOverlapRatio: rectRes.handBorderOverlapRatio || 0,
            handOverlayUrl: rectRes.handOverlayUrl || null,
            semanticSim: 0,
            structuralSim: 0,
            orbSim: 0,
            secondBestName: null,
            margin: 0,
            ambiguousMargin: false,
            normalizedPreviewUrl: null,
          }
        : null,
    };
  }

  let pass1Features = null;
  try {
    pass1Features = preprocessAndExtractLiveFeatures(embedder, cCanvas, cCtx, {
      saliencyInfo: rectRes.saliencyInfo,
      wasWarped: rectRes.wasWarped,
      capturePreview: debug,
    });
  } catch {
    return {
      matchedProduct: null,
      confidence: 0,
      boundingBox: rectRes.normalizedSourceBox,
      isAutoCropped: rectRes.method !== 'guided_center',
      matchSource: null,
      detectedBarcode: null,
      unregisteredBarcode: barcodeHit || null,
      liveEmbedding: null,
      ocrBoosted: false,
      avgLuminance: 128,
      isLowLight: false,
      effectiveThreshold: IDENTIFY_THRESHOLD,
      debugInfo: null,
    };
  }

  if (!pass1Features?.vectorF32) {
    return {
      matchedProduct: null,
      confidence: 0,
      boundingBox: rectRes.normalizedSourceBox,
      isAutoCropped: rectRes.method !== 'guided_center',
      matchSource: null,
      detectedBarcode: null,
      unregisteredBarcode: barcodeHit || null,
      liveEmbedding: null,
      ocrBoosted: false,
      avgLuminance: pass1Features?.avgLuminance ?? 128,
      isLowLight: Boolean(pass1Features?.isLowLight),
      effectiveThreshold:
        IDENTIFY_THRESHOLD + (pass1Features?.thresholdDelta || 0),
      debugInfo: null,
    };
  }

  const handOcclusionScore = Math.max(
    (pass1Features.handInCropRatio || 0) * 1.4,
    (rectRes.handBorderOverlapRatio || 0) * 0.75,
    (rectRes.handAreaRatio || 0) * 0.85
  );
  const activeWeights = computeDynamicOcclusionWeights(handOcclusionScore);

  let effectiveThreshold = IDENTIFY_THRESHOLD + pass1Features.thresholdDelta;
  let winner = scoreCompiledCatalog(
    compiledIndex,
    pass1Features.vectorF32,
    pass1Features.structuralVector,
    pass1Features.orbSignature,
    ocrTokens,
    effectiveThreshold,
    { handOcclusionScore }
  );
  let winningVectorF32 = pass1Features.vectorF32;
  let avgLuminance = pass1Features.avgLuminance;
  let isLowLight = pass1Features.isLowLight;
  let winningBox = rectRes.normalizedSourceBox;
  let winningQuad = rectRes.quadInSource;
  let winningQuadInRoi = rectRes.quadNormalized;
  let winningCropBoxInRoi = rectRes.cropBox;
  let winningMethod = rectRes.method;
  let winningPreviewUrl = pass1Features.normalizedPreviewUrl;
  let usedAutoCrop = rectRes.method !== 'guided_center';

  // Pasada 2a (Oclusión por mano): recorte central más cerrado (0.50) alejado de los dedos laterales
  if (activeWeights.isHandOccluded && winner.bestScore < 0.84) {
    const tightCrop = cropGuidedRoiToCanvas(videoElement, {
      roiRatio: TIGHT_OCCLUSION_ROI_RATIO,
      targetPair: getFallbackCropCanvasAndCtx(),
    });
    if (tightCrop) {
      try {
        const tightFeatures = preprocessAndExtractLiveFeatures(
          embedder,
          tightCrop.cropCanvas,
          tightCrop.cropCtx,
          { capturePreview: debug }
        );
        if (tightFeatures?.vectorF32) {
          const thrTight = IDENTIFY_THRESHOLD + tightFeatures.thresholdDelta;
          const resTight = scoreCompiledCatalog(
            compiledIndex,
            tightFeatures.vectorF32,
            tightFeatures.structuralVector,
            tightFeatures.orbSignature,
            ocrTokens,
            thrTight,
            { handOcclusionScore }
          );
          if (resTight.bestScore > winner.bestScore) {
            winner = resTight;
            winningVectorF32 = tightFeatures.vectorF32;
            effectiveThreshold = thrTight;
            avgLuminance = tightFeatures.avgLuminance;
            isLowLight = tightFeatures.isLowLight;
            winningBox = tightCrop.normalizedBox;
            winningQuad = null;
            winningQuadInRoi = null;
            winningCropBoxInRoi = null;
            winningMethod = 'tight_center_hand';
            winningPreviewUrl =
              tightFeatures.normalizedPreviewUrl || winningPreviewUrl;
            usedAutoCrop = true;
          }
        }
      } catch {
        // Conservar Pasada 1 si falla recorte cerrado
      }
    }
  } else {
    // Pasada 2b rápida (marco central fijo 0.68) si baja saliencia o sin coincidencia
    const shouldRunCentralFallback =
      rectRes.isLowSaliency ||
      (!winner.matchedProduct &&
        (rectRes.wasWarped || rectRes.cropBox.width < 0.8));

    if (shouldRunCentralFallback) {
      const centralCrop = cropGuidedRoiToCanvas(videoElement, {
        roiRatio: FALLBACK_ROI_RATIO,
        targetPair: getFallbackCropCanvasAndCtx(),
      });
      if (centralCrop) {
        try {
          const pass2Features = preprocessAndExtractLiveFeatures(
            embedder,
            centralCrop.cropCanvas,
            centralCrop.cropCtx,
            { capturePreview: debug }
          );
          if (pass2Features?.vectorF32) {
            const thr2 = IDENTIFY_THRESHOLD + pass2Features.thresholdDelta;
            const res2 = scoreCompiledCatalog(
              compiledIndex,
              pass2Features.vectorF32,
              pass2Features.structuralVector,
              pass2Features.orbSignature,
              ocrTokens,
              thr2,
              { handOcclusionScore }
            );
            if (res2.bestScore > winner.bestScore) {
              winner = res2;
              winningVectorF32 = pass2Features.vectorF32;
              effectiveThreshold = thr2;
              avgLuminance = pass2Features.avgLuminance;
              isLowLight = pass2Features.isLowLight;
              winningBox = centralCrop.normalizedBox;
              winningQuad = null;
              winningQuadInRoi = null;
              winningCropBoxInRoi = null;
              winningMethod = 'central_fallback';
              winningPreviewUrl =
                pass2Features.normalizedPreviewUrl || winningPreviewUrl;
              usedAutoCrop = false;
            }
          }
        } catch {
          // Conservar resultado de Pasada 1 si falla Pasada 2
        }
      }
    }
  }

  const matched = winner.matchedProduct;
  const shouldReturnLiveEmbedding =
    matched !== null &&
    winner.bestRawScore >= ADAPTIVE_MIN_SIM &&
    winner.bestRawScore <= ADAPTIVE_MAX_SIM;

  return {
    matchedProduct: matched,
    confidence: winner.bestScore,
    rawVisualScore: winner.bestRawScore,
    boundingBox: winningBox,
    isAutoCropped: usedAutoCrop,
    rectificationMethod: winningMethod,
    matchSource: matched ? 'vision' : null,
    detectedBarcode: null,
    unregisteredBarcode: matched ? null : barcodeHit || null,
    liveEmbedding: shouldReturnLiveEmbedding
      ? l2Normalize(winningVectorF32)
      : null,
    ocrBoosted: matched ? winner.bestOcrBoosted : false,
    avgLuminance,
    isLowLight,
    effectiveThreshold,
    debugInfo: debug
      ? {
          latencyMs: Math.round(
            (typeof performance !== 'undefined'
              ? performance.now()
              : Date.now()) - t0
          ),
          method: winningMethod,
          quadInSource: winningQuad,
          quadInRoi: winningQuadInRoi,
          cropBoxInRoi: winningCropBoxInRoi,
          boundingBox: winningBox,
          sharpnessScore: sharpInfo?.sharpnessScore ?? 0,
          avgLuminance,
          handAreaRatio: rectRes.handAreaRatio || 0,
          handBorderOverlapRatio: rectRes.handBorderOverlapRatio || 0,
          handOcclusionScore,
          handOverlayUrl: rectRes.handOverlayUrl || null,
          visualWeight: activeWeights.visualWeight,
          semanticSim: winner.bestVisualSim,
          structuralSim: winner.bestStructSim,
          orbSim: winner.bestOrbSim,
          candidateName: winner.bestProduct?.name || null,
          secondBestName: winner.secondBestProduct?.name || null,
          secondBestScore: winner.secondBestScore,
          margin: winner.margin,
          ambiguousMargin: winner.ambiguousMargin,
          normalizedPreviewUrl: winningPreviewUrl,
        }
      : null,
  };
}

/**
 * Alias de identificación directa.
 */
export async function identifyProduct(sourceElement, catalogProducts = []) {
  return analyzeFrameForProduct(sourceElement, catalogProducts);
}

/**
 * Evalúa si un frame en vivo dentro del ROI cumple nitidez normalizada (Laplaciano + Tenengrad),
 * estabilidad temporal (Zero-GC ping-pong) y novedad angular respecto a capturas anteriores.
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
    inspectGeometry = false,
  } = {}
) {
  const cropped = cropGuidedRoiToCanvas(videoElement, {
    roiRatio: GUIDED_ROI_RATIO,
  });
  if (!cropped) {
    return {
      status: 'no_frame',
      boundingBox: null,
      focusMetrics: null,
      geometryPreview: null,
      sample: null,
      avgLuminance: 128,
      isLowLight: false,
    };
  }

  const rawImg = cropped.cropCtx.getImageData(0, 0, CROP_SIZE, CROP_SIZE);
  const avgLuminance = computeAverageLuminance(rawImg, { stride: 8 });
  const isLowLight = avgLuminance < LOW_LIGHT_LUMA_THRESHOLD;

  const focusMetrics = analyzeCropFocusAndStability(
    cropped.cropCanvas,
    prevGrayRef
  );

  const geometryPreview = inspectLiveGeometryPreview(videoElement, {
    roiRatio: LEARN_CAPTURE_ROI_RATIO,
    includeHandOverlay: inspectGeometry,
  });
  const handBorderRatio = geometryPreview?.handBorderOverlapRatio || 0;
  const handAreaRatio = geometryPreview?.handAreaRatio || 0;
  const handGripWarning =
    handBorderRatio >= HAND_GRIP_WARNING_BORDER_RATIO || handAreaRatio >= 0.26;

  const embedder = await getImageEmbedder();
  if (!embedder) {
    return {
      status: 'loading',
      boundingBox: cropped.normalizedBox,
      focusMetrics,
      geometryPreview,
      handGripWarning,
      handBorderRatio,
      handAreaRatio,
      sample: null,
      avgLuminance,
      isLowLight,
    };
  }

  if (focusMetrics && !focusMetrics.isFocused) {
    return {
      status: 'unfocused',
      boundingBox: cropped.normalizedBox,
      focusMetrics,
      geometryPreview,
      handGripWarning,
      handBorderRatio,
      handAreaRatio,
      sample: null,
      avgLuminance,
      isLowLight,
    };
  }

  if (focusMetrics && !focusMetrics.isSteady) {
    return {
      status: 'unstable',
      boundingBox: cropped.normalizedBox,
      focusMetrics,
      geometryPreview,
      handGripWarning,
      handBorderRatio,
      handAreaRatio,
      sample: null,
      avgLuminance,
      isLowLight,
    };
  }

  if (skipEmbedding) {
    return {
      status: 'ready',
      boundingBox: cropped.normalizedBox,
      focusMetrics,
      geometryPreview,
      handGripWarning,
      handBorderRatio,
      handAreaRatio,
      vector: null,
      sample: null,
      avgLuminance,
      isLowLight,
    };
  }

  let vectorF32 = null;
  let bundle = null;
  try {
    if (skipThumb) {
      const features = preprocessAndExtractLiveFeatures(
        embedder,
        cropped.cropCanvas,
        cropped.cropCtx
      );
      vectorF32 = features.vectorF32;
    } else {
      bundle = extractAugmentedReferenceBundle(
        embedder,
        cropped.cropCanvas,
        cropped.cropCtx
      );
      vectorF32 = bundle?.embedding
        ? toNormalizedFloat32Array(bundle.embedding)
        : null;
    }
  } catch {
    return {
      status: 'no_object',
      boundingBox: cropped.normalizedBox,
      focusMetrics,
      geometryPreview,
      handGripWarning,
      handBorderRatio,
      handAreaRatio,
      sample: null,
      avgLuminance,
      isLowLight,
    };
  }

  if (!vectorF32) {
    return {
      status: 'no_object',
      boundingBox: cropped.normalizedBox,
      focusMetrics,
      geometryPreview,
      handGripWarning,
      handBorderRatio,
      handAreaRatio,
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
      const prevF32 = toNormalizedFloat32Array(prev);
      if (!prevF32) continue;
      const sim = dotProductFloat32(vectorF32, prevF32);
      if (sim > highestSim) highestSim = sim;
    }
    if (highestSim >= maxSimilarity) {
      return {
        status: 'same_angle',
        boundingBox: cropped.normalizedBox,
        focusMetrics,
        geometryPreview,
        handGripWarning,
        handBorderRatio,
        handAreaRatio,
        vector: l2Normalize(vectorF32),
        sample: null,
        avgLuminance,
        isLowLight,
      };
    }
  }

  return {
    status: 'ready',
    boundingBox: cropped.normalizedBox,
    focusMetrics,
    geometryPreview,
    handGripWarning,
    handBorderRatio,
    handAreaRatio,
    vector: bundle?.embedding || l2Normalize(vectorF32),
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
            ...(bundle.orb_sig ? { orb_sig: bundle.orb_sig } : {}),
            thumb: bundle.thumb,
            isolated: false,
            segmented: false,
            created_at: new Date().toISOString(),
          },
  };
}

/**
 * Captura un lado en `Aprender` con verificación previa de nitidez (reintento breve de 55 ms
 * si el frame exacto salió movido) + rectificación automática de perspectiva + CLAHE CIELAB.
 */
export async function captureManualReferenceShot(
  videoElement,
  { angleLabel = 'Frontal (0°)', cropMode = 'auto', waitForSharpness = true } = {}
) {
  if (!videoElement) return null;

  if (waitForSharpness && videoElement.videoWidth && cropMode !== 'full') {
    const preCrop = cropGuidedRoiToCanvas(videoElement, {
      roiRatio: GUIDED_ROI_RATIO,
    });
    if (preCrop) {
      const sharp = measureCanvasSharpness(preCrop.cropCanvas);
      if (sharp.sharpnessScore < DEFAULT_MIN_SHARPNESS_SCORE) {
        await new Promise((resolve) => setTimeout(resolve, 60));
      }
    }
  }

  return buildReferenceSampleFromSource(videoElement, {
    angle: angleLabel,
    cropMode,
  });
}

// Compatibilidad: conservar alias exportado
export { autoCropFocusedObject };
