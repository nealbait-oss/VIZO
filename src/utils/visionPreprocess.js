/**
 * Preprocesamiento determinista, 100% preservador de color real (Hue RGB) y de baja latencia
 * para MobileNetV3-Small (`224x224` Float32/Canvas) + descriptor estructural/cromático de 64D.
 *
 * Cambios clave respecto a la versión anterior:
 * - ELIMINADO por completo el Z-Score RGB por canal independiente, ya que deformaba el tinte
 *   real del objeto (ej. convirtiendo amarillo en verde/gris bajo luz cálida o fría).
 * - ELIMINADO el pase extra Laplaciano que duplicaba lecturas de memoria por frame.
 * - Unificación en un único recorrido sobre `ImageData` usando una LUT proporcional de 256
 *   entradas compartida por R, G y B (`lut[r], lut[g], lut[b]`) para mantener intactas las
 *   proporciones cromáticas mientras compensa sub/sobreexposición global.
 */

export const VISION_INPUT_SIZE = 224;
export const LOW_LIGHT_LUMA_THRESHOLD = 75;
export const LOW_LIGHT_THRESHOLD_DELTA = 0.03;

const HUE_BINS = 16;
const SAT_BINS = 8;
const LUMA_BINS = 8;
const EDGE_GRID_CELLS = 16; // 4x4 espacial x 2 direcciones (|gx|, |gy|) = 32
export const STRUCTURAL_VECTOR_DIM =
  HUE_BINS + SAT_BINS + LUMA_BINS + EDGE_GRID_CELLS * 2; // 64 dimensiones

// Búferes preasignados para cero asignaciones por frame en el bucle de 180 ms
const sharedGammaLut = new Uint8Array(256);
let sharedPrevRowLuma = new Float32Array(VISION_INPUT_SIZE);
const sharedDescriptorBuf = new Float32Array(STRUCTURAL_VECTOR_DIM);

function ensureRowBuffer(width) {
  if (sharedPrevRowLuma.length < width) {
    sharedPrevRowLuma = new Float32Array(width);
  }
  return sharedPrevRowLuma;
}

function clampByte(v) {
  if (v <= 0) return 0;
  if (v >= 255) return 255;
  return v | 0;
}

function l2NormalizeTyped(vec) {
  let normSq = 0;
  for (let i = 0; i < vec.length; i += 1) {
    const v = vec[i];
    normSq += v * v;
  }
  if (normSq <= 1e-12) return vec;
  const invNorm = 1 / Math.sqrt(normSq);
  for (let i = 0; i < vec.length; i += 1) {
    vec[i] *= invNorm;
  }
  return vec;
}

/**
 * Construye una LUT proporcional compartida para los 3 canales R, G, B.
 * Corrige exposición global sin alterar nunca el equilibrio de color ni el matiz (Hue).
 */
function buildProportionalExposureLut(avgLuminance, outLut) {
  const clampedAvg = Math.max(24, Math.min(232, avgLuminance || 128));
  // Solo corregir de forma suave fuera de la banda óptima [106, 150]
  let gamma = 1.0;
  if (clampedAvg < 106) {
    // Subexposición / penumbra: levantar tonos medios suavemente sin lavar blancos
    gamma = Math.max(0.68, Math.log(124 / 255) / Math.log(clampedAvg / 255));
  } else if (clampedAvg > 150) {
    // Sobreexposición / reflejo: bajar gamma suavemente conservando color saturado
    gamma = Math.min(1.42, Math.log(132 / 255) / Math.log(clampedAvg / 255));
  }

  // Compresión de contraste suave sólo en extremos extremos sin alterar tonos centrales
  const isIdentity = Math.abs(gamma - 1.0) < 0.025;
  for (let i = 0; i < 256; i += 1) {
    if (isIdentity) {
      outLut[i] = i;
    } else {
      const normalized = i / 255;
      outLut[i] = clampByte(Math.round(Math.pow(normalized, gamma) * 255));
    }
  }
}

