import { useState, useEffect, useCallback, useRef } from 'react';
import { Capacitor } from '@capacitor/core';

const VERSION_STORAGE_KEY = 'vizo_ota_current_version_v1';
const CHECK_INTERVAL_MS = 30000; // Cada 30 segundos

function isNativeRuntime() {
  try {
    return Boolean(Capacitor.isNativePlatform?.());
  } catch {
    return false;
  }
}

export function useAppUpdate() {
  const isNative = isNativeRuntime();
  const [updateAvailable, setUpdateAvailable] = useState(false);
  const [currentVersion, setCurrentVersion] = useState(() => {
    try {
      return localStorage.getItem(VERSION_STORAGE_KEY) || null;
    } catch {
      return null;
    }
  });
  const [remoteVersion, setRemoteVersion] = useState(null);
  const [isUpdating, setIsUpdating] = useState(false);
  const initialVersionRef = useRef(currentVersion);

  const checkVersion = useCallback(async () => {
    if (isNative) return false;
    try {
      const response = await fetch(`/version.json?t=${Date.now()}`, {
        cache: 'no-store',
        headers: {
          'Cache-Control': 'no-cache, no-store, must-revalidate',
          Pragma: 'no-cache',
        },
      });
      if (!response.ok) return false;

      const data = await response.json();
      const fetchedVersion = data?.version ? String(data.version) : null;
      if (!fetchedVersion) return false;

      if (!initialVersionRef.current) {
        initialVersionRef.current = fetchedVersion;
        setCurrentVersion(fetchedVersion);
        try {
          localStorage.setItem(VERSION_STORAGE_KEY, fetchedVersion);
        } catch {
          // Ignorar
        }
        return false;
      }

      if (fetchedVersion !== initialVersionRef.current) {
        setRemoteVersion(fetchedVersion);
        setUpdateAvailable(true);
        return true;
      }
    } catch {
      // Sin conexión temporal: ignorar silenciosamente
    }
    return false;
  }, []);

  useEffect(() => {
    if (isNative) return undefined;

    // 1. Verificación inicial al abrir la app
    checkVersion();

    // 2. Intervalo automático cada 30 segundos
    const intervalId = setInterval(checkVersion, CHECK_INTERVAL_MS);

    // 3. Al volver a primer plano (visibilitychange / focus en móvil y escritorio)
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        checkVersion();
      }
    };
    const handleFocus = () => {
      checkVersion();
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('focus', handleFocus);

    return () => {
      clearInterval(intervalId);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('focus', handleFocus);
    };
  }, [checkVersion]);

  const applyUpdate = useCallback(async () => {
    if (isNative) return;
    setIsUpdating(true);
    try {
      if (remoteVersion) {
        localStorage.setItem(VERSION_STORAGE_KEY, remoteVersion);
      } else {
        localStorage.removeItem(VERSION_STORAGE_KEY);
      }

      // Limpiar Cache Storage (Service Workers / PWA / Vercel assets)
      if ('caches' in window) {
        const cacheNames = await caches.keys();
        await Promise.all(cacheNames.map((name) => caches.delete(name)));
      }

      // Actualizar Service Workers si existen
      if ('serviceWorker' in navigator) {
        const registrations = await navigator.serviceWorker.getRegistrations();
        await Promise.all(registrations.map((reg) => reg.unregister()));
      }
    } catch {
      // Continuar con la recarga limpia
    }

    const cleanUrl = `${window.location.origin}${window.location.pathname}?v=${Date.now()}`;
    window.location.replace(cleanUrl);
  }, [remoteVersion]);

  const dismissUpdate = useCallback(() => {
    setUpdateAvailable(false);
  }, []);

  return {
    updateAvailable,
    currentVersion,
    remoteVersion,
    isUpdating,
    checkVersion,
    applyUpdate,
    dismissUpdate,
  };
}
