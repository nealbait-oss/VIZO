import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import {
  ArrowLeft,
  Camera,
  Check,
  Barcode,
  Sparkles,
  Flashlight,
  FlashlightOff,
  SunDim,
  ImagePlus,
  RotateCcw,
  Plus,
  Crop,
  Maximize2,
  Bug,
} from 'lucide-react';
import {
  MAX_REFERENCE_ANGLES,
  PHOTO_ANGLES,
  normalizeOcrTokens,
  collectEmbeddingsFromSamples,
} from '../../lib/visionCache';
import { useCameraStream } from '../../hooks/useCameraStream';
import { detectBarcodeInSource, normalizeBarcodeValue } from '../../lib/barcodeScanner';
import {
  triggerAngleStepSound,
  triggerScanConfirmFeedback,
  triggerBarcodeLockFeedback,
} from '../../lib/soundEffects';

const IS_DEV = Boolean(import.meta.env?.DEV);
const GUIDED_ROI_RATIO = 0.62;
const LEARN_CAPTURE_ROI_RATIO = 0.74;
const CAPTURE_TICK_MS = 180;
const PRE_LOCK_STABLE_MS = 450;
const COUNTDOWN_DURATION_MS = 3000;
const BARCODE_POLL_MS = 160;

function extractInitialSlots(product) {
  const empty = [null, null, null, null];
  if (!product || !Array.isArray(product.visual_samples)) return empty;
  const base = product.visual_samples
    .filter(
      (s) =>
        s &&
        !s.adaptive &&
        (Array.isArray(s.embedding) || Array.isArray(s.vector))
    )
    .slice(0, MAX_REFERENCE_ANGLES);
  base.forEach((sample, idx) => {
    empty[idx] = sample;
  });
  return empty;
}

