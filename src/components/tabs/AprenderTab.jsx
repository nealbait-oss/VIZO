import React, {
  useState,
  useEffect,
  useRef,
  useMemo,
  useCallback,
} from 'react';
import {
  Search,
  Plus,
  Camera,
  Check,
  RotateCcw,
  ArrowLeft,
  Sparkles,
  X,
  Flashlight,
  FlashlightOff,
  SunDim,
} from 'lucide-react';
import {
  MAX_REFERENCE_ANGLES,
  PHOTO_ANGLES,
  REQUIRED_STABLE_MS,
  normalizeOcrTokens,
  collectEmbeddingsFromSamples,
} from '../../lib/visionCache';
import { useCameraStream } from '../../hooks/useCameraStream';
import {
  triggerAngleStepSound,
  triggerScanConfirmFeedback,
} from '../../lib/soundEffects';

function mapCoverBoxToPixels(box, sourceW, sourceH, containerW, containerH) {
  if (!box || !sourceW || !sourceH || !containerW || !containerH) {
    return null;
  }

  const scale = Math.max(containerW / sourceW, containerH / sourceH);
  const renderedW = sourceW * scale;
  const renderedH = sourceH * scale;
  const offsetX = (containerW - renderedW) / 2;
  const offsetY = (containerH - renderedH) / 2;

  const rawLeft = offsetX + box.x * renderedW;
  const rawTop = offsetY + box.y * renderedH;
  const rawWidth = box.width * renderedW;
  const rawHeight = box.height * renderedH;

  const left = Math.max(2, Math.min(containerW - 36, rawLeft));
  const top = Math.max(2, Math.min(containerH - 36, rawTop));
  const right = Math.min(containerW - 2, rawLeft + rawWidth);
  const bottom = Math.min(containerH - 2, rawTop + rawHeight);

  return {
    x: left,
    y: top,
    width: Math.max(36, right - left),
    height: Math.max(36, bottom - top),
  };
}

const INITIAL_RENDER_BATCH = 40;
const HINT_THROTTLE_MS = 400;

function getSampleCount(product) {
  const baseSamples = Array.isArray(product?.visual_samples)
    ? product.visual_samples.filter(
        (s) =>
          s &&
          !s.adaptive &&
          (Array.isArray(s.embedding) || Array.isArray(s.vector))
      )
    : [];
  return Math.min(MAX_REFERENCE_ANGLES, baseSamples.length);
}

const ProductLearnRow = React.memo(function ProductLearnRow({
  product,
  onSelect,
}) {
  const count = getSampleCount(product);
  const isComplete = count >= MAX_REFERENCE_ANGLES;

  return (
    <button
      type="button"
      onClick={() => onSelect(product)}
      className="vizo-list-card w-full min-h-[68px] p-3.5 rounded-3xl bg-[#121215] border border-white/[0.08] hover:border-[#10B981]/45 active:scale-[0.99] flex items-center justify-between gap-3 text-left transition"
    >
      <div className="flex items-center gap-3 min-w-0 flex-1">
        {product.image_url ? (
          <img
            src={product.image_url}
            alt={product.name}
            loading="lazy"
            decoding="async"
            className="w-12 h-12 rounded-2xl object-cover bg-[#1A1A1E] border border-white/[0.06] shrink-0"
          />
        ) : (
          <div className="w-12 h-12 rounded-2xl bg-[#1A1A1E] border border-white/[0.06] flex items-center justify-center text-xs font-semibold text-[#8E8E93] shrink-0">
            {product.name?.slice(0, 2).toUpperCase()}
          </div>
        )}

        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-semibold text-white truncate">
            {product.name}
          </h3>
          <p className="text-[11px] text-[#8E8E93] mt-0.5">
            {isComplete
              ? '4/4 listos • Toca para reentrenar ángulos'
              : 'Toca para capturar 4 ángulos guiados'}
          </p>
        </div>
      </div>

      <span
        className={`shrink-0 px-2.5 py-1 rounded-full font-mono text-xs font-semibold border ${
          isComplete
            ? 'bg-[#10B981]/15 border-[#10B981]/35 text-[#13C27B]'
            : count > 0
            ? 'bg-amber-500/15 border-amber-400/30 text-amber-300'
            : 'bg-[#1A1A1E] border-white/[0.08] text-[#8E8E93]'
        }`}
      >
        {count}/{MAX_REFERENCE_ANGLES}
      </span>
    </button>
  );
});

function buildInitialSlots(product) {
  const existing = Array.isArray(product?.visual_samples)
    ? product.visual_samples.filter(
        (s) =>
          s &&
          !s.adaptive &&
          (Array.isArray(s.embedding) || Array.isArray(s.vector))
      )
    : [];
  return PHOTO_ANGLES.map((_, idx) => existing[idx] || null);
}