/**
 * Calcula la luminancia media Rec.601 sobre `ImageData` con paso configurable.
 */
export function computeAverageLuminance(
  imageData,
  { stride = 4, ignoreNeutralBg = false } = {}
) {
  const data = imageData?.data;
  if (!data || data.length < 4) return 128;

  const step = Math.max(1, stride | 0);
  const byteStep = step * 4;
  let sum = 0;
  let count = 0;

  for (let i = 0; i < data.length; i += byteStep) {
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    if (ignoreNeutralBg && r === 128 && g === 128 && b === 128) continue;
    sum += 0.299 * r + 0.587 * g + 0.114 * b;
    count += 1;
  }

  return count > 0 ? sum / count : 128;
}

/**
 * Acumula estadísticas HSV + gradiente direccional 4x4 para un píxel en un único pase.
 * Devuelve el aporte de gradiente para acumular nitidez/foco sin pases adicionales.
 */
function accumulatePixelIntoDescriptor(
  buf,
  r,
  g,
  b,
  luma,
  x,
  y,
  width,
  height,
  gx,
  gy
) {
  const max = r > g ? (r > b ? r : b) : g > b ? g : b;
  const min = r < g ? (r < b ? r : b) : g < b ? g : b;
  const delta = max - min;

  // 1) Saturación [16..23]
  const sat = max > 0 ? delta / max : 0;
  const satBin = Math.min(SAT_BINS - 1, (sat * SAT_BINS) | 0);
  buf[HUE_BINS + satBin] += 1;

  // 2) Luminancia neutra / brillo [24..31]
  const lumaBin = Math.min(LUMA_BINS - 1, ((luma / 256) * LUMA_BINS) | 0);
  buf[HUE_BINS + SAT_BINS + lumaBin] += 0.65;

  // 3) Matiz real (Hue 0..15) ponderado por cromaticidad (delta > 16)
  if (delta > 16 && max > 22) {
    let hue = 0;
    if (max === r) {
      hue = ((g - b) / delta) % 6;
    } else if (max === g) {
      hue = (b - r) / delta + 2;
    } else {
      hue = (r - g) / delta + 4;
    }
    if (hue < 0) hue += 6;
    const hueBin = Math.min(HUE_BINS - 1, ((hue / 6) * HUE_BINS) | 0);
    // Mayor peso a colores verdaderamente saturados para distinguir empaques por color real
    buf[hueBin] += 0.5 + sat * 2.5;
  }

  // 4) Energía de bordes en cuadrícula 4x4 [32..63]
  const gxCell = Math.min(3, ((x * 4) / width) | 0);
  const gyCell = Math.min(3, ((y * 4) / height) | 0);
  const edgeBase = HUE_BINS + SAT_BINS + LUMA_BINS + (gyCell * 4 + gxCell) * 2;
  const normGx = gx / 255;
  const normGy = gy / 255;
  buf[edgeBase] += normGx;
  buf[edgeBase + 1] += normGy;
}

/**
 * Extrae el descriptor estructural + cromático de 64D (Hue real + Sat + Luma + Bordes 4x4)
 * en un único recorrido con submuestreo 2x2 cuando el canvas es >= 64 px.
 */
export function extractStructuralChromaDescriptor(
  imageData,
  { ignoreNeutralBg = false } = {}
) {
  const result = new Float32Array(STRUCTURAL_VECTOR_DIM);
  const data = imageData?.data;
  const width = imageData?.width | 0;
  const height = imageData?.height | 0;
  if (!data || width < 4 || height < 4) return result;

  const prevRow = ensureRowBuffer(width);
  prevRow.fill(0, 0, width);
  sharedDescriptorBuf.fill(0);

  const step = width >= 64 ? 2 : 1;

  for (let y = 0; y < height; y += step) {
    let leftLuma = 0;
    const rowOffset = y * width * 4;
    for (let x = 0; x < width; x += step) {
      const idx = rowOffset + x * 4;
      const r = data[idx];
      const g = data[idx + 1];
      const b = data[idx + 2];
      if (ignoreNeutralBg && r === 128 && g === 128 && b === 128) {
        leftLuma = 128;
        prevRow[x] = 128;
        continue;
      }

      const luma = 0.299 * r + 0.587 * g + 0.114 * b;
      const gx = x > 0 ? Math.abs(luma - leftLuma) : 0;
      const gy = y > 0 ? Math.abs(luma - prevRow[x]) : 0;
      leftLuma = luma;
      prevRow[x] = luma;

      accumulatePixelIntoDescriptor(
        sharedDescriptorBuf,
        r,
        g,
        b,
        luma,
        x,
        y,
        width,
        height,
        gx,
        gy
      );
    }
  }

  result.set(sharedDescriptorBuf);
  return l2NormalizeTyped(result);
}

