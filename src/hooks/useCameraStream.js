import { useState, useRef, useCallback, useEffect } from 'react';
import { Capacitor } from '@capacitor/core';
import { App as CapacitorApp } from '@capacitor/app';

const CAMERA_ERROR_MESSAGES = {
  denied:
    'Permiso de cámara desactivado. Actívalo para continuar con la cámara.',
  not_found:
    'No se detectó una cámara disponible en este dispositivo. Puedes subir una foto.',
  in_use:
    'La cámara está siendo usada por otra aplicación o pestaña. Cierra esa app y reintenta.',
  unsupported:
    'Tu navegador o dispositivo no permite acceso directo a la cámara.',
  error:
    'No se pudo iniciar el sensor de cámara. Toca Reintentar o selecciona una foto.',
};

function classifyCameraError(err) {
  const name = String(err?.name || '');
  if (
    name === 'NotAllowedError' ||
    name === 'PermissionDeniedError' ||
    name === 'SecurityError'
  ) {
    return 'denied';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return 'not_found';
  }
  if (
    name === 'NotReadableError' ||
    name === 'TrackStartError' ||
    name === 'AbortError'
  ) {
    return 'in_use';
  }
  return 'error';
}

/**
 * Hook unificado para administrar el ciclo de vida de la cámara trasera en Web y Capacitor Android:
 * - Solicita 1280x720 (720p) a 60 FPS ideales con respaldo automático si el sensor limita el frameRate.
 * - Expone control nativo de linterna (`torch`) cuando el hardware lo soporta.
 * - Libera tracks y limpia `videoRef.current.srcObject = null` en desmontaje, `visibilitychange` y `appStateChange`.
 * - Cancela streams resueltos fuera de tiempo si la pestaña se cerró mientras abría.
 */
