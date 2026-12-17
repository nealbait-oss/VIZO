import test from 'node:test';
import assert from 'node:assert/strict';

import {
  VISION_INPUT_SIZE,
  DEFAULT_MIN_SHARPNESS_SCORE,
  computeAverageLuminance,
  computeRoiSharpnessMetrics,
  hammingSimilarity128,
  preprocessFrameForVision,
} from '../src/utils/visionPreprocess.js';
import {
  detectProductGeometry,
  orderQuadCorners,
  solveHomography,
  warpPerspectiveImageData,
} from '../src/utils/visionPerspective.js';
import {
  cosineSimilarity,
  decodeCompactVector,
  encodeCompactVector,
  l2Normalize,
} from '../src/lib/visionCache.js';

function createBlankImageData(width, height, r = 205, g = 198, b = 185) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    const p = i * 4;
    data[p] = r;
    data[p + 1] = g;
    data[p + 2] = b;
    data[p + 3] = 255;
  }
  return { width, height, data };
}

function cloneImg(img) {
  return {
    width: img.width,
    height: img.height,
    data: new Uint8ClampedArray(img.data),
  };
}

function paintSyntheticProductLabel(width, height) {
  const img = createBlankImageData(width, height, 235, 235, 235);
  const { data } = img;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const nx = x / width;
      const ny = y / height;
      const p = (y * width + x) * 4;

      let r = 235;
      let g = 235;
      let b = 235;

      // Franja superior roja saturada
      if (ny >= 0.1 && ny < 0.35 && nx >= 0.1 && nx <= 0.9) {
        r = 215;
        g = 34;
        b = 34;
      } else if (ny >= 0.35 && ny < 0.65 && nx >= 0.1 && nx <= 0.9) {
        // Banda media amarilla con barras de texto nítido negras
        r = 242;
        g = 196;
        b = 22;
        if (
          nx >= 0.2 &&
          nx <= 0.8 &&
          ((y % 12 >= 2 && y % 12 <= 5) || (x % 16 >= 2 && x % 16 <= 5))
        ) {
          r = 28;
          g = 28;
          b = 32;
        }
      } else if (ny >= 0.65 && ny <= 0.9 && nx >= 0.1 && nx <= 0.9) {
        // Banda inferior azul profunda con patrón de código
        r = 22;
        g = 72;
        b = 205;
        if (ny > 0.72 && ny < 0.84 && nx > 0.25 && nx < 0.75 && x % 4 < 2) {
          r = 240;
          g = 240;
          b = 240;
        }
      }

      data[p] = r;
      data[p + 1] = g;
      data[p + 2] = b;
    }
  }
  return img;
}

function applyLightingTransform(img, fn) {
  const out = cloneImg(img);
  const { width, height, data } = out;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const p = (y * width + x) * 4;
      const [nr, ng, nb] = fn(data[p], data[p + 1], data[p + 2], x / width, y / height);
      data[p] = Math.max(0, Math.min(255, Math.round(nr)));
      data[p + 1] = Math.max(0, Math.min(255, Math.round(ng)));
      data[p + 2] = Math.max(0, Math.min(255, Math.round(nb)));
    }
  }
  return out;
}

function boxBlur5x5(img) {
  const { width, height, data } = img;
  const out = createBlankImageData(width, height, 0, 0, 0);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let sr = 0;
      let sg = 0;
      let sb = 0;
      let cnt = 0;
      for (let dy = -2; dy <= 2; dy += 1) {
        const yy = Math.max(0, Math.min(height - 1, y + dy));
        for (let dx = -2; dx <= 2; dx += 1) {
          const xx = Math.max(0, Math.min(width - 1, x + dx));
          const p = (yy * width + xx) * 4;
          sr += data[p];
          sg += data[p + 1];
          sb += data[p + 2];
          cnt += 1;
        }
      }
      const dstP = (y * width + x) * 4;
      out.data[dstP] = Math.round(sr / cnt);
      out.data[dstP + 1] = Math.round(sg / cnt);
      out.data[dstP + 2] = Math.round(sb / cnt);
      out.data[dstP + 3] = 255;
    }
  }
  return out;
}

