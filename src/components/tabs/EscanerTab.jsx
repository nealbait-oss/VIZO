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
  Check,
  Flashlight,
  FlashlightOff,
  SunDim,
} from 'lucide-react';
import { getProductReferenceEmbeddings } from '../../lib/visionCache';
import { useCameraStream } from '../../hooks/useCameraStream';
import { triggerScanConfirmFeedback } from '../../lib/soundEffects';

/**
 * Convierte un boundingBox normalizado [0..1] del video/imagen a coordenadas
 * en píxeles dentro del contenedor con `object-cover` para GPU `translate3d`.
 */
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

const OCR_COOLDOWN_MS = 2500;
const OCR_CACHE_TTL_MS = 4500;
const INFERENCE_INTERVAL_MS = 180;
const CONFIDENCE_UPDATE_DELTA = 0.05;
const VOTE_WINDOW_SIZE = 3;
const VOTE_CONFIRM_MIN = 2;

const EscanerTab = React.memo(function EscanerTab({
  products = [],
  onAdjustStockWithSample,
  onAdjustStockDelta,
  onReinforceProductScan,
  cameraPermission = 'prompt',
  onRetryCameraPermission,
}) {
  const visorRef = useRef(null);
  const videoRef = useRef(null);
  const detectedBoxRef = useRef(null);
  const visionModRef = useRef(null);
  const ocrModRef = useRef(null);
  const isInferringRef = useRef(false);
  const busyOcrRef = useRef(false);
  const ocrCacheRef = useRef({ tokens: [], expiresAt: 0 });
  const lastOcrRunRef = useRef(0);
  const matchedScanRef = useRef({ productId: null, embedding: null });
  const voteBufferRef = useRef([null, null, null]);
  const voteIdxRef = useRef(0);
  const lastUiSnapshotRef = useRef({
    id: null,
    confidence: 0,
    ocr: false,
    hasBox: false,
    lowLight: false,
  });
  const flashTimerRef = useRef(null);
  const undoTimerRef = useRef(null);
  const tapUnlockTimerRef = useRef(null);
  const reinforceTimersRef = useRef(new Map());
  const productsWithRefsRef = useRef([]);

  const [retryingCamera, setRetryingCamera] = useState(false);
  const [modelsReady, setModelsReady] = useState(false);
  const [uploadedPreviewUrl, setUploadedPreviewUrl] = useState('');
  const [mode, setMode] = useState('in'); // 'in' (+1 Entrada) | 'out' (-1 Salida)

  const [identifiedProductId, setIdentifiedProductId] = useState(null);
  const [detectedConfidence, setDetectedConfidence] = useState(0);
  const [ocrAssistedMatch, setOcrAssistedMatch] = useState(false);
  const [hasDetectedBox, setHasDetectedBox] = useState(false);
  const [isLowLight, setIsLowLight] = useState(false);
  const [flashActive, setFlashActive] = useState(false);
  const [processingTap, setProcessingTap] = useState(false);
  const [undoBanner, setUndoBanner] = useState(null);

  const {
    cameraActive,
    cameraError,
    cameraErrorMessage,
    torchSupported,
    torchOn,
    toggleTorch,
    startCamera,
  } = useCameraStream({
    videoRef,
    enabled: !uploadedPreviewUrl,
    idealWidth: 1280,
    idealHeight: 720,
    idealFrameRate: 60,
    maxFrameRate: 60,
  });

  const cameraDenied =
    cameraError === 'denied' || cameraPermission === 'denied';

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

  const productsWithRefs = useMemo(
    () =>
      products.filter((p) => getProductReferenceEmbeddings(p).length > 0),
    [products]
  );
  productsWithRefsRef.current = productsWithRefs;

  const identifiedProduct = useMemo(
    () => products.find((p) => p.id === identifiedProductId) || null,
    [products, identifiedProductId]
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

  const resetVoteBuffer = useCallback(() => {
    voteBufferRef.current[0] = null;
    voteBufferRef.current[1] = null;
    voteBufferRef.current[2] = null;
    voteIdxRef.current = 0;
  }, []);

  const syncScannerUiState = useCallback(
    ({ id, confidence = 0, ocr, hasBox, lowLight = false, force = false }) => {
      const prev = lastUiSnapshotRef.current;
      const nextConf = id ? Number(confidence || 0) : 0;
      const idChanged = prev.id !== id;
      const confChanged =
        Math.abs((prev.confidence || 0) - nextConf) > CONFIDENCE_UPDATE_DELTA;
      const flagsChanged =
        prev.ocr !== ocr ||
        prev.hasBox !== hasBox ||
        prev.lowLight !== lowLight;

      if (!force && !idChanged && !confChanged && !flagsChanged) {
        return;
      }

      lastUiSnapshotRef.current = {
        id,
        confidence: idChanged || confChanged || force ? nextConf : prev.confidence,
        ocr,
        hasBox,
        lowLight,
      };

      if (prev.hasBox !== hasBox) setHasDetectedBox(hasBox);
      if (idChanged) setIdentifiedProductId(id);
      if (idChanged || confChanged || force) setDetectedConfidence(nextConf);
      if (prev.ocr !== ocr) setOcrAssistedMatch(ocr);
      if (prev.lowLight !== lowLight) setIsLowLight(lowLight);
    },
    []
  );

  const handleRetryCamera = async (e) => {
    e?.stopPropagation?.();
    if (retryingCamera) return;
    setRetryingCamera(true);
    try {
      if (cameraDenied) {
        const nextStatus = await onRetryCameraPermission?.();
        if (nextStatus === 'granted' || !nextStatus) {
          await startCamera();
        }
      } else {
        await startCamera();
      }
    } finally {
      setRetryingCamera(false);
    }
  };

  // Precalentar modelos bajo demanda y liberar WebGL/WASM + Tesseract al salir
  useEffect(() => {
    let active = true;
    loadVisionModule()
      .then((mod) => mod.initProductVision())
      .then((res) => {
        if (active) setModelsReady(Boolean(res?.ready));
      })
      .catch(() => {
        if (active) setModelsReady(false);
      });

    return () => {
      active = false;
      visionModRef.current?.disposeProductVision?.();
    };
  }, [loadVisionModule]);

  useEffect(() => {
    return () => {
      if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
      if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
      if (tapUnlockTimerRef.current) clearTimeout(tapUnlockTimerRef.current);
      for (const entry of reinforceTimersRef.current.values()) {
        if (entry?.timerId) clearTimeout(entry.timerId);
      }
      reinforceTimersRef.current.clear();
    };
  }, []);

  // Bucle fluido: usa productsWithRefsRef para que +1/-1 o aprendizaje continuo no reinicien la cámara
  useEffect(() => {
    if (uploadedPreviewUrl) return undefined;

    let cancelled = false;

    const triggerBackgroundOcr = (videoEl) => {
      if (!videoEl || busyOcrRef.current || cancelled) return;
      busyOcrRef.current = true;
      lastOcrRunRef.current = Date.now();
      loadOcrModule()
        .then((ocrMod) =>
          ocrMod.extractOcrKeywordsFromSource(videoEl, { timeoutMs: 2200 })
        )
        .then((tokens) => {
          if (!cancelled && Array.isArray(tokens)) {
            ocrCacheRef.current = {
              tokens,
              expiresAt: Date.now() + OCR_CACHE_TTL_MS,
            };
          }
        })
        .catch(() => {
          // Mantener caché actual
        })
        .finally(() => {
          busyOcrRef.current = false;
        });
    };

    const timer = setInterval(async () => {
      if (
        cancelled ||
        document.hidden ||
        isInferringRef.current ||
        !cameraActive ||
        !videoRef.current ||
        videoRef.current.readyState < 2 ||
        !visorRef.current
      ) {
        return;
      }

      isInferringRef.current = true;
      try {
        const visionMod = await loadVisionModule();
        if (cancelled || !videoRef.current) return;

        const now = Date.now();
        const cachedOcrTokens =
          now < ocrCacheRef.current.expiresAt ? ocrCacheRef.current.tokens : [];
        const currentCatalog = productsWithRefsRef.current;

        const res = await visionMod.analyzeFrameForProduct(
          videoRef.current,
          currentCatalog,
          { ocrTokens: cachedOcrTokens }
        );

        if (cancelled) return;

        // Lanzar OCR en segundo plano solo ante candidato ambiguo (0.60..0.76) y máx cada 2500ms
        if (
          currentCatalog.length > 0 &&
          res.needsOcrAssist &&
          now - lastOcrRunRef.current >= OCR_COOLDOWN_MS
        ) {
          triggerBackgroundOcr(videoRef.current);
        }

        const rect = visorRef.current?.getBoundingClientRect();
        const boxPixels = res.boundingBox
          ? mapCoverBoxToPixels(
              res.boundingBox,
              videoRef.current.videoWidth,
              videoRef.current.videoHeight,
              rect?.width || 0,
              rect?.height || 0
            )
          : null;

        applyDetectedBoxDom(boxPixels);

        // Buffer circular temporal de 3 frames: confirma con >= 2/3 votos y limpia de inmediato si no supera umbral
        const buf = voteBufferRef.current;
        const slotIdx = voteIdxRef.current % VOTE_WINDOW_SIZE;
        voteIdxRef.current = (voteIdxRef.current + 1) % 1000000;

        if (!res.bestMatch?.id) {
          buf[slotIdx] = null;
          matchedScanRef.current = { productId: null, embedding: null };
          syncScannerUiState({
            id: null,
            confidence: 0,
            ocr: false,
            hasBox: Boolean(boxPixels),
            lowLight: Boolean(res.isLowLight),
          });
          return;
        }

        const candidateId = res.bestMatch.id;
        const candidateScore = Number(res.confidence ?? res.hybridScore ?? 0);
        buf[slotIdx] = {
          id: candidateId,
          score: candidateScore,
          ocr: Boolean(res.ocrMatched),
        };

        let votes = 0;
        let scoreSum = 0;
        let ocrVote = false;
        for (let i = 0; i < VOTE_WINDOW_SIZE; i++) {
          const entry = buf[i];
          if (entry && entry.id === candidateId) {
            votes++;
            scoreSum += entry.score;
            if (entry.ocr) ocrVote = true;
          }
        }

        if (votes >= VOTE_CONFIRM_MIN) {
          const avgConfidence = scoreSum / votes;
          matchedScanRef.current = {
            productId: candidateId,
            embedding: Array.isArray(res.liveEmbedding)
              ? res.liveEmbedding
              : null,
          };
          syncScannerUiState({
            id: candidateId,
            confidence: avgConfidence,
            ocr: ocrVote,
            hasBox: Boolean(boxPixels),
            lowLight: Boolean(res.isLowLight),
          });
        } else {
          // Aún sin consenso 2/3: si cambió de producto, limpiar confirmación previa para evitar parpadeo cruzado
          const currentShownId = lastUiSnapshotRef.current.id;
          let currentShownVotes = 0;
          if (currentShownId) {
            for (let i = 0; i < VOTE_WINDOW_SIZE; i++) {
              if (buf[i]?.id === currentShownId) currentShownVotes++;
            }
          }
          if (currentShownId && currentShownVotes < VOTE_CONFIRM_MIN) {
            matchedScanRef.current = { productId: null, embedding: null };
            syncScannerUiState({
              id: null,
              confidence: 0,
              ocr: false,
              hasBox: Boolean(boxPixels),
              lowLight: Boolean(res.isLowLight),
            });
          } else {
            syncScannerUiState({
              id: currentShownId,
              confidence: lastUiSnapshotRef.current.confidence,
              ocr: lastUiSnapshotRef.current.ocr,
              hasBox: Boolean(boxPixels),
              lowLight: Boolean(res.isLowLight),
            });
          }
        }
      } catch (err) {
        if (import.meta.env.DEV) {
          console.warn('[VIZO][Escaner] Error procesando frame:', err);
        }
      } finally {
        isInferringRef.current = false;
      }
    }, INFERENCE_INTERVAL_MS);

    return () => {
      cancelled = true;
      clearInterval(timer);
      resetVoteBuffer();
    };
  }, [
    cameraActive,
    uploadedPreviewUrl,
    loadVisionModule,
    loadOcrModule,
    applyDetectedBoxDom,
    syncScannerUiState,
    resetVoteBuffer,
  ]);

  // Analizar imagen subida manualmente con visión + OCR híbrido
  const handleUploadFrame = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result || '');
      setUploadedPreviewUrl(dataUrl);
      const img = new Image();
      img.onload = async () => {
        const currentCatalog = productsWithRefsRef.current;
        const [visionMod, ocrMod] = await Promise.all([
          loadVisionModule(),
          loadOcrModule(),
        ]);

        const [visualFirst, tokens] = await Promise.all([
          visionMod.analyzeFrameForProduct(img, currentCatalog),
          ocrMod.extractOcrKeywordsFromSource(img, { timeoutMs: 3500 }),
        ]);

        const finalRes =
          tokens.length > 0
            ? await visionMod.analyzeFrameForProduct(img, currentCatalog, {
                ocrTokens: tokens,
              })
            : visualFirst;

        const rect = visorRef.current?.getBoundingClientRect();
        const boxPixels = finalRes.boundingBox
          ? mapCoverBoxToPixels(
              finalRes.boundingBox,
              img.naturalWidth || img.width,
              img.naturalHeight || img.height,
              rect?.width || 0,
              rect?.height || 0
            )
          : null;
        applyDetectedBoxDom(boxPixels);
        if (finalRes.bestMatch?.id && Array.isArray(finalRes.liveEmbedding)) {
          matchedScanRef.current = {
            productId: finalRes.bestMatch.id,
            embedding: finalRes.liveEmbedding,
          };
        } else {
          matchedScanRef.current = { productId: null, embedding: null };
        }
        syncScannerUiState({
          id: finalRes.bestMatch?.id || null,
          confidence: Number(finalRes.confidence ?? finalRes.hybridScore ?? 0),
          ocr: Boolean(finalRes.ocrMatched),
          hasBox: Boolean(boxPixels),
          lowLight: Boolean(finalRes.isLowLight),
          force: true,
        });
      };
      img.src = dataUrl;
    };
    reader.readAsDataURL(file);
    e.target.value = '';
  };

  const triggerVisorFlash = () => {
    if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
    setFlashActive(true);
    flashTimerRef.current = setTimeout(() => {
      setFlashActive(false);
    }, 450);
  };

  const showUndoToast = (payload) => {
    if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
    setUndoBanner(payload);
    undoTimerRef.current = setTimeout(() => {
      setUndoBanner(null);
    }, 3000);
  };

  const applyAtomicDelta = (product, delta) => {
    if (onAdjustStockDelta) {
      return Promise.resolve(onAdjustStockDelta(product.id, delta)).catch(
        () => {}
      );
    }
    const nextStock = Math.max(0, Number(product.stock || 0) + delta);
    return Promise.resolve(
      onAdjustStockWithSample?.(product.id, { stock: nextStock })
    ).catch(() => {});
  };

  // Confirmación optimista instantánea (+1/-1 prioritario; aprendizaje continuo diferido 2000ms por producto)
  const handleVisorTap = () => {
    if (!identifiedProduct || processingTap) return;

    const currentStock = Number(identifiedProduct.stock || 0);
    const delta = mode === 'in' ? 1 : -1;
    if (delta < 0 && currentStock <= 0) {
      try {
        navigator.vibrate?.(25);
      } catch {
        // Ignorar
      }
      showUndoToast({
        emptyWarning: true,
        productName: identifiedProduct.name,
      });
      return;
    }

    setProcessingTap(true);
    if (tapUnlockTimerRef.current) clearTimeout(tapUnlockTimerRef.current);
    tapUnlockTimerRef.current = setTimeout(() => {
      setProcessingTap(false);
    }, 160);

    triggerVisorFlash();
    try {
      navigator.vibrate?.(40);
    } catch {
      // Ignorar en escritorio
    }
    triggerScanConfirmFeedback();

    // Capturar snap antes de emitir feedback mientras enviamos primero el ajuste de stock prioritario
    const productSnap = identifiedProduct;
    const scanSnap =
      matchedScanRef.current?.productId === identifiedProduct.id
        ? matchedScanRef.current.embedding
        : null;

    applyAtomicDelta(productSnap, delta);

    showUndoToast({
      productId: productSnap.id,
      productName: productSnap.name,
      delta,
    });

    // Posponer el aprendizaje continuo 2000ms (agrupable/cancelable por productId) para no competir con la RPC de stock
    if (scanSnap && onReinforceProductScan) {
      const pid = productSnap.id;
      const existingTimer = reinforceTimersRef.current.get(pid);
      if (existingTimer) {
        clearTimeout(existingTimer.timerId);
      }
      const timerId = setTimeout(() => {
        reinforceTimersRef.current.delete(pid);
        onReinforceProductScan(productSnap, scanSnap);
      }, 2000);
      reinforceTimersRef.current.set(pid, { timerId });
    }
  };

  const handleUndo = (e) => {
    e?.stopPropagation?.();
    if (!undoBanner || undoBanner.emptyWarning || processingTap) return;

    const target = undoBanner;
    if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
    setUndoBanner(null);

    try {
      navigator.vibrate?.(25);
    } catch {
      // Ignorar
    }

    if (onAdjustStockDelta) {
      Promise.resolve(
        onAdjustStockDelta(target.productId, -target.delta)
      ).catch(() => {});
    } else {
      const current = products.find((p) => p.id === target.productId);
      const fallbackStock = Math.max(
        0,
        Number(current?.stock || 0) - target.delta
      );
      Promise.resolve(
        onAdjustStockWithSample?.(target.productId, {
          stock: fallbackStock,
        })
      ).catch(() => {});
    }
  };

  return (
    <div className="space-y-3.5 pb-6">
      {/* Selector superior limpio: Modo Entrada (+1) / Salida (-1) */}
      <div className="flex items-center justify-between gap-3">
        <div className="inline-flex p-1 rounded-2xl bg-[#121215] border border-white/[0.08] w-full">
          <button
            type="button"
            onClick={() => setMode('in')}
            className={`flex-1 min-h-[44px] inline-flex items-center justify-center gap-2 rounded-xl text-xs font-semibold transition ${
              mode === 'in'
                ? 'bg-[#10B981] text-black shadow-[0_0_16px_rgba(16,185,129,0.28)]'
                : 'text-[#8E8E93] hover:text-white'
            }`}
          >
            <ArrowDownLeft className="w-4 h-4" />
            <span>Entrada (+1)</span>
          </button>

          <button
            type="button"
            onClick={() => setMode('out')}
            className={`flex-1 min-h-[44px] inline-flex items-center justify-center gap-2 rounded-xl text-xs font-semibold transition ${
              mode === 'out'
                ? 'bg-[#1A1A1E] border border-white/[0.14] text-white'
                : 'text-[#8E8E93] hover:text-white'
            }`}
          >
            <ArrowUpRight className="w-4 h-4" />
            <span>Salida (-1)</span>
          </button>
        </div>
      </div>

      {/* Visor de cámara de detección exclusiva */}
      <div
        ref={visorRef}
        onClick={handleVisorTap}
        role={identifiedProduct ? 'button' : undefined}
        tabIndex={identifiedProduct ? 0 : undefined}
        onKeyDown={(e) => {
          if ((e.key === 'Enter' || e.key === ' ') && identifiedProduct) {
            e.preventDefault();
            handleVisorTap();
          }
        }}
        className={`relative rounded-3xl overflow-hidden bg-[#000000] h-[480px] max-h-[68dvh] w-full flex items-center justify-center select-none transition-all duration-200 ${
          flashActive
            ? 'border-2 border-[#10B981] ring-4 ring-[#10B981]/50 shadow-[0_0_36px_rgba(16,185,129,0.55)]'
            : identifiedProduct
            ? 'border border-[#10B981]/60 cursor-pointer shadow-[0_0_24px_rgba(16,185,129,0.16)]'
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
            cameraActive && !uploadedPreviewUrl ? 'block' : 'hidden'
          }`}
        />

        {uploadedPreviewUrl && (
          <img
            src={uploadedPreviewUrl}
            alt="Vista"
            decoding="async"
            className="w-full h-full object-cover"
          />
        )}

        {!cameraActive && !uploadedPreviewUrl && (
          <div className="flex flex-col items-center justify-center p-6 text-center space-y-3 z-10">
            <div className="w-12 h-12 rounded-2xl bg-[#121215] border border-white/[0.08] flex items-center justify-center text-[#10B981]">
              <Camera className="w-6 h-6" />
            </div>
            <p className="text-xs text-[#8E8E93] max-w-[240px]">
              {cameraDenied
                ? 'Permiso de cámara desactivado. Actívalo para escanear productos en vivo.'
                : cameraErrorMessage ||
                  'Permite el acceso a la cámara o selecciona una foto para detectar el producto'}
            </p>
            {(cameraDenied || cameraError) && (
              <button
                type="button"
                disabled={retryingCamera}
                onClick={handleRetryCamera}
                className="min-h-[44px] px-4 py-2 rounded-xl bg-[#10B981] hover:bg-[#13C27B] active:scale-95 text-black text-xs font-semibold transition disabled:opacity-50"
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

        {/* Marco dinámico verde esmeralda controlado directo vía Ref GPU */}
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
          <div className="absolute top-0 left-0 w-7 h-7 border-t-[3.5px] border-l-[3.5px] border-[#10B981] rounded-tl-xl" />
          <div className="absolute top-0 right-0 w-7 h-7 border-t-[3.5px] border-r-[3.5px] border-[#10B981] rounded-tr-xl" />
          <div className="absolute bottom-0 left-0 w-7 h-7 border-b-[3.5px] border-l-[3.5px] border-[#10B981] rounded-bl-xl" />
          <div className="absolute bottom-0 right-0 w-7 h-7 border-b-[3.5px] border-r-[3.5px] border-[#10B981] rounded-br-xl" />
        </div>

        {!hasDetectedBox && (
          <div className="pointer-events-none absolute inset-12 opacity-65">
            <div className="absolute top-0 left-0 w-9 h-9 border-t-[3px] border-l-[3px] border-[#10B981] rounded-tl-2xl" />
            <div className="absolute top-0 right-0 w-9 h-9 border-t-[3px] border-r-[3px] border-[#10B981] rounded-tr-2xl" />
            <div className="absolute bottom-0 left-0 w-9 h-9 border-b-[3px] border-l-[3px] border-[#10B981] rounded-bl-2xl" />
            <div className="absolute bottom-0 right-0 w-9 h-9 border-b-[3px] border-r-[3px] border-[#10B981] rounded-br-2xl" />
          </div>
        )}

        {/* Etiqueta discreta de poca luz (Y_avg < 75) */}
        {isLowLight && cameraActive && !uploadedPreviewUrl && (
          <div className="pointer-events-none absolute top-3.5 left-3.5 z-20 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-amber-950/90 border border-amber-400/35 text-[11px] font-medium text-amber-200">
            <SunDim className="w-3.5 h-3.5 text-amber-300 shrink-0" />
            <span>Poca luz</span>
          </div>
        )}

        {/* Botón rápido de linterna (solo visible si el hardware lo soporta) */}
        {torchSupported && cameraActive && !uploadedPreviewUrl && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              toggleTorch();
            }}
            aria-label={torchOn ? 'Apagar linterna' : 'Encender linterna'}
            title={torchOn ? 'Apagar linterna' : 'Encender linterna'}
            className={`absolute top-3.5 right-3.5 z-20 w-11 h-11 rounded-full border flex items-center justify-center active:scale-95 transition ${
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

        {uploadedPreviewUrl && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              ocrCacheRef.current = { tokens: [], expiresAt: 0 };
              matchedScanRef.current = { productId: null, embedding: null };
              resetVoteBuffer();
              setUploadedPreviewUrl('');
              applyDetectedBoxDom(null);
              syncScannerUiState({
                id: null,
                confidence: 0,
                ocr: false,
                hasBox: false,
                lowLight: false,
                force: true,
              });
            }}
            className="absolute top-3.5 right-3.5 z-20 min-h-[44px] px-4 py-2 rounded-full bg-zinc-900/95 border border-white/20 text-xs font-medium text-white hover:bg-black transition"
          >
            Volver a cámara
          </button>
        )}

        {/* Tarjeta flotante de alto contraste sobre la cámara */}
        {identifiedProduct ? (
          <div className="pointer-events-none absolute bottom-3.5 left-3.5 right-16 rounded-2xl bg-zinc-950/95 border border-[#10B981]/50 p-3 flex items-center gap-3 shadow-2xl animate-sheet-up">
            {identifiedProduct.image_url ? (
              <img
                src={identifiedProduct.image_url}
                alt={identifiedProduct.name}
                loading="lazy"
                decoding="async"
                className="w-12 h-12 rounded-xl object-cover bg-[#1A1A1E] border border-white/10 shrink-0"
              />
            ) : (
              <div className="w-12 h-12 rounded-xl bg-[#1A1A1E] border border-white/10 flex items-center justify-center text-xs font-bold text-[#10B981] shrink-0">
                {identifiedProduct.name?.slice(0, 2).toUpperCase()}
              </div>
            )}

            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5 min-w-0">
                <p className="text-sm font-semibold text-white truncate">
                  ¿Es {identifiedProduct.name}?
                </p>
                {detectedConfidence > 0 && (
                  <span className="shrink-0 px-1.5 py-0.5 rounded bg-white/[0.08] border border-white/10 font-mono text-[9px] font-semibold text-zinc-200">
                    {Math.round(detectedConfidence * 100)}%
                  </span>
                )}
                {ocrAssistedMatch && (
                  <span className="shrink-0 px-1.5 py-0.5 rounded bg-[#10B981]/20 border border-[#10B981]/40 font-mono text-[9px] font-bold text-[#13C27B]">
                    OCR
                  </span>
                )}
              </div>
              <p className="text-xs text-[#13C27B] font-medium mt-0.5">
                Toca la pantalla para registrar • Stock:{' '}
                <span className="font-mono font-bold">
                  {identifiedProduct.stock}
                </span>
              </p>
            </div>
          </div>
        ) : (
          <div className="pointer-events-none absolute bottom-4 left-4 right-16 flex justify-start">
            <div className="px-3.5 py-2 rounded-full bg-zinc-950/90 border border-white/15 text-xs text-zinc-200">
              {!modelsReady
                ? 'Preparando visor...'
                : productsWithRefs.length === 0
                ? 'Sin productos aprendidos en Aprender'
                : hasDetectedBox
                ? 'Objeto enfocado • Acércalo un poco más'
                : 'Enfoca un producto frente a la cámara'}
            </div>
          </div>
        )}

        {/* Botón subir/elegir foto (>= 44x44 px) */}
        <label
          title="Tomar o elegir foto"
          onClick={(e) => e.stopPropagation()}
          className="cursor-pointer absolute bottom-4 right-3.5 w-11 h-11 rounded-full bg-zinc-900/95 border border-white/20 flex items-center justify-center text-white/90 hover:text-white active:scale-95 transition"
        >
          <ImagePlus className="w-4 h-4" />
          <input
            type="file"
            accept="image/*"
            capture="environment"
            onChange={handleUploadFrame}
            className="hidden"
          />
        </label>
      </div>

      {/* Aviso inferior de registro con botón Deshacer por 3 segundos */}
      {undoBanner && (
        <div className="rounded-2xl bg-[#121215] border border-[#10B981]/45 px-4 py-3 flex items-center justify-between gap-3 shadow-xl animate-sheet-up">
          <div className="flex items-center gap-2.5 min-w-0">
            <span className="w-7 h-7 rounded-full bg-[#10B981]/20 text-[#13C27B] flex items-center justify-center shrink-0">
              <Check className="w-4 h-4" />
            </span>
            <p className="text-xs font-semibold text-white truncate">
              {undoBanner.emptyWarning
                ? `${undoBanner.productName} sin stock disponible`
                : `${undoBanner.delta > 0 ? '+1' : '-1'} ${
                    undoBanner.productName
                  } registrado`}
            </p>
          </div>

          {!undoBanner.emptyWarning && (
            <button
              type="button"
              onClick={handleUndo}
              className="shrink-0 min-h-[44px] inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-[#1A1A1E] border border-white/[0.1] hover:border-white/[0.2] text-xs font-semibold text-[#13C27B] active:scale-95 transition"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>Deshacer</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
});

export default EscanerTab;