const AprenderTab = React.memo(function AprenderTab({
  initialProduct = null,
  initialSku = '',
  onUpdateProduct,
  onRegisterProduct,
  onClose,
  cameraPermission = 'prompt',
  onRetryCameraPermission,
  showToast,
}) {
  const [step, setStep] = useState(initialProduct ? 2 : 1); // 1 | 2 | 3
  const [editingProductId, setEditingProductId] = useState(
    initialProduct?.id || null
  );

  // Paso 1: Datos del producto
  const [name, setName] = useState(initialProduct?.name || '');
  const [price, setPrice] = useState(
    initialProduct?.price != null ? String(initialProduct.price) : ''
  );
  const [stock, setStock] = useState(
    initialProduct?.stock != null ? String(initialProduct.stock) : '1'
  );
  const [sku, setSku] = useState(
    initialProduct?.sku || initialSku || ''
  );
  const [showInStore, setShowInStore] = useState(
    Boolean(initialProduct?.show_in_store)
  );
  const [barcodeScannerOpen, setBarcodeScannerOpen] = useState(false);

  // Paso 2: Captura 4 lados ROI
  const [slots, setSlots] = useState(() => extractInitialSlots(initialProduct));
  const [activeSlotIdx, setActiveSlotIdx] = useState(() => {
    const initial = extractInitialSlots(initialProduct);
    const firstEmpty = initial.findIndex((s) => !s);
    return firstEmpty >= 0 ? firstEmpty : 0;
  });
  const [captureStatus, setCaptureStatus] = useState('loading'); // loading | unfocused | unstable | motion_warning | same_angle | ready | countdown | capturing | completed
  const [countdownSec, setCountdownSec] = useState(null);
  const [stableProgress, setStableProgress] = useState(0);
  const [isLowLight, setIsLowLight] = useState(false);
  const [handGripWarning, setHandGripWarning] = useState(false);
  const [roiPixelSize, setRoiPixelSize] = useState(172);
  const [capturingManual, setCapturingManual] = useState(false);
  const [debugMode, setDebugMode] = useState(false);
  const [showHandMaskOverlay, setShowHandMaskOverlay] = useState(true);
  const [debugTelemetry, setDebugTelemetry] = useState(null);

  // Paso 3: Guardado / Listo
  const [saving, setSaving] = useState(false);
  const [savedSummary, setSavedSummary] = useState(null);

  const barcodeVideoRef = useRef(null);
  const captureVideoRef = useRef(null);
  const captureVisorRef = useRef(null);
  const galleryFileRef = useRef(null);

  const visionModRef = useRef(null);
  const prevGrayRef = useRef(null);
  const stableStartRef = useRef(0);
  const countdownStartRef = useRef(null);
  const lastCountdownSecRef = useRef(null);
  const motionWarnUntilRef = useRef(0);
  const tickInFlightRef = useRef(false);
  const debugModeRef = useRef(debugMode);
  debugModeRef.current = debugMode;
  const slotsRef = useRef(slots);
  slotsRef.current = slots;
  const activeSlotRef = useRef(activeSlotIdx);
  activeSlotRef.current = activeSlotIdx;
  const savingRef = useRef(saving);
  savingRef.current = saving;

  const resetCaptureTimers = useCallback((nextStatus = 'unfocused') => {
    stableStartRef.current = 0;
    countdownStartRef.current = null;
    lastCountdownSecRef.current = null;
    motionWarnUntilRef.current = 0;
    prevGrayRef.current = null;
    setCountdownSec(null);
    setStableProgress(0);
    setHandGripWarning(false);
    if (nextStatus) {
      setCaptureStatus(nextStatus);
    }
  }, []);

  // Resincronizar si se abre el asistente con otro producto o SKU
  useEffect(() => {
    const initial = extractInitialSlots(initialProduct);
    setEditingProductId(initialProduct?.id || null);
    setName(initialProduct?.name || '');
    setPrice(
      initialProduct?.price != null ? String(initialProduct.price) : ''
    );
    setStock(
      initialProduct?.stock != null ? String(initialProduct.stock) : '1'
    );
    setSku(initialProduct?.sku || initialSku || '');
    setShowInStore(Boolean(initialProduct?.show_in_store));
    setSlots(initial);
    const firstEmpty = initial.findIndex((s) => !s);
    setActiveSlotIdx(firstEmpty >= 0 ? firstEmpty : 0);
    setStep(initialProduct ? 2 : 1);
    setSavedSummary(null);
    setBarcodeScannerOpen(false);
    resetCaptureTimers('loading');
  }, [initialProduct, initialSku, resetCaptureTimers]);

  const cameraAllowed = cameraPermission !== 'denied';

  // Stream para lector de código en Paso 1
  const {
    cameraActive: barcodeCamActive,
    cameraErrorMessage: barcodeCamErr,
  } = useCameraStream({
    videoRef: barcodeVideoRef,
    enabled: step === 1 && barcodeScannerOpen && cameraAllowed,
  });

  // Stream para captura de 4 lados en Paso 2
  const {
    cameraActive: captureCamActive,
    cameraErrorMessage: captureCamErr,
    torchSupported,
    torchOn,
    toggleTorch,
  } = useCameraStream({
    videoRef: captureVideoRef,
    enabled: step === 2 && !saving && cameraAllowed,
  });

  // Poll rápido BarcodeDetector en Paso 1
  useEffect(() => {
    if (step !== 1 || !barcodeScannerOpen || !barcodeCamActive) {
      return undefined;
    }
    let active = true;
    const id = setInterval(async () => {
      if (!active || !barcodeVideoRef.current) return;
      const hit = await detectBarcodeInSource(barcodeVideoRef.current);
      if (active && hit?.normalized) {
        triggerBarcodeLockFeedback();
        setSku(hit.normalized);
        setBarcodeScannerOpen(false);
        showToast?.(`Código escaneado: ${hit.rawValue}`);
      }
    }, BARCODE_POLL_MS);

    return () => {
      active = false;
      clearInterval(id);
    };
  }, [step, barcodeScannerOpen, barcodeCamActive, showToast]);

  // ResizeObserver para calibración visual exacta del ROI 0.62 en Paso 2
  useEffect(() => {
    if (step !== 2) return undefined;
    const el = captureVisorRef.current;
    if (!el) return undefined;

    const syncSize = (w, h) => {
      if (w > 0 && h > 0) {
        setRoiPixelSize(Math.round(Math.min(w, h) * GUIDED_ROI_RATIO));
      }
    };

    if (typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver((entries) => {
        for (const entry of entries) {
          syncSize(entry.contentRect.width, entry.contentRect.height);
        }
      });
      ro.observe(el);
      return () => ro.disconnect();
    }

    syncSize(el.clientWidth, el.clientHeight);
    return undefined;
  }, [step]);

  // Carga bajo demanda de MobileNetV3 al entrar en Paso 2
  useEffect(() => {
    if (step !== 2) return undefined;
    let active = true;
    import('../../lib/productVision')
      .then(async (mod) => {
        if (!active) return;
        visionModRef.current = mod;
        await mod.initProductVision();
      })
      .catch(() => {});

    return () => {
      active = false;
    };
  }, [step]);

  useEffect(() => {
    return () => {
      visionModRef.current?.disposeProductVision?.();
    };
  }, []);

  const filledCount = useMemo(
    () => slots.filter(Boolean).length,
    [slots]
  );

  const handleSaveProduct = useCallback(
    async (finalSlots = slotsRef.current, saveMode = 'vision') => {
      if (savingRef.current) return;
      const cleanName = name.trim();
      if (!cleanName) {
        showToast?.('Escribe el nombre del producto');
        setStep(1);
        return;
      }

      setSaving(true);
      try {
        const cleanPrice = Math.max(0, Number.parseFloat(price) || 0);
        const cleanStock = Math.max(0, Number.parseInt(stock, 10) || 0);
        const cleanSku = normalizeBarcodeValue(sku) || null;
        const ocrKeywords = normalizeOcrTokens(
          `${cleanName} ${cleanSku || ''}`.trim()
        );

        const validBaseSamples = (Array.isArray(finalSlots) ? finalSlots : [])
          .filter(Boolean)
          .slice(0, MAX_REFERENCE_ANGLES)
          .map(
            ({
              _fullFrameThumb,
              _cropMode,
              _debugNormalizedThumb,
              ...cleanSample
            }) => cleanSample
          );

        const adaptiveSamples = Array.isArray(initialProduct?.visual_samples)
          ? initialProduct.visual_samples.filter((s) => s?.adaptive)
          : [];
        const mergedSamples = [...validBaseSamples, ...adaptiveSamples];
        const embeddings = collectEmbeddingsFromSamples(mergedSamples);
        const coverThumb =
          validBaseSamples[0]?.thumb ||
          initialProduct?.image_url ||
          null;

        const payload = {
          name: cleanName,
          price: cleanPrice,
          stock: cleanStock,
          sku: cleanSku,
          show_in_store: showInStore,
          visual_samples: mergedSamples,
          embedding: embeddings,
          image_url: coverThumb,
          ocr_keywords: ocrKeywords,
        };

        let savedRecord = null;
        if (editingProductId) {
          savedRecord = await onUpdateProduct?.(editingProductId, payload);
        } else {
          savedRecord = await onRegisterProduct?.(payload);
        }

        triggerScanConfirmFeedback();
        setSavedSummary({
          name: cleanName,
          price: cleanPrice,
          stock: cleanStock,
          sku: cleanSku,
          thumb: coverThumb,
          anglesCount: validBaseSamples.length,
          saveMode,
          id: savedRecord?.id || editingProductId || null,
        });
        setStep(3);
      } catch (err) {
        showToast?.(err?.message || 'No se pudo guardar el producto');
      } finally {
        setSaving(false);
      }
    },
    [
      name,
      price,
      stock,
      sku,
      showInStore,
      editingProductId,
      initialProduct,
      onUpdateProduct,
      onRegisterProduct,
      showToast,
    ]
  );

  const commitCapturedSample = useCallback(
    (sample, slotIndex) => {
      if (!sample) return;
      const nextSlots = [...slotsRef.current];
      nextSlots[slotIndex] = sample;
      slotsRef.current = nextSlots;
      setSlots(nextSlots);
      resetCaptureTimers(null);

      if (IS_DEV && debugModeRef.current) {
        console.debug('[VIZO][VisionDebug][Learn]', {
          angle: sample.angle,
          method: sample.perspective_meta?.method,
          skew_deg: sample.perspective_meta?.skew_deg,
          sharpness: sample.perspective_meta?.sharpness,
          avg_luma: sample.perspective_meta?.avg_luma,
        });
        setDebugTelemetry((prev) => ({
          ...(prev || {}),
          lastCaptureMethod: sample.perspective_meta?.method || 'contour_bbox',
          lastCaptureSharpness: sample.perspective_meta?.sharpness ?? 0,
          normalizedPreviewUrl:
            sample._debugNormalizedThumb || prev?.normalizedPreviewUrl || '',
        }));
      }

      triggerAngleStepSound(slotIndex);

      const nextEmptyIdx = nextSlots.findIndex((s) => !s);
      if (nextEmptyIdx === -1) {
        triggerScanConfirmFeedback();
        setCaptureStatus('completed');
        showToast?.('4/4 lados capturados • Revisa la perspectiva o guarda');
      } else {
        setActiveSlotIdx(nextEmptyIdx);
      }
    },
    [resetCaptureTimers, showToast]
  );

  const handleRetakeSlot = useCallback(
    (idx) => {
      const nextSlots = [...slotsRef.current];
      nextSlots[idx] = null;
      slotsRef.current = nextSlots;
      setSlots(nextSlots);
      resetCaptureTimers('unfocused');
      setActiveSlotIdx(idx);
    },
    [resetCaptureTimers]
  );

  const handleToggleSlotCropMode = useCallback(
    async (idx) => {
      const sample = slotsRef.current[idx];
      if (!sample?._fullFrameThumb || savingRef.current) return;
      const nextMode = sample._cropMode === 'full' ? 'auto' : 'full';
      const angleMeta = PHOTO_ANGLES[idx] || PHOTO_ANGLES[0];
      try {
        if (!visionModRef.current) {
          visionModRef.current = await import('../../lib/productVision');
          await visionModRef.current.initProductVision();
        }
        const rebuilt =
          await visionModRef.current.rebuildReferenceSampleFromSnapshot(
            sample._fullFrameThumb,
            {
              angleLabel: sample.angle || angleMeta.label,
              cropMode: nextMode,
            }
          );
        if (!rebuilt) return;
        const nextSlots = [...slotsRef.current];
        nextSlots[idx] = rebuilt;
        slotsRef.current = nextSlots;
        setSlots(nextSlots);
        showToast?.(
          nextMode === 'full'
            ? 'Encuadre completo aplicado'
            : 'Auto-recorte inteligente aplicado'
        );
      } catch {
        showToast?.('No se pudo alternar el encuadre');
      }
    },
    [showToast]
  );

  // Bucle de evaluación de nitidez (Laplaciano+Tenengrad), estabilidad y cuenta regresiva 3s ("quédate quieto")
  useEffect(() => {
    if (step !== 2 || !captureCamActive || saving) return undefined;
    let active = true;

    const runCaptureTick = async () => {
      if (!active || tickInFlightRef.current || savingRef.current) return;
      if (slotsRef.current.every(Boolean)) {
        setCaptureStatus('completed');
        stableStartRef.current = 0;
        countdownStartRef.current = null;
        lastCountdownSecRef.current = null;
        setCountdownSec(null);
        setStableProgress(0);
        return;
      }
      const videoEl = captureVideoRef.current;
      const visionMod = visionModRef.current;
      if (!videoEl || !visionMod || videoEl.readyState < 2) return;

      const curSlot = activeSlotRef.current;
      const angleMeta = PHOTO_ANGLES[curSlot] || PHOTO_ANGLES[0];
      const previousEmbeddings = slotsRef.current
        .map((s, idx) => (idx !== curSlot ? s?.embedding : null))
        .filter((v) => Array.isArray(v) && v.length > 0);
      const isDebug = IS_DEV && debugModeRef.current;

      tickInFlightRef.current = true;
      try {
        // Fase B: Ya dentro de la cuenta regresiva de 3 segundos ("quédate quieto")
        if (countdownStartRef.current !== null) {
          const checkRes = await visionMod.evaluateCaptureCandidate(videoEl, [], {
            angleLabel: angleMeta.label,
            prevGrayRef,
            skipSimilarityCheck: true,
            skipEmbedding: true,
            skipThumb: true,
            inspectGeometry: isDebug,
          });
          if (!active || !checkRes) return;

          setIsLowLight(Boolean(checkRes.isLowLight));
          setHandGripWarning(Boolean(checkRes.handGripWarning));
          if (isDebug) {
            setDebugTelemetry((prev) => ({
              ...(prev || {}),
              sharpnessScore: checkRes.focusMetrics?.sharpnessScore ?? 0,
              laplacianVar: checkRes.focusMetrics?.laplacianVar ?? 0,
              tenengradScore: checkRes.focusMetrics?.tenengradScore ?? 0,
              motionDiff: checkRes.focusMetrics?.motionDiff ?? 0,
              avgLuminance: checkRes.avgLuminance ?? 128,
              handAreaRatio: checkRes.handAreaRatio ?? 0,
              handBorderRatio: checkRes.handBorderRatio ?? 0,
              geometryPreview: checkRes.geometryPreview || null,
            }));
          }

          const fm = checkRes.focusMetrics;
          if (fm?.isBrusqueMotion || (fm && !fm.isFocused)) {
            countdownStartRef.current = null;
            stableStartRef.current = 0;
            lastCountdownSecRef.current = null;
            motionWarnUntilRef.current = Date.now() + 950;
            setCountdownSec(null);
            setStableProgress(0);
            setCaptureStatus('motion_warning');
            return;
          }

          const elapsed = Date.now() - countdownStartRef.current;
          const ratio = Math.min(1, elapsed / COUNTDOWN_DURATION_MS);
          setStableProgress(ratio);

          if (elapsed < COUNTDOWN_DURATION_MS) {
            const remaining = Math.max(
              1,
              Math.min(3, Math.ceil((COUNTDOWN_DURATION_MS - elapsed) / 1000))
            );
            setCaptureStatus('countdown');
            if (lastCountdownSecRef.current !== remaining) {
              lastCountdownSecRef.current = remaining;
              setCountdownSec(remaining);
              try {
                navigator.vibrate?.(25);
              } catch {
                // Ignorar si vibración no soportada
              }
            }
            return;
          }

          setCountdownSec(null);
          setCaptureStatus('capturing');
          const fullShot = await visionMod.captureManualReferenceShot(videoEl, {
            angleLabel: angleMeta.label,
            waitForSharpness: true,
          });
          if (active && fullShot) {
            commitCapturedSample(fullShot, curSlot);
          } else {
            countdownStartRef.current = null;
            stableStartRef.current = 0;
            lastCountdownSecRef.current = null;
            setStableProgress(0);
          }
          return;
        }

        // Fase A: Pre-estabilización y verificación de ángulo nuevo antes de iniciar los 3 segundos
        const skipEmbNow =
          previousEmbeddings.length === 0 || stableStartRef.current !== 0;

        const res = await visionMod.evaluateCaptureCandidate(
          videoEl,
          previousEmbeddings,
          {
            angleLabel: angleMeta.label,
            prevGrayRef,
            skipEmbedding: skipEmbNow,
            skipThumb: true,
            inspectGeometry: isDebug,
          }
        );
        if (!active || !res) return;

        setIsLowLight(Boolean(res.isLowLight));
        setHandGripWarning(Boolean(res.handGripWarning));
        if (isDebug) {
          setDebugTelemetry((prev) => ({
            ...(prev || {}),
            sharpnessScore: res.focusMetrics?.sharpnessScore ?? 0,
            laplacianVar: res.focusMetrics?.laplacianVar ?? 0,
            tenengradScore: res.focusMetrics?.tenengradScore ?? 0,
            motionDiff: res.focusMetrics?.motionDiff ?? 0,
            avgLuminance: res.avgLuminance ?? 128,
            handAreaRatio: res.handAreaRatio ?? 0,
            handBorderRatio: res.handBorderRatio ?? 0,
            geometryPreview: res.geometryPreview || null,
          }));
        }

        const now = Date.now();
        if (res.status !== 'ready') {
          stableStartRef.current = 0;
          setStableProgress(0);
          if (now < motionWarnUntilRef.current) {
            setCaptureStatus('motion_warning');
          } else {
            setCaptureStatus(res.status);
          }
          return;
        }

        if (!stableStartRef.current) {
          stableStartRef.current = now;
        }
        const preElapsed = now - stableStartRef.current;

        if (preElapsed >= PRE_LOCK_STABLE_MS) {
          countdownStartRef.current = now;
          lastCountdownSecRef.current = 3;
          setCountdownSec(3);
          setStableProgress(0);
          setCaptureStatus('countdown');
          try {
            navigator.vibrate?.(30);
          } catch {
            // Ignorar
          }
        } else {
          setCaptureStatus('ready');
        }
      } catch {
        // Ignorar fallo de frame aislado
      } finally {
        tickInFlightRef.current = false;
      }
    };

    const id = setInterval(runCaptureTick, CAPTURE_TICK_MS);
    return () => clearInterval(id);
  }, [step, captureCamActive, saving, commitCapturedSample]);

  const handleManualCapture = async () => {
    const videoEl = captureVideoRef.current;
    if (!videoEl || capturingManual || saving) return;
    resetCaptureTimers(null);
    setCapturingManual(true);
    try {
      if (!visionModRef.current) {
        visionModRef.current = await import('../../lib/productVision');
        await visionModRef.current.initProductVision();
      }
      const curSlot = activeSlotIdx;
      const angleMeta = PHOTO_ANGLES[curSlot] || PHOTO_ANGLES[0];
      const shot = await visionModRef.current.captureManualReferenceShot(
        videoEl,
        { angleLabel: angleMeta.label, waitForSharpness: true }
      );
      if (shot) {
        commitCapturedSample(shot, curSlot);
      } else {
        showToast?.('Acerca un poco el producto al recuadro e intenta otra vez');
      }
    } finally {
      setCapturingManual(false);
    }
  };

  const handleGallerySlotUpload = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || saving) return;

    setCapturingManual(true);
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.src = url;
      await new Promise((resolve, reject) => {
        img.onload = resolve;
        img.onerror = reject;
      });
      if (!visionModRef.current) {
        visionModRef.current = await import('../../lib/productVision');
        await visionModRef.current.initProductVision();
      }
      const curSlot = activeSlotIdx;
      const angleMeta = PHOTO_ANGLES[curSlot] || PHOTO_ANGLES[0];
      const sample =
        await visionModRef.current.extractProductReferenceFromSource(img, {
          angle: angleMeta.label,
        });
      if (sample) {
        commitCapturedSample(sample, curSlot);
      } else {
        showToast?.('No se pudo procesar la imagen');
      }
    } catch {
      showToast?.('Error al cargar foto');
    } finally {
      URL.revokeObjectURL(url);
      setCapturingManual(false);
    }
  };

  const resetForAnotherProduct = () => {
    setEditingProductId(null);
    setName('');
    setPrice('');
    setStock('1');
    setSku('');
    setShowInStore(false);
    setSlots([null, null, null, null]);
    setActiveSlotIdx(0);
    setSavedSummary(null);
    resetCaptureTimers('loading');
    setStep(1);
  };

  const currentAngleMeta = PHOTO_ANGLES[activeSlotIdx] || PHOTO_ANGLES[0];

  const guidanceText =
    captureStatus === 'capturing'
      ? 'Rectificando perspectiva...'
      : captureStatus === 'countdown' && countdownSec !== null
      ? `¡Quédate quieto! Foto en ${countdownSec}...`
      : captureStatus === 'motion_warning'
      ? 'Movimiento detectado, quédate quieto'
      : captureStatus === 'ready'
      ? 'Enfoque detectado, mantén firme...'
      : captureStatus === 'same_angle'
      ? 'Gira el producto a un lado distinto'
      : captureStatus === 'unstable'
      ? 'Estabilizando imagen...'
      : captureStatus === 'unfocused'
      ? 'Enfoca el objeto dentro del cuadro'
      : captureStatus === 'completed'
      ? '4/4 lados listos'
      : 'Preparando visión IA...';

  const debugRoiPixelSize = Math.round(
    roiPixelSize * (LEARN_CAPTURE_ROI_RATIO / GUIDED_ROI_RATIO)
  );

  return (
    <div className="space-y-4 pb-6">
      {/* Cabecera unificada del asistente */}
      <div className="flex items-center justify-between gap-3">
        <button
          type="button"
          onClick={() => {
            if (step === 2 && !editingProductId) {
              setStep(1);
            } else {
              onClose?.();
            }
          }}
          className="min-h-[44px] inline-flex items-center gap-2 px-3.5 py-2 rounded-2xl bg-[#121215] border border-white/[0.08] text-xs font-semibold text-white active:scale-95 transition"
        >
          <ArrowLeft className="w-4 h-4 text-[#10B981]" />
          <span>{step === 2 && !editingProductId ? 'Datos' : 'Volver'}</span>
        </button>

        <div className="flex items-center gap-1.5">
          {[1, 2, 3].map((num) => (
            <span
              key={num}
              className={`h-2 rounded-full transition-all ${
                step === num
                  ? 'w-6 bg-[#10B981]'
                  : step > num
                  ? 'w-2 bg-[#10B981]/50'
                  : 'w-2 bg-white/[0.14]'
              }`}
            />
          ))}
          <span className="ml-1.5 font-mono text-[11px] text-[#8E8E93]">
            Paso {step}/3
          </span>
        </div>
      </div>

      {/* PASO 1: Datos + escáner de código */}
      {step === 1 && (
        <div className="space-y-4 animate-sheet-up">
          <div className="bg-[#121215] border border-white/[0.08] rounded-3xl p-5 space-y-4">
            <div>
              <h2 className="text-base font-semibold text-white">
                {editingProductId ? 'Editar producto' : 'Nuevo producto'}
              </h2>
              <p className="text-xs text-[#8E8E93] mt-0.5">
                Completa lo básico y elige si usar código de barras o captura 4 lados con IA.
              </p>
            </div>

            <div className="space-y-3">
              <div>
                <label className="block text-[11px] font-semibold uppercase tracking-wider text-[#8E8E93] mb-1.5">
                  Nombre *
                </label>
                <input
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Ej. Coca-Cola 600ml"
                  className="w-full min-h-[46px] px-4 py-2.5 rounded-2xl bg-[#1A1A1E] border border-white/[0.06] text-sm text-white placeholder:text-[#8E8E93] focus:outline-none focus:ring-2 focus:ring-[#10B981]/50"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] font-semibold uppercase tracking-wider text-[#8E8E93] mb-1.5">
                    Precio (S/)
                  </label>
                  <input
                    type="number"
                    min="0"
                    step="0.1"
                    inputMode="decimal"
                    value={price}
                    onChange={(e) => setPrice(e.target.value)}
                    placeholder="0.00"
                    className="w-full min-h-[46px] px-4 py-2.5 rounded-2xl bg-[#1A1A1E] border border-white/[0.06] font-mono text-sm text-white placeholder:text-[#8E8E93] focus:outline-none focus:ring-2 focus:ring-[#10B981]/50"
                  />
                </div>

                <div>
                  <label className="block text-[11px] font-semibold uppercase tracking-wider text-[#8E8E93] mb-1.5">
                    Stock inicial
                  </label>
                  <input
                    type="number"
                    min="0"
                    step="1"
                    inputMode="numeric"
                    value={stock}
                    onChange={(e) => setStock(e.target.value)}
                    placeholder="1"
                    className="w-full min-h-[46px] px-4 py-2.5 rounded-2xl bg-[#1A1A1E] border border-white/[0.06] font-mono text-sm text-white placeholder:text-[#8E8E93] focus:outline-none focus:ring-2 focus:ring-[#10B981]/50"
                  />
                </div>
              </div>

              <div>
                <label className="block text-[11px] font-semibold uppercase tracking-wider text-[#8E8E93] mb-1.5">
                  Código de barras / SKU
                </label>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={sku}
                    onChange={(e) => setSku(e.target.value)}
                    placeholder="Opcional (EAN-13 / QR)"
                    className="flex-1 min-w-0 min-h-[46px] px-4 py-2.5 rounded-2xl bg-[#1A1A1E] border border-white/[0.06] font-mono text-sm text-white placeholder:text-[#8E8E93] focus:outline-none focus:ring-2 focus:ring-[#10B981]/50"
                  />
                  <button
                    type="button"
                    onClick={() => setBarcodeScannerOpen((v) => !v)}
                    className={`min-h-[46px] shrink-0 px-3.5 py-2 rounded-2xl border text-xs font-semibold inline-flex items-center gap-1.5 transition active:scale-95 ${
                      barcodeScannerOpen
                        ? 'bg-sky-400 border-sky-300 text-black'
                        : 'bg-[#1A1A1E] border-white/[0.08] text-sky-300'
                    }`}
                  >
                    <Barcode className="w-4 h-4" />
                    <span>{barcodeScannerOpen ? 'Cerrar' : 'Escanear'}</span>
                  </button>
                </div>

                {barcodeScannerOpen && (
                  <div className="mt-3 relative aspect-video rounded-2xl bg-[#0A0A0B] border border-sky-400/35 overflow-hidden">
                    <video
                      ref={barcodeVideoRef}
                      autoPlay
                      playsInline
                      muted
                      className="w-full h-full object-cover"
                    />
                    <div className="absolute inset-x-8 top-1/2 -translate-y-1/2 h-14 rounded-xl border-2 border-sky-400/80 pointer-events-none" />
                    {!barcodeCamActive && (
                      <div className="absolute inset-0 bg-[#0A0A0B]/90 flex items-center justify-center p-4 text-center text-xs text-[#8E8E93]">
                        {barcodeCamErr || 'Abriendo lector de código...'}
                      </div>
                    )}
                  </div>
                )}
              </div>

              <button
                type="button"
                role="switch"
                aria-checked={showInStore}
                onClick={() => setShowInStore((v) => !v)}
                className="w-full min-h-[46px] px-4 py-2.5 rounded-2xl bg-[#1A1A1E] border border-white/[0.06] flex items-center justify-between"
              >
                <span className="text-xs font-medium text-zinc-200">
                  Mostrar en tienda web pública
                </span>
                <div
                  className={`w-10 h-6 rounded-full p-0.5 transition-colors ${
                    showInStore ? 'bg-[#10B981]' : 'bg-zinc-700'
                  }`}
                >
                  <div
                    className={`w-5 h-5 rounded-full bg-white shadow transition-transform ${
                      showInStore ? 'translate-x-4' : 'translate-x-0'
                    }`}
                  />
                </div>
              </button>
            </div>
          </div>

          <div className="space-y-2.5">
            <button
              type="button"
              disabled={!name.trim() || saving}
              onClick={() => setStep(2)}
              className="w-full min-h-[52px] py-3.5 px-4 rounded-2xl bg-[#10B981] hover:bg-[#13C27B] active:scale-[0.98] text-black font-bold text-sm shadow-[0_6px_20px_rgba(16,185,129,0.24)] inline-flex items-center justify-center gap-2 transition disabled:opacity-40"
            >
              <Sparkles className="w-4 h-4" />
              <span>Continuar a captura 4 lados (IA)</span>
            </button>

            <button
              type="button"
              disabled={!name.trim() || saving}
              onClick={() => handleSaveProduct(slots, 'barcode_only')}
              className="w-full min-h-[48px] py-3 px-4 rounded-2xl bg-[#121215] border border-white/[0.1] hover:border-white/[0.2] text-zinc-200 font-semibold text-xs inline-flex items-center justify-center gap-2 transition active:scale-[0.98] disabled:opacity-40"
            >
              <Barcode className="w-4 h-4 text-sky-300" />
              <span>
                {saving
                  ? 'Guardando...'
                  : sku.trim()
                  ? 'Guardar solo con código EAN (rápido)'
                  : 'Guardar sin fotos IA por ahora'}
              </span>
            </button>
          </div>
        </div>
      )}

      {/* PASO 2: Captura guiada 4 lados ROI 0.62 */}
      {step === 2 && (
        <div className="space-y-3.5 animate-sheet-up">
          <div className="flex items-center justify-between gap-2 px-1">
            <div className="min-w-0">
              <p className="text-sm font-semibold text-white truncate">
                {name || 'Producto'}
              </p>
              <p className="text-xs text-[#13C27B]">
                {currentAngleMeta.instruction}
              </p>
            </div>

            {editingProductId && (
              <button
                type="button"
                onClick={() => setStep(1)}
                className="min-h-[44px] shrink-0 px-3 py-1.5 rounded-xl bg-[#121215] border border-white/[0.08] text-xs font-semibold text-zinc-300 active:scale-95 transition"
              >
                Editar datos
              </button>
            )}
          </div>

          <div
            ref={captureVisorRef}
            className="relative w-full aspect-[4/3] rounded-3xl bg-[#0A0A0B] border border-white/[0.08] overflow-hidden select-none"
          >
            <video
              ref={captureVideoRef}
              autoPlay
              playsInline
              muted
              className="w-full h-full object-cover"
            />

            <div className="absolute top-3 left-3 right-3 flex items-center justify-between gap-2 z-10 pointer-events-none">
              <span className="px-3 py-1.5 rounded-full bg-[#050505]/90 border border-white/[0.1] text-xs font-semibold text-white">
                {guidanceText}
              </span>

              <div className="flex items-center gap-1.5 pointer-events-auto">
                {isLowLight && (
                  <span className="px-2 py-1.5 rounded-full bg-amber-950/90 border border-amber-400/35 text-amber-300 text-[10px] font-semibold inline-flex items-center gap-1">
                    <SunDim className="w-3.5 h-3.5" />
                    <span>Poca luz</span>
                  </span>
                )}

                {torchSupported && (
                  <button
                    type="button"
                    onClick={toggleTorch}
                    aria-label="Alternar linterna"
                    className={`w-11 h-11 rounded-2xl border flex items-center justify-center transition active:scale-95 ${
                      torchOn
                        ? 'bg-amber-400 border-amber-300 text-black'
                        : 'bg-[#050505]/90 border-white/[0.12] text-white'
                    }`}
                  >
                    {torchOn ? (
                      <Flashlight className="w-4 h-4" />
                    ) : (
                      <FlashlightOff className="w-4 h-4" />
                    )}
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => galleryFileRef.current?.click()}
                  aria-label="Subir foto del ángulo"
                  className="w-11 h-11 rounded-2xl bg-[#050505]/90 border border-white/[0.12] text-zinc-200 flex items-center justify-center active:scale-95 transition"
                >
                  <ImagePlus className="w-4 h-4" />
                </button>

                {IS_DEV && (
                  <button
                    type="button"
                    onClick={() => setDebugMode((v) => !v)}
                    aria-label="Modo depuración visión"
                    className={`w-11 h-11 rounded-2xl border flex items-center justify-center active:scale-95 transition ${
                      debugMode
                        ? 'bg-sky-400 border-sky-300 text-black'
                        : 'bg-[#050505]/90 border-white/[0.12] text-sky-300'
                    }`}
                  >
                    <Bug className="w-4 h-4" />
                  </button>
                )}
              </div>
            </div>

            {/* Overlay SVG + máscara roja de mano descartada (solo en desarrollo) */}
            {IS_DEV &&
              debugMode &&
              captureCamActive &&
              debugTelemetry?.geometryPreview && (
                <div className="absolute inset-0 flex items-center justify-center pointer-events-none z-10">
                  <div
                    style={{
                      width: `${debugRoiPixelSize}px`,
                      height: `${debugRoiPixelSize}px`,
                    }}
                    className="relative"
                  >
                    {showHandMaskOverlay &&
                      debugTelemetry.geometryPreview.handOverlayUrl && (
                        <img
                          src={debugTelemetry.geometryPreview.handOverlayUrl}
                          alt=""
                          className="absolute inset-0 w-full h-full object-fill rounded-2xl pointer-events-none"
                        />
                      )}
                    <svg
                      viewBox="0 0 1 1"
                      preserveAspectRatio="none"
                      className="absolute inset-0 w-full h-full overflow-visible"
                    >
                      {debugTelemetry.geometryPreview.cropBoxInRoi && (
                        <rect
                          x={debugTelemetry.geometryPreview.cropBoxInRoi.x}
                          y={debugTelemetry.geometryPreview.cropBoxInRoi.y}
                          width={
                            debugTelemetry.geometryPreview.cropBoxInRoi.width
                          }
                          height={
                            debugTelemetry.geometryPreview.cropBoxInRoi.height
                          }
                          fill="none"
                          stroke="#38BDF8"
                          strokeWidth="0.008"
                          strokeDasharray="0.025 0.015"
                        />
                      )}
                      {Array.isArray(debugTelemetry.geometryPreview.quadInRoi) &&
                        debugTelemetry.geometryPreview.quadInRoi.length === 4 && (
                          <polygon
                            points={debugTelemetry.geometryPreview.quadInRoi
                              .map((pt) => `${pt.x},${pt.y}`)
                              .join(' ')}
                            fill="rgba(16,185,129,0.12)"
                            stroke="#10B981"
                            strokeWidth="0.012"
                          />
                        )}
                    </svg>
                  </div>
                </div>
              )}

            {/* Aviso discreto y no bloqueante si los dedos cubren >27% del borde del recorte */}
            {captureCamActive &&
              handGripWarning &&
              captureStatus !== 'completed' && (
                <div className="absolute bottom-3.5 inset-x-3 flex justify-center pointer-events-none z-10">
                  <span className="px-3 py-1 rounded-full bg-amber-950/95 border border-amber-400/40 text-amber-200 text-[11px] font-medium shadow-md">
                    Sujeta por los bordes o apoya el producto
                  </span>
                </div>
              )}

            {captureCamActive && (
              <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
                <div
                  style={{
                    width: `${roiPixelSize}px`,
                    height: `${roiPixelSize}px`,
                  }}
                  className={`rounded-3xl border-2 flex items-center justify-center transition-colors ${
                    captureStatus === 'countdown' ||
                    captureStatus === 'ready' ||
                    captureStatus === 'capturing'
                      ? 'border-[#10B981] shadow-[0_0_24px_rgba(16,185,129,0.3)]'
                      : captureStatus === 'motion_warning'
                      ? 'border-amber-400'
                      : captureStatus === 'same_angle'
                      ? 'border-amber-400 border-dashed'
                      : 'border-white/35'
                  }`}
                >
                  {captureStatus === 'countdown' && countdownSec !== null && (
                    <div className="w-16 h-16 rounded-full bg-[#050505]/95 border-2 border-[#10B981] flex items-center justify-center shadow-lg">
                      <span className="text-3xl font-mono font-bold text-[#10B981]">
                        {countdownSec}
                      </span>
                    </div>
                  )}
                </div>
              </div>
            )}

            {!captureCamActive && (
              <div className="absolute inset-0 bg-[#0A0A0B]/95 flex flex-col items-center justify-center p-5 text-center space-y-3">
                <Camera className="w-8 h-8 text-[#8E8E93]" />
                <p className="text-xs text-[#8E8E93] max-w-[240px]">
                  {captureCamErr || 'Iniciando cámara para entrenar ángulos...'}
                </p>
                {cameraPermission === 'denied' && onRetryCameraPermission && (
                  <button
                    type="button"
                    onClick={onRetryCameraPermission}
                    className="min-h-[44px] px-4 py-2 rounded-2xl bg-[#10B981] text-black text-xs font-semibold active:scale-95 transition"
                  >
                    Activar cámara
                  </button>
                )}
              </div>
            )}

            {/* Barra de progreso de estabilidad */}
            <div className="absolute bottom-0 inset-x-0 h-1.5 bg-black/60">
              <div
                style={{ width: `${Math.round(stableProgress * 100)}%` }}
                className="h-full bg-[#10B981] transition-all duration-100"
              />
            </div>

            <input
              ref={galleryFileRef}
              type="file"
              accept="image/*"
              onChange={handleGallerySlotUpload}
              className="hidden"
            />
          </div>

          {/* Telemetría visual de depuración (solo import.meta.env.DEV) */}
          {IS_DEV && debugMode && debugTelemetry && (
            <div className="rounded-2xl bg-[#121215] border border-sky-400/30 p-2.5 flex items-center gap-3 text-[11px] font-mono">
              {(debugTelemetry.normalizedPreviewUrl ||
                slots[activeSlotIdx]?._debugNormalizedThumb) && (
                <img
                  src={
                    debugTelemetry.normalizedPreviewUrl ||
                    slots[activeSlotIdx]?._debugNormalizedThumb
                  }
                  alt="CLAHE-LAB"
                  className="w-12 h-12 rounded-xl object-cover border border-white/[0.1] shrink-0"
                />
              )}
              <div className="min-w-0 flex-1 grid grid-cols-2 gap-x-3 gap-y-0.5 text-zinc-300">
                <span>
                  Nitidez:{' '}
                  <strong className="text-[#13C27B]">
                    {Number(debugTelemetry.sharpnessScore || 0).toFixed(1)}
                  </strong>
                </span>
                <span>
                  Mov:{' '}
                  <strong>
                    {Number(debugTelemetry.motionDiff || 0).toFixed(1)}
                  </strong>
                </span>
                <span>
                  Mano:{' '}
                  <strong className="text-red-400">
                    {(Number(debugTelemetry.handAreaRatio || 0) * 100).toFixed(1)}%
                  </strong>{' '}
                  <span className="text-zinc-500">
                    (B:{Math.round(Number(debugTelemetry.handBorderRatio || 0) * 100)}%)
                  </span>
                </span>
                <span className="truncate">
                  Geo:{' '}
                  <strong className="text-sky-300">
                    {debugTelemetry.geometryPreview?.method ||
                      debugTelemetry.lastCaptureMethod ||
                      '—'}
                  </strong>
                </span>
              </div>
              <button
                type="button"
                onClick={() => setShowHandMaskOverlay((v) => !v)}
                className={`px-2 py-1.5 rounded-lg border text-[10px] font-semibold shrink-0 transition ${
                  showHandMaskOverlay
                    ? 'bg-red-500/20 border-red-400/45 text-red-300'
                    : 'bg-[#1A1A1E] border-white/[0.08] text-zinc-400'
                }`}
              >
                Piel {showHandMaskOverlay ? 'ON' : 'OFF'}
              </button>
            </div>
          )}

          {/* 4 ranuras de ángulos con vista previa de perspectiva/auto-recorte */}
          <div className="grid grid-cols-4 gap-2">
            {PHOTO_ANGLES.map((angle, idx) => {
              const sample = slots[idx];
              const isSelected = activeSlotIdx === idx;
              const isFullMode = sample?._cropMode === 'full';
              const isPerspWarped =
                !isFullMode &&
                (sample?.perspective_meta?.method === 'quad_warp' ||
                  sample?.perspective_meta?.method === 'oriented_bbox');
              return (
                <div
                  key={angle.index}
                  className={`relative rounded-2xl bg-[#121215] border p-1.5 transition ${
                    isSelected
                      ? 'border-[#10B981] ring-1 ring-[#10B981]/40'
                      : sample
                      ? 'border-[#10B981]/35'
                      : 'border-white/[0.08]'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => {
                      resetCaptureTimers('unfocused');
                      setActiveSlotIdx(idx);
                    }}
                    className="w-full text-left active:scale-95 transition"
                  >
                    <div className="aspect-square rounded-xl bg-[#1A1A1E] overflow-hidden flex items-center justify-center relative">
                      {sample?.thumb ? (
                        <img
                          src={sample.thumb}
                          alt={angle.title}
                          className="w-full h-full object-cover"
                        />
                      ) : (
                        <span className="font-mono text-xs font-bold text-[#8E8E93]">
                          {angle.degrees}
                        </span>
                      )}
                      {sample && (
                        <span className="absolute top-1 left-1 px-1 py-0.5 rounded bg-black/80 text-[8px] font-semibold uppercase tracking-wider text-[#13C27B]">
                          {isFullMode ? 'Full' : isPerspWarped ? 'Persp' : 'IA'}
                        </span>
                      )}
                      {sample && (
                        <span className="absolute top-1 right-1 w-4 h-4 rounded-full bg-[#10B981] text-black flex items-center justify-center">
                          <Check className="w-2.5 h-2.5 stroke-[3]" />
                        </span>
                      )}
                    </div>
                    <p className="mt-1 text-[10px] font-semibold text-zinc-300 truncate text-center">
                      {angle.title}
                    </p>
                  </button>

                  {sample && (
                    <div className="mt-1 grid grid-cols-2 gap-1">
                      <button
                        type="button"
                        onClick={() => handleRetakeSlot(idx)}
                        title="Rehacer captura"
                        aria-label={`Rehacer ${angle.title}`}
                        className="min-h-[28px] rounded-lg bg-[#1A1A1E] border border-white/[0.06] hover:border-white/[0.2] flex items-center justify-center text-zinc-300 hover:text-white active:scale-95 transition"
                      >
                        <RotateCcw className="w-3 h-3" />
                      </button>

                      <button
                        type="button"
                        disabled={!sample._fullFrameThumb}
                        onClick={() => handleToggleSlotCropMode(idx)}
                        title={
                          isFullMode
                            ? 'Aplicar auto-recorte IA'
                            : 'Usar encuadre completo'
                        }
                        aria-label={
                          isFullMode
                            ? `Auto-recortar ${angle.title}`
                            : `Encuadre completo ${angle.title}`
                        }
                        className={`min-h-[28px] rounded-lg border flex items-center justify-center active:scale-95 transition disabled:opacity-35 ${
                          isFullMode
                            ? 'bg-sky-500/15 border-sky-400/35 text-sky-300'
                            : 'bg-[#1A1A1E] border-white/[0.06] text-[#13C27B]'
                        }`}
                      >
                        {isFullMode ? (
                          <Crop className="w-3 h-3" />
                        ) : (
                          <Maximize2 className="w-3 h-3" />
                        )}
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {/* Controles manuales en zona del pulgar */}
          <div className="flex items-center gap-2">
            {filledCount < MAX_REFERENCE_ANGLES && (
              <button
                type="button"
                disabled={!captureCamActive || capturingManual || saving}
                onClick={handleManualCapture}
                className="flex-1 min-h-[50px] py-3 px-4 rounded-2xl bg-[#10B981] hover:bg-[#13C27B] active:scale-[0.98] text-black font-bold text-sm inline-flex items-center justify-center gap-2 transition disabled:opacity-40"
              >
                <Camera className="w-4 h-4" />
                <span>
                  {capturingManual
                    ? 'Capturando...'
                    : slots[activeSlotIdx]
                    ? `Reemplazar ${currentAngleMeta.title}`
                    : `Capturar ${currentAngleMeta.title}`}
                </span>
              </button>
            )}

            {filledCount > 0 && (
              <button
                type="button"
                disabled={saving}
                onClick={() =>
                  handleSaveProduct(
                    slots,
                    filledCount >= MAX_REFERENCE_ANGLES
                      ? 'vision_4_sides'
                      : 'vision_partial'
                  )
                }
                className={`min-h-[50px] px-4 py-3 rounded-2xl font-bold transition active:scale-95 disabled:opacity-40 ${
                  filledCount >= MAX_REFERENCE_ANGLES
                    ? 'flex-1 bg-[#10B981] hover:bg-[#13C27B] text-black text-sm shadow-[0_6px_20px_rgba(16,185,129,0.24)]'
                    : 'bg-[#121215] border border-white/[0.12] text-xs text-white shrink-0'
                }`}
              >
                {saving
                  ? 'Guardando...'
                  : filledCount >= MAX_REFERENCE_ANGLES
                  ? 'Confirmar y Guardar (4/4)'
                  : `Guardar (${filledCount}/4)`}
              </button>
            )}
          </div>
        </div>
      )}

      {/* PASO 3: Confirmación final */}
      {step === 3 && savedSummary && (
        <div className="space-y-4 animate-sheet-up">
          <div className="bg-[#121215] border border-[#10B981]/35 rounded-3xl p-6 text-center space-y-4">
            <div className="w-16 h-16 rounded-2xl bg-[#10B981]/15 border border-[#10B981]/35 flex items-center justify-center mx-auto overflow-hidden">
              {savedSummary.thumb ? (
                <img
                  src={savedSummary.thumb}
                  alt={savedSummary.name}
                  className="w-full h-full object-cover"
                />
              ) : (
                <Check className="w-8 h-8 text-[#10B981]" />
              )}
            </div>

            <div className="space-y-1">
              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-[#10B981]/15 text-[#13C27B] text-[11px] font-semibold">
                <Check className="w-3 h-3" />
                <span>Listo para usar</span>
              </span>
              <h2 className="text-lg font-bold text-white">
                {savedSummary.name}
              </h2>
              <p className="font-mono text-sm text-zinc-300">
                S/ {savedSummary.price.toFixed(2)} • Stock: {savedSummary.stock}
              </p>
              {savedSummary.sku && (
                <p className="font-mono text-xs text-sky-300">
                  EAN / SKU: {savedSummary.sku}
                </p>
              )}
              <p className="text-xs text-[#8E8E93] pt-1">
                {savedSummary.anglesCount > 0
                  ? `${savedSummary.anglesCount}/4 lados entrenados con variantes de luz`
                  : 'Reconocimiento por código de barras / catálogo'}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => onClose?.()}
            className="w-full min-h-[52px] py-3.5 rounded-2xl bg-[#10B981] hover:bg-[#13C27B] text-black font-bold text-sm shadow-[0_6px_20px_rgba(16,185,129,0.24)] active:scale-[0.98] transition"
          >
            Ir al Escáner
          </button>

          <button
            type="button"
            onClick={resetForAnotherProduct}
            className="w-full min-h-[48px] py-3 rounded-2xl bg-[#121215] border border-white/[0.1] text-xs font-semibold text-zinc-200 inline-flex items-center justify-center gap-2 active:scale-[0.98] transition"
          >
            {editingProductId ? (
              <RotateCcw className="w-4 h-4 text-[#10B981]" />
            ) : (
              <Plus className="w-4 h-4 text-[#10B981]" />
            )}
            <span>Registrar otro producto</span>
          </button>
        </div>
      )}
    </div>
  );
});

export default AprenderTab;
