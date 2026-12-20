/**
 * Motor puro Zero-GC en TypedArrays de segmentación por fondo CIELAB 4-bordes,
 * extracción de contornos / Convex Hull + approxPolyDP, caja orientada PCA y
 * rectificación de perspectiva por Homografía 3x3 + interpolación bilineal.
 *
 * Compatible 100% con navegador/Canvas y con Node.js (buffers ImageData sintéticos).
 */

export const PERSP_WORK_SIZE = 144;
export const PERSP_LIVE_WORK_SIZE = 112;
export const PERSP_SOURCE_CAPTURE_SIZE = 320;
export const PERSP_OUT_SIZE = 224;
export const DEFAULT_MIN_CROP_RATIO = 0.25;
export const DEFAULT_CROP_PADDING_RATIO = 0.10;

// -----------------------------------------------------------------------------
// Tablas sRGB -> Linear -> CIELAB precomputadas al cargar el módulo (Zero-GC)
// -----------------------------------------------------------------------------
const SRGB_TO_LINEAR = new Float32Array(256);
for (let i = 0; i < 256; i += 1) {
  const c = i / 255;
  SRGB_TO_LINEAR[i] =
    c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

const LAB_LUT_MAX_T = 1.06;
const LAB_LUT_SIZE = 4096;
const LAB_F_LUT = new Float32Array(LAB_LUT_SIZE + 1);
for (let i = 0; i <= LAB_LUT_SIZE; i += 1) {
  const t = (i / LAB_LUT_SIZE) * LAB_LUT_MAX_T;
  LAB_F_LUT[i] = t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116;
}

function labF(t) {
  if (t <= 0) return 16 / 116;
  if (t >= LAB_LUT_MAX_T) return Math.cbrt(t);
  return LAB_F_LUT[(t * (LAB_LUT_SIZE / LAB_LUT_MAX_T) + 0.5) | 0];
}

// -----------------------------------------------------------------------------
// Búferes reutilizables preasignados (redimensionables si se pasan pruebas >144px)
// -----------------------------------------------------------------------------
let bufCapacity = PERSP_WORK_SIZE * PERSP_WORK_SIZE;
let labLBuf = new Float32Array(bufCapacity);
let labABuf = new Float32Array(bufCapacity);
let labBBuf = new Float32Array(bufCapacity);
let localGradBuf = new Float32Array(bufCapacity);
let localTexBuf = new Float32Array(bufCapacity);
let fgRawBuf = new Float32Array(bufCapacity);
let fgSmoothBuf = new Float32Array(bufCapacity);
let skinCandBuf = new Uint8Array(bufCapacity);
let handMaskBuf = new Uint8Array(bufCapacity);
let maskBuf = new Uint8Array(bufCapacity);
let morphTmpBuf = new Uint8Array(bufCapacity);
let holeVisitedBuf = new Uint8Array(bufCapacity);
let compLabelBuf = new Int32Array(bufCapacity);
let bfsQueue = new Int32Array(bufCapacity);
const otsuHist = new Int32Array(64);
const homographyAug = new Float64Array(72); // 8x9 [A | b]

function ensureWorkBuffers(total) {
  if (total <= bufCapacity) return;
  bufCapacity = total;
  labLBuf = new Float32Array(total);
  labABuf = new Float32Array(total);
  labBBuf = new Float32Array(total);
  localGradBuf = new Float32Array(total);
  localTexBuf = new Float32Array(total);
  fgRawBuf = new Float32Array(total);
  fgSmoothBuf = new Float32Array(total);
  skinCandBuf = new Uint8Array(total);
  handMaskBuf = new Uint8Array(total);
  maskBuf = new Uint8Array(total);
  morphTmpBuf = new Uint8Array(total);
  holeVisitedBuf = new Uint8Array(total);
  compLabelBuf = new Int32Array(total);
  bfsQueue = new Int32Array(total);
}

// Canvases perezosos solo en entorno DOM (para permitir tests puros en Node)
let workCanvas = null;
let workCtx = null;
let srcCaptureCanvas = null;
let srcCaptureCtx = null;
let liveCaptureCanvas = null;
let liveCaptureCtx = null;
let defaultOutCanvas = null;
let defaultOutCtx = null;

function getWorkCanvasAndCtx(size) {
  if (typeof document === 'undefined') return null;
  if (!workCanvas) {
    workCanvas = document.createElement('canvas');
    workCanvas.width = size;
    workCanvas.height = size;
    workCtx = workCanvas.getContext('2d', {
      willReadFrequently: true,
      alpha: false,
    });
  } else if (workCanvas.width !== size || workCanvas.height !== size) {
    workCanvas.width = size;
    workCanvas.height = size;
  }
  return workCtx ? { canvas: workCanvas, ctx: workCtx } : null;
}

function getSourceCaptureCanvasAndCtx(size) {
  if (typeof document === 'undefined') return null;
  if (size <= PERSP_OUT_SIZE) {
    if (!liveCaptureCanvas) {
      liveCaptureCanvas = document.createElement('canvas');
      liveCaptureCanvas.width = size;
      liveCaptureCanvas.height = size;
      liveCaptureCtx = liveCaptureCanvas.getContext('2d', {
        willReadFrequently: true,
        alpha: false,
      });
    } else if (liveCaptureCanvas.width !== size || liveCaptureCanvas.height !== size) {
      liveCaptureCanvas.width = size;
      liveCaptureCanvas.height = size;
    }
    return liveCaptureCtx
      ? { canvas: liveCaptureCanvas, ctx: liveCaptureCtx }
      : null;
  }
  if (!srcCaptureCanvas) {
    srcCaptureCanvas = document.createElement('canvas');
    srcCaptureCanvas.width = size;
    srcCaptureCanvas.height = size;
    srcCaptureCtx = srcCaptureCanvas.getContext('2d', {
      willReadFrequently: true,
      alpha: false,
    });
  } else if (srcCaptureCanvas.width !== size || srcCaptureCanvas.height !== size) {
    srcCaptureCanvas.width = size;
    srcCaptureCanvas.height = size;
  }
  return srcCaptureCtx ? { canvas: srcCaptureCanvas, ctx: srcCaptureCtx } : null;
}

function getDefaultOutCanvasAndCtx() {
  if (typeof document === 'undefined') return null;
  if (!defaultOutCanvas) {
    defaultOutCanvas = document.createElement('canvas');
    defaultOutCanvas.width = PERSP_OUT_SIZE;
    defaultOutCanvas.height = PERSP_OUT_SIZE;
    defaultOutCtx = defaultOutCanvas.getContext('2d', {
      willReadFrequently: true,
      alpha: false,
    });
  }
  return defaultOutCtx ? { canvas: defaultOutCanvas, ctx: defaultOutCtx } : null;
}

function clamp(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

function clampByte(v) {
  if (v <= 0) return 0;
  if (v >= 255) return 255;
  return v | 0;
}

// -----------------------------------------------------------------------------
// 1. Detección de Mano Humana (YCbCr + CIELAB conectada a bordes + baja textura)
//    y Modelado de Fondo 4-Bordes CIELAB
// -----------------------------------------------------------------------------

/**
 * Clasifica candidatos de piel combinando crominancia YCbCr (Cb ∈ [75,129], Cr ∈ [132,176])
 * y validación perceptual CIELAB (hemoglobina a* >= 5.2, croma moderado <= 52, no amarillo puro),
 * propagando únicamente regiones conectadas a los 4 bordes exteriores con baja textura impresa.
 * Así protege al 100% etiquetas naranjas/durazno/color piel dentro del producto.
 */
function computeBorderConnectedHandMask(rgbaData, width, height) {
  const total = width * height;
  skinCandBuf.fill(0, 0, total);
  handMaskBuf.fill(0, 0, total);

  let borderSkinPixels = 0;
  let borderTotalPixels = 0;
  const seedMargin = 2;

  // Paso A: Candidatos cromáticos YCbCr + CIELAB y gradiente local L*
  for (let y = 0; y < height; y += 1) {
    const rowOff = y * width;
    const isOuterRing =
      y <= seedMargin || y >= height - 1 - seedMargin;

    for (let x = 0; x < width; x += 1) {
      const idx = rowOff + x;
      const p = idx * 4;
      const r = rgbaData[p];
      const g = rgbaData[p + 1];
      const b = rgbaData[p + 2];

      const gx = x > 0 ? Math.abs(labLBuf[idx] - labLBuf[idx - 1]) : 0;
      const gy = y > 0 ? Math.abs(labLBuf[idx] - labLBuf[idx - width]) : 0;
      localGradBuf[idx] = gx + gy;

      const yLuma = 0.299 * r + 0.587 * g + 0.114 * b;
      const cb = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b;
      const cr = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;

      const labA = labABuf[idx];
      const labB = labBBuf[idx];
      const chroma = Math.hypot(labA, labB);

      // Rango clásico YCbCr ampliado para iluminación cálida/fría + filtro anti-cartón/neón en LAB
      const isYCbCrSkin =
        yLuma >= 20 &&
        yLuma <= 246 &&
        cb >= 75 &&
        cb <= 129 &&
        cr >= 132 &&
        cr <= 176 &&
        r >= g - 2 &&
        r - b >= 10;

      const isLabSkin =
        labA >= 5.2 &&
        labA <= 37 &&
        labB >= 3.5 &&
        labB <= 47 &&
        chroma <= 52 &&
        labB <= labA * 2.95 + 4;

      if (isYCbCrSkin && isLabSkin) {
        const isCoreSkin = cb >= 77 && cb <= 127 && cr >= 133 && cr <= 173;
        skinCandBuf[idx] = isCoreSkin ? 2 : 1;
      }

      if (isOuterRing || x <= seedMargin || x >= width - 1 - seedMargin) {
        borderTotalPixels += 1;
        if (skinCandBuf[idx] > 0) {
          borderSkinPixels += 1;
        }
      }
    }
  }

  // Si >78% de TODO el perímetro completo de los 4 lados es uniforme color salmón/madera, es mesa/pared y no una mano
  if (
    borderSkinPixels === 0 ||
    borderSkinPixels > borderTotalPixels * 0.78
  ) {
    // Aun así calcular textura 3x3 para el anclaje de gradientes
    for (let y = 1; y < height - 1; y += 1) {
      const r0 = (y - 1) * width;
      const r1 = y * width;
      const r2 = (y + 1) * width;
      for (let x = 1; x < width - 1; x += 1) {
        const idx = r1 + x;
        localTexBuf[idx] =
          (localGradBuf[r0 + x] +
            localGradBuf[r2 + x] +
            localGradBuf[r1 + x - 1] +
            localGradBuf[r1 + x + 1] +
            localGradBuf[idx] * 2) /
          6;
      }
    }
    return { handCount: 0, handAreaRatio: 0 };
  }

  // Paso B: Densidad local de bordes/texto 3x3 (la piel es lisa; las etiquetas impresas tienen alta textura)
  localTexBuf.fill(0, 0, total);
  for (let y = 1; y < height - 1; y += 1) {
    const r0 = (y - 1) * width;
    const r1 = y * width;
    const r2 = (y + 1) * width;
    for (let x = 1; x < width - 1; x += 1) {
      const idx = r1 + x;
      localTexBuf[idx] =
        (localGradBuf[r0 + x - 1] +
          localGradBuf[r0 + x] +
          localGradBuf[r0 + x + 1] +
          localGradBuf[r1 + x - 1] +
          localGradBuf[idx] * 2 +
          localGradBuf[r1 + x + 1] +
          localGradBuf[r2 + x - 1] +
          localGradBuf[r2 + x] +
          localGradBuf[r2 + x + 1]) *
        0.1;
    }
  }

  // Paso C: Flood-fill (BFS 8-conexo) sembrado ÚNICAMENTE desde píxeles de piel en los 4 bordes exteriores
  let head = 0;
  let tail = 0;

  for (let y = 0; y < height; y += 1) {
    const rowOff = y * width;
    const isOuterY = y <= seedMargin || y >= height - 1 - seedMargin;
    for (let x = 0; x < width; x += 1) {
      if (!isOuterY && x > seedMargin && x < width - 1 - seedMargin) {
        continue;
      }
      const idx = rowOff + x;
      if (skinCandBuf[idx] > 0 && localTexBuf[idx] <= 18.0) {
        handMaskBuf[idx] = 1;
        bfsQueue[tail++] = idx;
      }
    }
  }

  const invW = 1 / width;
  const invH = 1 / height;

  while (head < tail) {
    const u = bfsQueue[head++];
    const uy = (u / width) | 0;
    const ux = u - uy * width;
    const uL = labLBuf[u];
    const uA = labABuf[u];
    const uB = labBBuf[u];

    const yMin = uy > 0 ? uy - 1 : 0;
    const yMax = uy + 1 < height ? uy + 1 : height - 1;
    const xMin = ux > 0 ? ux - 1 : 0;
    const xMax = ux + 1 < width ? ux + 1 : width - 1;

    for (let ny = yMin; ny <= yMax; ny += 1) {
      const nRow = ny * width;
      for (let nx = xMin; nx <= xMax; nx += 1) {
        const v = nRow + nx;
        if (handMaskBuf[v] === 1 || skinCandBuf[v] === 0) continue;

        // En el núcleo central (50% interior), exigir textura muy lisa y continuidad cromática estricta
        // para no invadir jamás una etiqueta color durazno tocada por un dedo
        const inCore =
          Math.abs((nx + 0.5) * invW - 0.5) < 0.25 &&
          Math.abs((ny + 0.5) * invH - 0.5) < 0.25;
        const maxTex = inCore ? 9.5 : 15.5;
        const maxStepL = inCore ? 9.5 : 15.0;
        const maxStepChromaSq = inCore ? 64 : 115;

        if (localTexBuf[v] > maxTex || localGradBuf[v] > maxTex * 1.45) {
          continue;
        }

        const dL = Math.abs(labLBuf[v] - uL);
        if (dL > maxStepL) continue;
        const dA = labABuf[v] - uA;
        const dB = labBBuf[v] - uB;
        if (dA * dA + dB * dB > maxStepChromaSq) continue;

        handMaskBuf[v] = 1;
        bfsQueue[tail++] = v;
      }
    }
  }

  let handCount = tail;

  // Paso D: Si ya entró una mano desde el borde, capturar yemas de dedos periféricas (anillo exterior 16%)
  // separadas de la palma por 1-2 px de sombra pero con piel lisa de alta confianza
  if (handCount >= Math.max(8, total * 0.015)) {
    let extraHead = 0;
    let extraTail = 0;
    const periphX = Math.round(width * 0.16);
    const periphY = Math.round(height * 0.16);

    for (let y = 1; y < height - 1; y += 1) {
      const isPeriphY = y < periphY || y >= height - periphY;
      const rowOff = y * width;
      for (let x = 1; x < width - 1; x += 1) {
        if (!isPeriphY && x >= periphX && x < width - periphX) continue;
        const idx = rowOff + x;
        if (
          handMaskBuf[idx] === 0 &&
          skinCandBuf[idx] === 2 &&
          localTexBuf[idx] <= 10.5
        ) {
          handMaskBuf[idx] = 1;
          bfsQueue[extraTail++] = idx;
          handCount += 1;
        }
      }
    }

    while (extraHead < extraTail) {
      const u = bfsQueue[extraHead++];
      const uy = (u / width) | 0;
      const ux = u - uy * width;
      if (
        ux >= periphX &&
        ux < width - periphX &&
        uy >= periphY &&
        uy < height - periphY
      ) {
        continue;
      }
      const uL = labLBuf[u];
      const uA = labABuf[u];
      const uB = labBBuf[u];

      const neighbors = [
        ux > 0 ? u - 1 : -1,
        ux + 1 < width ? u + 1 : -1,
        uy > 0 ? u - width : -1,
        uy + 1 < height ? u + width : -1,
      ];
      for (let k = 0; k < 4; k += 1) {
        const v = neighbors[k];
        if (v < 0 || handMaskBuf[v] === 1 || skinCandBuf[v] < 2) continue;
        if (localTexBuf[v] > 11.0) continue;
        const dL = Math.abs(labLBuf[v] - uL);
        const dA = labABuf[v] - uA;
        const dB = labBBuf[v] - uB;
        if (dL <= 11 && dA * dA + dB * dB <= 75) {
          handMaskBuf[v] = 1;
          bfsQueue[extraTail++] = v;
          handCount += 1;
        }
      }
    }
  }

  return {
    handCount,
    handAreaRatio: handCount / Math.max(1, total),
  };
}

function computeRobustBackgroundModel(width, height) {
  const bx = Math.max(2, Math.round(width * 0.08));
  const by = Math.max(2, Math.round(height * 0.08));

  // 4 franjas independientes: 0=Top, 1=Bottom, 2=Left, 3=Right (excluyendo píxeles de mano)
  const sumL = [0, 0, 0, 0];
  const sumA = [0, 0, 0, 0];
  const sumB = [0, 0, 0, 0];
  const cnt = [0, 0, 0, 0];

  const allSumL = [0, 0, 0, 0];
  const allSumA = [0, 0, 0, 0];
  const allSumB = [0, 0, 0, 0];
  const allCnt = [0, 0, 0, 0];

  for (let y = 0; y < height; y += 1) {
    const rowOff = y * width;
    for (let x = 0; x < width; x += 1) {
      const idx = rowOff + x;
      const l = labLBuf[idx];
      const a = labABuf[idx];
      const b = labBBuf[idx];
      const isHand = handMaskBuf[idx] === 1;

      if (y < by) {
        allSumL[0] += l;
        allSumA[0] += a;
        allSumB[0] += b;
        allCnt[0] += 1;
        if (!isHand) {
          sumL[0] += l;
          sumA[0] += a;
          sumB[0] += b;
          cnt[0] += 1;
        }
      }
      if (y >= height - by) {
        allSumL[1] += l;
        allSumA[1] += a;
        allSumB[1] += b;
        allCnt[1] += 1;
        if (!isHand) {
          sumL[1] += l;
          sumA[1] += a;
          sumB[1] += b;
          cnt[1] += 1;
        }
      }
      if (x < bx) {
        allSumL[2] += l;
        allSumA[2] += a;
        allSumB[2] += b;
        allCnt[2] += 1;
        if (!isHand) {
          sumL[2] += l;
          sumA[2] += a;
          sumB[2] += b;
          cnt[2] += 1;
        }
      }
      if (x >= width - bx) {
        allSumL[3] += l;
        allSumA[3] += a;
        allSumB[3] += b;
        allCnt[3] += 1;
        if (!isHand) {
          sumL[3] += l;
          sumA[3] += a;
          sumB[3] += b;
          cnt[3] += 1;
        }
      }
    }
  }

  const strips = [];
  for (let s = 0; s < 4; s += 1) {
    if (cnt[s] >= Math.max(6, allCnt[s] * 0.2)) {
      strips.push({
        l: sumL[s] / cnt[s],
        a: sumA[s] / cnt[s],
        b: sumB[s] / cnt[s],
        validRatio: cnt[s] / Math.max(1, allCnt[s]),
      });
    } else {
      const n = Math.max(1, allCnt[s]);
      strips.push({
        l: allSumL[s] / n,
        a: allSumA[s] / n,
        b: allSumB[s] / n,
        validRatio: 0,
      });
    }
  }

  // Mediana por canal para ignorar una franja contaminada residual
  const med = (arr) => {
    const s = [...arr].sort((p, q) => p - q);
    return (s[1] + s[2]) * 0.5;
  };
  const medL = med(strips.map((s) => s.l));
  const medA = med(strips.map((s) => s.a));
  const medB = med(strips.map((s) => s.b));

  let outlierIdx = 0;
  let maxDist = -1;
  for (let s = 0; s < 4; s += 1) {
    const dL = strips[s].l - medL;
    const dA = strips[s].a - medA;
    const dB = strips[s].b - medB;
    const handPenalty = strips[s].validRatio === 0 ? 1e4 : 0;
    const d = 0.5 * dL * dL + 1.35 * (dA * dA + dB * dB) + handPenalty;
    if (d > maxDist) {
      maxDist = d;
      outlierIdx = s;
    }
  }

  let bgL = 0;
  let bgA = 0;
  let bgB = 0;
  let keptStrips = 0;
  for (let s = 0; s < 4; s += 1) {
    if (s === outlierIdx) continue;
    if (strips[s].validRatio === 0 && keptStrips > 0) continue;
    bgL += strips[s].l;
    bgA += strips[s].a;
    bgB += strips[s].b;
    keptStrips += 1;
  }
  keptStrips = Math.max(1, keptStrips);
  bgL /= keptStrips;
  bgA /= keptStrips;
  bgB /= keptStrips;

  // Varianza / textura natural del fondo en las franjas válidas sin mano
  let bgDevSum = 0;
  let bgDevCount = 0;
  for (let y = 0; y < height; y += 2) {
    const rowOff = y * width;
    for (let x = 0; x < width; x += 2) {
      const idx = rowOff + x;
      if (handMaskBuf[idx] === 1) continue;
      let belong = false;
      if (y < by && outlierIdx !== 0) belong = true;
      else if (y >= height - by && outlierIdx !== 1) belong = true;
      else if (x < bx && outlierIdx !== 2) belong = true;
      else if (x >= width - bx && outlierIdx !== 3) belong = true;
      if (!belong) continue;

      const dL = labLBuf[idx] - bgL;
      const dA = labABuf[idx] - bgA;
      const dB = labBBuf[idx] - bgB;
      bgDevSum += Math.sqrt(0.32 * dL * dL + 1.35 * (dA * dA + dB * dB));
      bgDevCount += 1;
    }
  }

  return {
    bgL,
    bgA,
    bgB,
    bgSpread: bgDevCount > 0 ? bgDevSum / bgDevCount : 4,
  };
}

function morphDilate3x3(srcMask, dstMask, width, height) {
  for (let y = 0; y < height; y += 1) {
    const y0 = y > 0 ? y - 1 : 0;
    const y2 = y + 1 < height ? y + 1 : height - 1;
    const r0 = y0 * width;
    const r1 = y * width;
    const r2 = y2 * width;
    for (let x = 0; x < width; x += 1) {
      if (srcMask[r1 + x] === 1) {
        dstMask[r1 + x] = 1;
        continue;
      }
      const x0 = x > 0 ? x - 1 : 0;
      const x2 = x + 1 < width ? x + 1 : width - 1;
      const hit =
        srcMask[r0 + x0] |
        srcMask[r0 + x] |
        srcMask[r0 + x2] |
        srcMask[r1 + x0] |
        srcMask[r1 + x2] |
        srcMask[r2 + x0] |
        srcMask[r2 + x] |
        srcMask[r2 + x2];
      dstMask[r1 + x] = hit ? 1 : 0;
    }
  }
}

function morphErode3x3(srcMask, dstMask, width, height) {
  for (let y = 0; y < height; y += 1) {
    if (y === 0 || y === height - 1) {
      const rowOff = y * width;
      for (let x = 0; x < width; x += 1) dstMask[rowOff + x] = 0;
      continue;
    }
    const r0 = (y - 1) * width;
    const r1 = y * width;
    const r2 = (y + 1) * width;
    dstMask[r1] = 0;
    dstMask[r1 + width - 1] = 0;
    for (let x = 1; x < width - 1; x += 1) {
      if (srcMask[r1 + x] === 0) {
        dstMask[r1 + x] = 0;
        continue;
      }
      const all =
        srcMask[r0 + x - 1] &
        srcMask[r0 + x] &
        srcMask[r0 + x + 1] &
        srcMask[r1 + x - 1] &
        srcMask[r1 + x + 1] &
        srcMask[r2 + x - 1] &
        srcMask[r2 + x] &
        srcMask[r2 + x + 1];
      dstMask[r1 + x] = all ? 1 : 0;
    }
  }
}

function computeOtsuThreshold(values, total, minVal, maxVal) {
  const span = maxVal - minVal;
  if (span <= 1e-3) return minVal;
  const bins = 64;
  otsuHist.fill(0);
  const invSpan = (bins - 1) / span;

  for (let i = 0; i < total; i += 1) {
    const b = clamp(((values[i] - minVal) * invSpan) | 0, 0, bins - 1);
    otsuHist[b] += 1;
  }

  let totalMean = 0;
  for (let b = 0; b < bins; b += 1) {
    totalMean += b * otsuHist[b];
  }

  let sumB = 0;
  let wB = 0;
  let maxBetweenVar = -1;
  let bestBin = 24;

  for (let b = 0; b < bins; b += 1) {
    wB += otsuHist[b];
    if (wB === 0) continue;
    const wF = total - wB;
    if (wF === 0) break;
    sumB += b * otsuHist[b];
    const mB = sumB / wB;
    const mF = (totalMean - sumB) / wF;
    const betweenVar = wB * wF * (mB - mF) * (mB - mF);
    if (betweenVar > maxBetweenVar) {
      maxBetweenVar = betweenVar;
      bestBin = b;
    }
  }

  return minVal + (bestBin / (bins - 1)) * span;
}

function isolateDominantComponentAndFillHoles(mask, width, height) {
  const total = width * height;
  compLabelBuf.fill(0, 0, total);

  let bestLabel = 0;
  let bestScore = -1;
  let bestArea = 0;
  let nextLabel = 1;

  for (let start = 0; start < total; start += 1) {
    if (mask[start] !== 1 || compLabelBuf[start] !== 0) continue;

    const label = nextLabel;
    nextLabel += 1;
    let head = 0;
    let tail = 0;
    bfsQueue[tail++] = start;
    compLabelBuf[start] = label;

    let area = 0;
    let sumX = 0;
    let sumY = 0;

    while (head < tail) {
      const idx = bfsQueue[head++];
      const y = (idx / width) | 0;
      const x = idx - y * width;
      area += 1;
      sumX += x;
      sumY += y;

      if (x > 0) {
        const n = idx - 1;
        if (mask[n] === 1 && compLabelBuf[n] === 0) {
          compLabelBuf[n] = label;
          bfsQueue[tail++] = n;
        }
      }
      if (x + 1 < width) {
        const n = idx + 1;
        if (mask[n] === 1 && compLabelBuf[n] === 0) {
          compLabelBuf[n] = label;
          bfsQueue[tail++] = n;
        }
      }
      if (y > 0) {
        const n = idx - width;
        if (mask[n] === 1 && compLabelBuf[n] === 0) {
          compLabelBuf[n] = label;
          bfsQueue[tail++] = n;
        }
      }
      if (y + 1 < height) {
        const n = idx + width;
        if (mask[n] === 1 && compLabelBuf[n] === 0) {
          compLabelBuf[n] = label;
          bfsQueue[tail++] = n;
        }
      }
    }

    const cx = sumX / area / width - 0.5;
    const cy = sumY / area / height - 0.5;
    const centerWeight = Math.exp(-3.2 * (cx * cx + cy * cy));
    const score = area * centerWeight;
    if (score > bestScore) {
      bestScore = score;
      bestLabel = label;
      bestArea = area;
    }
  }

  if (bestLabel === 0 || bestArea < Math.max(12, total * 0.02)) {
    return 0;
  }

  for (let i = 0; i < total; i += 1) {
    mask[i] = compLabelBuf[i] === bestLabel ? 1 : 0;
  }

  // Rellenar huecos internos haciendo BFS de fondo desde el perímetro exterior
  holeVisitedBuf.fill(0, 0, total);
  let head = 0;
  let tail = 0;

  for (let x = 0; x < width; x += 1) {
    const topIdx = x;
    if (mask[topIdx] === 0 && holeVisitedBuf[topIdx] === 0) {
      holeVisitedBuf[topIdx] = 1;
      bfsQueue[tail++] = topIdx;
    }
    const botIdx = (height - 1) * width + x;
    if (mask[botIdx] === 0 && holeVisitedBuf[botIdx] === 0) {
      holeVisitedBuf[botIdx] = 1;
      bfsQueue[tail++] = botIdx;
    }
  }
  for (let y = 1; y < height - 1; y += 1) {
    const leftIdx = y * width;
    if (mask[leftIdx] === 0 && holeVisitedBuf[leftIdx] === 0) {
      holeVisitedBuf[leftIdx] = 1;
      bfsQueue[tail++] = leftIdx;
    }
    const rightIdx = y * width + width - 1;
    if (mask[rightIdx] === 0 && holeVisitedBuf[rightIdx] === 0) {
      holeVisitedBuf[rightIdx] = 1;
      bfsQueue[tail++] = rightIdx;
    }
  }

  while (head < tail) {
    const idx = bfsQueue[head++];
    const y = (idx / width) | 0;
    const x = idx - y * width;
    if (x > 0 && mask[idx - 1] === 0 && holeVisitedBuf[idx - 1] === 0) {
      holeVisitedBuf[idx - 1] = 1;
      bfsQueue[tail++] = idx - 1;
    }
    if (x + 1 < width && mask[idx + 1] === 0 && holeVisitedBuf[idx + 1] === 0) {
      holeVisitedBuf[idx + 1] = 1;
      bfsQueue[tail++] = idx + 1;
    }
    if (y > 0 && mask[idx - width] === 0 && holeVisitedBuf[idx - width] === 0) {
      holeVisitedBuf[idx - width] = 1;
      bfsQueue[tail++] = idx - width;
    }
    if (
      y + 1 < height &&
      mask[idx + width] === 0 &&
      holeVisitedBuf[idx + width] === 0
    ) {
      holeVisitedBuf[idx + width] = 1;
      bfsQueue[tail++] = idx + width;
    }
  }

  let filledArea = 0;
  for (let i = 0; i < total; i += 1) {
    if (mask[i] === 0 && holeVisitedBuf[i] === 0 && handMaskBuf[i] === 0) {
      mask[i] = 1;
    }
    if (mask[i] === 1) filledArea += 1;
  }

  return filledArea;
}

// -----------------------------------------------------------------------------
// 2. Geometría: Convex Hull, approxPolyDP cerrado, validación de 4 esquinas y PCA
// -----------------------------------------------------------------------------
function cross2D(o, a, b) {
  return (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
}

function computeConvexHull(points) {
  if (!points || points.length < 3) return points || [];
  const pts = [...points].sort((a, b) => (a.x === b.x ? a.y - b.y : a.x - b.x));

  const lower = [];
  for (let i = 0; i < pts.length; i += 1) {
    while (
      lower.length >= 2 &&
      cross2D(lower[lower.length - 2], lower[lower.length - 1], pts[i]) <= 0
    ) {
      lower.pop();
    }
    lower.push(pts[i]);
  }

  const upper = [];
  for (let i = pts.length - 1; i >= 0; i -= 1) {
    while (
      upper.length >= 2 &&
      cross2D(upper[upper.length - 2], upper[upper.length - 1], pts[i]) <= 0
    ) {
      upper.pop();
    }
    upper.push(pts[i]);
  }

  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

function polygonPerimeter(poly) {
  let peri = 0;
  for (let i = 0; i < poly.length; i += 1) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    peri += Math.hypot(b.x - a.x, b.y - a.y);
  }
  return peri;
}

function polygonArea(poly) {
  if (!poly || poly.length < 3) return 0;
  let area = 0;
  for (let i = 0; i < poly.length; i += 1) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    area += a.x * b.y - b.x * a.y;
  }
  return Math.abs(area) * 0.5;
}

function pointLineDistance(p, a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-9) return Math.hypot(p.x - a.x, p.y - a.y);
  return Math.abs(dy * p.x - dx * p.y + b.x * a.y - b.y * a.x) / Math.sqrt(lenSq);
}

function douglasPeuckerOpen(pts, eps) {
  if (pts.length <= 2) return pts;
  let maxDist = 0;
  let maxIdx = 0;
  const first = pts[0];
  const last = pts[pts.length - 1];
  for (let i = 1; i < pts.length - 1; i += 1) {
    const d = pointLineDistance(pts[i], first, last);
    if (d > maxDist) {
      maxDist = d;
      maxIdx = i;
    }
  }
  if (maxDist > eps) {
    const left = douglasPeuckerOpen(pts.slice(0, maxIdx + 1), eps);
    const right = douglasPeuckerOpen(pts.slice(maxIdx), eps);
    return left.slice(0, -1).concat(right);
  }
  return [first, last];
}

function approxPolyDPClosed(hull, eps) {
  const n = hull.length;
  if (n <= 4) return hull;

  // Encontrar el diámetro aproximado (par más lejano) para dividir el lazo sin sesgo de inicio
  let idxA = 0;
  let idxB = Math.floor(n / 2);
  let bestDistSq = -1;
  for (let i = 0; i < n; i += 1) {
    for (let j = i + 1; j < n; j += 1) {
      const dx = hull[j].x - hull[i].x;
      const dy = hull[j].y - hull[i].y;
      const d2 = dx * dx + dy * dy;
      if (d2 > bestDistSq) {
        bestDistSq = d2;
        idxA = i;
        idxB = j;
      }
    }
  }

  const arc1 = [];
  for (let i = idxA; ; i = (i + 1) % n) {
    arc1.push(hull[i]);
    if (i === idxB) break;
  }
  const arc2 = [];
  for (let i = idxB; ; i = (i + 1) % n) {
    arc2.push(hull[i]);
    if (i === idxA) break;
  }

  const simp1 = douglasPeuckerOpen(arc1, eps);
  const simp2 = douglasPeuckerOpen(arc2, eps);
  let merged = simp1.slice(0, -1).concat(simp2.slice(0, -1));

  // Paso de limpieza circular si algún punto de unión quedó colineal
  let changed = true;
  while (changed && merged.length > 4) {
    changed = false;
    for (let i = 0; i < merged.length; i += 1) {
      const prev = merged[(i - 1 + merged.length) % merged.length];
      const curr = merged[i];
      const next = merged[(i + 1) % merged.length];
      if (pointLineDistance(curr, prev, next) < eps * 0.75) {
        merged.splice(i, 1);
        changed = true;
        break;
      }
    }
  }
  return merged;
}

/**
 * Ordena exactamente 4 vértices en sentido horario: [TL, TR, BR, BL].
 */
export function orderQuadCorners(points) {
  if (!Array.isArray(points) || points.length !== 4) return points;
  const bySum = [...points].sort((a, b) => a.x + a.y - (b.x + b.y));
  const tl = bySum[0];
  const br = bySum[3];
  const rem = [bySum[1], bySum[2]].sort((a, b) => a.x - a.y - (b.x - b.y));
  const bl = rem[0];
  const tr = rem[1];
  return [tl, tr, br, bl];
}

function interiorAngleDeg(prev, curr, next) {
  const v1x = prev.x - curr.x;
  const v1y = prev.y - curr.y;
  const v2x = next.x - curr.x;
  const v2y = next.y - curr.y;
  const m1 = Math.hypot(v1x, v1y);
  const m2 = Math.hypot(v2x, v2y);
  if (m1 < 1e-6 || m2 < 1e-6) return 0;
  const cosA = clamp((v1x * v2x + v1y * v2y) / (m1 * m2), -1, 1);
  return (Math.acos(cosA) * 180) / Math.PI;
}

function validateQuadCandidate(
  orderedQuad,
  width,
  height,
  componentArea,
  minFillRatio = 0.74
) {
  if (!orderedQuad || orderedQuad.length !== 4) return null;
  const [tl, tr, br, bl] = orderedQuad;

  // Rechazar si algún vértice está pegado/recortado contra el borde de captura
  const borderPadX = width * 0.018;
  const borderPadY = height * 0.018;
  for (const pt of orderedQuad) {
    if (
      pt.x < borderPadX ||
      pt.x > width - 1 - borderPadX ||
      pt.y < borderPadY ||
      pt.y > height - 1 - borderPadY
    ) {
      return null;
    }
  }

  // Verificar convexidad estricta (producto cruz consistente)
  let sign = 0;
  for (let i = 0; i < 4; i += 1) {
    const a = orderedQuad[i];
    const b = orderedQuad[(i + 1) % 4];
    const c = orderedQuad[(i + 2) % 4];
    const cr = cross2D(a, b, c);
    if (Math.abs(cr) < 1e-3) return null;
    const s = cr > 0 ? 1 : -1;
    if (sign === 0) sign = s;
    else if (s !== sign) return null;
  }

  const quadArea = polygonArea(orderedQuad);
  const totalArea = width * height;
  const quadAreaRatio = quadArea / Math.max(1, totalArea);
  if (quadAreaRatio < 0.09 || quadAreaRatio > 0.89) return null;

  // Coherencia entre área real del objeto y cuadrilátero (flexible si dedos recortaron una muesca lateral)
  const fillRatio = componentArea / Math.max(1, quadArea);
  if (fillRatio < minFillRatio || fillRatio > 1.07) return null;

  // Ángulos internos razonables para una perspectiva real
  for (let i = 0; i < 4; i += 1) {
    const ang = interiorAngleDeg(
      orderedQuad[(i + 3) % 4],
      orderedQuad[i],
      orderedQuad[(i + 1) % 4]
    );
    if (ang < 46 || ang > 134) return null;
  }

  const wTop = Math.hypot(tr.x - tl.x, tr.y - tl.y);
  const wBot = Math.hypot(br.x - bl.x, br.y - bl.y);
  const hLeft = Math.hypot(bl.x - tl.x, bl.y - tl.y);
  const hRight = Math.hypot(br.x - tr.x, br.y - tr.y);

  const minSide = Math.min(wTop, wBot, hLeft, hRight);
  if (minSide < Math.min(width, height) * 0.14) return null;

  const wRatio = Math.max(wTop, wBot) / Math.max(1, Math.min(wTop, wBot));
  const hRatio = Math.max(hLeft, hRight) / Math.max(1, Math.min(hLeft, hRight));
  if (wRatio > 2.35 || hRatio > 2.35) return null;

  return {
    quad: orderedQuad,
    quadAreaRatio,
    fillRatio,
  };
}

function expandQuadOutward(quad, width, height, expandRatio = 0.045) {
  let cx = 0;
  let cy = 0;
  for (let i = 0; i < 4; i += 1) {
    cx += quad[i].x;
    cy += quad[i].y;
  }
  cx *= 0.25;
  cy *= 0.25;

  const maxX = width - 1;
  const maxY = height - 1;
  const scale = 1 + expandRatio * 2;

  return quad.map((pt) => ({
    x: clamp(cx + (pt.x - cx) * scale, 1, maxX - 1),
    y: clamp(cy + (pt.y - cy) * scale, 1, maxY - 1),
  }));
}

function extractQuadOrOrientedBox(
  mask,
  width,
  height,
  componentArea,
  minFrameRatio,
  paddingRatio,
  handAreaRatio = 0
) {
  const total = width * height;
  const boundaryPts = [];

  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  let sumX = 0;
  let sumY = 0;
  let weightedSumX = 0;
  let weightedSumY = 0;
  let weightTotal = 0;
  let handTouchCount = 0;

  for (let y = 0; y < height; y += 1) {
    const rowOff = y * width;
    for (let x = 0; x < width; x += 1) {
      const idx = rowOff + x;
      if (mask[idx] !== 1) continue;

      sumX += x;
      sumY += y;
      const gradW = 1 + localGradBuf[idx] * 0.45;
      weightedSumX += x * gradW;
      weightedSumY += y * gradW;
      weightTotal += gradW;

      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;

      const isEdge =
        x === 0 ||
        x === width - 1 ||
        y === 0 ||
        y === height - 1 ||
        mask[idx - 1] === 0 ||
        mask[idx + 1] === 0 ||
        mask[idx - width] === 0 ||
        mask[idx + width] === 0;
      if (isEdge) {
        boundaryPts.push({ x, y });

        if (handAreaRatio > 0) {
          let nearHand = false;
          const y0 = Math.max(0, y - 2);
          const y1 = Math.min(height - 1, y + 2);
          const x0 = Math.max(0, x - 2);
          const x1 = Math.min(width - 1, x + 2);
          for (let hy = y0; hy <= y1 && !nearHand; hy += 1) {
            const hRow = hy * width;
            for (let hx = x0; hx <= x1; hx += 1) {
              if (handMaskBuf[hRow + hx] === 1) {
                nearHand = true;
                break;
              }
            }
          }
          if (nearHand) handTouchCount += 1;
        }
      }
    }
  }

  const handBorderOverlapRatio =
    boundaryPts.length > 0 ? handTouchCount / boundaryPts.length : 0;
  const useGradAnchor =
    weightTotal > 0 && (handAreaRatio >= 0.025 || handBorderOverlapRatio >= 0.08);

  const cx = useGradAnchor
    ? weightedSumX / weightTotal
    : sumX / componentArea;
  const cy = useGradAnchor
    ? weightedSumY / weightTotal
    : sumY / componentArea;

  // PCA 2D sobre la silueta (ponderada por energía de gradientes si hay mano parcial)
  let covXX = 0;
  let covYY = 0;
  let covXY = 0;
  let pcaWeightSum = 0;
  for (let y = minY; y <= maxY; y += 1) {
    const rowOff = y * width;
    const dy = y - cy;
    for (let x = minX; x <= maxX; x += 1) {
      const idx = rowOff + x;
      if (mask[idx] !== 1) continue;
      const dx = x - cx;
      const w = useGradAnchor ? 1 + localGradBuf[idx] * 0.45 : 1;
      covXX += dx * dx * w;
      covYY += dy * dy * w;
      covXY += dx * dy * w;
      pcaWeightSum += w;
    }
  }
  const invPcaW = 1 / Math.max(1, pcaWeightSum);
  covXX *= invPcaW;
  covYY *= invPcaW;
  covXY *= invPcaW;

  const trace = covXX + covYY;
  const diff = covXX - covYY;
  const disc = Math.sqrt(diff * diff + 4 * covXY * covXY);
  const lambda1 = Math.max(1e-3, 0.5 * (trace + disc));
  const lambda2 = Math.max(1e-3, 0.5 * (trace - disc));
  const elongation = Math.sqrt(lambda1 / lambda2);

  // Ángulo respecto al eje más cercano (horizontal o vertical) para no rotar objetos erguidos 90°
  const majorTheta = 0.5 * Math.atan2(2 * covXY, covXX - covYY);
  let skewRad = majorTheta;
  while (skewRad > Math.PI * 0.25) skewRad -= Math.PI * 0.5;
  while (skewRad < -Math.PI * 0.25) skewRad += Math.PI * 0.5;
  const skewDeg = (skewRad * 180) / Math.PI;

  const invW = 1 / width;
  const invH = 1 / height;
  const rawW = (maxX - minX + 1) * invW;
  const rawH = (maxY - minY + 1) * invH;
  const rawBox = {
    x: minX * invW,
    y: minY * invH,
    width: rawW,
    height: rawH,
  };

  const padMult = 1 + paddingRatio * 2;
  const targetSide = Math.min(
    1,
    Math.max(minFrameRatio, rawW * padMult, rawH * padMult)
  );
  // Si hay dedos en los laterales, anclar el centro del recorte hacia la masa de gradientes (texto/logo)
  const geomCenterX = rawBox.x + rawW * 0.5;
  const geomCenterY = rawBox.y + rawH * 0.5;
  const boxCx = useGradAnchor
    ? geomCenterX * 0.62 + cx * invW * 0.38
    : geomCenterX;
  const boxCy = useGradAnchor
    ? geomCenterY * 0.62 + cy * invH * 0.38
    : geomCenterY;
  const cropBox = {
    x: clamp(boxCx - targetSide * 0.5, 0, 1 - targetSide),
    y: clamp(boxCy - targetSide * 0.5, 0, 1 - targetSide),
    width: targetSide,
    height: targetSide,
  };

  // Nivel 1: Convex Hull + approxPolyDP para detectar cuadrilátero real (cajas, sobres, etiquetas)
  const hull = computeConvexHull(boundaryPts);
  const hullPeri = polygonPerimeter(hull);
  const hullArea = polygonArea(hull);
  const solidity = componentArea / Math.max(1, hullArea);
  const minSolidity = handBorderOverlapRatio > 0.08 ? 0.58 : 0.68;
  const minFillRatio = handBorderOverlapRatio > 0.08 ? 0.58 : 0.74;

  if (hull.length >= 4 && hullPeri > 20 && solidity >= minSolidity) {
    const epsMultipliers = [0.02, 0.03, 0.044, 0.06];
    for (const mul of epsMultipliers) {
      let poly = approxPolyDPClosed(hull, hullPeri * mul);

      if (poly.length === 5) {
        let bestFour = null;
        let bestArea = 0;
        for (let skip = 0; skip < 5; skip += 1) {
          const cand = poly.filter((_, idx) => idx !== skip);
          const a = polygonArea(cand);
          if (a > bestArea) {
            bestArea = a;
            bestFour = cand;
          }
        }
        if (bestFour && bestArea / Math.max(1, polygonArea(poly)) >= 0.92) {
          poly = bestFour;
        }
      }

      if (poly.length === 4) {
        const ordered = orderQuadCorners(poly);
        const valid = validateQuadCandidate(
          ordered,
          width,
          height,
          componentArea,
          minFillRatio
        );
        if (valid) {
          const expandedPx = expandQuadOutward(valid.quad, width, height, 0.04);
          return {
            method: 'quad_warp',
            quadNormalized: expandedPx.map((p) => ({
              x: p.x * invW,
              y: p.y * invH,
            })),
            cropBox,
            rawObjectBox: rawBox,
            skewDeg,
            areaRatio: componentArea / total,
            handBorderOverlapRatio,
            isLowSaliency: false,
          };
        }
      }
    }
  }

  // Nivel 2: Caja orientada PCA cuando el objeto (ej. botella o tubo) está inclinado 4°..34°
  if (
    boundaryPts.length >= 8 &&
    elongation >= 1.32 &&
    Math.abs(skewDeg) >= 4.0 &&
    Math.abs(skewDeg) <= 34.0 &&
    componentArea / total <= 0.78
  ) {
    const ux = Math.cos(skewRad);
    const uy = Math.sin(skewRad);
    const vx = -uy;
    const vy = ux;
    let minU = Infinity;
    let maxU = -Infinity;
    let minV = Infinity;
    let maxV = -Infinity;

    for (const pt of boundaryPts) {
      const dx = pt.x - cx;
      const dy = pt.y - cy;
      const u = dx * ux + dy * uy;
      const v = dx * vx + dy * vy;
      if (u < minU) minU = u;
      if (u > maxU) maxU = u;
      if (v < minV) minV = v;
      if (v > maxV) maxV = v;
    }

    const padU = (maxU - minU) * 0.08;
    const padV = (maxV - minV) * 0.08;
    minU -= padU;
    maxU += padU;
    minV -= padV;
    maxV += padV;

    const toPt = (u, v) => ({
      x: cx + u * ux + v * vx,
      y: cy + u * uy + v * vy,
    });
    const rotCorners = orderQuadCorners([
      toPt(minU, minV),
      toPt(maxU, minV),
      toPt(maxU, maxV),
      toPt(minU, maxV),
    ]);

    const insideFrame = rotCorners.every(
      (p) =>
        p.x >= -width * 0.03 &&
        p.x <= width * 1.03 &&
        p.y >= -height * 0.03 &&
        p.y <= height * 1.03
    );

    if (insideFrame) {
      return {
        method: 'oriented_bbox',
        quadNormalized: rotCorners.map((p) => ({
          x: clamp(p.x * invW, 0.004, 0.996),
          y: clamp(p.y * invH, 0.004, 0.996),
        })),
        cropBox,
        rawObjectBox: rawBox,
        skewDeg,
        areaRatio: componentArea / total,
        handBorderOverlapRatio,
        isLowSaliency: false,
      };
    }
  }

  // Nivel 3: Recorte por contorno ajustado (botellas derechas / bolsas irregulares)
  if (rawW >= 0.88 && rawH >= 0.88 && componentArea / total >= 0.78) {
    return {
      method: 'guided_center',
      quadNormalized: null,
      cropBox: { x: 0, y: 0, width: 1, height: 1 },
      rawObjectBox: rawBox,
      skewDeg,
      areaRatio: componentArea / total,
      handBorderOverlapRatio,
      isLowSaliency: true,
    };
  }

  return {
    method: 'contour_bbox',
    quadNormalized: null,
    cropBox,
    rawObjectBox: rawBox,
    skewDeg,
    areaRatio: componentArea / total,
    handBorderOverlapRatio,
    isLowSaliency: false,
  };
}

/**
 * Función pura y determinista sobre cualquier `ImageData` (`112x112` o `144x144`)
 * que detecta la silueta dominante y decide la geometría de recorte/perspectiva:
 * `'quad_warp'` -> `'oriented_bbox'` -> `'contour_bbox'` -> `'guided_center'`.
 */
export function detectProductGeometry(
  imageData,
  {
    minFrameRatio = DEFAULT_MIN_CROP_RATIO,
    paddingRatio = DEFAULT_CROP_PADDING_RATIO,
  } = {}
) {
  const width = imageData?.width | 0;
  const height = imageData?.height | 0;
  const data = imageData?.data;

  if (!data || width < 16 || height < 16) {
    const ones = new Uint8Array(Math.max(1, width * height)).fill(1);
    const zeros = new Uint8Array(Math.max(1, width * height));
    return {
      method: 'guided_center',
      quadNormalized: null,
      cropBox: { x: 0, y: 0, width: 1, height: 1 },
      rawObjectBox: { x: 0, y: 0, width: 1, height: 1 },
      skewDeg: 0,
      areaRatio: 1,
      handAreaRatio: 0,
      handBorderOverlapRatio: 0,
      saliencyConfidence: 0,
      isLowSaliency: true,
      mask: ones,
      handMask: zeros,
      gridWidth: Math.max(1, width),
      gridHeight: Math.max(1, height),
    };
  }

  const total = width * height;
  ensureWorkBuffers(total);

  // 1) Conversión rápida a CIELAB en búferes preasignados
  for (let i = 0; i < total; i += 1) {
    const p = i * 4;
    const lr = SRGB_TO_LINEAR[data[p]];
    const lg = SRGB_TO_LINEAR[data[p + 1]];
    const lb = SRGB_TO_LINEAR[data[p + 2]];

    const X = (0.4124564 * lr + 0.3575761 * lg + 0.1804375 * lb) / 0.95047;
    const Y = 0.2126729 * lr + 0.7151522 * lg + 0.072175 * lb;
    const Z = (0.0193339 * lr + 0.119192 * lg + 0.9503041 * lb) / 1.08883;

    const fx = labF(X);
    const fy = labF(Y);
    const fz = labF(Z);

    labLBuf[i] = 116 * fy - 16;
    labABuf[i] = 500 * (fx - fy);
    labBBuf[i] = 200 * (fy - fz);
  }

  // 1b) Máscara de mano probable (YCbCr + CIELAB conectada al borde exterior y baja textura)
  const { handAreaRatio } = computeBorderConnectedHandMask(data, width, height);

  // 2) Modelado robusto de fondo 4-bordes excluyendo píxeles de mano
  const { bgL, bgA, bgB, bgSpread } = computeRobustBackgroundModel(width, height);

  // 3) Puntuación de objeto combinando distancia LAB, bordes en L* y desconexión de mano
  const invW = 1 / width;
  const invH = 1 / height;
  const marginX = Math.max(1, Math.floor(width * 0.025));
  const marginY = Math.max(1, Math.floor(height * 0.025));

  for (let y = 0; y < height; y += 1) {
    const dy = (y + 0.5) * invH - 0.5;
    const dySq = dy * dy;
    const rowOff = y * width;
    const inMarginY = y < marginY || y >= height - marginY;

    for (let x = 0; x < width; x += 1) {
      const idx = rowOff + x;
      if (
        inMarginY ||
        x < marginX ||
        x >= width - marginX ||
        handMaskBuf[idx] === 1
      ) {
        fgRawBuf[idx] = 0;
        continue;
      }

      const dL = Math.abs(labLBuf[idx] - bgL);
      const dA = labABuf[idx] - bgA;
      const dB = labBBuf[idx] - bgB;
      const labDist = Math.sqrt(0.32 * dL * dL + 1.38 * (dA * dA + dB * dB));
      const adjustedDist = Math.max(0, labDist - bgSpread * 0.35);

      const edgeMag = localGradBuf[idx] * 1.15;

      const dx = (x + 0.5) * invW - 0.5;
      const spatialWeight = Math.exp(-0.55 * (dx * dx + dySq));

      // Compresión suave sobre picos extremos (texto/código de barras) para que
      // zonas impresas muy oscuras no eleven Otsu por encima de mitades pastel del mismo empaque.
      const rawEnergy = (adjustedDist * 1.35 + Math.min(28, edgeMag) * 0.45) * spatialWeight;
      fgRawBuf[idx] = rawEnergy > 62 ? 62 + (rawEnergy - 62) * 0.25 : rawEnergy;
    }
  }

  // Suavizado 3x3 Gaussiano ligero sobre el mapa de energía
  let maxEnergy = 0;
  let sumEnergy = 0;
  for (let y = 1; y < height - 1; y += 1) {
    const r0 = (y - 1) * width;
    const r1 = y * width;
    const r2 = (y + 1) * width;
    for (let x = 1; x < width - 1; x += 1) {
      const idx = r1 + x;
      if (handMaskBuf[idx] === 1) {
        fgSmoothBuf[idx] = 0;
        continue;
      }
      const val =
        (fgRawBuf[r0 + x - 1] +
          fgRawBuf[r0 + x] * 2 +
          fgRawBuf[r0 + x + 1] +
          fgRawBuf[r1 + x - 1] * 2 +
          fgRawBuf[idx] * 4 +
          fgRawBuf[r1 + x + 1] * 2 +
          fgRawBuf[r2 + x - 1] +
          fgRawBuf[r2 + x] * 2 +
          fgRawBuf[r2 + x + 1]) *
        0.0625;
      fgSmoothBuf[idx] = val;
      if (val > maxEnergy) maxEnergy = val;
      sumEnergy += val;
    }
  }

  const avgEnergy = sumEnergy / Math.max(1, (width - 2) * (height - 2));
  const contrastSpan = Math.max(0, maxEnergy - avgEnergy);

  if (maxEnergy < 11 || contrastSpan < 4.5) {
    maskBuf.fill(1, 0, total);
    return {
      method: 'guided_center',
      quadNormalized: null,
      cropBox: { x: 0, y: 0, width: 1, height: 1 },
      rawObjectBox: { x: 0, y: 0, width: 1, height: 1 },
      skewDeg: 0,
      areaRatio: 1,
      handAreaRatio,
      handBorderOverlapRatio: 0,
      saliencyConfidence: 0,
      isLowSaliency: true,
      mask: maskBuf,
      handMask: handMaskBuf,
      gridWidth: width,
      gridHeight: height,
    };
  }

  // Umbral híbrido Otsu + piso mínimo sobre energía del fondo
  const otsuThr = computeOtsuThreshold(fgSmoothBuf, total, 0, maxEnergy);
  const threshold = Math.max(
    9.5 + bgSpread * 0.45,
    avgEnergy + contrastSpan * 0.18,
    otsuThr * 0.82
  );

  maskBuf.fill(0, 0, total);
  for (let y = 1; y < height - 1; y += 1) {
    const rowOff = y * width;
    for (let x = 1; x < width - 1; x += 1) {
      const idx = rowOff + x;
      if (fgSmoothBuf[idx] >= threshold && handMaskBuf[idx] === 0) {
        maskBuf[idx] = 1;
      }
    }
  }

  // Cierre morfológico 3x3 (Dilatación -> Erosión) manteniendo desconectados los dedos
  morphDilate3x3(maskBuf, morphTmpBuf, width, height);
  morphErode3x3(morphTmpBuf, maskBuf, width, height);
  if (handAreaRatio > 0) {
    for (let i = 0; i < total; i += 1) {
      if (handMaskBuf[i] === 1) maskBuf[i] = 0;
    }
  }

  // Aislar componente principal centrado y rellenar huecos interiores
  const componentArea = isolateDominantComponentAndFillHoles(
    maskBuf,
    width,
    height
  );

  if (componentArea < Math.max(16, total * 0.03)) {
    maskBuf.fill(1, 0, total);
    return {
      method: 'guided_center',
      quadNormalized: null,
      cropBox: { x: 0, y: 0, width: 1, height: 1 },
      rawObjectBox: { x: 0, y: 0, width: 1, height: 1 },
      skewDeg: 0,
      areaRatio: 1,
      handAreaRatio,
      handBorderOverlapRatio: 0,
      saliencyConfidence: 0,
      isLowSaliency: true,
      mask: maskBuf,
      handMask: handMaskBuf,
      gridWidth: width,
      gridHeight: height,
    };
  }

  const geom = extractQuadOrOrientedBox(
    maskBuf,
    width,
    height,
    componentArea,
    minFrameRatio,
    paddingRatio,
    handAreaRatio
  );
  const saliencyConfidence = Math.min(1, contrastSpan / 42);

  return {
    ...geom,
    handAreaRatio,
    saliencyConfidence,
    mask: maskBuf,
    handMask: handMaskBuf,
    gridWidth: width,
    gridHeight: height,
  };
}

// -----------------------------------------------------------------------------
// 3. Homografía 3x3 exacta (eliminación Gaussiana con pivoteo) + Warp Bilineal
// -----------------------------------------------------------------------------

/**
 * Resuelve la matriz de transformación proyectiva 3x3 H (9 elementos, H[8] = 1)
 * tal que [x, y, 1]^T ~ H * [u, v, 1]^T mapeando `fromQuad` -> `toQuad`.
 */
export function solveHomography(fromQuad, toQuad) {
  if (!fromQuad || !toQuad || fromQuad.length !== 4 || toQuad.length !== 4) {
    return null;
  }

  homographyAug.fill(0);
  for (let k = 0; k < 4; k += 1) {
    const u = fromQuad[k].x;
    const v = fromQuad[k].y;
    const x = toQuad[k].x;
    const y = toQuad[k].y;

    const r1 = (k * 2) * 9;
    homographyAug[r1 + 0] = u;
    homographyAug[r1 + 1] = v;
    homographyAug[r1 + 2] = 1;
    homographyAug[r1 + 6] = -u * x;
    homographyAug[r1 + 7] = -v * x;
    homographyAug[r1 + 8] = x;

    const r2 = (k * 2 + 1) * 9;
    homographyAug[r2 + 3] = u;
    homographyAug[r2 + 4] = v;
    homographyAug[r2 + 5] = 1;
    homographyAug[r2 + 6] = -u * y;
    homographyAug[r2 + 7] = -v * y;
    homographyAug[r2 + 8] = y;
  }

  // Eliminación Gaussiana con pivoteo parcial (8x8)
  for (let col = 0; col < 8; col += 1) {
    let pivotRow = col;
    let maxAbs = Math.abs(homographyAug[col * 9 + col]);
    for (let r = col + 1; r < 8; r += 1) {
      const val = Math.abs(homographyAug[r * 9 + col]);
      if (val > maxAbs) {
        maxAbs = val;
        pivotRow = r;
      }
    }
    if (maxAbs < 1e-10) return null;

    if (pivotRow !== col) {
      for (let c = col; c < 9; c += 1) {
        const tmp = homographyAug[col * 9 + c];
        homographyAug[col * 9 + c] = homographyAug[pivotRow * 9 + c];
        homographyAug[pivotRow * 9 + c] = tmp;
      }
    }

    const invPivot = 1 / homographyAug[col * 9 + col];
    for (let c = col; c < 9; c += 1) {
      homographyAug[col * 9 + c] *= invPivot;
    }

    for (let r = 0; r < 8; r += 1) {
      if (r === col) continue;
      const factor = homographyAug[r * 9 + col];
      if (Math.abs(factor) < 1e-15) continue;
      for (let c = col; c < 9; c += 1) {
        homographyAug[r * 9 + c] -= factor * homographyAug[col * 9 + c];
      }
    }
  }

  return new Float64Array([
    homographyAug[0 * 9 + 8],
    homographyAug[1 * 9 + 8],
    homographyAug[2 * 9 + 8],
    homographyAug[3 * 9 + 8],
    homographyAug[4 * 9 + 8],
    homographyAug[5 * 9 + 8],
    homographyAug[6 * 9 + 8],
    homographyAug[7 * 9 + 8],
    1,
  ]);
}

let warpedHandMaskBuf = new Uint8Array(PERSP_OUT_SIZE * PERSP_OUT_SIZE);
function ensureWarpedHandMask(total) {
  if (warpedHandMaskBuf.length < total) {
    warpedHandMaskBuf = new Uint8Array(total);
  }
}

/**
 * Rectifica `srcImageData` usando `srcQuadNormalized` (`[{x,y} x 4]`) hacia `dstImageData` (ej. 224x224)
 * mediante mapeo inverso (dst -> src) e interpolación bilineal subpíxel, preservando la relación de aspecto.
 * Si se pasa `handMask`, proyecta también la máscara de dedos al espacio 224x224 (`outWarpedHandMask`).
 */
export function warpPerspectiveImageData(
  srcImageData,
  dstImageData,
  srcQuadNormalized,
  {
    marginRatio = 0.035,
    neutralFill = 128,
    handMask = null,
    maskWidth = 0,
    maskHeight = 0,
    outWarpedHandMask = null,
  } = {}
) {
  const srcData = srcImageData?.data;
  const srcW = srcImageData?.width | 0;
  const srcH = srcImageData?.height | 0;
  const dstData = dstImageData?.data;
  const dstW = dstImageData?.width | 0;
  const dstH = dstImageData?.height | 0;

  if (!srcData || !dstData || !srcQuadNormalized || srcQuadNormalized.length !== 4) {
    return false;
  }

  if (outWarpedHandMask && outWarpedHandMask.length >= dstW * dstH) {
    outWarpedHandMask.fill(0, 0, dstW * dstH);
  }
  const hasHandMask =
    Boolean(handMask) && maskWidth >= 8 && maskHeight >= 8;

  const orderedNorm = orderQuadCorners(srcQuadNormalized);
  const srcPx = orderedNorm.map((p) => ({
    x: p.x * (srcW - 1),
    y: p.y * (srcH - 1),
  }));

  const [tl, tr, br, bl] = srcPx;
  const avgW =
    0.5 *
    (Math.hypot(tr.x - tl.x, tr.y - tl.y) +
      Math.hypot(br.x - bl.x, br.y - bl.y));
  const avgH =
    0.5 *
    (Math.hypot(bl.x - tl.x, bl.y - tl.y) +
      Math.hypot(br.x - tr.x, br.y - tr.y));
  const rawAspect = avgW / Math.max(1, avgH);

  // Encajar relación de aspecto dentro del lienzo cuadrado 224x224 sin deformar objetos esbeltos
  const padX = dstW * marginRatio;
  const padY = dstH * marginRatio;
  const usableW = dstW - 2 * padX;
  const usableH = dstH - 2 * padY;

  let fitW = usableW;
  let fitH = usableH;
  if (rawAspect < 0.88) {
    const clampedAspect = Math.max(0.45, rawAspect);
    fitW = usableH * clampedAspect;
  } else if (rawAspect > 1.14) {
    const clampedAspect = Math.min(2.22, rawAspect);
    fitH = usableW / clampedAspect;
  }

  const u0 = (dstW - fitW) * 0.5;
  const u1 = u0 + fitW - 1;
  const v0 = (dstH - fitH) * 0.5;
  const v1 = v0 + fitH - 1;

  const dstQuad = [
    { x: u0, y: v0 },
    { x: u1, y: v0 },
    { x: u1, y: v1 },
    { x: u0, y: v1 },
  ];

  // Resolver homografía inversa: dst (u,v) -> src (x,y) para evitar huecos de muestreo
  const H = solveHomography(dstQuad, srcPx);
  if (!H) return false;

  const h0 = H[0];
  const h1 = H[1];
  const h2 = H[2];
  const h3 = H[3];
  const h4 = H[4];
  const h5 = H[5];
  const h6 = H[6];
  const h7 = H[7];

  const maxSrcX = srcW - 1;
  const maxSrcY = srcH - 1;
  const uMin = Math.floor(u0);
  const uMax = Math.ceil(u1);
  const vMin = Math.floor(v0);
  const vMax = Math.ceil(v1);

  for (let v = 0; v < dstH; v += 1) {
    const rowOff = v * dstW * 4;
    const pixRowOff = v * dstW;
    const insideV = v >= vMin && v <= vMax;

    for (let u = 0; u < dstW; u += 1) {
      const dstIdx = rowOff + u * 4;
      if (!insideV || u < uMin || u > uMax) {
        dstData[dstIdx] = neutralFill;
        dstData[dstIdx + 1] = neutralFill;
        dstData[dstIdx + 2] = neutralFill;
        dstData[dstIdx + 3] = 255;
        continue;
      }

      const denom = h6 * u + h7 * v + 1;
      if (Math.abs(denom) < 1e-6) {
        dstData[dstIdx] = neutralFill;
        dstData[dstIdx + 1] = neutralFill;
        dstData[dstIdx + 2] = neutralFill;
        dstData[dstIdx + 3] = 255;
        continue;
      }

      const invD = 1 / denom;
      const sx = (h0 * u + h1 * v + h2) * invD;
      const sy = (h3 * u + h4 * v + h5) * invD;

      if (hasHandMask && outWarpedHandMask && sx >= 0 && sx <= maxSrcX && sy >= 0 && sy <= maxSrcY) {
        const mx = clamp(Math.round((sx / maxSrcX) * (maskWidth - 1)), 0, maskWidth - 1);
        const my = clamp(Math.round((sy / maxSrcY) * (maskHeight - 1)), 0, maskHeight - 1);
        if (handMask[my * maskWidth + mx] === 1) {
          outWarpedHandMask[pixRowOff + u] = 1;
        }
      }

      if (sx < 0 || sx >= maxSrcX || sy < 0 || sy >= maxSrcY) {
        const cx = clamp(Math.round(sx), 0, maxSrcX);
        const cy = clamp(Math.round(sy), 0, maxSrcY);
        const sp = (cy * srcW + cx) * 4;
        dstData[dstIdx] = srcData[sp];
        dstData[dstIdx + 1] = srcData[sp + 1];
        dstData[dstIdx + 2] = srcData[sp + 2];
        dstData[dstIdx + 3] = 255;
        continue;
      }

      const x0 = sx | 0;
      const y0 = sy | 0;
      const x1 = x0 < maxSrcX ? x0 + 1 : maxSrcX;
      const y1 = y0 < maxSrcY ? y0 + 1 : maxSrcY;
      const fx = sx - x0;
      const fy = sy - y0;
      const fx1 = 1 - fx;
      const fy1 = 1 - fy;

      const w00 = fx1 * fy1;
      const w10 = fx * fy1;
      const w01 = fx1 * fy;
      const w11 = fx * fy;

      const p00 = (y0 * srcW + x0) * 4;
      const p10 = (y0 * srcW + x1) * 4;
      const p01 = (y1 * srcW + x0) * 4;
      const p11 = (y1 * srcW + x1) * 4;

      dstData[dstIdx] = clampByte(
        srcData[p00] * w00 +
          srcData[p10] * w10 +
          srcData[p01] * w01 +
          srcData[p11] * w11
      );
      dstData[dstIdx + 1] = clampByte(
        srcData[p00 + 1] * w00 +
          srcData[p10 + 1] * w10 +
          srcData[p01 + 1] * w01 +
          srcData[p11 + 1] * w11
      );
      dstData[dstIdx + 2] = clampByte(
        srcData[p00 + 2] * w00 +
          srcData[p10 + 2] * w10 +
          srcData[p01 + 2] * w01 +
          srcData[p11 + 2] * w11
      );
      dstData[dstIdx + 3] = 255;
    }
  }

  return true;
}

/**
 * Neutraliza hacia gris neutro (128) los píxeles de dedos/mano que hayan quedado dentro
 * del recorte 224x224 para evitar que el color piel contamine el embedding o miniatura.
 * Devuelve la fracción [0..1] de píxeles del recorte pertenecientes a mano.
 */
export function suppressHandPixelsInCrop(
  cropImageData,
  saliencyInfo,
  { alpha = 0.86 } = {}
) {
  const data = cropImageData?.data;
  const width = cropImageData?.width | 0;
  const height = cropImageData?.height | 0;
  if (!data || width < 4 || height < 4 || !saliencyInfo) return 0;

  const total = width * height;
  const keep = 1 - clamp(alpha, 0, 1);
  const bias = 128 * clamp(alpha, 0, 1);

  // Caso A: Máscara de mano ya proyectada por homografía 224x224
  if (
    saliencyInfo.warpedHandMask &&
    saliencyInfo.warpedHandMask.length >= total
  ) {
    const wMask = saliencyInfo.warpedHandMask;
    let count = 0;
    for (let i = 0; i < total; i += 1) {
      if (wMask[i] !== 1) continue;
      count += 1;
      const p = i * 4;
      data[p] = clampByte(data[p] * keep + bias);
      data[p + 1] = clampByte(data[p + 1] * keep + bias);
      data[p + 2] = clampByte(data[p + 2] * keep + bias);
    }
    return count / total;
  }

  // Caso B: Mapeo desde cropBox en la grilla de trabajo
  const handMask = saliencyInfo.handMask;
  const gw = saliencyInfo.gridWidth | 0;
  const gh = saliencyInfo.gridHeight | 0;
  const cropBox = saliencyInfo.cropBox;
  if (!handMask || !cropBox || gw < 4 || gh < 4) return 0;

  const invW = 1 / width;
  const invH = 1 / height;
  let handInCrop = 0;

  for (let y = 0; y < height; y += 1) {
    const nyCrop = (y + 0.5) * invH;
    const srcNy = cropBox.y + nyCrop * cropBox.height;
    const gy = clamp(Math.round(srcNy * (gh - 1)), 0, gh - 1);
    const maskRow = gy * gw;
    const rowOff = y * width * 4;

    for (let x = 0; x < width; x += 1) {
      const nxCrop = (x + 0.5) * invW;
      const srcNx = cropBox.x + nxCrop * cropBox.width;
      const gx = clamp(Math.round(srcNx * (gw - 1)), 0, gw - 1);
      if (handMask[maskRow + gx] !== 1) continue;

      handInCrop += 1;
      const p = rowOff + x * 4;
      data[p] = clampByte(data[p] * keep + bias);
      data[p + 1] = clampByte(data[p + 1] * keep + bias);
      data[p + 2] = clampByte(data[p + 2] * keep + bias);
    }
  }

  return handInCrop / total;
}

// -----------------------------------------------------------------------------
// 4. Overlay rojo de depuración para modo Bug y Orquestador de navegador
// -----------------------------------------------------------------------------
let debugHandCanvas = null;
let debugHandCtx = null;
let debugHandImgData = null;
const DEBUG_HAND_SIZE = 72;

export function buildHandMaskOverlayDataUrl(handMask, gridWidth, gridHeight) {
  if (
    typeof document === 'undefined' ||
    !handMask ||
    gridWidth < 8 ||
    gridHeight < 8
  ) {
    return null;
  }

  if (!debugHandCanvas) {
    debugHandCanvas = document.createElement('canvas');
    debugHandCanvas.width = DEBUG_HAND_SIZE;
    debugHandCanvas.height = DEBUG_HAND_SIZE;
    debugHandCtx = debugHandCanvas.getContext('2d');
    if (debugHandCtx) {
      debugHandImgData = debugHandCtx.createImageData(
        DEBUG_HAND_SIZE,
        DEBUG_HAND_SIZE
      );
    }
  }
  if (!debugHandCtx || !debugHandImgData) return null;

  const dst = debugHandImgData.data;
  let anyHand = false;
  for (let y = 0; y < DEBUG_HAND_SIZE; y += 1) {
    const gy = Math.min(
      gridHeight - 1,
      Math.floor((y / DEBUG_HAND_SIZE) * gridHeight)
    );
    const gRow = gy * gridWidth;
    const dRow = y * DEBUG_HAND_SIZE * 4;
    for (let x = 0; x < DEBUG_HAND_SIZE; x += 1) {
      const gx = Math.min(
        gridWidth - 1,
        Math.floor((x / DEBUG_HAND_SIZE) * gridWidth)
      );
      const p = dRow + x * 4;
      if (handMask[gRow + gx] === 1) {
        anyHand = true;
        dst[p] = 239;
        dst[p + 1] = 68;
        dst[p + 2] = 68;
        dst[p + 3] = 115; // Rojo semitransparente (~45%)
      } else {
        dst[p + 3] = 0;
      }
    }
  }

  if (!anyHand) return null;
  debugHandCtx.putImageData(debugHandImgData, 0, 0);
  try {
    return debugHandCanvas.toDataURL('image/png');
  } catch {
    return null;
  }
}

let sharedDstImageData = null;

function mapRoiQuadToSourceNormalized(quad, baseSx, baseSy, baseSide, sw, sh) {
  if (!Array.isArray(quad)) return null;
  return quad.map((pt) => ({
    x: clamp((baseSx + pt.x * baseSide) / sw, 0, 1),
    y: clamp((baseSy + pt.y * baseSide) / sh, 0, 1),
  }));
}

/**
 * Inspección ligera (< 2 ms) para overlay de depuración visual en vivo (sin generar warp 224x224).
 */
export function inspectLiveGeometryPreview(
  sourceEl,
  { roiRatio = 0.74, includeHandOverlay = false } = {}
) {
  if (!sourceEl || typeof document === 'undefined') return null;
  const sw =
    sourceEl.videoWidth || sourceEl.naturalWidth || sourceEl.width || 0;
  const sh =
    sourceEl.videoHeight || sourceEl.naturalHeight || sourceEl.height || 0;
  if (sw < 16 || sh < 16) return null;

  const baseSide = Math.max(
    16,
    Math.round(Math.min(sw, sh) * clamp(roiRatio, 0.3, 1.0))
  );
  const baseSx = Math.max(0, Math.round((sw - baseSide) * 0.5));
  const baseSy = Math.max(0, Math.round((sh - baseSide) * 0.5));

  const workPair = getWorkCanvasAndCtx(PERSP_LIVE_WORK_SIZE);
  if (!workPair) return null;

  try {
    workPair.ctx.drawImage(
      sourceEl,
      baseSx,
      baseSy,
      baseSide,
      baseSide,
      0,
      0,
      PERSP_LIVE_WORK_SIZE,
      PERSP_LIVE_WORK_SIZE
    );
  } catch {
    return null;
  }

  const workImg = workPair.ctx.getImageData(
    0,
    0,
    PERSP_LIVE_WORK_SIZE,
    PERSP_LIVE_WORK_SIZE
  );
  const geom = detectProductGeometry(workImg);
  const handOverlayUrl =
    includeHandOverlay && geom.handAreaRatio >= 0.004
      ? buildHandMaskOverlayDataUrl(
          geom.handMask,
          geom.gridWidth,
          geom.gridHeight
        )
      : null;

  return {
    method: geom.method,
    skewDeg: geom.skewDeg,
    areaRatio: geom.areaRatio,
    handAreaRatio: geom.handAreaRatio || 0,
    handBorderOverlapRatio: geom.handBorderOverlapRatio || 0,
    handOverlayUrl,
    saliencyConfidence: geom.saliencyConfidence,
    isLowSaliency: geom.isLowSaliency,
    quadInRoi: geom.quadNormalized,
    cropBoxInRoi: geom.cropBox,
    quadInSource: mapRoiQuadToSourceNormalized(
      geom.quadNormalized,
      baseSx,
      baseSy,
      baseSide,
      sw,
      sh
    ),
    normalizedSourceBox: {
      originX: (baseSx + geom.cropBox.x * baseSide) / sw,
      originY: (baseSy + geom.cropBox.y * baseSide) / sh,
      width: (geom.cropBox.width * baseSide) / sw,
      height: (geom.cropBox.height * baseSide) / sh,
    },
  };
}

/**
 * Pipeline completo de detección de contorno, rectificación de perspectiva (o fallback
 * orientado / bbox / centro guiado) y salida lista hacia `outCanvas` (`224x224`).
 */
export function detectAndRectifyProductView(
  sourceEl,
  {
    outCanvas = null,
    outCtx = null,
    roiRatio = 0.76,
    fastLiveMode = false,
    cleanThumbHandEdges = false,
    includeHandOverlay = false,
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

  const baseSide = Math.max(
    16,
    Math.round(Math.min(sw, sh) * clamp(roiRatio, 0.3, 1.0))
  );
  const baseSx = Math.max(0, Math.round((sw - baseSide) * 0.5));
  const baseSy = Math.max(0, Math.round((sh - baseSide) * 0.5));

  const workSize = fastLiveMode ? PERSP_LIVE_WORK_SIZE : PERSP_WORK_SIZE;
  const workPair = getWorkCanvasAndCtx(workSize);
  if (!workPair) return null;

  try {
    workPair.ctx.drawImage(
      sourceEl,
      baseSx,
      baseSy,
      baseSide,
      baseSide,
      0,
      0,
      workSize,
      workSize
    );
  } catch {
    return null;
  }

  const workImg = workPair.ctx.getImageData(0, 0, workSize, workSize);
  const geom = detectProductGeometry(workImg, {
    minFrameRatio,
    paddingRatio,
  });

  const targetPair =
    outCanvas && outCtx
      ? { canvas: outCanvas, ctx: outCtx }
      : getDefaultOutCanvasAndCtx();
  if (!targetPair) return null;
  const dstCanvas = targetPair.canvas;
  const dstCtx = targetPair.ctx;

  let finalMethod = geom.method;
  let warpedOk = false;
  let activeWarpedHandMask = null;

  if (
    (geom.method === 'quad_warp' || geom.method === 'oriented_bbox') &&
    geom.quadNormalized
  ) {
    const capSize = fastLiveMode ? PERSP_OUT_SIZE : PERSP_SOURCE_CAPTURE_SIZE;
    const capPair = getSourceCaptureCanvasAndCtx(capSize);
    if (capPair) {
      capPair.ctx.drawImage(
        sourceEl,
        baseSx,
        baseSy,
        baseSide,
        baseSide,
        0,
        0,
        capSize,
        capSize
      );
      const capImg = capPair.ctx.getImageData(0, 0, capSize, capSize);
      if (
        !sharedDstImageData ||
        sharedDstImageData.width !== dstCanvas.width ||
        sharedDstImageData.height !== dstCanvas.height
      ) {
        sharedDstImageData = dstCtx.createImageData(
          dstCanvas.width,
          dstCanvas.height
        );
      }

      if (geom.handAreaRatio > 0) {
        ensureWarpedHandMask(dstCanvas.width * dstCanvas.height);
        activeWarpedHandMask = warpedHandMaskBuf;
      }

      warpedOk = warpPerspectiveImageData(
        capImg,
        sharedDstImageData,
        geom.quadNormalized,
        {
          marginRatio: 0.035,
          neutralFill: 128,
          handMask: geom.handAreaRatio > 0 ? geom.handMask : null,
          maskWidth: geom.gridWidth,
          maskHeight: geom.gridHeight,
          outWarpedHandMask: activeWarpedHandMask,
        }
      );
      if (warpedOk) {
        dstCtx.putImageData(sharedDstImageData, 0, 0);
      }
    }
    if (!warpedOk) {
      finalMethod = geom.isLowSaliency ? 'guided_center' : 'contour_bbox';
      activeWarpedHandMask = null;
    }
  }

  const cb = geom.cropBox;
  const srcCropX = Math.max(0, Math.round(baseSx + cb.x * baseSide));
  const srcCropY = Math.max(0, Math.round(baseSy + cb.y * baseSide));
  const srcCropW = Math.max(16, Math.round(cb.width * baseSide));
  const srcCropH = Math.max(16, Math.round(cb.height * baseSide));

  if (!warpedOk) {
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
  }

  const saliencyPayload = {
    cropBox: cb,
    rawObjectBox: geom.rawObjectBox,
    saliencyConfidence: geom.saliencyConfidence,
    isLowSaliency: geom.isLowSaliency,
    mask: geom.mask,
    handMask: geom.handMask,
    warpedHandMask: activeWarpedHandMask,
    handAreaRatio: geom.handAreaRatio || 0,
    handBorderOverlapRatio: geom.handBorderOverlapRatio || 0,
    gridWidth: geom.gridWidth,
    gridHeight: geom.gridHeight,
  };

  // En modo Aprender, atenuar suavemente residuos de dedos en el borde de la miniatura guardada
  if (cleanThumbHandEdges && geom.handAreaRatio > 0.01) {
    const thumbData = dstCtx.getImageData(
      0,
      0,
      dstCanvas.width,
      dstCanvas.height
    );
    suppressHandPixelsInCrop(thumbData, saliencyPayload, { alpha: 0.52 });
    dstCtx.putImageData(thumbData, 0, 0);
  }

  const handOverlayUrl =
    includeHandOverlay && geom.handAreaRatio >= 0.004
      ? buildHandMaskOverlayDataUrl(
          geom.handMask,
          geom.gridWidth,
          geom.gridHeight
        )
      : null;

  return {
    canvas: dstCanvas,
    ctx: dstCtx,
    method: finalMethod,
    wasWarped: warpedOk,
    cropBox: cb,
    rawObjectBox: geom.rawObjectBox,
    quadNormalized: geom.quadNormalized,
    quadInSource: mapRoiQuadToSourceNormalized(
      geom.quadNormalized,
      baseSx,
      baseSy,
      baseSide,
      sw,
      sh
    ),
    normalizedSourceBox: {
      originX: srcCropX / sw,
      originY: srcCropY / sh,
      width: srcCropW / sw,
      height: srcCropH / sh,
    },
    skewDeg: geom.skewDeg,
    areaRatio: geom.areaRatio,
    handAreaRatio: geom.handAreaRatio || 0,
    handBorderOverlapRatio: geom.handBorderOverlapRatio || 0,
    handOverlayUrl,
    saliencyConfidence: geom.saliencyConfidence,
    isLowSaliency: geom.isLowSaliency,
    saliencyInfo: saliencyPayload,
  };
}
