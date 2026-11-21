import { Capacitor } from '@capacitor/core';
import { PushNotifications } from '@capacitor/push-notifications';
import { ORDERS_CHANNEL_ID } from './nativeNotifications';

const FCM_TOKEN_STORAGE_KEY = 'vizo_fcm_token_v1';
const ORDER_DEDUPE_TTL_MS = 60000;

let latestFcmToken = null;
let listenersAttached = false;
let initPromise = null;

const tokenListeners = new Set();
const actionListeners = new Set();
const foregroundListeners = new Set();
const notifiedOrderIds = new Set();
const notifiedOrderTimers = new Map();

export function hasNotifiedOrderId(orderId) {
  if (!orderId) return false;
  return notifiedOrderIds.has(String(orderId).trim());
}

export function registerNotifiedOrderId(orderId, ttlMs = ORDER_DEDUPE_TTL_MS) {
  if (!orderId) return true;
  const key = String(orderId).trim();
  if (!key) return true;
  if (notifiedOrderIds.has(key)) {
    return false;
  }

  notifiedOrderIds.add(key);
  const existingTimer = notifiedOrderTimers.get(key);
  if (existingTimer) clearTimeout(existingTimer);

  const timerId = setTimeout(() => {
    notifiedOrderIds.delete(key);
    notifiedOrderTimers.delete(key);
  }, ttlMs);
  notifiedOrderTimers.set(key, timerId);
  return true;
}

export function clearNotifiedOrderIds() {
  notifiedOrderTimers.forEach((timerId) => clearTimeout(timerId));
  notifiedOrderTimers.clear();
  notifiedOrderIds.clear();
}

function devLog(...args) {
  if (import.meta.env.DEV) {
    console.log(...args);
  }
}

export function isPushNotificationPlatform() {
  try {
    const platform = Capacitor.getPlatform?.();
    const nativeFlag = Boolean(Capacitor.isNativePlatform?.());
    const windowNative = Boolean(
      typeof window !== 'undefined' && window.Capacitor?.isNativePlatform?.()
    );
    const pluginAvailable = Boolean(
      Capacitor.isPluginAvailable?.('PushNotifications')
    );

    return (
      (nativeFlag || windowNative || platform === 'android' || platform === 'ios') &&
      pluginAvailable
    );
  } catch {
    return false;
  }
}

export function getLatestPushToken() {
  if (latestFcmToken) return latestFcmToken;
  try {
    if (typeof localStorage !== 'undefined') {
      const saved = localStorage.getItem(FCM_TOKEN_STORAGE_KEY);
      if (saved) {
        latestFcmToken = saved;
        return saved;
      }
    }
  } catch {
    // Ignorar error de almacenamiento
  }
  return null;
}

export function clearCachedPushToken() {
  latestFcmToken = null;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(FCM_TOKEN_STORAGE_KEY);
    }
  } catch {
    // Ignorar
  }
}

async function ensureHighPriorityPushChannel() {
  if (!isPushNotificationPlatform()) return;
  if (Capacitor.getPlatform?.() !== 'android') return;

  try {
    await PushNotifications.createChannel({
      id: ORDERS_CHANNEL_ID,
      name: 'Pedidos',
      description: 'Alertas en tiempo real al recibir nuevos pedidos',
      importance: 5,
      visibility: 1,
      sound: 'default',
      vibration: true,
      lights: true,
    });
  } catch (err) {
    devLog('[VIZO][Push] Aviso creando canal FCM:', err?.message || err);
  }
}