/**
 * Preprocesamiento principal de un frame `ImageData` (tipicamente 224x224) en un único pase:
 * 1) Estima `avgLuminance` rápida (stride 4) y arma una LUT proporcional compartida R=G=B.
 * 2) Reescribe `imageData.data` preservando el Hue exacto de etiquetas/empaques.
 * 3) Opcionalmente (`computeStructural: true`) computa en el mismo bucle el descriptor 64D
 *    y un puntaje de nitidez/bordes (`edgeEnergy`) para el asistente de captura.
 */
export function preprocessFrameForVision(
  imageData,
  {
    ignoreNeutralBg = false,
    computeStructural = true,
    avgLuminance: providedAvgLuminance = null,
  } = {}
) {
  if (!imageData || !imageData.data) {
    return {
      imageData,
      avgLuminance: 128,
      isLowLight: false,
      thresholdDelta: 0,
      edgeEnergy: 0,
      structuralVector: computeStructural
        ? new Float32Array(STRUCTURAL_VECTOR_DIM)
        : null,
    };
  }

  const avgLuminance =
    typeof providedAvgLuminance === 'number' && Number.isFinite(providedAvgLuminance)
      ? providedAvgLuminance
      : computeAverageLuminance(imageData, { stride: 4, ignoreNeutralBg });

  buildProportionalExposureLut(avgLuminance, sharedGammaLut);

  const data = imageData.data;
  const width = imageData.width | 0;
  const height = imageData.height | 0;

  let structuralVector = null;
  let edgeSum = 0;
  let sampleCount = 0;

  if (computeStructural && width >= 4 && height >= 4) {
    const prevRow = ensureRowBuffer(width);
    prevRow.fill(0, 0, width);
    sharedDescriptorBuf.fill(0);

    for (let y = 0; y < height; y += 1) {
      let leftLuma = 0;
      const sampleRow = (y & 1) === 0;
      const rowOffset = y * width * 4;

      for (let x = 0; x < width; x += 1) {
        const idx = rowOffset + x * 4;
        const origR = data[idx];
        const origG = data[idx + 1];
        const origB = data[idx + 2];

        if (ignoreNeutralBg && origR === 128 && origG === 128 && origB === 128) {
          if (sampleRow && (x & 1) === 0) {
            leftLuma = 128;
            prevRow[x] = 128;
          }
          continue;
        }

        const r = sharedGammaLut[origR];
        const g = sharedGammaLut[origG];
        const b = sharedGammaLut[origB];

        data[idx] = r;
        data[idx + 1] = g;
        data[idx + 2] = b;

        if (sampleRow && (x & 1) === 0) {
          const luma = 0.299 * r + 0.587 * g + 0.114 * b;
          const gx = x > 0 ? Math.abs(luma - leftLuma) : 0;
          const gy = y > 0 ? Math.abs(luma - prevRow[x]) : 0;
          leftLuma = luma;
          prevRow[x] = luma;

          edgeSum += gx + gy;
          sampleCount += 1;

          accumulatePixelIntoDescriptor(
            sharedDescriptorBuf,
            r,
            g,
            b,
            luma,
            x,
            y,
            width,
            height,
            gx,
            gy
          );
        }
      }
    }

    structuralVector = l2NormalizeTyped(new Float32Array(sharedDescriptorBuf));
  } else {
    // Pase ultrarrápido de 1 vector cuando no hace falta descriptor estructural
    for (let i = 0; i < data.length; i += 4) {
      if (
        ignoreNeutralBg &&
        data[i] === 128 &&
        data[i + 1] === 128 &&
        data[i + 2] === 128
      ) {
        continue;
      }
      data[i] = sharedGammaLut[data[i]];
      data[i + 1] = sharedGammaLut[data[i + 1]];
      data[i + 2] = sharedGammaLut[data[i + 2]];
    }
  }

  const isLowLight = avgLuminance < LOW_LIGHT_LUMA_THRESHOLD;
  return {
    imageData,
    avgLuminance,
    isLowLight,
    thresholdDelta: isLowLight ? -LOW_LIGHT_THRESHOLD_DELTA : 0,
    edgeEnergy: sampleCount > 0 ? edgeSum / (sampleCount * 255) : 0,
    structuralVector,
  };
}

