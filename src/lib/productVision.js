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
  computeAverageLuminance,
  preprocessFrameForVision,
  applySyntheticExposureVariant,
  autoCropFocusedObject,
  suppressResidualBackground,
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
  dotProductFloat32,
  buildCatalogVisionIndex,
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
export const GUIDED_ROI_RATIO = 0.62;
export const FALLBACK_ROI_RATIO = 0.68;
export const THUMB_QUALITY = 0.72;

export const SOBEL_ROI_SIZE = 64;
export const MIN_SOBEL_EDGE_SCORE = 11.5;
export const MAX_STABLE_MOTION_DIFF = 6.8;
export const ABORT_COUNTDOWN_MOTION_DIFF = 10.5;

const STRUCTURAL_BLEND_WEIGHT = 0.18;
const VISUAL_BLEND_WEIGHT = 1 - STRUCTURAL_BLEND_WEIGHT; // 0.82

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

const SOBEL_PIXELS = SOBEL_ROI_SIZE * SOBEL_ROI_SIZE;
const focusGrayBuf = new Uint8Array(SOBEL_PIXELS);
const motionGrayBufA = new Uint8Array(SOBEL_PIXELS);
const motionGrayBufB = new Uint8Array(SOBEL_PIXELS);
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
 * Eliminados efficientdet_lite0 y magic_touch del flujo para máxima fluidez y cero lag en Android.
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
 * Cero copias intermedias en memoria.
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

/**
 * Calcula nitidez mediante operador Sobel 3x3 y estabilidad temporal (Zero-GC ping-pong)
 * directamente sobre `cropCanvas` (224x224).
 */
