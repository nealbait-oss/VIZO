import React, { useState, useRef, useEffect } from 'react';
import {
  Camera,
  Check,
  ImagePlus,
  Sparkles,
  X,
  Flashlight,
  FlashlightOff,
} from 'lucide-react';
import {
  MAX_REFERENCE_ANGLES,
  PHOTO_ANGLES,
  normalizeOcrTokens,
  collectEmbeddingsFromSamples,
} from '../lib/visionCache';
import { useCameraStream } from '../hooks/useCameraStream';
import {
  triggerAngleStepSound,
  triggerScanConfirmFeedback,
} from '../lib/soundEffects';

const TRAIN_STEPS = PHOTO_ANGLES;

export default function QuickTrainModal({
  isOpen,
  product,
  onClose,
  onSaveSamples,
}) {
  const videoRef = useRef(null);
  const closeTimeoutRef = useRef(null);
  const ocrKeywordsRef = useRef([]);
  const ocrPromiseRef = useRef(null);
  const visionModRef = useRef(null);
  const ocrModRef = useRef(null);

  const loadVisionModule = async () => {
    if (!visionModRef.current) {
      visionModRef.current = await import('../lib/productVision');
    }
    return visionModRef.current;
  };

  const loadOcrModule = async () => {
    if (!ocrModRef.current) {
      ocrModRef.current = await import('../lib/productOcr');
    }
    return ocrModRef.current;
  };

  const [stepIndex, setStepIndex] = useState(0);
  const [capturedRefs, setCapturedRefs] = useState([]);
  const [capturing, setCapturing] = useState(false);
  const [completed, setCompleted] = useState(false);

  const cameraEnabled = Boolean(isOpen && product && !completed);
  const {
    cameraActive: cameraReady,
    cameraErrorMessage,
    torchSupported,
    torchOn,
    toggleTorch,
    stopCamera,
  } = useCameraStream({
    videoRef,
    enabled: cameraEnabled,
    idealWidth: 1280,
    idealHeight: 720,
    idealFrameRate: 60,
    maxFrameRate: 60,
  });

  useEffect(() => {
    let active = true;
    if (isOpen && product) {
      loadVisionModule()
        .then((m) => (active ? m.initProductVision() : null))
        .catch(() => {});
      ocrKeywordsRef.current = Array.isArray(product.ocr_keywords)
        ? product.ocr_keywords
        : [];
      ocrPromiseRef.current = null;
      setStepIndex(0);
      setCapturedRefs([]);
      setCapturing(false);
      setCompleted(false);
    } else {
      stopCamera();
    }
    return () => {
      active = false;
      stopCamera();
      if (closeTimeoutRef.current) {
        clearTimeout(closeTimeoutRef.current);
      }
      if (isOpen) {
        visionModRef.current?.disposeProductVision?.();
      }
    };
  }, [isOpen, product, stopCamera]);

  if (!isOpen || !product) return null;

  const currentStep = TRAIN_STEPS[stepIndex] || TRAIN_STEPS[0];

  const finalizeFourSteps = async (refs) => {
    setCompleted(true);
    triggerScanConfirmFeedback();

    let ocrTokens = [...(ocrKeywordsRef.current || [])];
    if (ocrPromiseRef.current) {
      const settled = await Promise.race([
        ocrPromiseRef.current,
        new Promise((resolve) => setTimeout(() => resolve(ocrTokens), 1800)),
      ]);
      if (Array.isArray(settled) && settled.length > 0) {
        ocrTokens = settled;
      }
    }
    const cleanOcr = normalizeOcrTokens([
      ...(product.ocr_keywords || []),
      ...ocrTokens,
    ]);

    const trimmed = refs.slice(0, MAX_REFERENCE_ANGLES).map((r, idx) =>
      idx === 0 && cleanOcr.length > 0 ? { ...r, ocr_keywords: cleanOcr } : r
    );
    const existingAdaptive = Array.isArray(product.visual_samples)
      ? product.visual_samples.filter((s) => s && s.adaptive)
      : [];
    const combinedSamples = [...trimmed, ...existingAdaptive];
    const embeddingVectors = collectEmbeddingsFromSamples(combinedSamples);
    const firstImage = product.image_url || trimmed[0]?.thumb || '';

    try {
      await onSaveSamples?.(product.id, {
        visual_samples: combinedSamples,
        embedding: embeddingVectors,
        ocr_keywords: cleanOcr,
        image_url: firstImage,
      });
    } catch {
      // El padre maneja errores con toast
    }

    closeTimeoutRef.current = setTimeout(() => {
      onClose?.();
    }, 900);
  };

  const processStepCaptureFromSource = async (sourceEl) => {
    if (!sourceEl || capturing || completed) return;
    setCapturing(true);
    try {
      if (stepIndex === 0) {
        ocrPromiseRef.current = loadOcrModule()
          .then((ocrMod) =>
            ocrMod.extractOcrKeywordsFromSource(sourceEl, {
              timeoutMs: 4000,
            })
          )
          .then((tokens) => {
            if (Array.isArray(tokens) && tokens.length > 0) {
              ocrKeywordsRef.current = tokens;
            }
            return tokens;
          })
          .catch(() => []);
      }

      const visionMod = await loadVisionModule();
      const refSample = await visionMod.extractProductReferenceFromSource(
        sourceEl,
        {
          angle: currentStep.title,
        }
      );

      if (!refSample) return;

      triggerAngleStepSound(stepIndex);

      const nextRefs = [...capturedRefs, refSample];
      setCapturedRefs(nextRefs);

      if (nextRefs.length >= TRAIN_STEPS.length) {
        await finalizeFourSteps(nextRefs);
      } else {
        setStepIndex(nextRefs.length);
      }
    } finally {
      setCapturing(false);
    }
  };

  const handleCaptureClick = async () => {
    if (!cameraReady || !videoRef.current || videoRef.current.readyState < 2) {
      return;
    }
    await processStepCaptureFromSource(videoRef.current);
  };

  const handleFallbackFile = (e) => {
    const file = e.target.files?.[0];
    if (!file || capturing || completed) return;
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = async () => {
        await processStepCaptureFromSource(img);
      };
      img.src = String(reader.result || '');
    };
    reader.readAsDataURL(file);
    e.target.value = '';
  };

  const progressCount = completed ? TRAIN_STEPS.length : stepIndex;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/95 p-4">
      <div className="w-full max-w-sm max-h-[90dvh] overflow-y-auto no-scrollbar rounded-3xl bg-[#121215] border border-white/[0.08] p-5 shadow-2xl space-y-4 animate-sheet-up">
        {/* Encabezado limpio */}
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <p className="text-[11px] font-medium text-[#10B981] flex items-center gap-1">
              <Sparkles className="w-3 h-3" />
              <span>Huella visual en {TRAIN_STEPS.length} ángulos</span>
            </p>
            <h3 className="text-base font-semibold text-white truncate">
              {product.name}
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Cerrar"
            className="w-11 h-11 rounded-full bg-[#1A1A1E] border border-white/[0.06] flex items-center justify-center text-[#8E8E93] hover:text-white transition"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Barra segmentada de 4 pasos */}
        <div className="grid grid-cols-4 gap-1.5">
          {TRAIN_STEPS.map((step, idx) => {
            const isDone = completed || idx < stepIndex;
            const isCurrent = !completed && idx === stepIndex;
            return (
              <div key={step.index} className="space-y-1">
                <div
                  className={`h-1.5 rounded-full transition-all duration-300 ${
                    isDone
                      ? 'bg-[#10B981]'
                      : isCurrent
                      ? 'bg-[#13C27B]/60 animate-pulse'
                      : 'bg-[#1A1A1E]'
                  }`}
                />
                <p
                  className={`text-[10px] text-center truncate ${
                    isDone
                      ? 'text-[#10B981] font-semibold'
                      : isCurrent
                      ? 'text-white font-semibold'
                      : 'text-[#8E8E93]'
                  }`}
                >
                  {idx + 1}. {step.title}
                </p>
              </div>
            );
          })}
        </div>

        {/* Visor de cámara con anillo segmentado en 4 arcos */}
        <div className="relative rounded-3xl overflow-hidden bg-[#050505] border border-white/[0.08] h-[270px] w-full flex items-center justify-center">
          <video
            ref={videoRef}
            playsInline
            muted
            autoPlay
            style={{ transform: 'translateZ(0)', willChange: 'transform' }}
            className={`w-full h-full object-cover ${
              cameraReady ? 'block' : 'hidden'
            }`}
          />

          {!completed && cameraReady && torchSupported && (
            <button
              type="button"
              onClick={toggleTorch}
              aria-label={torchOn ? 'Apagar linterna' : 'Encender linterna'}
              title={torchOn ? 'Apagar linterna' : 'Encender linterna'}
              className={`absolute top-3 right-3 z-20 w-11 h-11 rounded-full border flex items-center justify-center active:scale-95 transition ${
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

          {!cameraReady && !completed && (
            <div className="flex flex-col items-center justify-center p-6 text-center space-y-2">
              <Camera className="w-8 h-8 text-[#8E8E93]" />
              <p className="text-xs text-[#8E8E93]">
                {cameraErrorMessage || 'Activa tu cámara o sube una foto para este ángulo'}
              </p>
            </div>
          )}

          {/* Anillo SVG en 4 arcos + esquinas esmeralda */}
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            <svg
              className="w-52 h-52 -rotate-90"
              viewBox="0 0 120 120"
              fill="none"
            >
              {[0, 1, 2, 3].map((segIdx) => {
                const activeSeg = segIdx < progressCount;
                const currentSeg = !completed && segIdx === stepIndex;
                // Circunferencia r=52 -> ~326.7. Cada cuarto ~81.68
                const dashLength = 70;
                const gapLength = 326.7 - dashLength;
                const offset = -segIdx * 81.68;
                return (
                  <circle
                    key={segIdx}
                    cx="60"
                    cy="60"
                    r="52"
                    stroke={
                      activeSeg
                        ? '#10B981'
                        : currentSeg
                        ? 'rgba(16,185,129,0.45)'
                        : 'rgba(255,255,255,0.12)'
                    }
                    strokeWidth={activeSeg || currentSeg ? '4' : '2.5'}
                    strokeLinecap="round"
                    strokeDasharray={`${dashLength} ${gapLength}`}
                    strokeDashoffset={offset}
                    className="transition-all duration-300"
                  />
                );
              })}
            </svg>

            <div className="absolute w-36 h-36">
              <div className="absolute top-0 left-0 w-7 h-7 border-t-[3px] border-l-[3px] border-[#10B981] rounded-tl-xl" />
              <div className="absolute top-0 right-0 w-7 h-7 border-t-[3px] border-r-[3px] border-[#10B981] rounded-tr-xl" />
              <div className="absolute bottom-0 left-0 w-7 h-7 border-b-[3px] border-l-[3px] border-[#10B981] rounded-bl-xl" />
              <div className="absolute bottom-0 right-0 w-7 h-7 border-b-[3px] border-r-[3px] border-[#10B981] rounded-br-xl" />
            </div>
          </div>

          {!completed && (
            <label
              title="Elegir foto para este ángulo"
              className="cursor-pointer absolute bottom-3 right-3 w-11 h-11 rounded-full bg-zinc-900/95 border border-white/20 flex items-center justify-center text-white/90 hover:text-white transition"
            >
              <ImagePlus className="w-4 h-4" />
              <input
                type="file"
                accept="image/*"
                capture="environment"
                onChange={handleFallbackFile}
                className="hidden"
              />
            </label>
          )}

          {completed && (
            <div className="absolute inset-0 bg-black/90 flex flex-col items-center justify-center p-6 text-center space-y-3 animate-sheet-up">
              <div className="w-14 h-14 rounded-full bg-[#10B981] text-black flex items-center justify-center shadow-[0_0_30px_rgba(16,185,129,0.5)]">
                <Check className="w-7 h-7 stroke-[2.5]" />
              </div>
              <p className="text-sm font-semibold text-[#13C27B]">
                Huella visual guardada
              </p>
            </div>
          )}
        </div>

        {/* Miniaturas de los 4 ángulos capturados */}
        <div className="grid grid-cols-4 gap-2">
          {TRAIN_STEPS.map((step, idx) => {
            const shot = capturedRefs[idx];
            return (
              <div
                key={step.index}
                className={`h-16 rounded-2xl overflow-hidden flex items-center justify-center relative border ${
                  shot
                    ? 'bg-[#1A1A1E] border-[#10B981]/40'
                    : 'bg-[#1A1A1E]/50 border-white/[0.06]'
                }`}
              >
                {shot ? (
                  <>
                    <img
                      src={shot.thumb || shot.image_data}
                      alt={step.title}
                      loading="lazy"
                      decoding="async"
                      className="w-full h-full object-cover"
                    />
                    <span className="absolute bottom-1 right-1 w-4 h-4 rounded-full bg-[#10B981] text-black flex items-center justify-center">
                      <Check className="w-2.5 h-2.5 stroke-[3]" />
                    </span>
                  </>
                ) : (
                  <span className="text-[10px] text-[#8E8E93]">
                    {step.title}
                  </span>
                )}
              </div>
            );
          })}
        </div>

        {!completed ? (
          <div className="space-y-3 pt-1">
            <div className="text-center">
              <p className="text-xs font-semibold text-[#10B981]">
                Ángulo {stepIndex + 1} de {TRAIN_STEPS.length} •{' '}
                {currentStep.title}
              </p>
              <p className="text-sm font-medium text-white mt-0.5">
                {currentStep.instruction}
              </p>
            </div>

            {cameraReady ? (
              <button
                type="button"
                disabled={capturing}
                onClick={handleCaptureClick}
                className="w-full min-h-[48px] py-3.5 rounded-2xl bg-[#10B981] hover:bg-[#13C27B] active:scale-[0.98] text-black font-semibold text-sm transition disabled:opacity-50"
              >
                {capturing
                  ? 'Aislando objeto...'
                  : `Capturar ángulo (${stepIndex + 1}/${TRAIN_STEPS.length})`}
              </button>
            ) : (
              <label className="w-full min-h-[48px] py-3.5 rounded-2xl bg-[#10B981] hover:bg-[#13C27B] active:scale-[0.98] text-black font-semibold text-sm transition flex items-center justify-center cursor-pointer">
                <span>
                  {capturing
                    ? 'Aislando objeto...'
                    : `Subir ángulo (${stepIndex + 1}/${TRAIN_STEPS.length})`}
                </span>
                <input
                  type="file"
                  accept="image/*"
                  capture="environment"
                  onChange={handleFallbackFile}
                  className="hidden"
                />
              </label>
            )}
          </div>
        ) : (
          <div className="py-2 text-center">
            <p className="text-xs text-[#8E8E93]">Guardando en tu almacén...</p>
          </div>
        )}
      </div>
    </div>
  );
}