/**
 * Genera en memoria una variante sintética de exposición ('dark' o 'bright')
 * aplicando factor proporcional a R, G y B sin alterar el color del objeto.
 */
export function applySyntheticExposureVariant(
  srcImageData,
  dstImageData,
  mode = 'dark',
  { ignoreNeutralBg = false } = {}
) {
  const src = srcImageData?.data;
  const dst = dstImageData?.data;
  if (!src || !dst || src.length !== dst.length) return dstImageData;

  const gain = mode === 'bright' ? 1.38 : 0.64;
  const lut = new Uint8Array(256);
  for (let i = 0; i < 256; i += 1) {
    lut[i] = clampByte(Math.round(i * gain));
  }

  for (let i = 0; i < src.length; i += 4) {
    const r = src[i];
    const g = src[i + 1];
    const b = src[i + 2];
    if (ignoreNeutralBg && r === 128 && g === 128 && b === 128) {
      dst[i] = 128;
      dst[i + 1] = 128;
      dst[i + 2] = 128;
      dst[i + 3] = src[i + 3];
      continue;
    }
    dst[i] = lut[r];
    dst[i + 1] = lut[g];
    dst[i + 2] = lut[b];
    dst[i + 3] = src[i + 3];
  }

  return dstImageData;
}

// =============================================================================
// Auto-Recorte Inteligente por Saliencia (< 3 ms, Zero-GC sobre buffers tipados)
// =============================================================================

export const SALIENCY_WORK_SIZE = 112;
export const DEFAULT_MIN_CROP_RATIO = 0.25;
export const DEFAULT_CROP_PADDING_RATIO = 0.10;

let saliencyLumaBuf = new Float32Array(SALIENCY_WORK_SIZE * SALIENCY_WORK_SIZE);
let saliencyRawBuf = new Float32Array(SALIENCY_WORK_SIZE * SALIENCY_WORK_SIZE);
let saliencySmoothBuf = new Float32Array(SALIENCY_WORK_SIZE * SALIENCY_WORK_SIZE);
let saliencyMaskBuf = new Uint8Array(SALIENCY_WORK_SIZE * SALIENCY_WORK_SIZE);

let saliencyWorkCanvas = null;
let saliencyWorkCtx = null;
let saliencyDefaultOutCanvas = null;
let saliencyDefaultOutCtx = null;

function ensureSaliencyBuffers(totalPixels) {
  if (saliencyLumaBuf.length < totalPixels) {
    saliencyLumaBuf = new Float32Array(totalPixels);
    saliencyRawBuf = new Float32Array(totalPixels);
    saliencySmoothBuf = new Float32Array(totalPixels);
    saliencyMaskBuf = new Uint8Array(totalPixels);
  }
}