export function analyzeCropFocusAndStability(
  cropCanvasEl,
  prevGrayRef = null
) {
  if (!cropCanvasEl) return null;
  const totalPixels = SOBEL_PIXELS;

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
    if (prevGray && prevGray.length === totalPixels) {
      motionDiff = motionSum / totalPixels;
    }
  }

  // 2. Nitidez Sobel 3x3 sobre la misma vista 64x64
  const { ctx: fCtx } = getFocusCanvasAndCtx();
  let edgeScore = 0;
  if (fCtx) {
    fCtx.drawImage(cropCanvasEl, 0, 0, SOBEL_ROI_SIZE, SOBEL_ROI_SIZE);
    const { data } = fCtx.getImageData(0, 0, SOBEL_ROI_SIZE, SOBEL_ROI_SIZE);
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
    edgeScore = edgeCount > 0 ? edgeSum / edgeCount : 0;
  }

  return {
    edgeScore,
    motionDiff,
    isFocused: edgeScore >= MIN_SOBEL_EDGE_SCORE,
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

/**
 * Un único `getImageData` sobre `cropCanvas` (224x224) + supresión suave de esquinas si hay máscara
 * + normalización proporcional RGB + vector MobileNetV3 Float32Array + descriptor 64D.
 */
function preprocessAndExtractLiveFeatures(
  embedder,
  cropCanvasEl,
  cropCtxEl,
  { saliencyInfo = null } = {}
) {
  const imgData = cropCtxEl.getImageData(0, 0, CROP_SIZE, CROP_SIZE);
  if (saliencyInfo && !saliencyInfo.isLowSaliency) {
    suppressResidualBackground(imgData, saliencyInfo);
  }
  const prep = preprocessFrameForVision(imgData, {
    ignoreNeutralBg: false,
    computeStructural: true,
  });
  cropCtxEl.putImageData(prep.imageData, 0, 0);
  const vectorF32 = extractEmbeddingFloat32(embedder, cropCanvasEl);
  return {
    vectorF32,
    structuralVector: prep.structuralVector,
    avgLuminance: prep.avgLuminance,
    isLowLight: prep.isLowLight,
    thresholdDelta: prep.thresholdDelta,
    edgeEnergy: prep.edgeEnergy,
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
 * Extrae para un lado capturado en `Aprender` / `Almacén`:
 * - Miniatura WebP natural (recortada pero sin atenuar esquinas ni normalizar brillo)
 * - Supresión suave de esquinas de fondo + embedding principal normalizado + `structural_vec` 64D
 * - 2 variantes sintéticas de exposición ('dark' sombra y 'bright' alta luz) sobre el mismo recorte
 */
function extractAugmentedReferenceBundle(
  embedder,
  cropCanvasEl,
  cropCtxEl,
  { saliencyInfo = null } = {}
) {
  const thumb = encodeThumbFromCanvas(cropCanvasEl);
  const rawCropImgData = cropCtxEl.getImageData(0, 0, CROP_SIZE, CROP_SIZE);
  if (saliencyInfo && !saliencyInfo.isLowSaliency) {
    suppressResidualBackground(rawCropImgData, saliencyInfo);
  }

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
    ignoreNeutralBg: false,
    computeStructural: true,
  });
  cropCtxEl.putImageData(mainPrep.imageData, 0, 0);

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
          { ignoreNeutralBg: false }
        );
        preprocessFrameForVision(variantImgData, {
          ignoreNeutralBg: false,
          computeStructural: false,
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
    thumb,
    avgLuminance: mainPrep.avgLuminance,
    isLowLight: mainPrep.isLowLight,
  };
}

/**
 * Construye una muestra visual (auto-recorte por saliencia o encuadre completo)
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

  let saliencyInfo = null;
  let autoCroppedFlag = false;

  if (cropMode === 'full') {
    cCtx.drawImage(fullSnap.cropCanvas, 0, 0, CROP_SIZE, CROP_SIZE);
  } else {
    const autoRes = autoCropFocusedObject(sourceEl, {
      outCanvas: cCanvas,
      outCtx: cCtx,
      applyNeutralSuppression: false,
    });
    if (!autoRes) return null;
    saliencyInfo = autoRes.saliencyInfo;
    autoCroppedFlag = !autoRes.isLowSaliency;
  }

  let bundle = null;
  try {
    bundle = extractAugmentedReferenceBundle(embedder, cCanvas, cCtx, {
      saliencyInfo,
    });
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
    isolated: autoCroppedFlag,
    segmented: false,
    _cropMode: cropMode === 'full' ? 'full' : 'auto',
    _fullFrameThumb: fullFrameThumb,
    created_at: new Date().toISOString(),
  };
}

/**
 * Extrae una muestra visual completa desde una imagen subida o video (auto-recorte activado).
 */
export async function extractProductReferenceFromSource(
  sourceEl,
  { angle = 'Frontal (0°)', cropMode = 'auto' } = {}
) {
  return buildReferenceSampleFromSource(sourceEl, { angle, cropMode });
}

/**
 * Recalcula embeddings, variantes sintéticas de luz y miniatura al alternar
 * entre 'auto' (saliencia) y 'full' (encuadre completo) sin volver a tomar la foto.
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
 * Pipeline híbrido en vivo (<40 ms):
 * - Nivel 1 determinista: `BarcodeDetector` nativo con búsqueda O(1) en `barcodeMap` del catálogo.
 *   Si encuentra un SKU registrado, retorna de inmediato con confianza 0.99 sin invocar TFLite.
 *   Si decodifica un código no registrado en el catálogo, lo reporta en `unregisteredBarcode`.
 * - Nivel 2 visual: MobileNetV3-Small sobre ROI cuadrado calibrado (`GUIDED_ROI_RATIO = 0.62`),
 *   LUT proporcional preservadora de matiz RGB, `dotProductFloat32` Zero-GC (`0.82 * visual +
 *   0.18 * structural`), bono OCR en banda intermedia y ajuste `-0.03` si `Y_avg < 75`.
 */
function scoreCompiledCatalog(
  compiledIndex,
  liveVectorF32,
  liveStructuralF32,
  ocrTokens,
  effectiveThreshold
) {
  const hasOcr = Array.isArray(ocrTokens) && ocrTokens.length > 0;
  let bestProduct = null;
  let bestScore = 0;
  let bestRawScore = 0;
  let bestOcrBoosted = false;

  for (let eIdx = 0; eIdx < compiledIndex.entries.length; eIdx += 1) {
    const entry = compiledIndex.entries[eIdx];
    const refVectors = entry.refVectors;
    let maxVisualSim = 0;

    for (let i = 0; i < refVectors.length; i += 1) {
      const sim = dotProductFloat32(liveVectorF32, refVectors[i]);
      if (sim > maxVisualSim) maxVisualSim = sim;
    }

    let combinedVisual = maxVisualSim;
    if (liveStructuralF32 && entry.structVectors.length > 0) {
      let maxStructSim = 0;
      for (let i = 0; i < entry.structVectors.length; i += 1) {
        const sSim = dotProductFloat32(liveStructuralF32, entry.structVectors[i]);
        if (sSim > maxStructSim) maxStructSim = sSim;
      }
      if (maxStructSim > 0) {
        combinedVisual =
          VISUAL_BLEND_WEIGHT * maxVisualSim +
          STRUCTURAL_BLEND_WEIGHT * maxStructSim;
      }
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
      bestScore = finalScore;
      bestRawScore = combinedVisual;
      bestProduct = entry.product;
      bestOcrBoosted = ocrBoosted;
    }
  }

  const matchedProduct =
    bestProduct && bestScore >= effectiveThreshold ? bestProduct : null;

  return {
    matchedProduct,
    bestScore,
    bestRawScore,
    bestOcrBoosted,
  };
}

/**
 * Pipeline híbrido simétrico en vivo:
 * - Nivel 1 determinista: `BarcodeDetector` nativo con búsqueda O(1) en `barcodeMap`.
 * - Nivel 2 Pasada 1: Auto-Recorte Inteligente por Saliencia (`autoCropFocusedObject`)
 *   + supresión suave de esquinas + LUT proporcional + MobileNetV3 (`0.82 * visual + 0.18 * structural`).
 * - Nivel 2 Pasada 2 (fallback rápido): Si la saliencia es baja o no hubo match y el auto-recorte
 *   fue estrecho (<80%), evalúa el recorte central fijo (`FALLBACK_ROI_RATIO = 0.68`) y conserva la mejor similitud.
 */
export async function analyzeFrameForProduct(
  videoElement,
  catalogProducts = [],
  { ocrTokens = [] } = {}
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
    };
  }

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
      };
    }
  }

  // 2) Nivel 2 Pasada 1: Auto-recorte por saliencia en canvas preasignado 224x224
  const { canvas: cCanvas, ctx: cCtx } = getCropCanvasAndCtx();
  const autoRes = autoCropFocusedObject(videoElement, {
    outCanvas: cCanvas,
    outCtx: cCtx,
    applyNeutralSuppression: false,
  });

  if (!autoRes) {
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
    };
  }

  const embedder = await getImageEmbedder();
  if (!embedder || compiledIndex.entries.length === 0) {
    const quickImg = cCtx.getImageData(0, 0, CROP_SIZE, CROP_SIZE);
    const avgLuma = computeAverageLuminance(quickImg, { stride: 8 });
    return {
      matchedProduct: null,
      confidence: 0,
      boundingBox: autoRes.normalizedSourceBox,
      isAutoCropped: !autoRes.isLowSaliency,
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
    };
  }

  let pass1Features = null;
  try {
    pass1Features = preprocessAndExtractLiveFeatures(embedder, cCanvas, cCtx, {
      saliencyInfo: autoRes.saliencyInfo,
    });
  } catch {
    return {
      matchedProduct: null,
      confidence: 0,
      boundingBox: autoRes.normalizedSourceBox,
      isAutoCropped: !autoRes.isLowSaliency,
      matchSource: null,
      detectedBarcode: null,
      unregisteredBarcode: barcodeHit || null,
      liveEmbedding: null,
      ocrBoosted: false,
      avgLuminance: 128,
      isLowLight: false,
      effectiveThreshold: IDENTIFY_THRESHOLD,
    };
  }

  if (!pass1Features?.vectorF32) {
    return {
      matchedProduct: null,
      confidence: 0,
      boundingBox: autoRes.normalizedSourceBox,
      isAutoCropped: !autoRes.isLowSaliency,
      matchSource: null,
      detectedBarcode: null,
      unregisteredBarcode: barcodeHit || null,
      liveEmbedding: null,
      ocrBoosted: false,
      avgLuminance: pass1Features?.avgLuminance ?? 128,
      isLowLight: Boolean(pass1Features?.isLowLight),
      effectiveThreshold:
        IDENTIFY_THRESHOLD + (pass1Features?.thresholdDelta || 0),
    };
  }

  let effectiveThreshold = IDENTIFY_THRESHOLD + pass1Features.thresholdDelta;
  let winner = scoreCompiledCatalog(
    compiledIndex,
    pass1Features.vectorF32,
    pass1Features.structuralVector,
    ocrTokens,
    effectiveThreshold
  );
  let winningVectorF32 = pass1Features.vectorF32;
  let avgLuminance = pass1Features.avgLuminance;
  let isLowLight = pass1Features.isLowLight;
  let winningBox = autoRes.normalizedSourceBox;
  let usedAutoCrop = !autoRes.isLowSaliency;

  // Pasada 2 rápida (marco central fijo 0.68) si baja saliencia o auto-recorte muy cerrado sin match
  const shouldRunCentralFallback =
    autoRes.isLowSaliency ||
    (!winner.matchedProduct && autoRes.cropBox.width < 0.8);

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
          centralCrop.cropCtx
        );
        if (pass2Features?.vectorF32) {
          const thr2 = IDENTIFY_THRESHOLD + pass2Features.thresholdDelta;
          const res2 = scoreCompiledCatalog(
            compiledIndex,
            pass2Features.vectorF32,
            pass2Features.structuralVector,
            ocrTokens,
            thr2
          );
          if (res2.bestScore > winner.bestScore) {
            winner = res2;
            winningVectorF32 = pass2Features.vectorF32;
            effectiveThreshold = thr2;
            avgLuminance = pass2Features.avgLuminance;
            isLowLight = pass2Features.isLowLight;
            winningBox = centralCrop.normalizedBox;
            usedAutoCrop = false;
          }
        }
      } catch {
        // Conservar resultado de Pasada 1 si falla Pasada 2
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
  };
}

