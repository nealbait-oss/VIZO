/**
 * Preprocesamiento determinista de Visión Artificial v2 (Zero-GC en TypedArrays):
 * 1) CLAHE bilingüe / bilineal en espacio CIELAB (clipLimit = 2.0, tiles 8x8)
 *    aplicado exclusivamente sobre el canal L* para corregir sombras y contraluces
 *    conservando al 100% los cromas reales a* y b*, con suavizado bilateral ligero en penumbra.
 * 2) Descriptor estructural + cromático 64D invariante a luminancia (Hue/Chroma a*b* + HOG 4x4).
 * 3) Firma espacial binaria tipo ORB/BRIEF-Lite de 128 bits (Uint32Array(4) + Hamming SWAR).
 * 4) Métricas de nitidez normalizadas por exposición (Varianza del Laplaciano + Tenengrad)
 *    calculadas exclusivamente sobre el ROI central del producto.
 */

export const VISION_INPUT_SIZE = 224;
export const LOW_LIGHT_LUMA_THRESHOLD = 75;
export const LOW_LIGHT_THRESHOLD_DELTA = 0.03;
export const DEFAULT_MIN_SHARPNESS_SCORE = 7.2;

export const STRUCTURAL_VECTOR_DIM = 64; // 16 Hue-Lab + 8 Chroma/Rel + 8 LumaContrast + 32 Grad4x4
export const ORB_WORD_COUNT = 4; // 4 x 32 bits = 128 bits