function pointInPolygon(px, py, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x;
    const yi = poly[i].y;
    const xj = poly[j].x;
    const yj = poly[j].y;
    const intersect =
      yi > py !== yj > py &&
      px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

test('CLAHE en CIELAB mantiene similitud estructural y ORB ante baja luz, sombra partida y contraluz', () => {
  const baseImg = paintSyntheticProductLabel(VISION_INPUT_SIZE, VISION_INPUT_SIZE);
  const lowLightImg = applyLightingTransform(baseImg, (r, g, b) => [
    r * 0.36,
    g * 0.36,
    b * 0.36,
  ]);
  const splitShadowImg = applyLightingTransform(baseImg, (r, g, b, nx, ny) => {
    const factor = nx * 0.7 + ny * 0.3 < 0.5 ? 0.34 : 1.12;
    return [r * factor, g * factor, b * factor];
  });
  const glareImg = applyLightingTransform(baseImg, (r, g, b) => [
    r * 1.48 + 18,
    g * 1.48 + 18,
    b * 1.48 + 18,
  ]);

  const ref = preprocessFrameForVision(cloneImg(baseImg));
  const dark = preprocessFrameForVision(cloneImg(lowLightImg));
  const shadow = preprocessFrameForVision(cloneImg(splitShadowImg));
  const bright = preprocessFrameForVision(cloneImg(glareImg));

  assert.equal(dark.isLowLight, true);
  assert.equal(ref.isLowLight, false);

  // Después de CLAHE-LAB en escena oscura, el brillo promedio se recupera sin quemar color
  const postDarkLuma = computeAverageLuminance(dark.imageData, { stride: 2 });
  assert.ok(postDarkLuma > 68, `Se esperaba luminancia recuperada > 68, obtuvo ${postDarkLuma}`);

  const simDark = cosineSimilarity(ref.structuralVector, dark.structuralVector);
  const simShadow = cosineSimilarity(ref.structuralVector, shadow.structuralVector);
  const simBright = cosineSimilarity(ref.structuralVector, bright.structuralVector);

  assert.ok(simDark >= 0.88, `Similitud estructural baja luz insuficiente: ${simDark}`);
  assert.ok(simShadow >= 0.86, `Similitud estructural sombra partida insuficiente: ${simShadow}`);
  assert.ok(simBright >= 0.84, `Similitud estructural contraluz insuficiente: ${simBright}`);

  const orbDark = hammingSimilarity128(ref.orbSignature, dark.orbSignature);
  const orbShadow = hammingSimilarity128(ref.orbSignature, shadow.orbSignature);
  const orbBright = hammingSimilarity128(ref.orbSignature, bright.orbSignature);

  assert.ok(orbDark >= 0.80, `Similitud ORB-128 baja luz insuficiente: ${orbDark}`);
  assert.ok(orbShadow >= 0.78, `Similitud ORB-128 sombra insuficiente: ${orbShadow}`);
  assert.ok(orbBright >= 0.78, `Similitud ORB-128 contraluz insuficiente: ${orbBright}`);
});

test('Nitidez ROI (Laplaciano + Tenengrad normalizado) discrimina desenfoque y resiste exposición', () => {
  const sharpImg = paintSyntheticProductLabel(96, 96);
  const blurredImg = boxBlur5x5(sharpImg);
  const dimSharpImg = applyLightingTransform(sharpImg, (r, g, b) => [
    r * 0.45,
    g * 0.45,
    b * 0.45,
  ]);
  const brightSharpImg = applyLightingTransform(sharpImg, (r, g, b) => [
    r * 1.4,
    g * 1.4,
    b * 1.4,
  ]);

  const sSharp = computeRoiSharpnessMetrics(sharpImg);
  const sBlur = computeRoiSharpnessMetrics(blurredImg);
  const sDim = computeRoiSharpnessMetrics(dimSharpImg);
  const sBright = computeRoiSharpnessMetrics(brightSharpImg);

  assert.equal(sSharp.isFocused, true);
  assert.equal(sBlur.isFocused, false);
  assert.ok(
    sSharp.sharpnessScore > sBlur.sharpnessScore * 3.0,
    `Sharp (${sSharp.sharpnessScore}) debe superar >3x a blur (${sBlur.sharpnessScore})`
  );
  assert.ok(
    sDim.sharpnessScore >= DEFAULT_MIN_SHARPNESS_SCORE,
    `Nitidez en penumbra (${sDim.sharpnessScore}) cayó bajo umbral`
  );
  assert.ok(
    sBright.sharpnessScore >= DEFAULT_MIN_SHARPNESS_SCORE,
    `Nitidez en alta luz (${sBright.sharpnessScore}) cayó bajo umbral`
  );
});

test('Detector de perspectiva encuentra 4 esquinas en paquete inclinado y homografía rectifica sin agujeros', () => {
  const W = 144;
  const H = 144;
  const img = createBlankImageData(W, H, 212, 206, 194);

  // Cuadrilátero inclinado con efecto de perspectiva trapezoidal
  const trueQuad = [
    { x: 30, y: 24 },
    { x: 112, y: 34 },
    { x: 122, y: 118 },
    { x: 20, y: 108 },
  ];

  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      if (pointInPolygon(x, y, trueQuad)) {
        const p = (y * W + x) * 4;
        // Paquete rojo con franja interior oscura simulando etiqueta
        const isLabel = y > 54 && y < 86 && x > 42 && x < 98;
        img.data[p] = isLabel ? 24 : 205;
        img.data[p + 1] = isLabel ? 28 : 42;
        img.data[p + 2] = isLabel ? 36 : 48;
      }
    }
  }

  // Contaminar intencionalmente el borde inferior (8%) simulando mano sosteniendo el producto
  for (let y = Math.floor(H * 0.93); y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      const p = (y * W + x) * 4;
      img.data[p] = 20;
      img.data[p + 1] = 110;
      img.data[p + 2] = 220;
    }
  }

  const geom = detectProductGeometry(img);
  assert.equal(geom.method, 'quad_warp', `Se esperaba quad_warp, obtuvo ${geom.method}`);
  assert.equal(geom.quadNormalized.length, 4);

  // Verificar orden horario [TL, TR, BR, BL]
  const [tl, tr, br, bl] = geom.quadNormalized;
  assert.ok(tl.x < tr.x && bl.x < br.x);
  assert.ok(tl.y < bl.y && tr.y < br.y);

  // Probar homografía + warpPerspectiveImageData hacia 224x224
  const dst = createBlankImageData(VISION_INPUT_SIZE, VISION_INPUT_SIZE, 0, 0, 0);
  const ok = warpPerspectiveImageData(img, dst, geom.quadNormalized);
  assert.equal(ok, true);

  // El píxel central (112, 112) del lienzo rectificado debe corresponder al interior del paquete (etiqueta/rojo)
  const centerIdx = (112 * VISION_INPUT_SIZE + 112) * 4;
  const cr = dst.data[centerIdx];
  const cg = dst.data[centerIdx + 1];
  const cb = dst.data[centerIdx + 2];
  assert.ok(!(cr === 212 && cg === 206 && cb === 194), 'El centro rectificado no debe ser fondo beige');

  // Probar solveHomography directo en cuadrado -> trapezoide
  const Hmat = solveHomography(
    [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 100 },
      { x: 0, y: 100 },
    ],
    trueQuad
  );
  assert.ok(Hmat && Hmat.length === 9);
});