export function useCameraStream({
  videoRef,
  enabled = true,
  idealWidth = 1280,
  idealHeight = 720,
  idealFrameRate = 60,
  maxFrameRate = 60,
} = {}) {
  const streamRef = useRef(null);
  const enabledRef = useRef(enabled);
  const startSeqRef = useRef(0);
  const torchSupportedRef = useRef(false);
  const torchOnRef = useRef(false);

  const [cameraActive, setCameraActive] = useState(false);
  const [cameraError, setCameraError] = useState(null);
  const [torchSupported, setTorchSupported] = useState(false);
  const [torchOn, setTorchOn] = useState(false);

  enabledRef.current = enabled;

  const stopCamera = useCallback(() => {
    startSeqRef.current += 1;
    if (streamRef.current) {
      try {
        const tracks = streamRef.current.getTracks();
        for (const track of tracks) {
          if (torchOnRef.current && track.kind === 'video') {
            track.applyConstraints?.({ advanced: [{ torch: false }] })?.catch?.(() => {});
          }
          track.stop();
        }
      } catch {
        // Ignorar al liberar tracks
      }
      streamRef.current = null;
    }
    torchSupportedRef.current = false;
    torchOnRef.current = false;
    setTorchSupported(false);
    setTorchOn(false);
    if (videoRef?.current) {
      try {
        videoRef.current.pause?.();
        videoRef.current.srcObject = null;
      } catch {
        // Ignorar
      }
    }
    setCameraActive(false);
  }, [videoRef]);

  const toggleTorch = useCallback(async () => {
    const track = streamRef.current?.getVideoTracks?.()?.[0];
    if (!track || !torchSupportedRef.current) return false;
    const nextState = !torchOnRef.current;
    try {
      await track.applyConstraints({ advanced: [{ torch: nextState }] });
      torchOnRef.current = nextState;
      setTorchOn(nextState);
      return nextState;
    } catch {
      return torchOnRef.current;
    }
  }, []);

  const startCamera = useCallback(async () => {
    const seq = ++startSeqRef.current;

    if (streamRef.current) {
      try {
        streamRef.current.getTracks().forEach((track) => track.stop());
      } catch {
        // Ignorar
      }
      streamRef.current = null;
    }
    torchSupportedRef.current = false;
    torchOnRef.current = false;
    setTorchSupported(false);
    setTorchOn(false);
    if (videoRef?.current) {
      videoRef.current.srcObject = null;
    }

    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices?.getUserMedia
    ) {
      setCameraActive(false);
      setCameraError('unsupported');
      return false;
    }

    setCameraError(null);

    const requestStream = async () => {
      try {
        return await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: { ideal: 'environment' },
            width: { ideal: idealWidth },
            height: { ideal: idealHeight },
            frameRate: { ideal: idealFrameRate, max: maxFrameRate },
          },
          audio: false,
        });
      } catch (firstErr) {
        if (
          firstErr?.name === 'OverconstrainedError' ||
          firstErr?.name === 'ConstraintNotSatisfiedError'
        ) {
          return navigator.mediaDevices.getUserMedia({
            video: {
              facingMode: { ideal: 'environment' },
              width: { ideal: idealWidth },
              height: { ideal: idealHeight },
            },
            audio: false,
          });
        }
        throw firstErr;
      }
    };

    try {
      const stream = await requestStream();

      // Si durante la espera el usuario cambió de pestaña o minimizó, liberar de inmediato
      if (seq !== startSeqRef.current || !enabledRef.current) {
        try {
          stream.getTracks().forEach((track) => track.stop());
        } catch {
          // Ignorar
        }
        return false;
      }

      streamRef.current = stream;

      // Detectar soporte de linterna (flash/torch) del hardware
      let hasTorch = false;
      try {
        const videoTrack = stream.getVideoTracks?.()?.[0];
        const caps =
          typeof videoTrack?.getCapabilities === 'function'
            ? videoTrack.getCapabilities()
            : null;
        hasTorch = Boolean(caps && caps.torch);
      } catch {
        hasTorch = false;
      }
      torchSupportedRef.current = hasTorch;
      torchOnRef.current = false;
      setTorchSupported(hasTorch);
      setTorchOn(false);

      if (videoRef?.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play().catch(() => {});
      }

      if (seq !== startSeqRef.current || !enabledRef.current) {
        stopCamera();
        return false;
      }

      setCameraError(null);
      setCameraActive(true);
      return true;
    } catch (err) {
      if (seq !== startSeqRef.current) return false;
      setCameraActive(false);
      setCameraError(classifyCameraError(err));
      return false;
    }
  }, [videoRef, idealWidth, idealHeight, idealFrameRate, maxFrameRate, stopCamera]);

  useEffect(() => {
    if (!enabled) {
      stopCamera();
      return undefined;
    }

    let mounted = true;
    startCamera();

    const handleVisibilityChange = () => {
      if (document.hidden) {
        stopCamera();
      } else if (mounted && enabledRef.current) {
        startCamera();
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);

    let appStateHandlePromise = null;
    let isNative = false;
    try {
      isNative = Boolean(Capacitor.isNativePlatform?.());
    } catch {
      isNative = false;
    }

    if (isNative && CapacitorApp?.addListener) {
      try {
        appStateHandlePromise = CapacitorApp.addListener(
          'appStateChange',
          ({ isActive }) => {
            if (!isActive) {
              stopCamera();
            } else if (mounted && enabledRef.current) {
              startCamera();
            }
          }
        );
      } catch {
        appStateHandlePromise = null;
      }
    }

    return () => {
      mounted = false;
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      if (appStateHandlePromise?.then) {
        appStateHandlePromise
          .then((handle) => handle?.remove?.())
          .catch(() => {});
      }
      stopCamera();
    };
  }, [enabled, startCamera, stopCamera]);

  return {
    cameraActive,
    cameraError,
    cameraErrorMessage: cameraError ? CAMERA_ERROR_MESSAGES[cameraError] : '',
    torchSupported,
    torchOn,
    toggleTorch,
    startCamera,
    stopCamera,
  };
}