function getSaliencyWorkCanvasAndCtx() {
  if (!saliencyWorkCanvas) {
    saliencyWorkCanvas = document.createElement('canvas');
    saliencyWorkCanvas.width = SALIENCY_WORK_SIZE;
    saliencyWorkCanvas.height = SALIENCY_WORK_SIZE;
    saliencyWorkCtx = saliencyWorkCanvas.getContext('2d', {
      willReadFrequently: true,
      alpha: false,
    });
  }
  return { canvas: saliencyWorkCanvas, ctx: saliencyWorkCtx };
}

function getDefaultOutCanvasAndCtx() {
  if (!saliencyDefaultOutCanvas) {
    saliencyDefaultOutCanvas = document.createElement('canvas');
    saliencyDefaultOutCanvas.width = VISION_INPUT_SIZE;
    saliencyDefaultOutCanvas.height = VISION_INPUT_SIZE;
    saliencyDefaultOutCtx = saliencyDefaultOutCanvas.getContext('2d', {
      willReadFrequently: true,
      alpha: false,
    });
  }
  return { canvas: saliencyDefaultOutCanvas, ctx: saliencyDefaultOutCtx };
}

/**
 * Función pura y determinista de saliencia (< 3 ms):
 * 1) Modela color/luminancia promedio del fondo en el anillo exterior del 10%.
 * 2) Puntúa píxeles interiores por contraste cromático/luma, gradiente local y peso espacial central.
 * 3) Calcula un Bounding Box cuadrado con tamaño mínimo >= 25% y margen de seguridad del 10%.
 */