async function attachPushListenersOnce() {
  if (listenersAttached || !isPushNotificationPlatform()) return;
  listenersAttached = true;

  try {
    await PushNotifications.addListener('registration', (token) => {
      const value = token?.value ? String(token.value).trim() : '';
      if (!value) return;
      latestFcmToken = value;
      try {
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem(FCM_TOKEN_STORAGE_KEY, value);
        }
      } catch {
        // Ignorar
      }
      devLog('[VIZO][Push] Token FCM registrado:', `${value.slice(0, 12)}...`);
      tokenListeners.forEach((cb) => {
        try {
          cb(value);
        } catch {
          // Ignorar errores del listener
        }
      });
    });

    await PushNotifications.addListener('registrationError', (err) => {
      // No romper la app si google-services.json aún no está configurado en local
      console.warn(
        '[VIZO][Push] Registro FCM omitido/error:',
        err?.error || err?.message || err
      );
    });

    await PushNotifications.addListener('pushNotificationReceived', (notification) => {
      const data = notification?.data || {};
      const orderId = data?.order_id ? String(data.order_id).trim() : '';

      if (orderId && hasNotifiedOrderId(orderId)) {
        devLog(
          '[VIZO][Push] Notificación en primer plano ya mostrada por Realtime, omitida:',
          orderId
        );
        return;
      }

      if (orderId) {
        registerNotifiedOrderId(orderId, ORDER_DEDUPE_TTL_MS);
      }

      devLog('[VIZO][Push] Push recibida en primer plano:', notification?.title);
      foregroundListeners.forEach((cb) => {
        try {
          cb({ orderId, notification });
        } catch {
          // Ignorar
        }
      });
    });

    await PushNotifications.addListener(
      'pushNotificationActionPerformed',
      (action) => {
        const data = action?.notification?.data || {};
        const targetTab = data?.tab || 'despacho';
        devLog('[VIZO][Push] Notificación tocada -> abrir pestaña:', targetTab);
        actionListeners.forEach((cb) => {
          try {
            cb({ tab: targetTab, data, action });
          } catch {
            // Ignorar
          }
        });
      }
    );
  } catch (err) {
    listenersAttached = false;
    console.warn('[VIZO][Push] Error adjuntando listeners FCM:', err?.message || err);
  }
}

/**
 * Inicializa notificaciones push nativas de forma silenciosa y no bloqueante:
 * solicita permisos si aún están en prompt, crea el canal IMPORTANCE_HIGH,
 * registra el dispositivo en FCM y suscribe listeners de token y toque.
 */
export async function initPushNotifications({
  onToken,
  onOpenOrderTab,
  onForegroundNotification,
  forcePrompt = false,
} = {}) {
  const tokenCb = typeof onToken === 'function' ? onToken : null;
  const actionCb = typeof onOpenOrderTab === 'function' ? onOpenOrderTab : null;
  const fgCb =
    typeof onForegroundNotification === 'function'
      ? onForegroundNotification
      : null;

  if (tokenCb) tokenListeners.add(tokenCb);
  if (actionCb) actionListeners.add(actionCb);
  if (fgCb) foregroundListeners.add(fgCb);

  const unsubscribe = () => {
    if (tokenCb) tokenListeners.delete(tokenCb);
    if (actionCb) actionListeners.delete(actionCb);
    if (fgCb) foregroundListeners.delete(fgCb);
  };

  if (!isPushNotificationPlatform()) {
    return { ok: false, reason: 'not_native', receive: 'web', unsubscribe };
  }

  const cached = getLatestPushToken();
  if (cached && tokenCb) {
    try {
      tokenCb(cached);
    } catch {
      // Ignorar
    }
  }

  if (initPromise && !forcePrompt) {
    const res = await initPromise;
    return { ...res, unsubscribe };
  }

  initPromise = (async () => {
    try {
      await attachPushListenersOnce();

      let perms = await PushNotifications.checkPermissions();
      if (
        perms?.receive === 'prompt' ||
        perms?.receive === 'prompt-with-rationale' ||
        (forcePrompt && perms?.receive !== 'granted')
      ) {
        perms = await PushNotifications.requestPermissions();
      }

      if (perms?.receive !== 'granted') {
        return {
          ok: false,
          reason: 'permission_denied',
          receive: perms?.receive || 'denied',
          token: getLatestPushToken(),
        };
      }

      await ensureHighPriorityPushChannel();

      try {
        await PushNotifications.register();
      } catch (regErr) {
        console.warn(
          '[VIZO][Push] PushNotifications.register() no completado:',
          regErr?.message || regErr
        );
      }

      return {
        ok: true,
        receive: perms.receive,
        token: getLatestPushToken(),
      };
    } catch (err) {
      console.warn('[VIZO][Push] Error inicializando FCM:', err?.message || err);
      return {
        ok: false,
        reason: 'exception',
        receive: 'denied',
        token: getLatestPushToken(),
      };
    } finally {
      initPromise = null;
    }
  })();

  const result = await initPromise;
  return { ...result, unsubscribe };
}

export async function clearDeliveredPushNotifications() {
  if (!isPushNotificationPlatform()) return;
  try {
    await PushNotifications.removeAllDeliveredNotifications();
  } catch {
    // Ignorar
  }
}
