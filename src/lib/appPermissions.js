import { Capacitor } from '@capacitor/core';
import {
  isNativeNotificationPlatform,
  setupOrderNotifications,
  getOrderNotificationsStatus,
} from './nativeNotifications';

const STARTUP_PERMISSIONS_SESSION_KEY = 'vizo_startup_permissions_requested_v1';

let inFlightStartupPromise = null;

function hasSessionRequestedFlag() {
  try {
    if (typeof sessionStorage === 'undefined') return false;
    return sessionStorage.getItem(STARTUP_PERMISSIONS_SESSION_KEY) === '1';
  } catch {
    return false;
  }
}

function setSessionRequestedFlag() {
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.setItem(STARTUP_PERMISSIONS_SESSION_KEY, '1');
    }
  } catch {
    // Ignorar si sessionStorage no está disponible
  }
}

function getCapacitorCameraPlugin() {
  try {
    if (!Capacitor.isNativePlatform?.()) return null;
    if (!Capacitor.isPluginAvailable?.('Camera')) return null;
    return (
      Capacitor.Plugins?.Camera ||
      (typeof window !== 'undefined' ? window.Capacitor?.Plugins?.Camera : null) ||
      null
    );
  } catch {
    return null;
  }
}

/**
 * Consulta el estado actual de permisos sin disparar diálogos del sistema.
 */
export async function getPermissionsSnapshot() {
  let notifications = 'prompt';
  let camera = 'prompt';

  try {
    if (isNativeNotificationPlatform()) {
      const status = await getOrderNotificationsStatus();
      notifications = status?.display || 'prompt';
    } else if (typeof window !== 'undefined' && 'Notification' in window) {
      notifications =
        window.Notification.permission === 'default'
          ? 'prompt'
          : window.Notification.permission;
    } else {
      notifications = 'unavailable';
    }
  } catch {
    notifications = 'prompt';
  }

  try {
    const capCamera = getCapacitorCameraPlugin();
    if (capCamera?.checkPermissions) {
      const res = await capCamera.checkPermissions();
      camera = res?.camera || 'prompt';
    } else if (typeof navigator !== 'undefined' && navigator.permissions?.query) {
      const res = await navigator.permissions.query({ name: 'camera' });
      camera = res?.state || 'prompt';
    }
  } catch {
    // Algunos WebViews/navegadores no soportan permissions.query({ name: 'camera' })
  }

  return { notifications, camera };
}

/**
 * Solicita permiso de notificaciones en Capacitor Android o navegador web.
 */
export async function requestNotificationPermission() {
  try {
    if (isNativeNotificationPlatform()) {
      const result = await setupOrderNotifications();
      return result?.display || 'denied';
    }

    if (typeof window !== 'undefined' && 'Notification' in window) {
      if (window.Notification.permission === 'default') {
        const perm = await window.Notification.requestPermission();
        return perm === 'default' ? 'prompt' : perm;
      }
      return window.Notification.permission;
    }

    return 'unavailable';
  } catch (err) {
    console.warn('[VIZO][Permissions] Error solicitando notificaciones:', err);
    return 'denied';
  }
}

/**
 * Solicita permiso de cámara en Capacitor (si @capacitor/camera está disponible)
 * o mediante getUserMedia liberando inmediatamente el sensor tras concederse.
 */
export async function requestCameraPermission() {
  try {
    const capCamera = getCapacitorCameraPlugin();
    if (capCamera?.checkPermissions && capCamera?.requestPermissions) {
      let status = await capCamera.checkPermissions();
      if (status?.camera !== 'granted') {
        status = await capCamera.requestPermissions({ permissions: ['camera'] });
      }
      if (status?.camera === 'granted') {
        return 'granted';
      }
      return status?.camera === 'denied' ? 'denied' : 'prompt';
    }

    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices?.getUserMedia
    ) {
      return 'unavailable';
    }

    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' } },
      audio: false,
    });

    // Detener inmediatamente todos los tracks para liberar el sensor de cámara
    try {
      stream.getTracks().forEach((track) => track.stop());
    } catch {
      // Ignorar
    }

    return 'granted';
  } catch (err) {
    const name = String(err?.name || '');
    if (
      name === 'NotAllowedError' ||
      name === 'PermissionDeniedError' ||
      name === 'SecurityError'
    ) {
      return 'denied';
    }
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
      return 'unavailable';
    }
    console.warn('[VIZO][Permissions] Error solicitando cámara:', err);
    return 'denied';
  }
}

/**
 * Solicita secuencialmente Notificaciones y Cámara al entrar a la app,
 * evitando repetición dentro de la misma sesión vía sessionStorage.
 */
export async function requestStartupPermissions({ force = false } = {}) {
  if (!force && hasSessionRequestedFlag()) {
    return getPermissionsSnapshot();
  }

  if (inFlightStartupPromise) {
    return inFlightStartupPromise;
  }

  setSessionRequestedFlag();

  inFlightStartupPromise = (async () => {
    try {
      const notifications = await requestNotificationPermission();
      const camera = await requestCameraPermission();
      return { notifications, camera };
    } catch (err) {
      console.warn('[VIZO][Permissions] Error en flujo de arranque:', err);
      return { notifications: 'denied', camera: 'denied' };
    } finally {
      inFlightStartupPromise = null;
    }
  })();

  return inFlightStartupPromise;
}
