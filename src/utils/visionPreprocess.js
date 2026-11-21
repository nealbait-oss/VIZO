/**
 * Preprocesamiento puro y Zero-GC para visión artificial invariante a la iluminación.
 * Se aplica de forma idéntica en Aprender (4 lados + variantes sintéticas) y en Cámara en vivo.
 */

export const VISION_INPUT_SIZE = 224;
export const LOW_LIGHT_LUMA_THRESHOLD = 75;
export const LOW_LIGHT_THRESHOLD_DELTA = 0.03;

const DARK_GAMMA_THRESHOLD = 105;
const BRIGHT_GAMMA_THRESHOLD = 175;
const TARGET_NEUTRAL_LUMA = 128;

// Buffers reutilizables Zero-GC fuera del bucle de inferencia
const reusableGammaLut = new Uint8Array(256);
const reusableDarkLut = new Uint8Array(256);
const reusableBrightLut = new Uint8Array(256);
let reusableLumaPlane = new Float32Array(VISION_INPUT_SIZE * VISION_INPUT_SIZE);

const STRUCTURAL_EDGE_BINS = 32; // 2x2 celdas x 8 orientaciones de gradiente
const STRUCTURAL_HUE_BINS = 24; // 24 sectores cromáticos H ponderados por S
const STRUCTURAL_SAT_BINS = 8; // 8 niveles de saturación S (sin canal V/L)
export const STRUCTURAL_VECTOR_DIM =
  STRUCTURAL_EDGE_BINS + STRUCTURAL_HUE_BINS + STRUCTURAL_SAT_BINS; // 64 dims

const reusableStructuralBuf = new Float32Array(STRUCTURAL_VECTOR_DIM);

// Inicializar LUTs estáticas de aumentación sintética de exposición una sola vez
(function initExposureLuts() {
  for (let v = 0; v < 256; v++) {
    const n = v / 255;
    // Variante sombra / poca luz (subexpuesta)
    const darkVal = Math.pow(n, 1.48) * 0.64 * 255;
    reusableDarkLut[v] = darkVal < 0 ? 0 : darkVal > 255 ? 255 : Math.round(darkVal);

    // Variante alta iluminación / reflejo (sobreexpuesta controlada)
    const brightVal = Math.pow(n, 0.72) * 1.3 * 255;
    reusableBrightLut[v] =
      brightVal < 0 ? 0 : brightVal > 255 ? 255 : Math.round(brightVal);
  }
})();

function ensureLumaPlane(pixelCount) {
  if (reusableLumaPlane.length < pixelCount) {
    reusableLumaPlane = new Float32Array(pixelCount);
  }
  return reusableLumaPlane;
}

function buildAdaptiveGammaLut(yAvg) {
  let gamma = 1.0;
  if (yAvg < DARK_GAMMA_THRESHOLD || yAvg > BRIGHT_GAMMA_THRESHOLD) {
    const safeLuma = Math.max(12, Math.min(245, yAvg));
    const rawGamma =
      Math.log(TARGET_NEUTRAL_LUMA / 255) / Math.log(safeLuma / 255);
    gamma = Math.max(0.42, Math.min(2.35, rawGamma));
  }

  if (Math.abs(gamma - 1.0) < 0.02) {
    for (let i = 0; i < 256; i++) {
      reusableGammaLut[i] = i;
    }
    return 1.0;
  }

  for (let i = 0; i < 256; i++) {
    const mapped = Math.pow(i / 255, gamma) * 255;
    reusableGammaLut[i] =
      mapped < 0 ? 0 : mapped > 255 ? 255 : Math.round(mapped);
  }
  return gamma;
}

/**
 * Calcula la luminancia media Y_avg = 0.299R + 0.587G + 0.114B sobre un ImageData.
 * Permite muestrear con stride para costo mínimo en frames grandes.
 */
export function computeAverageLuminance(
  imageData,
  { stride = 1, ignoreNeutralBg = false } = {}
) {
  if (!imageData?.data || imageData.data.length < 4) return TARGET_NEUTRAL_LUMA;
  const data = imageData.data;
  const step = Math.max(1, stride | 0) * 4;
  let sum = 0;
  let count = 0;

  for (let i = 0; i < data.length; i += step) {
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    if (ignoreNeutralBg && r === 128 && g === 128 && b === 128) continue;
    sum += 0.299 * r + 0.587 * g + 0.114 * b;
    count++;
  }

  if (count === 0) return TARGET_NEUTRAL_LUMA;
  return sum / count;
}