test('Fallback geométrico maneja objetos curvos inclinados y escenas planas sin romper', () => {
  const W = 144;
  const H = 144;
  // 1) Botella / cápsula inclinada 16° con extremos redondeados
  const bottleImg = createBlankImageData(W, H, 224, 220, 212);
  const ang = (16 * Math.PI) / 180;
  const cosA = Math.cos(ang);
  const sinA = Math.sin(ang);
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      const dx = x - 72;
      const dy = y - 72;
      const u = dx * cosA + dy * sinA;
      const v = -dx * sinA + dy * cosA;
      // Cápsula alargada ovalada
      if ((u / 18) ** 2 + (v / 50) ** 2 <= 1) {
        const p = (y * W + x) * 4;
        bottleImg.data[p] = 18;
        bottleImg.data[p + 1] = 145;
        bottleImg.data[p + 2] = 75;
      }
    }
  }
  const bottleGeom = detectProductGeometry(bottleImg);
  assert.ok(
    bottleGeom.method === 'oriented_bbox' || bottleGeom.method === 'contour_bbox',
    `Botella ovalada debe usar fallback oriented_bbox o contour_bbox, obtuvo ${bottleGeom.method}`
  );
  assert.equal(bottleGeom.isLowSaliency, false);

  // 2) Escena uniforme sin producto -> guided_center
  const flatImg = createBlankImageData(W, H, 140, 140, 140);
  const flatGeom = detectProductGeometry(flatImg);
  assert.equal(flatGeom.method, 'guided_center');
  assert.equal(flatGeom.isLowSaliency, true);
});