const AprenderTab = React.memo(function AprenderTab({
  products = [],
  onUpdateProduct,
  onRegisterProduct,
  cameraPermission = 'prompt',
  onRetryCameraPermission,
  showToast,
}) {
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedProductId, setSelectedProductId] = useState(null);
  const [visibleCount, setVisibleCount] = useState(INITIAL_RENDER_BATCH);
  const loadMoreRef = useRef(null);

  // Modal rápido "+ Nuevo producto"
  const [newModalOpen, setNewModalOpen] = useState(false);
  const [newName, setNewName] = useState('');
  const [newPrice, setNewPrice] = useState('');
  const [newStock, setNewStock] = useState('');
  const [newSku, setNewSku] = useState('');
  const [creatingProduct, setCreatingProduct] = useState(false);

  // Refs de cámara, visión (Sobel + luminancia + 3..2..1) y OCR en segundo plano
  const visorRef = useRef(null);
  const videoRef = useRef(null);
  const detectedBoxRef = useRef(null);
  const lastGuidanceUiRef = useRef({
    phase: 'framing',
    hint: 'Enfoca el frente del producto (0°)',
    updatedAt: 0,
  });
  const visionModRef = useRef(null);
  const ocrModRef = useRef(null);
  const isProcessingFrameRef = useRef(false);
  const prevGrayBufferRef = useRef(null);
  const stableSinceRef = useRef(null);
  const countdownStartRef = useRef(null);
  const lastAnnouncedSecRef = useRef(null);
  const motionWarnUntilRef = useRef(0);
  const frozenTimerRef = useRef(null);
  const shutterTimerRef = useRef(null);
  const ocrKeywordsRef = useRef([]);
  const ocrPendingPromiseRef = useRef(null);

  const loadVisionModule = useCallback(async () => {
    if (!visionModRef.current) {
      visionModRef.current = await import('../../lib/productVision');
    }
    return visionModRef.current;
  }, []);

  const loadOcrModule = useCallback(async () => {
    if (!ocrModRef.current) {
      ocrModRef.current = await import('../../lib/productOcr');
    }
    return ocrModRef.current;
  }, []);

  const [retryingCamera, setRetryingCamera] = useState(false);
  const [modelsReady, setModelsReady] = useState(false);

  // 4 ranuras guiadas: Frontal (0°), Derecho (90°), Reverso (180°), Izquierdo (270°)
  const [slots, setSlots] = useState([null, null, null, null]);
  const slotsRef = useRef([null, null, null, null]);
  const [activeSlot, setActiveSlot] = useState(0);

  // Estados de máquina visual: 'framing' | 'locked' | 'motion_warning'
  const [capturePhase, setCapturePhase] = useState('framing');
  const [countdown, setCountdown] = useState(null);
  const [shutterFlash, setShutterFlash] = useState(false);
  const [frozenPreview, setFrozenPreview] = useState(null);
  const [isLowLight, setIsLowLight] = useState(false);
  const lowLightRef = useRef(false);
  const [framingHint, setFramingHint] = useState(
    'Enfoca el frente del producto (0°)'
  );

  const [savingRefs, setSavingRefs] = useState(false);
  const [completedSave, setCompletedSave] = useState(false);

  const cameraNeeded = Boolean(selectedProductId) && !completedSave;
  const {
    cameraActive,
    cameraError,
    cameraErrorMessage,
    torchSupported,
    torchOn,
    toggleTorch,
    startCamera,
    stopCamera,
  } = useCameraStream({
    videoRef,
    enabled: cameraNeeded,
    idealWidth: 1280,
    idealHeight: 720,
    idealFrameRate: 60,
    maxFrameRate: 60,
  });

  const cameraDenied =
    cameraError === 'denied' || cameraPermission === 'denied';

  const selectedProduct = useMemo(
    () => products.find((p) => p.id === selectedProductId) || null,
    [products, selectedProductId]
  );

  const filteredProducts = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return products;
    return products.filter(
      (p) =>
        (p.name || '').toLowerCase().includes(q) ||
        (p.sku || '').toLowerCase().includes(q)
    );
  }, [products, searchQuery]);

  useEffect(() => {
    setVisibleCount(INITIAL_RENDER_BATCH);
  }, [searchQuery]);

  useEffect(() => {
    const sentinel = loadMoreRef.current;
    if (!sentinel || visibleCount >= filteredProducts.length) return undefined;

    if (typeof IntersectionObserver !== 'function') {
      setVisibleCount(filteredProducts.length);
      return undefined;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisibleCount((prev) =>
            Math.min(filteredProducts.length, prev + INITIAL_RENDER_BATCH)
          );
        }
      },
      { rootMargin: '240px 0px' }
    );

    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [visibleCount, filteredProducts.length]);

  const visibleProducts = useMemo(
    () => filteredProducts.slice(0, visibleCount),
    [filteredProducts, visibleCount]
  );

  const applyDetectedBoxDom = useCallback((boxPixels) => {
    const el = detectedBoxRef.current;
    if (!el) return;
    if (!boxPixels) {
      el.style.display = 'none';
      return;
    }
    el.style.display = 'block';
    el.style.width = `${Math.round(boxPixels.width)}px`;
    el.style.height = `${Math.round(boxPixels.height)}px`;
    el.style.transform = `translate3d(${Math.round(boxPixels.x)}px, ${Math.round(boxPixels.y)}px, 0)`;
  }, []);

  const syncGuidanceUi = useCallback((nextPhase, nextHint, force = false) => {
    const prev = lastGuidanceUiRef.current;
    const phaseChanged = nextPhase !== undefined && nextPhase !== prev.phase;
    const hintChanged = nextHint !== undefined && nextHint !== prev.hint;
    if (!phaseChanged && !hintChanged) return;

    const nowMs = Date.now();
    if (!force && !phaseChanged && nowMs - prev.updatedAt < HINT_THROTTLE_MS) {
      return;
    }

    lastGuidanceUiRef.current = {
      phase: nextPhase !== undefined ? nextPhase : prev.phase,
      hint: nextHint !== undefined ? nextHint : prev.hint,
      updatedAt: nowMs,
    };

    if (phaseChanged) setCapturePhase(nextPhase);
    if (hintChanged) setFramingHint(nextHint);
  }, []);

  const capturedCount = useMemo(
    () => slots.filter(Boolean).length,
    [slots]
  );
  const allCaptured = capturedCount === MAX_REFERENCE_ANGLES;
  const currentAngle = PHOTO_ANGLES[activeSlot] || PHOTO_ANGLES[0];

  const resetDetectors = useCallback(() => {
    stableSinceRef.current = null;
    countdownStartRef.current = null;
    lastAnnouncedSecRef.current = null;
    prevGrayBufferRef.current = null;
    motionWarnUntilRef.current = 0;
    setCountdown(null);
    syncGuidanceUi('framing', undefined, true);
  }, [syncGuidanceUi]);

  const launchBackgroundOcr = useCallback(
    (sourceEl) => {
      if (!sourceEl) return;
      const job = loadOcrModule()
        .then((ocrMod) =>
          ocrMod.extractOcrKeywordsFromSource(sourceEl, { timeoutMs: 4000 })
        )
        .then((keywords) => {
          if (Array.isArray(keywords) && keywords.length > 0) {
            const merged = normalizeOcrTokens([
              ...(ocrKeywordsRef.current || []),
              ...keywords,
            ]);
            ocrKeywordsRef.current = merged;
            if (slotsRef.current[0]) {
              slotsRef.current[0] = {
                ...slotsRef.current[0],
                ocr_keywords: merged,
              };
            }
            return merged;
          }
          return ocrKeywordsRef.current || [];
        })
        .catch(() => ocrKeywordsRef.current || [])
        .finally(() => {
          if (ocrPendingPromiseRef.current === job) {
            ocrPendingPromiseRef.current = null;
          }
        });

      ocrPendingPromiseRef.current = job;
    },
    [loadOcrModule]
  );

  const openLearningSession = useCallback(
    (product) => {
      const initial = buildInitialSlots(product);
      const firstEmpty = initial.findIndex((s) => !s);
      resetDetectors();
      slotsRef.current = initial;
      ocrKeywordsRef.current = Array.isArray(product?.ocr_keywords)
        ? product.ocr_keywords
        : [];
      ocrPendingPromiseRef.current = null;
      setSlots(initial);
      setActiveSlot(firstEmpty !== -1 ? firstEmpty : 0);
      applyDetectedBoxDom(null);
      setFrozenPreview(null);
      setCompletedSave(false);
      syncGuidanceUi(
        'framing',
        (PHOTO_ANGLES[firstEmpty !== -1 ? firstEmpty : 0] || PHOTO_ANGLES[0])
          .instruction,
        true
      );
      setSelectedProductId(product.id);
    },
    [resetDetectors, applyDetectedBoxDom, syncGuidanceUi]
  );

  const exitLearningSession = useCallback(() => {
    stopCamera();
    resetDetectors();
    const empty = [null, null, null, null];
    slotsRef.current = empty;
    ocrKeywordsRef.current = [];
    ocrPendingPromiseRef.current = null;
    setSlots(empty);
    setActiveSlot(0);
    setFrozenPreview(null);
    applyDetectedBoxDom(null);
    lowLightRef.current = false;
    setIsLowLight(false);
    setCompletedSave(false);
    setSelectedProductId(null);
  }, [stopCamera, resetDetectors, applyDetectedBoxDom]);

  // Precalentar MediaPipe bajo demanda solo al abrir cámara de entrenamiento y liberar al salir
  useEffect(() => {
    if (!selectedProductId) return undefined;
    let active = true;
    loadVisionModule()
      .then((m) => m.initProductVision())
      .then((res) => {
        if (active) setModelsReady(Boolean(res?.ready));
      })
      .catch(() => {
        if (active) setModelsReady(false);
      });
    return () => {
      active = false;
    };
  }, [selectedProductId, loadVisionModule]);

  useEffect(() => {
    return () => {
      visionModRef.current?.disposeProductVision?.();
      if (frozenTimerRef.current) clearTimeout(frozenTimerRef.current);
      if (shutterTimerRef.current) clearTimeout(shutterTimerRef.current);
    };
  }, []);

  const persistSlots = useCallback(
    async (slotsArray) => {
      if (!selectedProduct || savingRefs) return;
      const validRaw = slotsArray
        .filter(Boolean)
        .slice(0, MAX_REFERENCE_ANGLES);
      if (validRaw.length === 0) return;

      setSavingRefs(true);
      try {
        // Esperar brevemente (máx 2s) si el OCR de la toma Frontal 0° está terminando
        let ocrKeywords = [...(ocrKeywordsRef.current || [])];
        if (ocrPendingPromiseRef.current) {
          const settled = await Promise.race([
            ocrPendingPromiseRef.current,
            new Promise((resolve) => setTimeout(() => resolve(ocrKeywords), 2000)),
          ]);
          if (Array.isArray(settled) && settled.length > 0) {
            ocrKeywords = settled;
          }
        }

        const cleanKeywords = normalizeOcrTokens([
          ...(selectedProduct.ocr_keywords || []),
          ...ocrKeywords,
        ]);

        const validSamples = validRaw.map((sample, idx) => {
          const thumb = sample.thumb || sample.image_data || '';
          const nextSample = {
            ...sample,
            thumb,
          };
          delete nextSample.image_data;
          if (idx === 0 && cleanKeywords.length > 0) {
            nextSample.ocr_keywords = cleanKeywords;
          }
          return nextSample;
        });

        const existingAdaptive = Array.isArray(selectedProduct.visual_samples)
          ? selectedProduct.visual_samples.filter((s) => s && s.adaptive)
          : [];
        const combinedSamples = [...validSamples, ...existingAdaptive];
        const embeddingVectors = collectEmbeddingsFromSamples(combinedSamples);
        const nextImage =
          selectedProduct.image_url || validSamples[0]?.thumb || '';

        await onUpdateProduct(selectedProduct.id, {
          visual_samples: combinedSamples,
          embedding: embeddingVectors,
          ocr_keywords: cleanKeywords,
          image_url: nextImage,
        });

        triggerScanConfirmFeedback();
        setCompletedSave(true);
        stopCamera();
        showToast?.(
          `${selectedProduct.name} aprendido (${validSamples.length}/${MAX_REFERENCE_ANGLES})`
        );
      } finally {
        setSavingRefs(false);
      }
    },
    [selectedProduct, savingRefs, onUpdateProduct, stopCamera, showToast]
  );

  const captureSlotNow = useCallback(
    async (slotIndex) => {
      if (!videoRef.current || videoRef.current.readyState < 2 || savingRefs) {
        return false;
      }

      // En toma Frontal (0°), disparar lectura OCR en segundo plano antes de mover el producto
      if (slotIndex === 0) {
        launchBackgroundOcr(videoRef.current);
      }

      const angleObj = PHOTO_ANGLES[slotIndex] || PHOTO_ANGLES[0];
      const visionMod = await loadVisionModule();
      const captured = await visionMod.captureManualReferenceShot(
        videoRef.current,
        {
          angleLabel: angleObj.label,
        }
      );
      if (!captured) return false;

      if (shutterTimerRef.current) clearTimeout(shutterTimerRef.current);
      if (frozenTimerRef.current) clearTimeout(frozenTimerRef.current);

      setShutterFlash(true);
      shutterTimerRef.current = setTimeout(() => setShutterFlash(false), 160);

      setFrozenPreview(captured.thumb || captured.image_data);
      frozenTimerRef.current = setTimeout(() => setFrozenPreview(null), 250);

      try {
        navigator.vibrate?.([40, 30, 60]);
      } catch {
        // Ignorar en escritorio
      }
      triggerAngleStepSound(slotIndex);

      resetDetectors();

      const nextSlots = [...slotsRef.current];
      nextSlots[slotIndex] =
        slotIndex === 0 && ocrKeywordsRef.current.length > 0
          ? { ...captured, ocr_keywords: ocrKeywordsRef.current }
          : captured;
      slotsRef.current = nextSlots;
      setSlots(nextSlots);

      const nextAfter = nextSlots.findIndex((p, i) => i > slotIndex && !p);
      if (nextAfter !== -1) {
        setActiveSlot(nextAfter);
        syncGuidanceUi(undefined, PHOTO_ANGLES[nextAfter].instruction, true);
      } else {
        const firstEmpty = nextSlots.findIndex((p) => !p);
        if (firstEmpty !== -1) {
          setActiveSlot(firstEmpty);
          syncGuidanceUi(undefined, PHOTO_ANGLES[firstEmpty].instruction, true);
        }
      }

      if (nextSlots.every(Boolean)) {
        await persistSlots(nextSlots);
      }

      return true;
    },
    [
      savingRefs,
      launchBackgroundOcr,
      loadVisionModule,
      resetDetectors,
      persistSlots,
      syncGuidanceUi,
    ]
  );

  // Bucle en vivo desacoplado (180ms): Silueta + Sobel 3x3 + Estabilidad 1000ms sin bloquear los 60 FPS del video
  useEffect(() => {
    if (
      !selectedProductId ||
      !cameraActive ||
      completedSave ||
      savingRefs ||
      allCaptured ||
      slots[activeSlot]
    ) {
      resetDetectors();
      return undefined;
    }

    let cancelled = false;

    const interval = setInterval(async () => {
      if (
        cancelled ||
        document.hidden ||
        isProcessingFrameRef.current ||
        !videoRef.current ||
        videoRef.current.readyState < 2 ||
        !visorRef.current
      ) {
        return;
      }

      isProcessingFrameRef.current = true;
      try {
        const visionMod = await loadVisionModule();
        if (cancelled || !videoRef.current) return;

        const now = performance.now();

        if (countdownStartRef.current !== null) {
          const res = await visionMod.evaluateCaptureCandidate(
            videoRef.current,
            [],
            {
              prevGrayRef: prevGrayBufferRef,
              skipSimilarityCheck: true,
              skipEmbedding: true,
              skipThumb: true,
            }
          );

          if (cancelled || !videoRef.current) return;

          const nextLowLight = Boolean(res.isLowLight);
          if (lowLightRef.current !== nextLowLight) {
            lowLightRef.current = nextLowLight;
            setIsLowLight(nextLowLight);
          }

          const rect = visorRef.current?.getBoundingClientRect();
          applyDetectedBoxDom(
            res.boundingBox
              ? mapCoverBoxToPixels(
                  res.boundingBox,
                  videoRef.current.videoWidth,
                  videoRef.current.videoHeight,
                  rect?.width || 0,
                  rect?.height || 0
                )
              : null
          );

          const fm = res.focusMetrics;
          if (fm?.isBrusqueMotion || (fm && !fm.isFocused)) {
            countdownStartRef.current = null;
            stableSinceRef.current = null;
            lastAnnouncedSecRef.current = null;
            motionWarnUntilRef.current = now + 1100;
            setCountdown(null);
            syncGuidanceUi(
              'motion_warning',
              'Movimiento detectado, mantén el pulso',
              true
            );
            try {
              navigator.vibrate?.([25, 35]);
            } catch {
              // Ignorar
            }
            return;
          }

          const elapsedMs = now - countdownStartRef.current;
          if (elapsedMs >= 3000) {
            await captureSlotNow(activeSlot);
            return;
          }

          const remainingSec = Math.max(1, 3 - Math.floor(elapsedMs / 1000));
          if (lastAnnouncedSecRef.current !== remainingSec) {
            lastAnnouncedSecRef.current = remainingSec;
            setCountdown(remainingSec);
            try {
              navigator.vibrate?.(35);
            } catch {
              // Ignorar
            }
          }
          return;
        }

        const otherVectors = slots
          .filter((s, idx) => idx !== activeSlot && s)
          .map((s) => s.embedding || s.vector)
          .filter((v) => Array.isArray(v) && v.length > 0);

        const skipEmbNow =
          otherVectors.length === 0 || stableSinceRef.current !== null;

        const res = await visionMod.evaluateCaptureCandidate(
          videoRef.current,
          otherVectors,
          {
            prevGrayRef: prevGrayBufferRef,
            angleLabel: currentAngle.label,
            skipEmbedding: skipEmbNow,
            skipThumb: true,
          }
        );

        if (cancelled || !videoRef.current) return;

        const nextLowLight = Boolean(res.isLowLight);
        if (lowLightRef.current !== nextLowLight) {
          lowLightRef.current = nextLowLight;
          setIsLowLight(nextLowLight);
        }

        const rect = visorRef.current?.getBoundingClientRect();
        applyDetectedBoxDom(
          res.boundingBox
            ? mapCoverBoxToPixels(
                res.boundingBox,
                videoRef.current.videoWidth,
                videoRef.current.videoHeight,
                rect?.width || 0,
                rect?.height || 0
              )
            : null
        );

        if (res.status === 'loading') {
          stableSinceRef.current = null;
          syncGuidanceUi(undefined, 'Preparando visor...');
          return;
        }

        if (res.status === 'ready') {
          if (stableSinceRef.current === null) {
            stableSinceRef.current = now;
            syncGuidanceUi('framing', 'Mantén firme...');
          } else if (now - stableSinceRef.current >= REQUIRED_STABLE_MS) {
            countdownStartRef.current = now;
            lastAnnouncedSecRef.current = 3;
            syncGuidanceUi('locked', undefined, true);
            setCountdown(3);
            try {
              navigator.vibrate?.(35);
            } catch {
              // Ignorar
            }
          } else {
            syncGuidanceUi('framing', 'Mantén firme...');
          }
          return;
        }

        stableSinceRef.current = null;
        if (now < motionWarnUntilRef.current) {
          syncGuidanceUi(
            'motion_warning',
            'Movimiento detectado, mantén el pulso'
          );
          return;
        }

        if (res.status === 'same_angle') {
          syncGuidanceUi('framing', 'Gira un poco el producto');
        } else if (res.status === 'bad_framing') {
          syncGuidanceUi('framing', 'Centra el producto en el visor');
        } else if (res.status === 'unfocused') {
          syncGuidanceUi('framing', 'Enfoca el producto dentro de la retícula');
        } else if (res.status === 'unstable') {
          syncGuidanceUi('framing', 'Mantén el pulso quieto');
        } else {
          syncGuidanceUi('framing', currentAngle.instruction);
        }
      } catch (err) {
        if (import.meta.env.DEV) {
          console.warn('[VIZO][Aprender] Error en frame de análisis:', err);
        }
      } finally {
        isProcessingFrameRef.current = false;
      }
    }, 180);

    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [
    selectedProductId,
    cameraActive,
    completedSave,
    savingRefs,
    allCaptured,
    slots,
    activeSlot,
    currentAngle,
    loadVisionModule,
    resetDetectors,
    captureSlotNow,
    applyDetectedBoxDom,
    syncGuidanceUi,
  ]);

  const handleSelectOrRedoSlot = (idx) => {
    try {
      navigator.vibrate?.(25);
    } catch {
      // Ignorar
    }

    resetDetectors();
    setCompletedSave(false);
    setActiveSlot(idx);
    syncGuidanceUi('framing', PHOTO_ANGLES[idx].instruction, true);

    if (slotsRef.current[idx]) {
      const next = [...slotsRef.current];
      next[idx] = null;
      slotsRef.current = next;
      setSlots(next);
    }

    if (!cameraActive) {
      startCamera();
    }
  };

  const handleResetAll = () => {
    try {
      navigator.vibrate?.(30);
    } catch {
      // Ignorar
    }
    resetDetectors();
    setCompletedSave(false);
    const empty = [null, null, null, null];
    slotsRef.current = empty;
    ocrKeywordsRef.current = [];
    ocrPendingPromiseRef.current = null;
    setSlots(empty);
    setActiveSlot(0);
    syncGuidanceUi('framing', PHOTO_ANGLES[0].instruction, true);
    if (!cameraActive) {
      startCamera();
    }
  };

  const handleRetryCamera = async () => {
    if (retryingCamera) return;
    setRetryingCamera(true);
    try {
      if (cameraDenied) {
        const next = await onRetryCameraPermission?.();
        if (next === 'granted' || !next) {
          await startCamera();
        }
      } else {
        await startCamera();
      }
    } finally {
      setRetryingCamera(false);
    }
  };

  const handleCreateQuickProduct = async (e) => {
    e.preventDefault();
    if (!newName.trim() || creatingProduct) return;
    setCreatingProduct(true);
    try {
      const created = await onRegisterProduct({
        name: newName.trim(),
        sku: newSku.trim() || undefined,
        category: 'General',
        price: Number(newPrice || 0),
        stock: Math.max(0, Number.parseInt(newStock || '0', 10) || 0),
        image_url: '',
        show_in_store: true,
        visual_samples: [],
        embedding: [],
      });
      setNewModalOpen(false);
      setNewName('');
      setNewPrice('');
      setNewStock('');
      setNewSku('');
      if (created?.id) {
        openLearningSession(created);
      }
    } finally {
      setCreatingProduct(false);
    }
  };

  // PASO 2: Sesión de aprendizaje guiado (4 ángulos + silueta sin fondo + OCR en 0°)
  if (selectedProduct) {
    const isLocked = capturePhase === 'locked';
    const isMotionWarning = capturePhase === 'motion_warning';

    return (
      <div className="space-y-3.5 pb-6">
        {/* Encabezado de sesión */}
        <div className="flex items-center justify-between gap-3">
          <button
            type="button"
            onClick={exitLearningSession}
            className="min-h-[44px] inline-flex items-center gap-1.5 px-3.5 py-2 rounded-2xl bg-[#121215] border border-white/[0.08] text-xs font-semibold text-white hover:border-white/[0.18] transition"
          >
            <ArrowLeft className="w-4 h-4 text-[#10B981]" />
            <span>Cambiar</span>
          </button>

          <div className="min-w-0 flex-1 text-center">
            <p className="text-[10px] uppercase tracking-wider text-[#10B981] font-semibold">
              {allCaptured && completedSave
                ? 'Huella lista'
                : currentAngle.label}
            </p>
            <h2 className="text-sm font-semibold text-white truncate">
              {selectedProduct.name}
            </h2>
          </div>

          <span className="shrink-0 min-h-[36px] inline-flex items-center px-3 rounded-full bg-[#10B981]/15 border border-[#10B981]/35 font-mono text-xs font-bold text-[#13C27B]">
            {capturedCount}/{MAX_REFERENCE_ANGLES}
          </span>
        </div>

        {/* Visor inteligente */}
        <div
          ref={visorRef}
          className={`relative rounded-3xl overflow-hidden bg-[#000000] h-[360px] max-h-[54dvh] w-full flex items-center justify-center select-none transition-all duration-200 ${
            isLocked
              ? 'border-2 border-[#10B981] shadow-[0_0_28px_rgba(16,185,129,0.35)]'
              : isMotionWarning
              ? 'border border-amber-400/70'
              : 'border border-white/[0.08]'
          }`}
        >
          <video
            ref={videoRef}
            playsInline
            muted
            autoPlay
            style={{ transform: 'translateZ(0)', willChange: 'transform' }}
            className={`w-full h-full object-cover ${
              cameraActive && !completedSave ? 'block' : 'hidden'
            }`}
          />

          {frozenPreview && (
            <img
              src={frozenPreview}
              alt="Captura"
              decoding="async"
              className="absolute inset-0 w-full h-full object-cover z-20 ring-2 ring-[#10B981]"
            />
          )}

          <div
            className={`pointer-events-none absolute inset-0 bg-white z-30 transition-opacity duration-150 ${
              shutterFlash ? 'opacity-85' : 'opacity-0'
            }`}
          />

          {!cameraActive && !completedSave && (
            <div className="flex flex-col items-center justify-center p-6 text-center space-y-3 z-10">
              <div className="w-12 h-12 rounded-2xl bg-[#121215] border border-white/[0.08] flex items-center justify-center text-[#10B981]">
                <Camera className="w-6 h-6" />
              </div>
              <p className="text-xs text-[#8E8E93] max-w-[240px]">
                {cameraDenied
                  ? 'Permiso de cámara desactivado. Actívalo para capturar los 4 ángulos.'
                  : cameraErrorMessage || 'Iniciando cámara para captura guiada...'}
              </p>
              {(cameraDenied || cameraError) && (
                <button
                  type="button"
                  disabled={retryingCamera}
                  onClick={handleRetryCamera}
                  className="min-h-[44px] px-4 py-2 rounded-xl bg-[#10B981] hover:bg-[#13C27B] text-black text-xs font-semibold transition disabled:opacity-50"
                >
                  {retryingCamera
                    ? 'Solicitando...'
                    : cameraDenied
                    ? 'Permitir cámara'
                    : 'Reintentar cámara'}
                </button>
              )}
            </div>
          )}

          {!completedSave && (
            <div className="pointer-events-none absolute top-3.5 inset-x-3.5 z-10 flex items-center justify-between gap-2 px-3.5 py-2 rounded-2xl bg-zinc-950/90 border border-white/15">
              <span className="text-xs font-medium text-zinc-100 truncate">
                {allCaptured
                  ? '4/4 ángulos capturados'
                  : currentAngle.instruction}
              </span>
              <span className="font-mono text-[11px] font-bold text-[#10B981] shrink-0">
                {capturedCount}/4
              </span>
            </div>
          )}

          {/* Etiqueta discreta de poca luz (Y_avg < 75) */}
          {!completedSave && cameraActive && isLowLight && (
            <div className="pointer-events-none absolute top-16 left-3.5 z-20 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-amber-950/90 border border-amber-400/35 text-[11px] font-medium text-amber-200">
              <SunDim className="w-3.5 h-3.5 text-amber-300 shrink-0" />
              <span>Poca luz</span>
            </div>
          )}

          {/* Botón rápido de linterna (solo visible si el hardware lo soporta) */}
          {!completedSave && cameraActive && torchSupported && (
            <button
              type="button"
              onClick={toggleTorch}
              aria-label={torchOn ? 'Apagar linterna' : 'Encender linterna'}
              title={torchOn ? 'Apagar linterna' : 'Encender linterna'}
              className={`absolute top-16 right-3.5 z-20 w-11 h-11 rounded-full border flex items-center justify-center active:scale-95 transition ${
                torchOn
                  ? 'bg-amber-400 text-black border-amber-300 shadow-[0_0_16px_rgba(251,191,36,0.45)]'
                  : 'bg-zinc-900/90 text-white/90 border-white/20 hover:text-white'
              }`}
            >
              {torchOn ? (
                <Flashlight className="w-4 h-4" />
              ) : (
                <FlashlightOff className="w-4 h-4" />
              )}
            </button>
          )}

          {!completedSave && (
            <div
              ref={detectedBoxRef}
              style={{
                display: 'none',
                left: 0,
                top: 0,
                willChange: 'transform, width, height',
              }}
              className="pointer-events-none absolute transition-[transform,width,height] duration-150 ease-out"
            >
              <div
                className={`absolute top-0 left-0 w-6 h-6 border-t-[3px] border-l-[3px] rounded-tl-xl ${
                  isLocked ? 'border-[#10B981]' : 'border-amber-400/80'
                }`}
              />
              <div
                className={`absolute top-0 right-0 w-6 h-6 border-t-[3px] border-r-[3px] rounded-tr-xl ${
                  isLocked ? 'border-[#10B981]' : 'border-amber-400/80'
                }`}
              />
              <div
                className={`absolute bottom-0 left-0 w-6 h-6 border-b-[3px] border-l-[3px] rounded-bl-xl ${
                  isLocked ? 'border-[#10B981]' : 'border-amber-400/80'
                }`}
              />
              <div
                className={`absolute bottom-0 right-0 w-6 h-6 border-b-[3px] border-r-[3px] rounded-br-xl ${
                  isLocked ? 'border-[#10B981]' : 'border-amber-400/80'
                }`}
              />
            </div>
          )}

          {!completedSave && (
            <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center z-10">
              <div
                className={`relative w-36 h-36 rounded-2xl transition-all duration-300 flex items-center justify-center ${
                  isLocked
                    ? 'border-2 border-[#10B981] bg-[#10B981]/10 shadow-[0_0_26px_rgba(16,185,129,0.4)] scale-[1.03]'
                    : 'border border-amber-400/75 bg-black/10'
                }`}
              >
                <span
                  className={`absolute -top-0.5 -left-0.5 w-6 h-6 border-t-[3px] border-l-[3px] rounded-tl-xl transition-colors ${
                    isLocked ? 'border-[#10B981]' : 'border-amber-400'
                  }`}
                />
                <span
                  className={`absolute -top-0.5 -right-0.5 w-6 h-6 border-t-[3px] border-r-[3px] rounded-tr-xl transition-colors ${
                    isLocked ? 'border-[#10B981]' : 'border-amber-400'
                  }`}
                />
                <span
                  className={`absolute -bottom-0.5 -left-0.5 w-6 h-6 border-b-[3px] border-l-[3px] rounded-bl-xl transition-colors ${
                    isLocked ? 'border-[#10B981]' : 'border-amber-400'
                  }`}
                />
                <span
                  className={`absolute -bottom-0.5 -right-0.5 w-6 h-6 border-b-[3px] border-r-[3px] rounded-br-xl transition-colors ${
                    isLocked ? 'border-[#10B981]' : 'border-amber-400'
                  }`}
                />

                {isLocked && countdown !== null ? (
                  <div className="w-16 h-16 rounded-full bg-black/95 border-2 border-[#10B981] flex items-center justify-center shadow-lg">
                    <span className="text-3xl font-mono font-bold text-[#10B981]">
                      {countdown}
                    </span>
                  </div>
                ) : (
                  <span className="w-2.5 h-2.5 rounded-full bg-amber-400/85 animate-ping" />
                )}
              </div>

              <div
                className={`mt-3 px-4 py-1.5 rounded-full text-xs font-medium border transition-colors ${
                  isLocked && countdown !== null
                    ? 'bg-[#052e1e]/95 border-[#10B981]/60 text-[#34d399] font-semibold'
                    : isMotionWarning
                    ? 'bg-amber-950/95 border-amber-500/60 text-amber-300 font-semibold'
                    : 'bg-zinc-950/90 border-white/20 text-zinc-200'
                }`}
              >
                {!modelsReady
                  ? 'Preparando visor...'
                  : isLocked && countdown !== null
                  ? `¡Quédate quieto! Tomando foto en ${countdown}...`
                  : framingHint}
              </div>
            </div>
          )}

          {completedSave && (
            <div className="absolute inset-0 bg-[#000000]/92 flex flex-col items-center justify-center p-6 text-center space-y-3 z-20 animate-sheet-up">
              <div className="w-14 h-14 rounded-full bg-[#10B981] text-black flex items-center justify-center shadow-[0_0_30px_rgba(16,185,129,0.5)]">
                <Check className="w-7 h-7 stroke-[2.5]" />
              </div>
              <p className="text-base font-semibold text-white">
                ¡4 ángulos guardados!
              </p>
              <p className="text-xs text-[#8E8E93] max-w-[230px]">
                Toca cualquier miniatura debajo si deseas rehacer un ángulo específico.
              </p>
            </div>
          )}
        </div>

        {/* 4 miniaturas tocables */}
        <div className="grid grid-cols-4 gap-2">
          {PHOTO_ANGLES.map((angle, idx) => {
            const shot = slots[idx];
            const isSelected = activeSlot === idx && !completedSave;
            return (
              <button
                key={angle.index}
                type="button"
                disabled={savingRefs}
                onClick={() => handleSelectOrRedoSlot(idx)}
                className={`relative h-20 rounded-2xl overflow-hidden flex flex-col items-center justify-center border transition active:scale-95 ${
                  isSelected
                    ? 'bg-[#121215] border-white ring-1 ring-white/40'
                    : shot
                    ? 'bg-[#121215] border-[#10B981]/55'
                    : 'bg-[#121215] border-white/[0.08]'
                }`}
              >
                {shot ? (
                  <>
                    <img
                      src={shot.thumb || shot.image_data}
                      alt={angle.label}
                      loading="lazy"
                      decoding="async"
                      className="w-full h-full object-cover"
                    />
                    <span className="absolute top-1 right-1 w-4 h-4 rounded-full bg-[#10B981] text-black flex items-center justify-center shadow">
                      <Check className="w-2.5 h-2.5 stroke-[3]" />
                    </span>
                    <span className="absolute bottom-1 left-1 px-1 py-0.5 rounded bg-black/80 font-mono text-[9px] font-semibold text-[#13C27B]">
                      {angle.degrees}
                    </span>
                  </>
                ) : (
                  <>
                    <span className="font-mono text-xs font-semibold text-zinc-200">
                      {angle.degrees}
                    </span>
                    <span className="text-[10px] text-[#8E8E93] mt-0.5">
                      {angle.title}
                    </span>
                  </>
                )}
              </button>
            );
          })}
        </div>

        {/* Botones de acción (>= 44px de altura táctil) */}
        <div className="grid grid-cols-3 gap-1.5">
          <button
            type="button"
            disabled={!cameraActive || completedSave || savingRefs}
            onClick={() => captureSlotNow(activeSlot)}
            className="min-h-[46px] inline-flex items-center justify-center gap-1 py-2.5 px-2 rounded-2xl bg-[#121215] border border-white/[0.1] hover:border-[#10B981]/50 text-[11px] font-semibold text-white transition disabled:opacity-35"
          >
            <Camera className="w-3.5 h-3.5 text-[#10B981] shrink-0" />
            <span className="truncate">Capturar</span>
          </button>

          <button
            type="button"
            disabled={savingRefs}
            onClick={handleResetAll}
            className="min-h-[46px] inline-flex items-center justify-center gap-1 py-2.5 px-2 rounded-2xl bg-[#121215] border border-white/[0.08] hover:border-white/[0.16] text-[11px] font-semibold text-zinc-300 transition disabled:opacity-40"
          >
            <RotateCcw className="w-3.5 h-3.5 text-[#8E8E93] shrink-0" />
            <span className="truncate">Reiniciar</span>
          </button>

          {completedSave ? (
            <button
              type="button"
              onClick={exitLearningSession}
              className="min-h-[46px] inline-flex items-center justify-center gap-1 py-2.5 px-2 rounded-2xl bg-[#10B981] hover:bg-[#13C27B] text-black text-[11px] font-semibold transition"
            >
              <Check className="w-3.5 h-3.5 shrink-0" />
              <span>Listo</span>
            </button>
          ) : (
            <button
              type="button"
              disabled={capturedCount === 0 || savingRefs}
              onClick={() => persistSlots(slots)}
              className="min-h-[46px] inline-flex items-center justify-center gap-1 py-2.5 px-2 rounded-2xl bg-[#10B981] hover:bg-[#13C27B] text-black text-[11px] font-semibold transition disabled:opacity-35 disabled:cursor-not-allowed"
            >
              <Check className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate">
                {savingRefs ? 'Guardando...' : 'Guardar así'}
              </span>
            </button>
          )}
        </div>
      </div>
    );
  }

  // PASO 1: Selector rápido de producto con buscador + "+ Nuevo producto"
  return (
    <div className="space-y-4 pb-8">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-white flex items-center gap-2">
            <Sparkles className="w-4 h-4 text-[#10B981]" />
            <span>Aprender producto</span>
          </h2>
          <p className="text-xs text-[#8E8E93]">
            Captura guiada en 4 ángulos (0°, 90°, 180°, 270°)
          </p>
        </div>

        <button
          type="button"
          onClick={() => setNewModalOpen(true)}
          className="shrink-0 min-h-[44px] inline-flex items-center gap-1.5 px-3.5 py-2 rounded-2xl bg-[#10B981] hover:bg-[#13C27B] active:scale-95 text-black font-semibold text-xs transition"
        >
          <Plus className="w-4 h-4" />
          <span>Nuevo producto</span>
        </button>
      </div>

      {products.length > 0 && (
        <div className="relative">
          <Search className="w-4 h-4 text-[#8E8E93] absolute left-4 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Buscar producto..."
            className="w-full min-h-[46px] pl-11 pr-4 py-3 rounded-2xl bg-[#121215] border border-white/[0.08] text-sm text-white placeholder:text-[#8E8E93] focus:outline-none focus:border-[#10B981]/60 focus:ring-2 focus:ring-[#10B981]/25 transition"
          />
        </div>
      )}

      {products.length === 0 ? (
        <div className="bg-[#121215] border border-white/[0.08] rounded-3xl p-8 text-center space-y-3">
          <p className="text-sm font-semibold text-white">
            Aún no hay productos para entrenar
          </p>
          <p className="text-xs text-[#8E8E93] max-w-[240px] mx-auto">
            Crea tu primer producto y la cámara capturará sus 4 ángulos con cuenta regresiva.
          </p>
          <button
            type="button"
            onClick={() => setNewModalOpen(true)}
            className="min-h-[46px] inline-flex items-center gap-2 px-5 py-3 rounded-2xl bg-[#10B981] hover:bg-[#13C27B] text-black font-semibold text-xs transition"
          >
            <Plus className="w-4 h-4" />
            <span>+ Nuevo producto</span>
          </button>
        </div>
      ) : filteredProducts.length === 0 ? (
        <div className="bg-[#121215] border border-white/[0.08] rounded-3xl p-8 text-center">
          <p className="text-sm text-[#8E8E93]">
            No hay productos que coincidan con tu búsqueda.
          </p>
        </div>
      ) : (
        <div className="space-y-2.5">
          {visibleProducts.map((product) => (
            <ProductLearnRow
              key={product.id}
              product={product}
              onSelect={openLearningSession}
            />
          ))}
          {visibleCount < filteredProducts.length && (
            <div ref={loadMoreRef} className="h-8 w-full" aria-hidden="true" />
          )}
        </div>
      )}

      {/* Modal rápido "+ Nuevo producto" */}
      {newModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/90 p-5">
          <div className="w-full max-w-sm max-h-[90dvh] overflow-y-auto no-scrollbar rounded-3xl bg-[#121215] border border-white/[0.08] p-6 shadow-2xl space-y-4 animate-sheet-up">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-white">
                Nuevo producto
              </h3>
              <button
                type="button"
                onClick={() => setNewModalOpen(false)}
                aria-label="Cerrar"
                className="w-11 h-11 rounded-full bg-[#1A1A1E] border border-white/[0.06] flex items-center justify-center text-[#8E8E93] hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleCreateQuickProduct} className="space-y-3">
              <input
                type="text"
                required
                autoFocus
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="Nombre del producto"
                className="w-full min-h-[46px] px-4 py-3 rounded-2xl bg-[#1A1A1E] border border-white/[0.06] text-sm text-white placeholder:text-[#8E8E93] focus:outline-none focus:ring-2 focus:ring-[#10B981]/50"
              />

              <div className="grid grid-cols-2 gap-3">
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  required
                  value={newPrice}
                  onChange={(e) => setNewPrice(e.target.value)}
                  placeholder="Precio (S/)"
                  className="w-full min-h-[46px] px-4 py-3 rounded-2xl bg-[#1A1A1E] border border-white/[0.06] font-mono text-sm text-white placeholder:text-[#8E8E93] focus:outline-none focus:ring-2 focus:ring-[#10B981]/50"
                />
                <input
                  type="number"
                  min="0"
                  required
                  value={newStock}
                  onChange={(e) => setNewStock(e.target.value)}
                  placeholder="Stock"
                  className="w-full min-h-[46px] px-4 py-3 rounded-2xl bg-[#1A1A1E] border border-white/[0.06] font-mono text-sm text-white placeholder:text-[#8E8E93] focus:outline-none focus:ring-2 focus:ring-[#10B981]/50"
                />
              </div>

              <input
                type="text"
                value={newSku}
                onChange={(e) => setNewSku(e.target.value)}
                placeholder="SKU (opcional)"
                className="w-full min-h-[44px] px-4 py-3 rounded-2xl bg-[#1A1A1E] border border-white/[0.06] font-mono text-xs text-white placeholder:text-[#8E8E93] focus:outline-none focus:ring-2 focus:ring-[#10B981]/50"
              />

              <button
                type="submit"
                disabled={creatingProduct}
                className="w-full min-h-[48px] py-3.5 rounded-2xl bg-[#10B981] hover:bg-[#13C27B] text-black font-semibold text-sm transition disabled:opacity-50"
              >
                {creatingProduct ? 'Creando...' : 'Crear y aprender ahora'}
              </button>
            </form>
          </div>
        </div>
      )}
    </div>
  );
});

export default AprenderTab;