/**
 * Alias de identificación directa.
 */
export async function identifyProduct(sourceElement, catalogProducts = []) {
  return analyzeFrameForProduct(sourceElement, catalogProducts);
}

/**
 * Evalúa si un frame en vivo dentro del ROI 0.62 cumple Sobel 3x3, estabilidad temporal
 * y novedad angular respecto a capturas anteriores (sin ObjectDetector ni Segmenter).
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
  const cropped = cropGuidedRoiToCanvas(videoElement, {
    roiRatio: GUIDED_ROI_RATIO,
  });
  if (!cropped) {
    return {
      status: 'no_frame',
      boundingBox: null,
      focusMetrics: null,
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

  const embedder = await getImageEmbedder();
  if (!embedder) {
    return {
      status: 'loading',
      boundingBox: cropped.normalizedBox,
      focusMetrics,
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
      vectorF32 = bundle?.embedding ? toNormalizedFloat32Array(bundle.embedding) : null;
    }
  } catch {
    return {
      status: 'no_object',
      boundingBox: cropped.normalizedBox,
      focusMetrics,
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
            thumb: bundle.thumb,
            isolated: false,
            segmented: false,
            created_at: new Date().toISOString(),
          },
  };
}

/**
 * Captura manual/automática de un lado en `Aprender` con auto-recorte inteligente por saliencia:
 * extrae miniatura recortada + embedding normalizado + 2 variantes sintéticas de luz + descriptor 64D.
 */
export async function captureManualReferenceShot(
  videoElement,
  { angleLabel = 'Frontal (0°)', cropMode = 'auto' } = {}
) {
  return buildReferenceSampleFromSource(videoElement, {
    angle: angleLabel,
    cropMode,
  });
}
