import React, {
  useEffect,
  useRef,
  useState,
  useMemo,
  useCallback,
} from 'react';
import {
  Camera,
  ImagePlus,
  ArrowDownLeft,
  ArrowUpRight,
  RotateCcw,
  Flashlight,
  FlashlightOff,
  SunDim,
  Zap,
  Barcode,
  Plus,
  Sparkles,
  Bug,
} from 'lucide-react';
import { getProductReferenceEmbeddings } from '../../lib/visionCache';
import { useCameraStream } from '../../hooks/useCameraStream';
import {
  triggerScanConfirmFeedback,
  triggerStockOutFeedback,
  triggerBarcodeLockFeedback,
} from '../../lib/soundEffects';

const IS_DEV = Boolean(import.meta.env?.DEV);
const GUIDED_ROI_RATIO = 0.62;
const LEARN_CAPTURE_ROI_RATIO = 0.74;
const INFERENCE_INTERVAL_MS = 180;
const OCR_COOLDOWN_MS = 2500;
const OCR_CACHE_TTL_MS = 4500;
const VOTE_WINDOW_SIZE = 3;
const VOTE_CONFIRM_MIN = 2;
const BURST_COOLDOWN_MS = 1500;
const REINFORCE_COOLDOWN_MS = 12000;
const UNDO_TIMEOUT_MS = 3200;

const BATCH_STEPS = [
  { qty: 1, label: '1' },
  { qty: 5, label: '5' },
  { qty: 10, label: '10' },
  { qty: 12, label: 'Caja 12' },
];

function computeMajorityVote(slots) {
  const counts = new Map();
  let bestId = null;
  let bestCount = 0;

  for (let i = 0; i < slots.length; i += 1) {
    const id = slots[i];
    if (!id) continue;
    const next = (counts.get(id) || 0) + 1;
    counts.set(id, next);
    if (next > bestCount) {
      bestCount = next;
      bestId = id;
    }
  }

  return {
    confirmedId: bestCount >= VOTE_CONFIRM_MIN ? bestId : null,
    candidateId: bestCount > 0 ? bestId : null,
    votes: bestCount,
  };
}