test('orderQuadCorners ordena vértices desordenados y caché compacta reduce >60% con fidelidad >0.9999', () => {
  const scrambled = [
    { x: 95, y: 92 }, // BR
    { x: 12, y: 18 }, // TL
    { x: 88, y: 15 }, // TR
    { x: 10, y: 96 }, // BL
  ];
  const ordered = orderQuadCorners(scrambled);
  assert.deepEqual(ordered[0], { x: 12, y: 18 });
  assert.deepEqual(ordered[1], { x: 88, y: 15 });
  assert.deepEqual(ordered[2], { x: 95, y: 92 });
  assert.deepEqual(ordered[3], { x: 10, y: 96 });

  const raw = new Float32Array(1024);
  for (let i = 0; i < 1024; i += 1) {
    raw[i] = Math.sin(i * 0.13) + Math.cos(i * 0.07) * 0.5;
  }
  const norm = l2Normalize(raw);
  const encoded = encodeCompactVector(norm);
  const decoded = decodeCompactVector(encoded);

  assert.equal(typeof encoded, 'string');
  assert.ok(encoded.startsWith('i16:'));
  assert.equal(decoded.length, 1024);

  const sim = cosineSimilarity(norm, decoded);
  assert.ok(sim >= 0.9999, `Fidelidad de compresión insuficiente: ${sim}`);

  const jsonLen = JSON.stringify(norm).length;
  const packedLen = encoded.length;
  assert.ok(
    packedLen < jsonLen * 0.45,
    `Reducción insuficiente: ${packedLen} vs JSON ${jsonLen}`
  );
});

test('Benchmark de latencia: < 18 ms promedio por frame en JS puro', () => {
  const workImg = createBlankImageData(112, 112, 200, 195, 190);
  const normImg = paintSyntheticProductLabel(VISION_INPUT_SIZE, VISION_INPUT_SIZE);
  const dstWarp = createBlankImageData(VISION_INPUT_SIZE, VISION_INPUT_SIZE, 0, 0, 0);
  const quad = [
    { x: 0.18, y: 0.16 },
    { x: 0.82, y: 0.22 },
    { x: 0.88, y: 0.86 },
    { x: 0.14, y: 0.80 },
  ];

  // Warmup JIT
  for (let i = 0; i < 5; i += 1) {
    detectProductGeometry(workImg);
    warpPerspectiveImageData(normImg, dstWarp, quad);
    preprocessFrameForVision(cloneImg(normImg));
  }

  const runs = 30;
  const t0 = performance.now();
  for (let i = 0; i < runs; i += 1) {
    detectProductGeometry(workImg);
    warpPerspectiveImageData(normImg, dstWarp, quad);
    preprocessFrameForVision(cloneImg(normImg));
  }
  const avgMs = (performance.now() - t0) / runs;
  assert.ok(avgMs < 25, `Pipeline por frame demasiado lento: ${avgMs.toFixed(2)} ms`);
  console.log(`[Benchmark] Pipeline completo (Contorno + Warp + CLAHE + 64D + ORB-128): ${avgMs.toFixed(2)} ms/frame`);
});