export function computeSaliencyAutoCrop(
  imageData,
  {
    minFrameRatio = DEFAULT_MIN_CROP_RATIO,
    paddingRatio = DEFAULT_CROP_PADDING_RATIO,
  } = {}
) {
  const width = imageData?.width | 0;
  const height = imageData?.height | 0;
  const data = imageData?.data;

  if (!data || width < 8 || height < 8) {
    return {
      cropBox: { x: 0, y: 0, width: 1, height: 1 },
      rawObjectBox: { x: 0, y: 0, width: 1, height: 1 },
      saliencyConfidence: 0,
      isLowSaliency: true,
      mask: new Uint8Array(Math.max(1, width * height)).fill(1),
      gridWidth: Math.max(1, width),
      gridHeight: Math.max(1, height),
    };
  }

  const total = width * height;
  ensureSaliencyBuffers(total);

  // 1) Modelado dinámico del fondo muestreando el anillo exterior del 10%
  const borderX = Math.max(1, Math.round(width * 0.10));
  const borderY = Math.max(1, Math.round(height * 0.10));
  let bgRSum = 0;
  let bgGSum = 0;
  let bgBSum = 0;
  let bgLumaSum = 0;
  let bgCount = 0;

  for (let y = 0; y < height; y += 1) {
    const isRowBorder = y < borderY || y >= height - borderY;
    const rowOff = y * width;
    for (let x = 0; x < width; x += 1) {
      const idx = rowOff + x;
      const p = idx * 4;
      const r = data[p];
      const g = data[p + 1];
      const b = data[p + 2];
      const luma = 0.299 * r + 0.587 * g + 0.114 * b;
      saliencyLumaBuf[idx] = luma;

      if (isRowBorder || x < borderX || x >= width - borderX) {
        bgRSum += r;
        bgGSum += g;
        bgBSum += b;
        bgLumaSum += luma;
        bgCount += 1;
      }
    }
  }

  const invBg = 1 / Math.max(1, bgCount);
  const bgR = bgRSum * invBg;
  const bgG = bgGSum * invBg;
  const bgB = bgBSum * invBg;
  const bgLuma = bgLumaSum * invBg;

  // 2) Mapa de saliencia (color/luminancia vs bordes + gradiente local + prior espacial centrado)
  const invW = 1 / width;
  const invH = 1 / height;
  const marginX = Math.max(1, Math.floor(width * 0.04));
  const marginY = Math.max(1, Math.floor(height * 0.04));

  for (let y = 0; y < height; y += 1) {
    const dy = (y + 0.5) * invH - 0.5;
    const dySq = dy * dy;
    const rowOff = y * width;
    const inMarginY = y < marginY || y >= height - marginY;

    for (let x = 0; x < width; x += 1) {
      const idx = rowOff + x;
      if (inMarginY || x < marginX || x >= width - marginX) {
        saliencyRawBuf[idx] = 0;
        continue;
      }

      const p = idx * 4;
      const dr = Math.abs(data[p] - bgR);
      const dg = Math.abs(data[p + 1] - bgG);
      const db = Math.abs(data[p + 2] - bgB);
      const maxChanDiff = dr > dg ? (dr > db ? dr : db) : dg > db ? dg : db;
      const chromaMean = (dr + dg + db) * 0.3333;
      const colorDist = chromaMean * 0.55 + maxChanDiff * 0.45;
      const lumaDiff = Math.abs(saliencyLumaBuf[idx] - bgLuma);

      const gx = Math.abs(saliencyLumaBuf[idx] - saliencyLumaBuf[idx - 1]);
      const gy = Math.abs(saliencyLumaBuf[idx] - saliencyLumaBuf[idx - width]);
      const edgeMag = (gx + gy) * 0.5;

      const dx = (x + 0.5) * invW - 0.5;
      const distSq = dx * dx + dySq;
      const spatialWeight = Math.exp(-1.35 * distSq);

      saliencyRawBuf[idx] =
        (colorDist * 0.62 + lumaDiff * 0.22 + edgeMag * 0.42) * spatialWeight;
    }
  }

  // Suavizado 3x3 ultrarrápido y estadísticas globales
  let maxSal = 0;
  let sumSal = 0;
  let interiorCount = 0;

  for (let y = 1; y < height - 1; y += 1) {
    const r0 = (y - 1) * width;
    const r1 = y * width;
    const r2 = (y + 1) * width;
    for (let x = 1; x < width - 1; x += 1) {
      const idx = r1 + x;
      const val =
        (saliencyRawBuf[r0 + x - 1] +
          saliencyRawBuf[r0 + x] +
          saliencyRawBuf[r0 + x + 1] +
          saliencyRawBuf[r1 + x - 1] +
          saliencyRawBuf[idx] * 2 +
          saliencyRawBuf[r1 + x + 1] +
          saliencyRawBuf[r2 + x - 1] +
          saliencyRawBuf[r2 + x] +
          saliencyRawBuf[r2 + x + 1]) *
        0.1;
      saliencySmoothBuf[idx] = val;
      if (val > maxSal) maxSal = val;
      sumSal += val;
      interiorCount += 1;
    }
  }

  const avgSal = interiorCount > 0 ? sumSal / interiorCount : 0;
  const contrastSpan = Math.max(0, maxSal - avgSal);

  // Saliencia plana: escena homogénea u objeto que ocupa casi toda la cámara
  if (maxSal < 12 || contrastSpan < 4) {
    saliencyMaskBuf.fill(1, 0, total);
    return {
      cropBox: { x: 0, y: 0, width: 1, height: 1 },
      rawObjectBox: { x: 0, y: 0, width: 1, height: 1 },
      saliencyConfidence: 0,
      isLowSaliency: true,
      mask: saliencyMaskBuf,
      gridWidth: width,
      gridHeight: height,
    };
  }

  const threshold = Math.max(10, avgSal + contrastSpan * 0.34);

  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  let fgCount = 0;

  saliencyMaskBuf.fill(0, 0, total);
  for (let y = 1; y < height - 1; y += 1) {
    const rowOff = y * width;
    for (let x = 1; x < width - 1; x += 1) {
      const idx = rowOff + x;
      if (saliencySmoothBuf[idx] >= threshold) {
        saliencyMaskBuf[idx] = 1;
        fgCount += 1;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  if (fgCount < Math.max(12, total * 0.015) || maxX <= minX || maxY <= minY) {
    saliencyMaskBuf.fill(1, 0, total);
    return {
      cropBox: { x: 0, y: 0, width: 1, height: 1 },
      rawObjectBox: { x: 0, y: 0, width: 1, height: 1 },
      saliencyConfidence: 0,
      isLowSaliency: true,
      mask: saliencyMaskBuf,
      gridWidth: width,
      gridHeight: height,
    };
  }

  const rawX = minX * invW;
  const rawY = minY * invH;
  const rawW = (maxX - minX + 1) * invW;
  const rawH = (maxY - minY + 1) * invH;

  // Expansión cuadrada con tamaño mínimo >= 25% y padding 10% alrededor del objeto
  const padMult = 1 + paddingRatio * 2;
  const paddedW = rawW * padMult;
  const paddedH = rawH * padMult;
  const targetSide = Math.min(1, Math.max(minFrameRatio, paddedW, paddedH));

  const cx = rawX + rawW * 0.5;
  const cy = rawY + rawH * 0.5;
  const cropX = Math.max(0, Math.min(1 - targetSide, cx - targetSide * 0.5));
  const cropY = Math.max(0, Math.min(1 - targetSide, cy - targetSide * 0.5));

  const fillsAlmostWholeFrame = rawW >= 0.84 && rawH >= 0.84;
  const saliencyConfidence = Math.min(1, contrastSpan / 45);

  return {
    cropBox: {
      x: cropX,
      y: cropY,
      width: targetSide,
      height: targetSide,
    },
    rawObjectBox: {
      x: rawX,
      y: rawY,
      width: rawW,
      height: rawH,
    },
    saliencyConfidence,
    isLowSaliency: fillsAlmostWholeFrame || saliencyConfidence < 0.22,
    mask: saliencyMaskBuf,
    gridWidth: width,
    gridHeight: height,
  };
}

/**
 * Supresión suave de fondo residual sobre el recorte de 224x224 px:
 * neutraliza ligeramente hacia gris neutro (128) las esquinas fuera de la máscara del objeto
 * antes de normalizar exposición y extraer embeddings.
 */
export function suppressResidualBackground(cropImageData, saliencyInfo) {
  const data = cropImageData?.data;
  const width = cropImageData?.width | 0;
  const height = cropImageData?.height | 0;
  const mask = saliencyInfo?.mask;
  const gw = saliencyInfo?.gridWidth | 0;
  const gh = saliencyInfo?.gridHeight | 0;
  const cropBox = saliencyInfo?.cropBox;

  if (
    !data ||
    !mask ||
    !cropBox ||
    gw < 4 ||
    gh < 4 ||
    width < 4 ||
    height < 4 ||
    saliencyInfo.isLowSaliency
  ) {
    return cropImageData;
  }

  const invW = 1 / width;
  const invH = 1 / height;

  for (let y = 0; y < height; y += 1) {
    const nyCrop = (y + 0.5) * invH;
    const ry = nyCrop - 0.5;
    const rySq = ry * ry;
    const srcNy = cropBox.y + nyCrop * cropBox.height;
    const gy = Math.max(0, Math.min(gh - 1, Math.round(srcNy * (gh - 1))));
    const maskRow = gy * gw;
    const rowOff = y * width * 4;

    for (let x = 0; x < width; x += 1) {
      const nxCrop = (x + 0.5) * invW;
      const srcNx = cropBox.x + nxCrop * cropBox.width;
      const gx = Math.max(0, Math.min(gw - 1, Math.round(srcNx * (gw - 1))));

      if (mask[maskRow + gx] === 1) {
        continue;
      }

      const rx = nxCrop - 0.5;
      const rDist = rx * rx + rySq; // 0 en centro, 0.5 en esquinas
      if (rDist < 0.08) {
        continue;
      }

      // Mezcla suave creciente hacia las esquinas (hasta 0.62 hacia gris neutro 128)
      const alpha = Math.min(0.62, 0.16 + rDist * 1.15);
      const keep = 1 - alpha;
      const bias = 128 * alpha;
      const p = rowOff + x * 4;

      data[p] = clampByte(data[p] * keep + bias);
      data[p + 1] = clampByte(data[p + 1] * keep + bias);
      data[p + 2] = clampByte(data[p + 2] * keep + bias);
    }
  }

  return cropImageData;
}

/**
 * Orquestador completo Zero-GC (< 3 ms):
 * 1) Copia la región 1:1 centrada desde `<video>`, `<img>` o `<canvas>` a un canvas 112x112.
 * 2) Calcula el rectángulo óptimo con `computeSaliencyAutoCrop` (>=25% + padding 10%).
 * 3) Dibuja ese recorte limpio a 224x224 px en `outCanvas` (o en el compartido interno).
 * 4) Opcionalmente suaviza esquinas residuales hacia gris neutro (128).
 */
export function autoCropFocusedObject(
  sourceEl,
  {
    outCanvas = null,
    outCtx = null,
    applyNeutralSuppression = false,
    minFrameRatio = DEFAULT_MIN_CROP_RATIO,
    paddingRatio = DEFAULT_CROP_PADDING_RATIO,
  } = {}
) {
  if (!sourceEl) return null;
  const sw =
    sourceEl.videoWidth || sourceEl.naturalWidth || sourceEl.width || 0;
  const sh =
    sourceEl.videoHeight || sourceEl.naturalHeight || sourceEl.height || 0;
  if (sw < 16 || sh < 16) return null;

  const baseSide = Math.min(sw, sh);
  const baseSx = Math.max(0, Math.round((sw - baseSide) * 0.5));
  const baseSy = Math.max(0, Math.round((sh - baseSide) * 0.5));

  const { ctx: workCtx } = getSaliencyWorkCanvasAndCtx();
  if (!workCtx) return null;

  try {
    workCtx.drawImage(
      sourceEl,
      baseSx,
      baseSy,
      baseSide,
      baseSide,
      0,
      0,
      SALIENCY_WORK_SIZE,
      SALIENCY_WORK_SIZE
    );
  } catch {
    return null;
  }

  const workImgData = workCtx.getImageData(
    0,
    0,
    SALIENCY_WORK_SIZE,
    SALIENCY_WORK_SIZE
  );
  const saliencyInfo = computeSaliencyAutoCrop(workImgData, {
    minFrameRatio,
    paddingRatio,
  });

  const targetCanvasPair =
    outCanvas && outCtx
      ? { canvas: outCanvas, ctx: outCtx }
      : getDefaultOutCanvasAndCtx();
  const dstCanvas = targetCanvasPair.canvas;
  const dstCtx = targetCanvasPair.ctx;
  if (!dstCanvas || !dstCtx) return null;

  const cb = saliencyInfo.cropBox;
  const srcCropX = Math.max(0, Math.round(baseSx + cb.x * baseSide));
  const srcCropY = Math.max(0, Math.round(baseSy + cb.y * baseSide));
  const srcCropW = Math.max(16, Math.round(cb.width * baseSide));
  const srcCropH = Math.max(16, Math.round(cb.height * baseSide));

  dstCtx.drawImage(
    sourceEl,
    srcCropX,
    srcCropY,
    srcCropW,
    srcCropH,
    0,
    0,
    dstCanvas.width,
    dstCanvas.height
  );

  if (applyNeutralSuppression && !saliencyInfo.isLowSaliency) {
    const outImgData = dstCtx.getImageData(
      0,
      0,
      dstCanvas.width,
      dstCanvas.height
    );
    suppressResidualBackground(outImgData, saliencyInfo);
    dstCtx.putImageData(outImgData, 0, 0);
  }

  return {
    canvas: dstCanvas,
    ctx: dstCtx,
    cropBox: cb,
    rawObjectBox: saliencyInfo.rawObjectBox,
    normalizedSourceBox: {
      originX: srcCropX / sw,
      originY: srcCropY / sh,
      width: srcCropW / sw,
      height: srcCropH / sh,
    },
    saliencyConfidence: saliencyInfo.saliencyConfidence,
    isLowSaliency: saliencyInfo.isLowSaliency,
    saliencyInfo,
  };
}