const EscanerTab = React.memo(function EscanerTab({
  products = [],
  onAdjustStockDelta,
  onReinforceProductScan,
  onOpenTrainWizard,
  cameraPermission = 'prompt',
  startupPermsSettled = true,
  onRetryCameraPermission,
  showToast,
}) {
  const visorRef = useRef(null);
  const videoRef = useRef(null);
  const galleryInputRef = useRef(null);

  const productsRef = useRef(products);
  productsRef.current = products;

  const visionModRef = useRef(null);
  const ocrModRef = useRef(null);

  const visorSizeRef = useRef({ width: 320, height: 240 });
  const voteSlotsRef = useRef([null, null, null]);
  const voteCursorRef = useRef(0);
  const lockedIdRef = useRef(null);
  const burstCooldownMapRef = useRef(new Map());
  const reinforceCooldownMapRef = useRef(new Map());
  const ocrCacheRef = useRef({ tokens: [], timestamp: 0 });
  const lastOcrRunRef = useRef(0);
  const ocrInFlightRef = useRef(false);
  const inferenceInFlightRef = useRef(false);
  const undoTimerRef = useRef(null);

  const [roiPixelSize, setRoiPixelSize] = useState(172);
  const [directionMode, setDirectionMode] = useState('in'); // 'in' | 'out'
  const [autoBurst, setAutoBurst] = useState(false);
  const [visionReady, setVisionReady] = useState(false);

  const [scanState, setScanState] = useState('searching'); // 'searching' | 'fixing' | 'locked'
  const [lockedProductId, setLockedProductId] = useState(null);
  const [lockMeta, setLockMeta] = useState({
    source: null, // 'barcode' | 'vision'
    confidence: 0,
    skuValue: null,
  });
  const [unregisteredBarcode, setUnregisteredBarcode] = useState(null);
  const [isLowLight, setIsLowLight] = useState(false);
  const [lastUndo, setLastUndo] = useState(null);
  const [flashPulse, setFlashPulse] = useState(false);
  const [debugMode, setDebugMode] = useState(false);
  const [showHandMaskOverlay, setShowHandMaskOverlay] = useState(true);
  const [debugTelemetry, setDebugTelemetry] = useState(null);

  const debugModeRef = useRef(debugMode);
  debugModeRef.current = debugMode;
  const lastDebugLogRef = useRef(0);
  const directionModeRef = useRef(directionMode);
  directionModeRef.current = directionMode;
  const autoBurstRef = useRef(autoBurst);
  autoBurstRef.current = autoBurst;

  const cameraAllowed = cameraPermission !== 'denied' && startupPermsSettled;
  const {
    cameraActive,
    cameraErrorMessage,
    torchSupported,
    torchOn,
    toggleTorch,
  } = useCameraStream({
    videoRef,
    enabled: cameraAllowed,
  });

  const recognizableCount = useMemo(
    () =>
      products.filter((p) => {
        const hasSku = Boolean(String(p?.sku || '').trim());
        const hasEmb = getProductReferenceEmbeddings(p).length > 0;
        return hasSku || hasEmb;
      }).length,
    [products]
  );

  const lockedProduct = useMemo(
    () => products.find((p) => p.id === lockedProductId) || null,
    [products, lockedProductId]
  );

  // ResizeObserver sin polling de getBoundingClientRect en el bucle de visión
  useEffect(() => {
    const el = visorRef.current;
    if (!el) return undefined;

    const updateSize = (w, h) => {
      if (w > 0 && h > 0) {
        visorSizeRef.current = { width: w, height: h };
        setRoiPixelSize(Math.round(Math.min(w, h) * GUIDED_ROI_RATIO));
      }
    };

    if (typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver((entries) => {
        for (const entry of entries) {
          const rect = entry.contentRect;
          updateSize(rect.width, rect.height);
        }
      });
      ro.observe(el);
      return () => ro.disconnect();
    }

    updateSize(el.clientWidth, el.clientHeight);
    return undefined;
  }, []);

  // Carga bajo demanda de MediaPipe MobileNetV3 y limpieza al salir de la pestaña
  useEffect(() => {
    let active = true;
    import('../../lib/productVision')
      .then(async (mod) => {
        if (!active) return;
        visionModRef.current = mod;
        const status = await mod.initProductVision();
        if (active && status?.ready) {
          setVisionReady(true);
        }
      })
      .catch(() => {});

    return () => {
      active = false;
      visionModRef.current?.disposeProductVision?.();
      ocrModRef.current?.disposeOcrWorker?.();
      if (undoTimerRef.current) {
        clearTimeout(undoTimerRef.current);
      }
    };
  }, []);

  const triggerUndoBanner = useCallback((product, appliedDelta) => {
    if (!product || !appliedDelta) return;
    if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
    setLastUndo({
      productId: product.id,
      productName: product.name,
      appliedDelta,
    });
    undoTimerRef.current = setTimeout(() => {
      setLastUndo(null);
      undoTimerRef.current = null;
    }, UNDO_TIMEOUT_MS);
  }, []);

  const applyStockAdjustment = useCallback(
    (product, rawQty, { fromBurst = false } = {}) => {
      if (!product || !rawQty) return;
      const isOut = directionModeRef.current === 'out';
      const currentStock = Number(product.stock || 0);

      if (isOut && currentStock <= 0) {
        if (!fromBurst) {
          showToast?.(`Sin stock disponible de ${product.name}`);
        }
        return;
      }

      const signedTarget = isOut ? -Math.abs(rawQty) : Math.abs(rawQty);
      const nextStock = Math.max(0, currentStock + signedTarget);
      const actualDelta = nextStock - currentStock;
      if (actualDelta === 0) return;

      if (actualDelta > 0) {
        triggerScanConfirmFeedback();
      } else {
        triggerStockOutFeedback();
      }

      if (isOut && Math.abs(actualDelta) < Math.abs(signedTarget)) {
        showToast?.(`Stock llevado a 0 (${actualDelta})`);
      }

      setFlashPulse(true);
      setTimeout(() => setFlashPulse(false), 180);

      onAdjustStockDelta?.(product.id, actualDelta, { source: 'scanner' });
      triggerUndoBanner(product, actualDelta);
    },
    [onAdjustStockDelta, showToast, triggerUndoBanner]
  );

  const handleUndo = useCallback(() => {
    if (!lastUndo) return;
    if (undoTimerRef.current) {
      clearTimeout(undoTimerRef.current);
      undoTimerRef.current = null;
    }
    const { productId, productName, appliedDelta } = lastUndo;
    setLastUndo(null);
    onAdjustStockDelta?.(productId, -appliedDelta, {
      isUndo: true,
      undoDelta: appliedDelta,
      source: 'undo',
    });
    showToast?.(`Deshecho (${appliedDelta > 0 ? `+${appliedDelta}` : appliedDelta} ${productName})`);
  }, [lastUndo, onAdjustStockDelta, showToast]);

  // Bucle de reconocimiento híbrido a 180 ms (Barcode Level-1 + MobileNetV3 ROI Level-2)
  useEffect(() => {
    if (!cameraActive || !cameraAllowed) return undefined;
    let active = true;

    const runTick = async () => {
      if (!active || inferenceInFlightRef.current) return;
      const videoEl = videoRef.current;
      const visionMod = visionModRef.current;
      if (!videoEl || !visionMod || videoEl.readyState < 2) return;

      inferenceInFlightRef.current = true;
      try {
        const now = Date.now();
        const ocrFresh =
          now - ocrCacheRef.current.timestamp <= OCR_CACHE_TTL_MS
            ? ocrCacheRef.current.tokens
            : [];

        const isDebug = IS_DEV && debugModeRef.current;
        const result = await visionMod.analyzeFrameForProduct(
          videoEl,
          productsRef.current,
          { ocrTokens: ocrFresh, debug: isDebug }
        );
        if (!active || !result) return;

        setIsLowLight(Boolean(result.isLowLight));
        if (isDebug && result.debugInfo) {
          setDebugTelemetry(result.debugInfo);
          if (now - lastDebugLogRef.current >= 1500) {
            lastDebugLogRef.current = now;
            console.debug('[VIZO][VisionDebug][Scan]', {
              method: result.debugInfo.method,
              candidate: result.debugInfo.candidateName,
              confidence: Math.round((result.confidence || 0) * 100),
              semantic: Math.round((result.debugInfo.semanticSim || 0) * 100),
              struct: Math.round((result.debugInfo.structuralSim || 0) * 100),
              orb: Math.round((result.debugInfo.orbSim || 0) * 100),
              margin: Number((result.debugInfo.margin || 0).toFixed(3)),
              latencyMs: result.debugInfo.latencyMs,
            });
          }
        }

        // Disparo OCR asíncrono en banda intermedia sin frenar la cámara
        if (
          !result.matchedProduct &&
          result.confidence >= 0.58 &&
          result.confidence <= 0.78 &&
          !ocrInFlightRef.current &&
          now - lastOcrRunRef.current >= OCR_COOLDOWN_MS
        ) {
          ocrInFlightRef.current = true;
          lastOcrRunRef.current = now;
          (async () => {
            try {
              if (!ocrModRef.current) {
                ocrModRef.current = await import('../../lib/productOcr');
              }
              const tokens = await ocrModRef.current.extractOcrKeywordsFromSource(
                videoEl
              );
              if (active && Array.isArray(tokens) && tokens.length > 0) {
                ocrCacheRef.current = { tokens, timestamp: Date.now() };
              }
            } catch {
              // Silencioso si Tesseract no está disponible
            } finally {
              ocrInFlightRef.current = false;
            }
          })();
        }

        const prevLockedId = lockedIdRef.current;
        let nextConfirmedId = null;
        let nextState = 'searching';
        let nextSource = null;
        let nextConfidence = result.confidence || 0;
        let nextSku = null;

        if (result.matchSource === 'barcode' && result.matchedProduct) {
          // Nivel 1 determinista: llenado inmediato de los 3 slots para bloqueo instantáneo
          const pid = result.matchedProduct.id;
          voteSlotsRef.current = [pid, pid, pid];
          voteCursorRef.current = 0;
          nextConfirmedId = pid;
          nextState = 'locked';
          nextSource = 'barcode';
          nextConfidence = 0.99;
          nextSku = result.detectedBarcode?.rawValue || result.matchedProduct.sku || null;
          setUnregisteredBarcode(null);

          if (prevLockedId !== pid) {
            triggerBarcodeLockFeedback();
          }
        } else {
          // Nivel 2 visual: buffer circular de 3 frames (voto mayoritario >= 2/3)
          const pid = result.matchedProduct?.id || null;
          const idx = voteCursorRef.current;
          voteSlotsRef.current[idx] = pid;
          voteCursorRef.current = (idx + 1) % VOTE_WINDOW_SIZE;

          const voteSummary = computeMajorityVote(voteSlotsRef.current);
          if (voteSummary.confirmedId) {
            nextConfirmedId = voteSummary.confirmedId;
            nextState = 'locked';
            nextSource = 'vision';
            nextConfidence = result.confidence || 0.75;
            setUnregisteredBarcode(null);
          } else if (voteSummary.candidateId) {
            nextConfirmedId = null;
            nextState = 'fixing';
            setUnregisteredBarcode(result.unregisteredBarcode || null);
          } else {
            nextConfirmedId = null;
            nextState = 'searching';
            setUnregisteredBarcode(result.unregisteredBarcode || null);
          }
        }

        lockedIdRef.current = nextConfirmedId;
        setLockedProductId(nextConfirmedId);
        setScanState(nextState);
        setLockMeta(
          nextConfirmedId
            ? {
                source: nextSource || 'vision',
                confidence: nextConfidence,
                skuValue: nextSku,
              }
            : { source: null, confidence: 0, skuValue: null }
        );

        if (nextConfirmedId) {
          const matchedProd =
            productsRef.current.find((p) => p.id === nextConfirmedId) ||
            result.matchedProduct;

          // Refuerzo adaptativo en segundo plano con cooldown por producto
          if (
            matchedProd &&
            Array.isArray(result.liveEmbedding) &&
            result.liveEmbedding.length > 0
          ) {
            const lastReinf =
              reinforceCooldownMapRef.current.get(nextConfirmedId) || 0;
            if (now - lastReinf >= REINFORCE_COOLDOWN_MS) {
              reinforceCooldownMapRef.current.set(nextConfirmedId, now);
              onReinforceProductScan?.(matchedProd, result.liveEmbedding);
            }
          }

          // Modo Ráfaga: al pasar de desbloqueado/otro producto a bloqueado respetando 1500 ms
          if (
            autoBurstRef.current &&
            matchedProd &&
            prevLockedId !== nextConfirmedId
          ) {
            const lastBurst =
              burstCooldownMapRef.current.get(nextConfirmedId) || 0;
            if (now - lastBurst >= BURST_COOLDOWN_MS) {
              burstCooldownMapRef.current.set(nextConfirmedId, now);
              applyStockAdjustment(matchedProd, 1, { fromBurst: true });
            }
          }
        }
      } catch {
        // Evitar detener bucle ante errores transitorios del frame
      } finally {
        inferenceInFlightRef.current = false;
      }
    };

    const intervalId = setInterval(runTick, INFERENCE_INTERVAL_MS);
    return () => clearInterval(intervalId);
  }, [
    cameraActive,
    cameraAllowed,
    onReinforceProductScan,
    applyStockAdjustment,
  ]);

  const handleGalleryUpload = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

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
      const res = await visionModRef.current.analyzeFrameForProduct(
        img,
        productsRef.current
      );
      if (res?.matchedProduct) {
        const pid = res.matchedProduct.id;
        voteSlotsRef.current = [pid, pid, pid];
        lockedIdRef.current = pid;
        setLockedProductId(pid);
        setScanState('locked');
        setLockMeta({
          source: res.matchSource || 'vision',
          confidence: res.confidence || 0.8,
          skuValue: res.detectedBarcode?.rawValue || null,
        });
        setUnregisteredBarcode(null);
      } else if (res?.unregisteredBarcode) {
        setUnregisteredBarcode(res.unregisteredBarcode);
        showToast?.(`Código detectado: ${res.unregisteredBarcode.rawValue}`);
      } else {
        showToast?.('No se identificó ningún producto registrado');
      }
    } catch {
      showToast?.('No se pudo analizar la foto');
    } finally {
      URL.revokeObjectURL(url);
    }
  };

  const isOutMode = directionMode === 'out';
  const modeAccentText = isOutMode ? 'text-amber-300' : 'text-[#13C27B]';
  const modeStatusBadgeClass = isOutMode
    ? 'border-amber-400/50 text-amber-300'
    : 'border-[#10B981]/50 text-[#13C27B]';
  const modeButtonBg = isOutMode
    ? 'bg-amber-400 hover:bg-amber-300 text-black shadow-[0_6px_20px_rgba(245,158,11,0.22)]'
    : 'bg-[#10B981] hover:bg-[#13C27B] text-black shadow-[0_6px_20px_rgba(16,185,129,0.24)]';

  const roiBorderClass =
    scanState === 'locked'
      ? isOutMode
        ? 'border-amber-400'
        : 'border-[#10B981]'
      : scanState === 'fixing'
      ? isOutMode
        ? 'border-amber-400/75 animate-pulse'
        : 'border-[#10B981]/75 animate-pulse'
      : 'border-white/45';

  const reticleBadgeText =
    scanState === 'locked'
      ? lockMeta.source === 'barcode'
        ? 'Código EAN'
        : `${Math.round((lockMeta.confidence || 0) * 100)}% IA`
      : scanState === 'fixing'
      ? 'Fijando...'
      : 'Buscando';

  return (
    <div className="space-y-3.5 pb-6">
      {/* Selector direccional gigante: ENTRADA (+) vs SALIDA (-) */}
      <div className="grid grid-cols-2 gap-2 p-1.5 rounded-3xl bg-[#121215] border border-white/[0.08]">
        <button
          type="button"
          onClick={() => setDirectionMode('in')}
          className={`min-h-[48px] rounded-2xl px-3 py-2 flex items-center justify-center gap-2 text-xs font-bold tracking-wide transition active:scale-[0.98] ${
            !isOutMode
              ? 'bg-[#10B981] text-black shadow-[0_4px_16px_rgba(16,185,129,0.28)]'
              : 'text-[#8E8E93] hover:text-white'
          }`}
        >
          <ArrowDownLeft className="w-4 h-4 shrink-0" />
          <span>ENTRADA (+)</span>
        </button>

        <button
          type="button"
          onClick={() => setDirectionMode('out')}
          className={`min-h-[48px] rounded-2xl px-3 py-2 flex items-center justify-center gap-2 text-xs font-bold tracking-wide transition active:scale-[0.98] ${
            isOutMode
              ? 'bg-amber-400 text-black shadow-[0_4px_16px_rgba(245,158,11,0.28)]'
              : 'text-[#8E8E93] hover:text-white'
          }`}
        >
          <ArrowUpRight className="w-4 h-4 shrink-0" />
          <span>SALIDA (−)</span>
        </button>
      </div>

      {/* Visor de cámara con ROI 0.62 calibrado y cero backdrop-blur */}
      <div
        ref={visorRef}
        className={`relative w-full aspect-[4/3] rounded-3xl bg-[#0A0A0B] border overflow-hidden select-none transition-colors ${
          flashPulse
            ? isOutMode
              ? 'border-amber-400'
              : 'border-[#10B981]'
            : 'border-white/[0.08]'
        }`}
      >
        <video
          ref={videoRef}
          autoPlay
          playsInline
          muted
          className="w-full h-full object-cover"
        />

        {/* Overlay superior izquierdo: Estado + Modo Ráfaga */}
        <div className="absolute top-3 left-3 right-3 flex items-center justify-between gap-2 z-10 pointer-events-none">
          <div className="flex items-center gap-1.5 pointer-events-auto">
            <span
              className={`px-2.5 py-1.5 rounded-full bg-[#050505]/90 border text-[11px] font-semibold inline-flex items-center gap-1.5 ${
                scanState === 'locked'
                  ? modeStatusBadgeClass
                  : 'border-white/[0.1] text-zinc-200'
              }`}
            >
              <span
                className={`w-2 h-2 rounded-full ${
                  scanState === 'locked'
                    ? isOutMode
                      ? 'bg-amber-400'
                      : 'bg-[#10B981]'
                    : scanState === 'fixing'
                    ? 'bg-amber-300 animate-ping'
                    : 'bg-zinc-500'
                }`}
              />
              <span>{reticleBadgeText}</span>
            </span>

            {isLowLight && (
              <span className="px-2 py-1.5 rounded-full bg-amber-950/90 border border-amber-400/35 text-amber-300 text-[10px] font-semibold inline-flex items-center gap-1">
                <SunDim className="w-3.5 h-3.5" />
                <span>Poca luz</span>
              </span>
            )}
          </div>

          <div className="flex items-center gap-1.5 pointer-events-auto">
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
              onClick={() => galleryInputRef.current?.click()}
              aria-label="Analizar foto de galería"
              className="w-11 h-11 rounded-2xl bg-[#050505]/90 border border-white/[0.12] text-zinc-200 flex items-center justify-center transition active:scale-95"
            >
              <ImagePlus className="w-4 h-4" />
            </button>

            {IS_DEV && (
              <button
                type="button"
                onClick={() => setDebugMode((v) => !v)}
                aria-label="Modo depuración visión"
                className={`w-11 h-11 rounded-2xl border flex items-center justify-center transition active:scale-95 ${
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

        {/* Overlay SVG de contorno / perspectiva + máscara roja de mano (solo DEV) */}
        {IS_DEV && debugMode && cameraActive && debugTelemetry && (
          <div className="absolute inset-0 flex items-center justify-center pointer-events-none z-10">
            <div
              style={{
                width: `${Math.round(
                  roiPixelSize * (LEARN_CAPTURE_ROI_RATIO / GUIDED_ROI_RATIO)
                )}px`,
                height: `${Math.round(
                  roiPixelSize * (LEARN_CAPTURE_ROI_RATIO / GUIDED_ROI_RATIO)
                )}px`,
              }}
              className="relative"
            >
              {showHandMaskOverlay && debugTelemetry.handOverlayUrl && (
                <img
                  src={debugTelemetry.handOverlayUrl}
                  alt=""
                  className="absolute inset-0 w-full h-full object-fill rounded-2xl pointer-events-none"
                />
              )}
              <svg
                viewBox="0 0 1 1"
                preserveAspectRatio="none"
                className="absolute inset-0 w-full h-full overflow-visible"
              >
                {debugTelemetry.cropBoxInRoi && (
                  <rect
                    x={debugTelemetry.cropBoxInRoi.x}
                    y={debugTelemetry.cropBoxInRoi.y}
                    width={debugTelemetry.cropBoxInRoi.width}
                    height={debugTelemetry.cropBoxInRoi.height}
                    fill="none"
                    stroke="#38BDF8"
                    strokeWidth="0.008"
                    strokeDasharray="0.025 0.015"
                  />
                )}
                {Array.isArray(debugTelemetry.quadInRoi) &&
                  debugTelemetry.quadInRoi.length === 4 && (
                    <polygon
                      points={debugTelemetry.quadInRoi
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

        {/* Guía visual minimalista de enfoque central (esquineros limpios + punto central) */}
        {cameraActive && (
          <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
            <div
              style={{
                width: `${roiPixelSize}px`,
                height: `${roiPixelSize}px`,
              }}
              className="relative flex items-center justify-center"
            >
              {/* Esquinas minimalistas */}
              <span
                className={`absolute top-0 left-0 w-7 h-7 border-t-[3px] border-l-[3px] rounded-tl-2xl transition-colors duration-150 ${roiBorderClass}`}
              />
              <span
                className={`absolute top-0 right-0 w-7 h-7 border-t-[3px] border-r-[3px] rounded-tr-2xl transition-colors duration-150 ${roiBorderClass}`}
              />
              <span
                className={`absolute bottom-0 left-0 w-7 h-7 border-b-[3px] border-l-[3px] rounded-bl-2xl transition-colors duration-150 ${roiBorderClass}`}
              />
              <span
                className={`absolute bottom-0 right-0 w-7 h-7 border-b-[3px] border-r-[3px] rounded-br-2xl transition-colors duration-150 ${roiBorderClass}`}
              />

              {/* Punto de enfoque central sutil */}
              <span
                className={`w-1.5 h-1.5 rounded-full transition-colors ${
                  scanState === 'locked'
                    ? isOutMode
                      ? 'bg-amber-400'
                      : 'bg-[#10B981]'
                    : 'bg-white/45'
                }`}
              />

              {scanState === 'searching' && (
                <span className="absolute -bottom-6 px-2.5 py-0.5 rounded-full bg-[#050505]/75 text-[10px] font-medium text-zinc-300 tracking-wide">
                  Centra el artículo
                </span>
              )}
            </div>
          </div>
        )}

        {/* Fallback si cámara aún no abre o permiso denegado */}
        {!cameraActive && (
          <div className="absolute inset-0 bg-[#0A0A0B]/95 flex flex-col items-center justify-center p-5 text-center space-y-3">
            <Camera className="w-8 h-8 text-[#8E8E93]" />
            <p className="text-xs text-[#8E8E93] max-w-[240px]">
              {cameraErrorMessage ||
                (cameraAllowed
                  ? 'Iniciando cámara de alta velocidad...'
                  : 'Permiso de cámara requerido para escanear productos.')}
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

        {/* Overlay inferior del visor: Botón Modo Ráfaga + estado motor */}
        <div className="absolute bottom-3 left-3 right-3 flex items-center justify-between gap-2 z-10 pointer-events-none">
          <button
            type="button"
            onClick={() => setAutoBurst((v) => !v)}
            className={`pointer-events-auto min-h-[44px] px-3 py-1.5 rounded-2xl border text-[11px] font-semibold inline-flex items-center gap-1.5 transition active:scale-95 ${
              autoBurst
                ? isOutMode
                  ? 'bg-amber-400 border-amber-300 text-black'
                  : 'bg-[#10B981] border-[#13C27B] text-black'
                : 'bg-[#050505]/90 border-white/[0.12] text-zinc-200'
            }`}
          >
            <Zap className="w-3.5 h-3.5 shrink-0" />
            <span>Modo Ráfaga {autoBurst ? 'ON' : 'OFF'}</span>
          </button>

          <span className="px-2.5 py-1.5 rounded-full bg-[#050505]/90 border border-white/[0.08] text-[10px] font-mono text-[#8E8E93]">
            {recognizableCount} listos{visionReady ? '' : ' • Cargando IA'}
          </span>
        </div>

        <input
          ref={galleryInputRef}
          type="file"
          accept="image/*"
          onChange={handleGalleryUpload}
          className="hidden"
        />
      </div>

      {/* Telemetría visual de depuración en vivo (solo import.meta.env.DEV) */}
      {IS_DEV && debugMode && debugTelemetry && (
        <div className="rounded-2xl bg-[#121215] border border-sky-400/30 p-2.5 flex items-center gap-3 text-[11px] font-mono">
          {debugTelemetry.normalizedPreviewUrl && (
            <img
              src={debugTelemetry.normalizedPreviewUrl}
              alt="CLAHE-LAB"
              className="w-12 h-12 rounded-xl object-cover border border-white/[0.1] shrink-0"
            />
          )}
          <div className="min-w-0 flex-1 grid grid-cols-2 gap-x-3 gap-y-0.5 text-zinc-300">
            <span className="truncate">
              Cand:{' '}
              <strong className="text-[#13C27B]">
                {debugTelemetry.candidateName || '—'}
              </strong>
            </span>
            <span>
              Margen:{' '}
              <strong
                className={
                  debugTelemetry.ambiguousMargin
                    ? 'text-amber-300'
                    : 'text-white'
                }
              >
                {Number(debugTelemetry.margin || 0).toFixed(3)}
              </strong>
            </span>
            <span>
              Sem/LAB/ORB:{' '}
              <strong>
                {Math.round((debugTelemetry.semanticSim || 0) * 100)}/
                {Math.round((debugTelemetry.structuralSim || 0) * 100)}/
                {Math.round((debugTelemetry.orbSim || 0) * 100)}
              </strong>
            </span>
            <span className="truncate">
              Mano:{' '}
              <strong className="text-red-400">
                {(Number(debugTelemetry.handAreaRatio || 0) * 100).toFixed(1)}%
              </strong>{' '}
              • {debugTelemetry.method} ({debugTelemetry.latencyMs}ms)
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

      {/* Código no registrado: acceso directo de 1 toque al asistente unificado */}
      {unregisteredBarcode && !lockedProduct && (
        <div className="rounded-2xl bg-[#121215] border border-sky-400/35 px-4 py-3 flex items-center justify-between gap-3 animate-sheet-up">
          <div className="min-w-0 flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-xl bg-sky-500/15 border border-sky-400/30 flex items-center justify-center text-sky-300 shrink-0">
              <Barcode className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <p className="text-xs font-semibold text-white">
                Código nuevo detectado
              </p>
              <p className="font-mono text-[11px] text-sky-300 truncate">
                {unregisteredBarcode.rawValue}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() =>
              onOpenTrainWizard?.({
                initialSku: unregisteredBarcode.normalized,
              })
            }
            className="min-h-[44px] shrink-0 inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-sky-400 hover:bg-sky-300 text-black font-semibold text-xs active:scale-95 transition"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Crear ahora</span>
          </button>
        </div>
      )}

      {/* Barra Undo 3 segundos */}
      {lastUndo && (
        <div className="rounded-2xl bg-[#1A1A1E] border border-white/[0.12] px-4 py-2.5 flex items-center justify-between gap-3 animate-sheet-up">
          <p className="text-xs text-zinc-200 truncate">
            <span
              className={`font-mono font-bold mr-1.5 ${
                lastUndo.appliedDelta > 0 ? 'text-[#13C27B]' : 'text-amber-300'
              }`}
            >
              {lastUndo.appliedDelta > 0
                ? `+${lastUndo.appliedDelta}`
                : lastUndo.appliedDelta}
            </span>
            {lastUndo.productName}
          </p>
          <button
            type="button"
            onClick={handleUndo}
            className="min-h-[44px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-[#121215] border border-white/[0.1] text-xs font-semibold text-white active:scale-95 transition shrink-0"
          >
            <RotateCcw className="w-3.5 h-3.5 text-[#10B981]" />
            <span>Deshacer</span>
          </button>
        </div>
      )}

      {/* Tarjeta de producto fijado + controles de lote en zona del pulgar */}
      {lockedProduct ? (
        <div
          className={`rounded-3xl bg-[#121215] border p-4 space-y-3.5 animate-sheet-up ${
            isOutMode ? 'border-amber-400/35' : 'border-[#10B981]/35'
          }`}
        >
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0 flex-1">
              {lockedProduct.image_url ? (
                <img
                  src={lockedProduct.image_url}
                  alt={lockedProduct.name}
                  className="w-12 h-12 rounded-2xl object-cover bg-[#1A1A1E] border border-white/[0.06] shrink-0"
                />
              ) : (
                <div className="w-12 h-12 rounded-2xl bg-[#1A1A1E] border border-white/[0.06] flex items-center justify-center text-xs font-bold text-[#8E8E93] shrink-0">
                  {lockedProduct.name?.slice(0, 2).toUpperCase()}
                </div>
              )}

              <div className="min-w-0 flex-1">
                <h3 className="text-base font-semibold text-white truncate">
                  {lockedProduct.name}
                </h3>
                <div className="flex items-center gap-2 mt-0.5 flex-wrap">
                  <span className="font-mono text-sm font-bold text-zinc-200">
                    S/ {Number(lockedProduct.price || 0).toFixed(2)}
                  </span>
                  {lockedProduct.sku && (
                    <span className="px-1.5 py-0.5 rounded-md bg-[#1A1A1E] border border-white/[0.06] font-mono text-[10px] text-[#8E8E93]">
                      {lockedProduct.sku}
                    </span>
                  )}
                </div>
              </div>
            </div>

            <div className="text-right shrink-0">
              <span className="block text-[10px] uppercase tracking-wider text-[#8E8E93]">
                Stock actual
              </span>
              <span
                className={`font-mono text-2xl font-bold ${
                  Number(lockedProduct.stock || 0) <= 0
                    ? 'text-red-400'
                    : modeAccentText
                }`}
              >
                {Number(lockedProduct.stock || 0)}
              </span>
            </div>
          </div>

          <div className="grid grid-cols-4 gap-2">
            {BATCH_STEPS.map((step) => {
              const disabled =
                isOutMode && Number(lockedProduct.stock || 0) <= 0;
              const prefix = isOutMode ? '−' : '+';
              const text =
                step.qty === 12
                  ? isOutMode
                    ? 'Caja −12'
                    : 'Caja +12'
                  : `${prefix}${step.label}`;
              return (
                <button
                  key={step.qty}
                  type="button"
                  disabled={disabled}
                  onClick={() => applyStockAdjustment(lockedProduct, step.qty)}
                  className={`min-h-[52px] px-2 py-2.5 rounded-2xl font-mono text-sm font-bold transition active:scale-[0.96] disabled:opacity-35 ${modeButtonBg}`}
                >
                  {text}
                </button>
              );
            })}
          </div>
        </div>
      ) : (
        <div className="rounded-3xl bg-[#121215] border border-white/[0.08] p-4 flex items-center justify-between gap-3">
          <div className="min-w-0 space-y-0.5">
            <p className="text-sm font-semibold text-white">
              {recognizableCount === 0
                ? 'Registra tu primer producto'
                : 'Centra el producto o código de barras'}
            </p>
            <p className="text-xs text-[#8E8E93]">
              {recognizableCount === 0
                ? 'Agrega un código EAN o captura sus 4 lados con IA en segundos.'
                : 'Al fijarlo podrás sumar o descontar unidades con un solo toque.'}
            </p>
          </div>

          <button
            type="button"
            onClick={() => onOpenTrainWizard?.({})}
            className="min-h-[46px] shrink-0 inline-flex items-center gap-1.5 px-4 py-2.5 rounded-2xl bg-[#1A1A1E] border border-[#10B981]/30 text-xs font-semibold text-[#13C27B] active:scale-95 transition"
          >
            <Sparkles className="w-4 h-4" />
            <span>Nuevo</span>
          </button>
        </div>
      )}
    </div>
  );
});

export default EscanerTab;