/**
 * Extrae un descriptor estructural + cromático de 64 dimensiones (Zero-GC)
 * priorizando gradientes de borde (Sobel) y cromaticidad (H/S) sobre luminosidad (V/L).
 */
export function extractStructuralChromaDescriptor(
  imageData,
  { ignoreNeutralBg = false } = {}
) {
  if (!imageData?.data || !imageData.width || !imageData.height) {
    return null;
  }

  const { data, width, height } = imageData;
  const pixelCount = width * height;
  const luma = ensureLumaPlane(pixelCount);
  reusableStructuralBuf.fill(0);

  let validColorCount = 0;

  for (let i = 0; i < pixelCount; i++) {
    const p = i * 4;
    const r = data[p];
    const g = data[p + 1];
    const b = data[p + 2];
    luma[i] = 0.299 * r + 0.587 * g + 0.114 * b;

    if (ignoreNeutralBg && r === 128 && g === 128 && b === 128) continue;

    // Convertir RGB -> H/S ignorando V/L para invarianza frente a sombras proyectadas
    const maxC = r >= g ? (r >= b ? r : b) : g >= b ? g : b;
    const minC = r <= g ? (r <= b ? r : b) : g <= b ? g : b;
    const delta = maxC - minC;
    const sat = maxC > 0 ? delta / maxC : 0;

    const satBin = Math.min(
      STRUCTURAL_SAT_BINS - 1,
      Math.floor(sat * STRUCTURAL_SAT_BINS)
    );
    reusableStructuralBuf[STRUCTURAL_EDGE_BINS + STRUCTURAL_HUE_BINS + satBin] +=
      1;

    if (delta > 10 && sat > 0.08) {
      let hue = 0;
      if (maxC === r) {
        hue = ((g - b) / delta) % 6;
      } else if (maxC === g) {
        hue = (b - r) / delta + 2;
      } else {
        hue = (r - g) / delta + 4;
      }
      if (hue < 0) hue += 6;
      const hueBin = Math.min(
        STRUCTURAL_HUE_BINS - 1,
        Math.floor((hue / 6) * STRUCTURAL_HUE_BINS)
      );
      // Ponderar H por saturación S (sin usar brillo V)
      reusableStructuralBuf[STRUCTURAL_EDGE_BINS + hueBin] += sat;
    }
    validColorCount++;
  }

  // Histogramas de gradientes de bordes Sobel 2x2 (4 celdas x 8 orientaciones = 32 dims)
  // Paso de 2px mantiene 12k muestras con costo < 1.5ms en móviles Android
  const halfW = width >> 1;
  const halfH = height >> 1;
  let edgeWeightTotal = 0;

  for (let y = 2; y < height - 2; y += 2) {
    const row = y * width;
    const cellY = y < halfH ? 0 : 1;
    for (let x = 2; x < width - 2; x += 2) {
      const idx = row + x;
      const gx =
        -luma[idx - width - 1] +
        luma[idx - width + 1] -
        2 * luma[idx - 1] +
        2 * luma[idx + 1] -
        luma[idx + width - 1] +
        luma[idx + width + 1];
      const gy =
        -luma[idx - width - 1] -
        2 * luma[idx - width] -
        luma[idx - width + 1] +
        luma[idx + width - 1] +
        2 * luma[idx + width] +
        luma[idx + width + 1];

      const mag = Math.abs(gx) + Math.abs(gy);
      if (mag < 28) continue;

      let angle = Math.atan2(gy, gx); // [-PI, PI]
      if (angle < 0) angle += Math.PI; // [0, PI) orientación sin signo de contraste
      const oriBin = Math.min(7, Math.floor((angle / Math.PI) * 8));
      const cellIdx = (cellY << 1) | (x < halfW ? 0 : 1);
      reusableStructuralBuf[cellIdx * 8 + oriBin] += mag;
      edgeWeightTotal += mag;
    }
  }

  // Balancear bloques: 65% peso estructural de bordes + 35% cromaticidad H/S (0% V/L)
  const edgeNorm = edgeWeightTotal > 1e-6 ? 0.65 / edgeWeightTotal : 0;
  const colorNorm = validColorCount > 0 ? 0.35 / validColorCount : 0;

  let sumSq = 0;
  for (let i = 0; i < STRUCTURAL_EDGE_BINS; i++) {
    const val = reusableStructuralBuf[i] * edgeNorm;
    reusableStructuralBuf[i] = val;
    sumSq += val * val;
  }
  for (let i = STRUCTURAL_EDGE_BINS; i < STRUCTURAL_VECTOR_DIM; i++) {
    const val = reusableStructuralBuf[i] * colorNorm;
    reusableStructuralBuf[i] = val;
    sumSq += val * val;
  }

  const norm = Math.sqrt(sumSq);
  if (norm < 1e-9) return null;

  const inv = 1 / norm;
  const out = new Array(STRUCTURAL_VECTOR_DIM);
  for (let i = 0; i < STRUCTURAL_VECTOR_DIM; i++) {
    out[i] = Math.round(reusableStructuralBuf[i] * inv * 1e4) / 1e4;
  }
  return out;
}