// -----------------------------------------------------------------------------
// Tablas sRGB <-> Linear <-> CIELAB precomputadas (Zero-GC)
// -----------------------------------------------------------------------------
const SRGB_TO_LINEAR = new Float32Array(256);
for (let i = 0; i < 256; i += 1) {
  const c = i / 255;
  SRGB_TO_LINEAR[i] =
    c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

const LINEAR_LUT_MAX = 4095;
const LINEAR_TO_SRGB_LUT = new Uint8Array(LINEAR_LUT_MAX + 1);
for (let i = 0; i <= LINEAR_LUT_MAX; i += 1) {
  const lin = i / LINEAR_LUT_MAX;
  const srgb =
    lin <= 0.0031308
      ? lin * 12.92
      : 1.055 * Math.pow(lin, 1 / 2.4) - 0.055;
  LINEAR_TO_SRGB_LUT[i] = Math.max(0, Math.min(255, Math.round(srgb * 255)));
}

const LAB_LUT_MAX_T = 1.06;
const LAB_LUT_SIZE = 4096;
const LAB_F_LUT = new Float32Array(LAB_LUT_SIZE + 1);
for (let i = 0; i <= LAB_LUT_SIZE; i += 1) {
  const t = (i / LAB_LUT_SIZE) * LAB_LUT_MAX_T;
  LAB_F_LUT[i] = t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116;
}

const LAB_DELTA = 6 / 29;
const LAB_INV_K = 3 * LAB_DELTA * LAB_DELTA;
const LAB_OFFSET = 4 / 29;

function labForwardF(t) {
  if (t <= 0) return LAB_OFFSET;
  if (t >= LAB_LUT_MAX_T) return Math.cbrt(t);
  return LAB_F_LUT[(t * (LAB_LUT_SIZE / LAB_LUT_MAX_T) + 0.5) | 0];
}

function labInverseF(t) {
  if (t > LAB_DELTA) return t * t * t;
  return LAB_INV_K * (t - LAB_OFFSET);
}

function clamp(v, min, max) {
  return v < min ? min : v > max ? max : v;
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

// -----------------------------------------------------------------------------
// Búferes preasignados reutilizables para CLAHE-LAB, 64D y ORB-128
// -----------------------------------------------------------------------------
const DEFAULT_PIXELS = VISION_INPUT_SIZE * VISION_INPUT_SIZE;
let labBufCapacity = DEFAULT_PIXELS;
let labLByteBuf = new Uint8Array(DEFAULT_PIXELS);
let labLOrigBuf = new Uint8Array(DEFAULT_PIXELS);
let labLSmoothBuf = new Uint8Array(DEFAULT_PIXELS);
let labABuf = new Float32Array(DEFAULT_PIXELS);
let labBBuf = new Float32Array(DEFAULT_PIXELS);
let labNeutralMask = new Uint8Array(DEFAULT_PIXELS);

const CLAHE_GRID = 8;
const claheTileLuts = new Uint8Array(CLAHE_GRID * CLAHE_GRID * 256);
const claheTileHist = new Int32Array(256);
const labExposureLut = new Uint8Array(256);

const sharedDescriptorBuf = new Float32Array(STRUCTURAL_VECTOR_DIM);
const orbGridL = new Float32Array(256);
const orbGridLSmooth = new Float32Array(256);
const orbGridA = new Float32Array(256);
const orbGridB = new Float32Array(256);
const orbGridW = new Float32Array(256);

function ensureLabBuffers(totalPixels) {
  if (totalPixels <= labBufCapacity) return;
  labBufCapacity = totalPixels;
  labLByteBuf = new Uint8Array(totalPixels);
  labLOrigBuf = new Uint8Array(totalPixels);
  labLSmoothBuf = new Uint8Array(totalPixels);
  labABuf = new Float32Array(totalPixels);
  labBBuf = new Float32Array(totalPixels);
  labNeutralMask = new Uint8Array(totalPixels);
}

// Pares deterministas ORB/BRIEF-Lite sobre cuadrícula 16x16 (128 comparaciones)
const ORB_PAIR_A = new Uint8Array(128);
const ORB_PAIR_B = new Uint8Array(128);
const ORB_PAIR_CHAN = new Uint8Array(128); // 0=L*, 1=a*, 2=b*
(function initDeterministicOrbPairs() {
  let seed = 0x56495a4f;
  const nextRand = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  for (let i = 0; i < 128; i += 1) {
    // 96 pares de luminancia estructural local + 16 pares a* + 16 pares b*
    const chan = i < 96 ? 0 : i < 112 ? 1 : 2;
    ORB_PAIR_CHAN[i] = chan;

    const ax = 1 + Math.floor(nextRand() * 14);
    const ay = 1 + Math.floor(nextRand() * 14);
    const dx = Math.round((nextRand() * 2 - 1) * 5);
    const dy = Math.round((nextRand() * 2 - 1) * 5);
    const bx = clamp(ax + (dx === 0 && dy === 0 ? 2 : dx), 0, 15);
    const by = clamp(ay + dy, 0, 15);

    const idxA = ay * 16 + ax;
    const idxB = by * 16 + bx;
    ORB_PAIR_A[i] = idxA;
    ORB_PAIR_B[i] = idxB === idxA ? (idxB + 17) & 255 : idxB;
  }
})();

// -----------------------------------------------------------------------------
// 1. Luminancia media y CLAHE en espacio CIELAB (solo canal L*)
// -----------------------------------------------------------------------------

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
 * Convierte `ImageData` a CIELAB en los búferes internos reutilizables y devuelve estadísticas.
 */
function convertImageDataToLabBuffers(imageData, { ignoreNeutralBg = false } = {}) {
  const data = imageData.data;
  const width = imageData.width | 0;
  const height = imageData.height | 0;
  const total = width * height;
  ensureLabBuffers(total);

  let lumaSum = 0;
  let lumaSumSq = 0;
  let activeCount = 0;

  for (let i = 0; i < total; i += 1) {
    const p = i * 4;
    const r = data[p];
    const g = data[p + 1];
    const b = data[p + 2];

    const isNeutral = ignoreNeutralBg && r === 128 && g === 128 && b === 128;
    labNeutralMask[i] = isNeutral ? 1 : 0;

    const lr = SRGB_TO_LINEAR[r];
    const lg = SRGB_TO_LINEAR[g];
    const lb = SRGB_TO_LINEAR[b];

    const X = (0.4124564 * lr + 0.3575761 * lg + 0.1804375 * lb) / 0.95047;
    const Y = 0.2126729 * lr + 0.7151522 * lg + 0.072175 * lb;
    const Z = (0.0193339 * lr + 0.119192 * lg + 0.9503041 * lb) / 1.08883;

    const fx = labForwardF(X);
    const fy = labForwardF(Y);
    const fz = labForwardF(Z);

    const L = 116 * fy - 16; // [0..100]
    labLByteBuf[i] = clampByte(Math.round(L * 2.55));
    labABuf[i] = 500 * (fx - fy);
    labBBuf[i] = 200 * (fy - fz);

    if (!isNeutral) {
      const y601 = 0.299 * r + 0.587 * g + 0.114 * b;
      lumaSum += y601;
      lumaSumSq += y601 * y601;
      activeCount += 1;
    }
  }

  const avgLuminance = activeCount > 0 ? lumaSum / activeCount : 128;
  const lumaVar =
    activeCount > 0
      ? Math.max(0, lumaSumSq / activeCount - avgLuminance * avgLuminance)
      : 0;

  return {
    width,
    height,
    total,
    avgLuminance,
    lumaStd: Math.sqrt(lumaVar),
  };
}

/**
 * CLAHE (Contrast Limited Adaptive Histogram Equalization) en espacio CIELAB:
 * - Trabaja EXCLUSIVAMENTE sobre `L*` (luminancia perceptiva) en cuadrícula 8x8 con
 *   interpolación bilineal suave entre tiles y `clipLimit = 2.0`.
 * - En escenas oscuras aplica un suavizado bilateral-ligero 3x3 sobre `L*` antes de ecualizar
 *   para no amplificar ruido térmico del sensor.
 * - Conserva intactos los canales cromáticos `a*` y `b*`.
 */
export function applyClaheLabInPlace(
  imageData,
  {
    clipLimit = 2.0,
    gridSize = CLAHE_GRID,
    blend = null,
    denoiseLowLight = true,
    ignoreNeutralBg = false,
  } = {}
) {
  if (!imageData?.data || imageData.width < 8 || imageData.height < 8) {
    return { avgLuminance: 128, lumaStd: 0 };
  }

  const { width, height, total, avgLuminance, lumaStd } =
    convertImageDataToLabBuffers(imageData, { ignoreNeutralBg });

  // Compensación gamma previa exclusivamente sobre L* ante escenas muy oscuras o sobreexpuestas
  labLOrigBuf.set(labLByteBuf.subarray(0, total));
  if (avgLuminance < 98 || avgLuminance > 162) {
    const clampedAvg = clamp(avgLuminance, 24, 234);
    const gamma =
      avgLuminance < 98
        ? Math.max(0.56, Math.log(118 / 255) / Math.log(clampedAvg / 255))
        : Math.min(1.46, Math.log(134 / 255) / Math.log(clampedAvg / 255));
    for (let i = 0; i < 256; i += 1) {
      labExposureLut[i] = clampByte(
        Math.round(Math.pow(i / 255, gamma) * 255)
      );
    }
    for (let i = 0; i < total; i += 1) {
      if (!labNeutralMask[i]) {
        labLByteBuf[i] = labExposureLut[labLByteBuf[i]];
      }
    }
  }

  // Suavizado preservador de bordes sobre L* en baja luz (< 82) para evitar amplificar ruido
  if (denoiseLowLight && avgLuminance < 82) {
    labLSmoothBuf.set(labLByteBuf.subarray(0, total));
    for (let y = 1; y < height - 1; y += 1) {
      const r0 = (y - 1) * width;
      const r1 = y * width;
      const r2 = (y + 1) * width;
      for (let x = 1; x < width - 1; x += 1) {
        const idx = r1 + x;
        if (labNeutralMask[idx]) continue;
        const center = labLSmoothBuf[idx];
        let sum = center * 2;
        let wSum = 2;

        const nList = [
          labLSmoothBuf[r0 + x],
          labLSmoothBuf[r2 + x],
          labLSmoothBuf[r1 + x - 1],
          labLSmoothBuf[r1 + x + 1],
        ];
        for (let k = 0; k < 4; k += 1) {
          const val = nList[k];
          if (Math.abs(val - center) <= 26) {
            sum += val;
            wSum += 1;
          }
        }
        labLByteBuf[idx] = clampByte(Math.round(sum / wSum));
      }
    }
  }

  // Mezcla adaptativa: más fuerte en sombras/contraluz (luma baja o rango muy alto), natural en escena pareja
  const effectiveBlend =
    typeof blend === 'number'
      ? clamp(blend, 0, 1)
      : avgLuminance < 85 || avgLuminance > 175 || lumaStd > 58
      ? 0.86
      : 0.74;

  const gSize = gridSize === CLAHE_GRID ? CLAHE_GRID : CLAHE_GRID;
  const tileW = width / gSize;
  const tileH = height / gSize;

  // Construir las 64 LUTs locales de ecualización con clipLimit
  for (let ty = 0; ty < gSize; ty += 1) {
    const yStart = Math.floor(ty * tileH);
    const yEnd = ty === gSize - 1 ? height : Math.floor((ty + 1) * tileH);
    for (let tx = 0; tx < gSize; tx += 1) {
      const xStart = Math.floor(tx * tileW);
      const xEnd = tx === gSize - 1 ? width : Math.floor((tx + 1) * tileW);
      const lutBase = (ty * gSize + tx) * 256;

      claheTileHist.fill(0);
      let tileCount = 0;
      for (let y = yStart; y < yEnd; y += 1) {
        const rowOff = y * width;
        for (let x = xStart; x < xEnd; x += 1) {
          const idx = rowOff + x;
          if (labNeutralMask[idx]) continue;
          claheTileHist[labLByteBuf[idx]] += 1;
          tileCount += 1;
        }
      }

      if (tileCount < 8) {
        for (let i = 0; i < 256; i += 1) {
          claheTileLuts[lutBase + i] = i;
        }
        continue;
      }

      const clipThreshold = Math.max(
        2,
        Math.round((clipLimit * tileCount) / 256)
      );
      let excess = 0;
      for (let i = 0; i < 256; i += 1) {
        if (claheTileHist[i] > clipThreshold) {
          excess += claheTileHist[i] - clipThreshold;
          claheTileHist[i] = clipThreshold;
        }
      }

      const avgInc = Math.floor(excess / 256);
      const rem = excess - avgInc * 256;
      if (avgInc > 0) {
        for (let i = 0; i < 256; i += 1) {
          claheTileHist[i] += avgInc;
        }
      }
      if (rem > 0) {
        const step = Math.max(1, Math.floor(256 / rem));
        let distributed = 0;
        for (let i = 0; i < 256 && distributed < rem; i += step) {
          claheTileHist[i] += 1;
          distributed += 1;
        }
      }

      // CDF -> LUT mezclada con identidad para evitar sobrecontraste artificial
      let cdf = 0;
      let minCdf = -1;
      for (let i = 0; i < 256; i += 1) {
        cdf += claheTileHist[i];
        if (minCdf < 0 && cdf > 0) minCdf = cdf;
        const denom = Math.max(1, tileCount - Math.max(0, minCdf));
        const eqVal = clampByte(Math.round(((cdf - Math.max(0, minCdf)) / denom) * 255));
        claheTileLuts[lutBase + i] = clampByte(
          Math.round(effectiveBlend * eqVal + (1 - effectiveBlend) * i)
        );
      }
    }
  }

  // Interpolación bilineal entre los 4 tiles vecinos + reconstrucción LAB -> sRGB
  const data = imageData.data;
  const invTileW = 1 / tileW;
  const invTileH = 1 / tileH;

  for (let y = 0; y < height; y += 1) {
    const fy = y * invTileH - 0.5;
    const ty0 = fy < 0 ? 0 : fy >= gSize - 1 ? gSize - 1 : fy | 0;
    const ty1 = ty0 + 1 < gSize ? ty0 + 1 : gSize - 1;
    const wy = clamp(fy - ty0, 0, 1);
    const wy1 = 1 - wy;
    const rowOff = y * width;

    for (let x = 0; x < width; x += 1) {
      const idx = rowOff + x;
      if (labNeutralMask[idx]) continue;

      const fx = x * invTileW - 0.5;
      const tx0 = fx < 0 ? 0 : fx >= gSize - 1 ? gSize - 1 : fx | 0;
      const tx1 = tx0 + 1 < gSize ? tx0 + 1 : gSize - 1;
      const wx = clamp(fx - tx0, 0, 1);
      const wx1 = 1 - wx;

      const lOrig = labLByteBuf[idx];
      const v00 = claheTileLuts[(ty0 * gSize + tx0) * 256 + lOrig];
      const v10 = claheTileLuts[(ty0 * gSize + tx1) * 256 + lOrig];
      const v01 = claheTileLuts[(ty1 * gSize + tx0) * 256 + lOrig];
      const v11 = claheTileLuts[(ty1 * gSize + tx1) * 256 + lOrig];

      const lNew =
        (v00 * wx1 + v10 * wx) * wy1 + (v01 * wx1 + v11 * wx) * wy;
      const lByte = clampByte(Math.round(lNew));
      labLByteBuf[idx] = lByte;

      const L = lByte / 2.55;
      const lBeforeAll = labLOrigBuf[idx] / 2.55;
      // Escala proporcional a (L*+16) para evitar desaturación pastel al rescatar sombras o deslumbramientos
      let a = labABuf[idx];
      let b = labBBuf[idx];
      if (lBeforeAll > 2 && Math.abs(L - lBeforeAll) > 1.5) {
        const chromaScale = clamp(
          (L + 16) / Math.max(18, lBeforeAll + 16),
          0.72,
          2.35
        );
        a *= chromaScale;
        b *= chromaScale;
        labABuf[idx] = a;
        labBBuf[idx] = b;
      }

      const fyLab = (L + 16) / 116;
      const fxLab = a / 500 + fyLab;
      const fzLab = fyLab - b / 200;

      const X = labInverseF(fxLab) * 0.95047;
      const Y = labInverseF(fyLab);
      const Z = labInverseF(fzLab) * 1.08883;

      const lr = clamp(3.2404542 * X - 1.5371385 * Y - 0.4985314 * Z, 0, 1);
      const lg = clamp(-0.969266 * X + 1.8760108 * Y + 0.041556 * Z, 0, 1);
      const lb = clamp(0.0556434 * X - 0.2040259 * Y + 1.0572252 * Z, 0, 1);

      const p = idx * 4;
      data[p] = LINEAR_TO_SRGB_LUT[(lr * LINEAR_LUT_MAX + 0.5) | 0];
      data[p + 1] = LINEAR_TO_SRGB_LUT[(lg * LINEAR_LUT_MAX + 0.5) | 0];
      data[p + 2] = LINEAR_TO_SRGB_LUT[(lb * LINEAR_LUT_MAX + 0.5) | 0];
    }
  }

  return { avgLuminance, lumaStd };
}

// -----------------------------------------------------------------------------
// 2. Descriptor estructural + cromático 64D y firma ORB/BRIEF-Lite 128-bit
// -----------------------------------------------------------------------------
function computeStructuralFromLabBuffers(width, height, rgbaData = null) {
  sharedDescriptorBuf.fill(0);
  const step = width >= 64 ? 2 : 1;

  // Media post-CLAHE de L* para centrar el histograma de contraste relativo [24..31]
  let lSum = 0;
  let lCnt = 0;
  for (let y = 0; y < height; y += step * 2) {
    const rowOff = y * width;
    for (let x = 0; x < width; x += step * 2) {
      const idx = rowOff + x;
      if (!labNeutralMask[idx]) {
        lSum += labLByteBuf[idx];
        lCnt += 1;
      }
    }
  }
  const meanLByte = lCnt > 0 ? lSum / lCnt : 128;

  for (let y = 0; y < height; y += step) {
    const rowOff = y * width;
    const gyCell = Math.min(3, ((y * 4) / height) | 0);
    const prevYOff = y >= step ? (y - step) * width : rowOff;

    for (let x = 0; x < width; x += step) {
      const idx = rowOff + x;
      if (labNeutralMask[idx]) continue;

      const lByte = labLByteBuf[idx];

      // [0..15] Hue + [16..23] Saturación relativa interpolada (invariante a exposición)
      if (rgbaData) {
        const p = idx * 4;
        const r = rgbaData[p];
        const g = rgbaData[p + 1];
        const b = rgbaData[p + 2];
        const max = r > g ? (r > b ? r : b) : g > b ? g : b;
        const min = r < g ? (r < b ? r : b) : g < b ? g : b;
        const delta = max - min;
        const relSat = max > 0 ? delta / max : 0;

        const satFloat = relSat * 7;
        const s0 = Math.min(7, Math.floor(satFloat));
        const s1 = Math.min(7, s0 + 1);
        const sFrac = satFloat - s0;
        sharedDescriptorBuf[16 + s0] += 1 - sFrac;
        sharedDescriptorBuf[16 + s1] += sFrac;

        if (delta > 10 && max > 18) {
          let hue = 0;
          if (max === r) hue = ((g - b) / delta) % 6;
          else if (max === g) hue = (b - r) / delta + 2;
          else hue = (r - g) / delta + 4;
          if (hue < 0) hue += 6;

          const hFloat = (hue / 6) * 16;
          const b0 = Math.floor(hFloat) & 15;
          const b1 = (b0 + 1) & 15;
          const frac = hFloat - Math.floor(hFloat);
          const weight = 0.5 + relSat * 2.5;
          sharedDescriptorBuf[b0] += weight * (1 - frac);
          sharedDescriptorBuf[b1] += weight * frac;
        }
      } else {
        const a = labABuf[idx];
        const b = labBBuf[idx];
        const chroma = Math.hypot(a, b);
        const relChroma = clamp(chroma / (lByte * 0.4 + 24), 0, 1);
        const satFloat = relChroma * 7;
        const s0 = Math.min(7, Math.floor(satFloat));
        const s1 = Math.min(7, s0 + 1);
        const sFrac = satFloat - s0;
        sharedDescriptorBuf[16 + s0] += 1 - sFrac;
        sharedDescriptorBuf[16 + s1] += sFrac;

        if (chroma > 9) {
          let ang = Math.atan2(b, a);
          if (ang < 0) ang += Math.PI * 2;
          const hFloat = (ang / (Math.PI * 2)) * 16;
          const b0 = Math.floor(hFloat) & 15;
          const b1 = (b0 + 1) & 15;
          const frac = hFloat - Math.floor(hFloat);
          const w = 0.5 + relChroma * 2.5;
          sharedDescriptorBuf[b0] += w * (1 - frac);
          sharedDescriptorBuf[b1] += w * frac;
        }
      }

      // [24..31]: Distribución de contraste relativo respecto a la media L* tras CLAHE
      const relL = clamp(3.5 + (lByte - meanLByte) / 28, 0, 7);
      const l0 = Math.floor(relL);
      const l1 = Math.min(7, l0 + 1);
      const lFrac = relL - l0;
      sharedDescriptorBuf[24 + l0] += 0.25 * (1 - lFrac);
      sharedDescriptorBuf[24 + l1] += 0.25 * lFrac;

      // [32..63]: Gradiente direccional Sobel en cuadrícula 4x4 sobre L* ecualizada
      const gx = x >= step ? Math.abs(lByte - labLByteBuf[idx - step]) : 0;
      const gy = y >= step ? Math.abs(lByte - labLByteBuf[prevYOff + x]) : 0;
      const gxCell = Math.min(3, ((x * 4) / width) | 0);
      const edgeBase = 32 + (gyCell * 4 + gxCell) * 2;
      sharedDescriptorBuf[edgeBase] += gx / 255;
      sharedDescriptorBuf[edgeBase + 1] += gy / 255;
    }
  }

  // Normalización independiente de sub-bloques: 55% Color/Croma + 45% HOG Espacial 4x4
  let colorSq = 0;
  for (let i = 0; i < 32; i += 1) {
    colorSq += sharedDescriptorBuf[i] * sharedDescriptorBuf[i];
  }
  const colorScale = colorSq > 1e-12 ? Math.sqrt(0.55) / Math.sqrt(colorSq) : 0;
  for (let i = 0; i < 32; i += 1) {
    sharedDescriptorBuf[i] *= colorScale;
  }

  let hogSq = 0;
  for (let i = 32; i < STRUCTURAL_VECTOR_DIM; i += 1) {
    hogSq += sharedDescriptorBuf[i] * sharedDescriptorBuf[i];
  }
  const hogScale = hogSq > 1e-12 ? Math.sqrt(0.45) / Math.sqrt(hogSq) : 0;
  for (let i = 32; i < STRUCTURAL_VECTOR_DIM; i += 1) {
    sharedDescriptorBuf[i] *= hogScale;
  }

  return l2NormalizeTyped(new Float32Array(sharedDescriptorBuf));
}

function computeOrbFromLabBuffers(width, height) {
  orbGridL.fill(0);
  orbGridA.fill(0);
  orbGridB.fill(0);
  orbGridW.fill(0);

  const step = width >= 96 ? 2 : 1;
  const invW16 = 16 / width;
  const invH16 = 16 / height;

  for (let y = 0; y < height; y += step) {
    const gy = Math.min(15, (y * invH16) | 0);
    const rowOff = y * width;
    const gRow = gy * 16;
    for (let x = 0; x < width; x += step) {
      const idx = rowOff + x;
      if (labNeutralMask[idx]) continue;
      const gx = Math.min(15, (x * invW16) | 0);
      const cell = gRow + gx;
      orbGridL[cell] += labLByteBuf[idx];
      orbGridA[cell] += labABuf[idx];
      orbGridB[cell] += labBBuf[idx];
      orbGridW[cell] += 1;
    }
  }

  for (let i = 0; i < 256; i += 1) {
    const w = orbGridW[i];
    if (w > 0) {
      const inv = 1 / w;
      orbGridL[i] *= inv;
      orbGridA[i] *= inv;
      orbGridB[i] *= inv;
    } else {
      orbGridL[i] = 128;
    }
  }

  // Suavizado ligero 3x3 sobre las celdas de L* (estilo BRIEF/ORB)
  for (let y = 0; y < 16; y += 1) {
    const y0 = y > 0 ? y - 1 : 0;
    const y2 = y < 15 ? y + 1 : 15;
    for (let x = 0; x < 16; x += 1) {
      const x0 = x > 0 ? x - 1 : 0;
      const x2 = x < 15 ? x + 1 : 15;
      const c = y * 16 + x;
      orbGridLSmooth[c] =
        orbGridL[c] * 0.4 +
        (orbGridL[y0 * 16 + x] +
          orbGridL[y2 * 16 + x] +
          orbGridL[y * 16 + x0] +
          orbGridL[y * 16 + x2]) *
          0.15;
    }
  }

  const out = new Uint32Array(ORB_WORD_COUNT);
  for (let i = 0; i < 128; i += 1) {
    const aIdx = ORB_PAIR_A[i];
    const bIdx = ORB_PAIR_B[i];
    const chan = ORB_PAIR_CHAN[i];
    const arr = chan === 0 ? orbGridLSmooth : chan === 1 ? orbGridA : orbGridB;
    if (arr[aIdx] > arr[bIdx]) {
      out[i >>> 5] |= (1 << (i & 31)) >>> 0;
    }
  }
  return out;
}

function popcount32(x) {
  let n = x >>> 0;
  n = n - ((n >>> 1) & 0x55555555);
  n = (n & 0x33333333) + ((n >>> 2) & 0x33333333);
  return (((n + (n >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

/**
 * Similitud Hamming normalizada [0..1] entre dos firmas ORB/BRIEF-Lite de 128 bits (`Uint32Array(4)` o `Array(4)`).
 */
export function hammingSimilarity128(sigA, sigB) {
  if (!sigA || !sigB || sigA.length !== 4 || sigB.length !== 4) return 0;
  let diffBits = 0;
  for (let i = 0; i < 4; i += 1) {
    diffBits += popcount32((sigA[i] >>> 0) ^ (sigB[i] >>> 0));
  }
  return 1 - diffBits / 128;
}

/**
 * Clasificador ligero YCbCr de tono piel para exclusión rápida en bordes y oclusión.
 */
export function isLikelyYCbCrSkinPixel(r, g, b) {
  const y = 0.299 * r + 0.587 * g + 0.114 * b;
  if (y < 20 || y > 246 || r < g - 2 || r - b < 10) return false;
  const cb = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b;
  const cr = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;
  return cb >= 76 && cb <= 128 && cr >= 133 && cr <= 175;
}

/**
 * Ajusta dinámicamente los pesos de fusión visual cuando una mano humana ocluye parcialmente
 * bordes/esquinas del producto: reduce peso de ORB-128 y 64D global y prioriza MobileNetV3.
 */
export function computeDynamicOcclusionWeights(handOcclusionScore = 0) {
  const score = Number.isFinite(handOcclusionScore)
    ? clamp(handOcclusionScore, 0, 1)
    : 0;
  if (score < 0.05) {
    return {
      visualWeight: 0.78,
      structuralWeight: 0.14,
      orbWeight: 0.08,
      visualLegacyWeight: 0.84,
      structuralLegacyWeight: 0.16,
      occlusionFactor: 0,
      isHandOccluded: false,
    };
  }
  const t = clamp((score - 0.05) / 0.25, 0, 1);
  return {
    visualWeight: Math.round((0.78 + 0.15 * t) * 1000) / 1000,
    structuralWeight: Math.round((0.14 - 0.09 * t) * 1000) / 1000,
    orbWeight: Math.round((0.08 - 0.06 * t) * 1000) / 1000,
    visualLegacyWeight: Math.round((0.84 + 0.11 * t) * 1000) / 1000,
    structuralLegacyWeight: Math.round((0.16 - 0.11 * t) * 1000) / 1000,
    occlusionFactor: t,
    isHandOccluded: true,
  };
}

/**
 * Extrae el descriptor estructural + cromático 64D (invariante a luz) desde un `ImageData`.
 */
export function extractStructuralChromaDescriptor(
  imageData,
  { ignoreNeutralBg = false } = {}
) {
  const data = imageData?.data;
  const width = imageData?.width | 0;
  const height = imageData?.height | 0;
  if (!data || width < 4 || height < 4) {
    return new Float32Array(STRUCTURAL_VECTOR_DIM);
  }
  convertImageDataToLabBuffers(imageData, { ignoreNeutralBg });
  return computeStructuralFromLabBuffers(width, height, data);
}

/**
 * Extrae la firma ORB/BRIEF-Lite de 128 bits (`Uint32Array(4)`) desde un `ImageData`.
 */
export function extractOrbPatchSignature(
  imageData,
  { ignoreNeutralBg = false } = {}
) {
  const data = imageData?.data;
  const width = imageData?.width | 0;
  const height = imageData?.height | 0;
  if (!data || width < 16 || height < 16) {
    return new Uint32Array(ORB_WORD_COUNT);
  }
  convertImageDataToLabBuffers(imageData, { ignoreNeutralBg });
  return computeOrbFromLabBuffers(width, height);
}

/**
 * Preprocesamiento principal de un frame `ImageData` (224x224):
 * 1) Ejecuta CLAHE en espacio CIELAB (solo L*, preservando color real a*b*).
 * 2) Calcula descriptor 64D y firma ORB-128 sobre el resultado ya normalizado.
 */
export function preprocessFrameForVision(
  imageData,
  {
    ignoreNeutralBg = false,
    computeStructural = true,
    computeOrb = true,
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
      orbSignature: computeOrb ? new Uint32Array(ORB_WORD_COUNT) : null,
    };
  }

  const { avgLuminance } = applyClaheLabInPlace(imageData, {
    clipLimit: 2.0,
    gridSize: CLAHE_GRID,
    denoiseLowLight: true,
    ignoreNeutralBg,
  });

  const width = imageData.width | 0;
  const height = imageData.height | 0;

  let structuralVector = null;
  let edgeEnergy = 0;
  if (computeStructural && width >= 4 && height >= 4) {
    structuralVector = computeStructuralFromLabBuffers(
      width,
      height,
      imageData.data
    );
    let gradSum = 0;
    for (let i = 32; i < STRUCTURAL_VECTOR_DIM; i += 1) {
      gradSum += structuralVector[i];
    }
    edgeEnergy = gradSum / 32;
  }

  let orbSignature = null;
  if (computeOrb && width >= 16 && height >= 16) {
    orbSignature = computeOrbFromLabBuffers(width, height);
  }

  const isLowLight = avgLuminance < LOW_LIGHT_LUMA_THRESHOLD;
  return {
    imageData,
    avgLuminance,
    isLowLight,
    thresholdDelta: isLowLight ? -LOW_LIGHT_THRESHOLD_DELTA : 0,
    edgeEnergy,
    structuralVector,
    orbSignature,
  };
}

// -----------------------------------------------------------------------------
// 3. Nitidez normalizada por exposición en ROI central (Laplaciano + Tenengrad)
// -----------------------------------------------------------------------------
let sharpnessGrayCapacity = 100 * 100;
let sharpnessGrayBuf = new Float32Array(sharpnessGrayCapacity);

function ensureSharpnessBuf(total) {
  if (total <= sharpnessGrayCapacity) return;
  sharpnessGrayCapacity = total;
  sharpnessGrayBuf = new Float32Array(total);
}

/**
 * Mide la nitidez real exclusivamente en la región central (centralRatio = 0.70)
 * usando Varianza del Laplaciano + Tenengrad normalizados por luminancia (`meanGray^2`).
 */
export function computeRoiSharpnessMetrics(
  imageData,
  {
    centralRatio = 0.70,
    minSharpness = DEFAULT_MIN_SHARPNESS_SCORE,
  } = {}
) {
  const data = imageData?.data;
  const width = imageData?.width | 0;
  const height = imageData?.height | 0;
  if (!data || width < 16 || height < 16) {
    return {
      sharpnessScore: 0,
      laplacianVar: 0,
      tenengradScore: 0,
      meanGray: 128,
      isFocused: false,
    };
  }

  const total = width * height;
  ensureSharpnessBuf(total);

  const marginFrac = clamp((1 - centralRatio) * 0.5, 0.05, 0.35);
  const x0 = Math.max(1, Math.floor(width * marginFrac));
  const x1 = Math.min(width - 2, Math.ceil(width * (1 - marginFrac)));
  const y0 = Math.max(1, Math.floor(height * marginFrac));
  const y1 = Math.min(height - 2, Math.ceil(height * (1 - marginFrac)));

  let graySum = 0;
  let grayCount = 0;
  for (let y = y0 - 1; y <= y1 + 1; y += 1) {
    const rowOff = y * width;
    for (let x = x0 - 1; x <= x1 + 1; x += 1) {
      const idx = rowOff + x;
      const p = idx * 4;
      const gray = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
      sharpnessGrayBuf[idx] = gray;
      if (x >= x0 && x <= x1 && y >= y0 && y <= y1) {
        graySum += gray;
        grayCount += 1;
      }
    }
  }

  const meanGray = grayCount > 0 ? graySum / grayCount : 128;

  let sumLap = 0;
  let sumLapSq = 0;
  let sumTenSq = 0;
  let count = 0;

  for (let y = y0; y <= y1; y += 1) {
    const r0 = (y - 1) * width;
    const r1 = y * width;
    const r2 = (y + 1) * width;
    for (let x = x0; x <= x1; x += 1) {
      const c = sharpnessGrayBuf[r1 + x];
      const t = sharpnessGrayBuf[r0 + x];
      const b = sharpnessGrayBuf[r2 + x];
      const l = sharpnessGrayBuf[r1 + x - 1];
      const r = sharpnessGrayBuf[r1 + x + 1];

      const lap = t + b + l + r - 4 * c;
      sumLap += lap;
      sumLapSq += lap * lap;

      const tl = sharpnessGrayBuf[r0 + x - 1];
      const tr = sharpnessGrayBuf[r0 + x + 1];
      const bl = sharpnessGrayBuf[r2 + x - 1];
      const br = sharpnessGrayBuf[r2 + x + 1];

      const gx = -tl + tr - 2 * l + 2 * r - bl + br;
      const gy = -tl - 2 * t - tr + bl + 2 * b + br;
      sumTenSq += gx * gx + gy * gy;
      count += 1;
    }
  }

  const invN = 1 / Math.max(1, count);
  const lapMean = sumLap * invN;
  const laplacianVar = Math.max(0, sumLapSq * invN - lapMean * lapMean);
  const tenengradScore = sumTenSq * invN;

  // Normalización por luminancia cuadrada: invarianza ante sub/sobreexposición
  const denom = meanGray * meanGray + 450;
  const normLap = (laplacianVar * 320) / denom;
  const normTen = (tenengradScore * 2.0) / denom;
  const sharpnessScore = Math.min(250, normLap * 0.82 + normTen * 0.18);

  const effectiveMin =
    meanGray < 55 ? Math.max(4.8, minSharpness - 1.2) : minSharpness;

  return {
    sharpnessScore,
    laplacianVar,
    tenengradScore,
    meanGray,
    isFocused: sharpnessScore >= effectiveMin,
  };
}

// -----------------------------------------------------------------------------
// 4. Variantes sintéticas realistas de sombra diagonal y contraluz suave
// -----------------------------------------------------------------------------

/**
 * Genera en memoria una variante sintética realista:
 * - `'dark'`: gradiente diagonal de sombra asimétrica (0.48x..0.92x) conservando proporciones RGB.
 * - `'bright'`: elevación tipo contraluz/reflejo suave con rodilla (soft-knee) sin quemar colores.
 */
export function applySyntheticExposureVariant(
  srcImageData,
  dstImageData,
  mode = 'dark',
  { ignoreNeutralBg = false } = {}
) {
  const src = srcImageData?.data;
  const dst = dstImageData?.data;
  const width = srcImageData?.width | 0;
  const height = srcImageData?.height | 0;
  if (!src || !dst || src.length !== dst.length) return dstImageData;

  const isBright = mode === 'bright';
  const invSpan = 1 / Math.max(1, width + height - 2);

  for (let y = 0; y < height; y += 1) {
    const rowOff = y * width;
    for (let x = 0; x < width; x += 1) {
      const i = (rowOff + x) * 4;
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

      const diagPos = (x + y) * invSpan;
      if (isBright) {
        // Contraluz / brillo asimétrico con compresión suave de altas luces
        const gain = 0.96 + diagPos * 0.42;
        const liftR = r * gain;
        const liftG = g * gain;
        const liftB = b * gain;
        const maxC = liftR > liftG ? (liftR > liftB ? liftR : liftB) : liftG > liftB ? liftG : liftB;
        if (maxC > 246) {
          const compress = 246 / maxC;
          dst[i] = clampByte(Math.round(liftR * compress));
          dst[i + 1] = clampByte(Math.round(liftG * compress));
          dst[i + 2] = clampByte(Math.round(liftB * compress));
        } else {
          dst[i] = clampByte(Math.round(liftR));
          dst[i + 1] = clampByte(Math.round(liftG));
          dst[i + 2] = clampByte(Math.round(liftB));
        }
      } else {
        // Sombra direccional realista cruzando el objeto (conserva matiz RGB exacto)
        const gain = 0.48 + (1 - diagPos) * 0.44;
        dst[i] = clampByte(Math.round(r * gain));
        dst[i + 1] = clampByte(Math.round(g * gain));
        dst[i + 2] = clampByte(Math.round(b * gain));
      }
      dst[i + 3] = src[i + 3];
    }
  }

  return dstImageData;
}

// -----------------------------------------------------------------------------
// 5. Auto-Recorte clásico por saliencia (mantenido para compatibilidad)
// -----------------------------------------------------------------------------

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
  if (typeof document === 'undefined') return { canvas: null, ctx: null };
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
  if (typeof document === 'undefined') return { canvas: null, ctx: null };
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

  const borderX = Math.max(1, Math.round(width * 0.1));
  const borderY = Math.max(1, Math.round(height * 0.1));
  let bgRSum = 0;
  let bgGSum = 0;
  let bgBSum = 0;
  let bgLumaSum = 0;
  let bgCount = 0;
  let fallbackRSum = 0;
  let fallbackGSum = 0;
  let fallbackBSum = 0;
  let fallbackLumaSum = 0;
  let fallbackCount = 0;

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
        fallbackRSum += r;
        fallbackGSum += g;
        fallbackBSum += b;
        fallbackLumaSum += luma;
        fallbackCount += 1;
        if (!isLikelyYCbCrSkinPixel(r, g, b)) {
          bgRSum += r;
          bgGSum += g;
          bgBSum += b;
          bgLumaSum += luma;
          bgCount += 1;
        }
      }
    }
  }

  const useNonSkinBg = bgCount >= Math.max(8, fallbackCount * 0.22);
  const invBg = 1 / Math.max(1, useNonSkinBg ? bgCount : fallbackCount);
  const bgR = (useNonSkinBg ? bgRSum : fallbackRSum) * invBg;
  const bgG = (useNonSkinBg ? bgGSum : fallbackGSum) * invBg;
  const bgB = (useNonSkinBg ? bgBSum : fallbackBSum) * invBg;
  const bgLuma = (useNonSkinBg ? bgLumaSum : fallbackLumaSum) * invBg;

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
      const spatialWeight = Math.exp(-1.15 * distSq);

      saliencyRawBuf[idx] =
        (colorDist * 0.62 + lumaDiff * 0.22 + edgeMag * 0.42) * spatialWeight;
    }
  }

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

  const padMult = 1 + paddingRatio * 2;
  const targetSide = Math.min(
    1,
    Math.max(minFrameRatio, rawW * padMult, rawH * padMult)
  );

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
 * Supresión suave de fondo residual sobre el recorte de 224x224 px.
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
      const rDist = rx * rx + rySq;
      if (rDist < 0.08) {
        continue;
      }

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
  if (!sourceEl || typeof document === 'undefined') return null;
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