/**
 * Función pura compartida de preprocesamiento fotométrico invariante a la luz:
 * 1) Corrección Gamma Adaptativa según luminancia promedio Y_avg (< 105 o > 175 -> ~128).
 * 2) Normalización Z-Score / Histogram Stretching por canal RGB.
 * 3) Preservación estructural (bordes + cromaticidad H/S por encima de brillo absoluto V/L).
 *
 * Opera in-place sobre `imageData.data` (Zero-GC) y retorna `{ imageData, avgLuminance, gamma, isLowLight, structuralVector }`.
 */
export function preprocessFrameForVision(
  imageData,
  { ignoreNeutralBg = false, computeStructural = true } = {}
) {
  if (!imageData?.data || !imageData.width || !imageData.height) {
    return {
      imageData,
      avgLuminance: TARGET_NEUTRAL_LUMA,
      gamma: 1.0,
      isLowLight: false,
      structuralVector: null,
    };
  }

  const data = imageData.data;
  const width = imageData.width;
  const height = imageData.height;
  const pixelCount = width * height;

  // 1. Calcular luminancia promedio Y_avg del recorte/frame
  const avgLuminance = computeAverageLuminance(imageData, {
    stride: 2,
    ignoreNeutralBg,
  });
  const isLowLight = avgLuminance < LOW_LIGHT_LUMA_THRESHOLD;

  // 2. Corrección Gamma Adaptativa hacia rango neutro (~128) mediante LUT O(256)
  const gamma = buildAdaptiveGammaLut(avgLuminance);

  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let sumSqR = 0;
  let sumSqG = 0;
  let sumSqB = 0;
  let validCount = 0;

  for (let i = 0; i < data.length; i += 4) {
    const r0 = data[i];
    const g0 = data[i + 1];
    const b0 = data[i + 2];
    if (ignoreNeutralBg && r0 === 128 && g0 === 128 && b0 === 128) {
      data[i + 3] = 255;
      continue;
    }

    const r = reusableGammaLut[r0];
    const g = reusableGammaLut[g0];
    const b = reusableGammaLut[b0];
    data[i] = r;
    data[i + 1] = g;
    data[i + 2] = b;
    data[i + 3] = 255;

    sumR += r;
    sumG += g;
    sumB += b;
    sumSqR += r * r;
    sumSqG += g * g;
    sumSqB += b * b;
    validCount++;
  }

  // 3. Normalización de contraste por canal (Z-Score) + refuerzo suave de bordes locales
  if (validCount > 16) {
    const invCount = 1 / validCount;
    const meanR = sumR * invCount;
    const meanG = sumG * invCount;
    const meanB = sumB * invCount;

    // Piso en sigma evita amplificar ruido en fondos planos/oscuros
    const stdR = Math.max(16, Math.sqrt(Math.max(0, sumSqR * invCount - meanR * meanR)));
    const stdG = Math.max(16, Math.sqrt(Math.max(0, sumSqG * invCount - meanG * meanG)));
    const stdB = Math.max(16, Math.sqrt(Math.max(0, sumSqB * invCount - meanB * meanB)));

    const scaleR = 54 / stdR;
    const scaleG = 54 / stdG;
    const scaleB = 54 / stdB;

    const lumaPlane = ensureLumaPlane(pixelCount);

    for (let idx = 0; idx < pixelCount; idx++) {
      const p = idx * 4;
      const r0 = data[p];
      const g0 = data[p + 1];
      const b0 = data[p + 2];
      if (ignoreNeutralBg && r0 === 128 && g0 === 128 && b0 === 128) {
        lumaPlane[idx] = 128;
        continue;
      }

      // Mezcla 80% Z-Score + 20% cromaticidad preservada para que bordes/color dominen sobre brillo absoluto
      let nr = 128 + (r0 - meanR) * scaleR;
      let ng = 128 + (g0 - meanG) * scaleG;
      let nb = 128 + (b0 - meanB) * scaleB;

      // Suavizado ligero de luminancia extrema manteniendo relación cromática relativa
      const pixLuma = 0.299 * nr + 0.587 * ng + 0.114 * nb;
      const compressedLuma = 128 + (pixLuma - 128) * 0.86;
      const lumaShift = compressedLuma - pixLuma;
      nr += lumaShift;
      ng += lumaShift;
      nb += lumaShift;

      const fr = nr < 0 ? 0 : nr > 255 ? 255 : Math.round(nr);
      const fg = ng < 0 ? 0 : ng > 255 ? 255 : Math.round(ng);
      const fb = nb < 0 ? 0 : nb > 255 ? 255 : Math.round(nb);

      data[p] = fr;
      data[p + 1] = fg;
      data[p + 2] = fb;
      lumaPlane[idx] = 0.299 * fr + 0.587 * fg + 0.114 * fb;
    }

    // Realce estructural ligero (unsharp laplaciano 4-vecinos) para resaltar bordes del objeto
    for (let y = 1; y < height - 1; y++) {
      const row = y * width;
      for (let x = 1; x < width - 1; x++) {
        const idx = row + x;
        const p = idx * 4;
        const r = data[p];
        const g = data[p + 1];
        const b = data[p + 2];
        if (ignoreNeutralBg && r === 128 && g === 128 && b === 128) continue;

        const avgNeighbors =
          (lumaPlane[idx - 1] +
            lumaPlane[idx + 1] +
            lumaPlane[idx - width] +
            lumaPlane[idx + width]) *
          0.25;
        const edgeBoost = (lumaPlane[idx] - avgNeighbors) * 0.22;
        if (edgeBoost > -1.5 && edgeBoost < 1.5) continue;

        const er = r + edgeBoost;
        const eg = g + edgeBoost;
        const eb = b + edgeBoost;
        data[p] = er < 0 ? 0 : er > 255 ? 255 : Math.round(er);
        data[p + 1] = eg < 0 ? 0 : eg > 255 ? 255 : Math.round(eg);
        data[p + 2] = eb < 0 ? 0 : eb > 255 ? 255 : Math.round(eb);
      }
    }
  }

  const structuralVector = computeStructural
    ? extractStructuralChromaDescriptor(imageData, { ignoreNeutralBg })
    : null;

  return {
    imageData,
    avgLuminance,
    gamma,
    isLowLight,
    structuralVector,
  };
}

/**
 * Genera en memoria una variante sintética de iluminación ('dark' | 'bright')
 * copiando los píxeles de `sourceImageData` hacia `targetImageData` (Zero-GC)
 * sin alterar la imagen original ni pedir capturas adicionales al usuario.
 */
export function applySyntheticExposureVariant(
  sourceImageData,
  targetImageData,
  variant = 'dark',
  { ignoreNeutralBg = true } = {}
) {
  if (!sourceImageData?.data || !targetImageData?.data) return targetImageData;
  const src = sourceImageData.data;
  const dst = targetImageData.data;
  const lut = variant === 'bright' ? reusableBrightLut : reusableDarkLut;
  const len = Math.min(src.length, dst.length);

  for (let i = 0; i < len; i += 4) {
    const r = src[i];
    const g = src[i + 1];
    const b = src[i + 2];
    if (ignoreNeutralBg && r === 128 && g === 128 && b === 128) {
      dst[i] = 128;
      dst[i + 1] = 128;
      dst[i + 2] = 128;
      dst[i + 3] = 255;
      continue;
    }
    dst[i] = lut[r];
    dst[i + 1] = lut[g];
    dst[i + 2] = lut[b];
    dst[i + 3] = 255;
  }

  return targetImageData;
}
