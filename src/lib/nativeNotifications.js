import { Capacitor } from '@capacitor/core';
import { LocalNotifications } from '@capacitor/local-notifications';

export const ORDERS_CHANNEL_ID = 'vizo-pedidos';

let notificationSequence = 0;
let channelReady = false;
let setupPromise = null;

/**
 * Detecta de forma confiable si la app corre en un entorno nativo Capacitor (Android/iOS).
 */
export function isNativeNotificationPlatform() {
  try {
    const platform = Capacitor.getPlatform?.();
    const nativeFlag = Boolean(Capacitor.isNativePlatform?.());
    const windowNative = Boolean(
      typeof window !== 'undefined' && window.Capacitor?.isNativePlatform?.()
    );
    const pluginAvailable = Boolean(
      Capacitor.isPluginAvailable?.('LocalNotifications')
    );

    return (
      (nativeFlag || windowNative || platform === 'android' || platform === 'ios') &&
      pluginAvailable
    );
  } catch (err) {
    console.warn('[VIZO][Notifications] Error detectando plataforma:', err);
    return false;
  }
}

/**
 * Genera un ID entero positivo estricto de 32 bits (1 a 2147483647).
 */
function generateNotificationId() {
  notificationSequence = (notificationSequence + 1) % 1000;
  const base = (Date.now() % 2000000) * 1000 + notificationSequence;
  return (base % 2147483646) + 1;
}

/**
 * Crea (o verifica) el canal de alta importancia en Android.
 * Se omite `sound` para usar el sonido predeterminado del sistema (evita buscar un recurso inexistente en res/raw).
 */
async function ensureOrdersChannel() {
  if (!isNativeNotificationPlatform()) return null;

  const platform = Capacitor.getPlatform?.();
  if (platform === 'android') {
    await LocalNotifications.createChannel({
      id: ORDERS_CHANNEL_ID,
      name: 'Pedidos',
      description: 'Avisos de nuevos pedidos',
      importance: 5,
      visibility: 1,
      vibration: true,
    });

    try {
      const { channels } = await LocalNotifications.listChannels();
      const activeChannel =
        channels?.find((ch) => ch.id === ORDERS_CHANNEL_ID) || null;
      channelReady = Boolean(activeChannel);
      if (import.meta.env.DEV) {
        console.log('[VIZO][Notifications] Canal activo:', activeChannel);
      }
      return activeChannel;
    } catch (err) {
      console.warn('[VIZO][Notifications] No se pudo listar canales:', err);
      channelReady = true;
      return { id: ORDERS_CHANNEL_ID };
    }
  }

  channelReady = true;
  return { id: ORDERS_CHANNEL_ID };
}

/**
 * Consulta el estado actual de permisos sin disparar el diálogo del sistema.
 */
export async function getOrderNotificationsStatus() {
  const platform = Capacitor.getPlatform?.() || 'web';
  if (!isNativeNotificationPlatform()) {
    return {
      isNative: false,
      platform,
      display: 'web',
      channelActive: false,
    };
  }

  try {
    const perms = await LocalNotifications.checkPermissions();
    let activeChannel = null;
    if (platform === 'android') {
      try {
        const { channels } = await LocalNotifications.listChannels();
        activeChannel =
          channels?.find((ch) => ch.id === ORDERS_CHANNEL_ID) || null;
      } catch {
        activeChannel = null;
      }
    }

    return {
      isNative: true,
      platform,
      display: perms?.display || 'prompt',
      channelActive: Boolean(activeChannel),
      channel: activeChannel,
    };
  } catch (err) {
    console.error('[VIZO][Notifications] Error en checkPermissions():', err);
    return {
      isNative: true,
      platform,
      display: 'denied',
      channelActive: false,
      error: err?.message || String(err),
    };
  }
}

/**
 * Solicita permisos y crea el canal de alta importancia DESPUÉS de resolver permisos
 * y ANTES de cualquier schedule().
 */
export async function setupOrderNotifications() {
  if (!isNativeNotificationPlatform()) {
    return {
      isNative: false,
      platform: Capacitor.getPlatform?.() || 'web',
      display: 'web',
      channelActive: false,
    };
  }

  if (setupPromise) {
    return setupPromise;
  }

  setupPromise = (async () => {
    try {
      let perms = await LocalNotifications.checkPermissions();
      if (import.meta.env.DEV) {
        console.log('[VIZO][Notifications] checkPermissions():', perms);
      }

      if (perms?.display !== 'granted') {
        perms = await LocalNotifications.requestPermissions();
        if (import.meta.env.DEV) {
          console.log('[VIZO][Notifications] requestPermissions():', perms);
        }
      }

      if (perms?.display !== 'granted') {
        console.warn(
          '[VIZO][Notifications] Permiso de notificaciones no concedido:',
          perms?.display
        );
        return {
          isNative: true,
          platform: Capacitor.getPlatform?.() || 'android',
          display: perms?.display || 'denied',
          channelActive: false,
        };
      }

      const activeChannel = await ensureOrdersChannel();
      return {
        isNative: true,
        platform: Capacitor.getPlatform?.() || 'android',
        display: perms.display,
        channelActive: Boolean(activeChannel),
        channel: activeChannel,
      };
    } catch (err) {
      console.error('[VIZO][Notifications] Error en setupOrderNotifications():', err);
      return {
        isNative: true,
        platform: Capacitor.getPlatform?.() || 'android',
        display: 'denied',
        channelActive: false,
        error: err?.message || String(err),
      };
    } finally {
      setupPromise = null;
    }
  })();

  return setupPromise;
}

/**
 * Normaliza los ítems de un pedido recibido por Realtime para evitar TypeError.
 */
function parseOrderItemsCount(rawItems) {
  let items = rawItems;
  if (typeof items === 'string') {
    try {
      items = JSON.parse(items);
    } catch {
      items = [];
    }
  }
  if (!Array.isArray(items)) return 0;

  return items.reduce((acc, it) => {
    if (!it || typeof it !== 'object') return acc + 1;
    const qty = Number(it.qty ?? it.quantity ?? 1);
    return acc + (Number.isFinite(qty) && qty > 0 ? qty : 1);
  }, 0);
}

/**
 * Dispara una notificación nativa inmediata cuando entra un pedido nuevo.
 */
export async function notifyNewOrder(order) {
  if (!order) return { ok: false, reason: 'missing_order' };
  if (!isNativeNotificationPlatform()) {
    if (import.meta.env.DEV) {
      console.log(
        '[VIZO][Notifications] Entorno no nativo, se omite notificación local:',
        Capacitor.getPlatform?.()
      );
    }
    return { ok: false, reason: 'not_native' };
  }

  try {
    let perms = await LocalNotifications.checkPermissions();
    if (import.meta.env.DEV) {
      console.log('[VIZO][Notifications] notifyNewOrder checkPermissions():', perms);
    }

    if (perms?.display !== 'granted') {
      const setupResult = await setupOrderNotifications();
      perms = { display: setupResult.display };
      if (perms.display !== 'granted') {
        return { ok: false, reason: 'permission_denied', display: perms.display };
      }
    } else if (!channelReady) {
      await ensureOrdersChannel();
    } else if (Capacitor.getPlatform?.() === 'android') {
      try {
        const { channels } = await LocalNotifications.listChannels();
        const activeChannel =
          channels?.find((ch) => ch.id === ORDERS_CHANNEL_ID) || null;
        if (import.meta.env.DEV) {
          console.log('[VIZO][Notifications] Canal activo antes de schedule:', activeChannel);
        }
        if (!activeChannel) {
          await ensureOrdersChannel();
        }
      } catch (chanErr) {
        console.warn('[VIZO][Notifications] Error verificando canal activo:', chanErr);
      }
    }

    const totalItems = parseOrderItemsCount(order.items);
    const label =
      order.order_code || order.customer_name || 'Cliente';
    const body =
      totalItems > 0
        ? `${label} • ${totalItems} ${
            totalItems === 1 ? 'artículo' : 'artículos'
          }`
        : `${label} • Nuevo pedido recibido`;

    const id = generateNotificationId();
    const result = await LocalNotifications.schedule({
      notifications: [
        {
          id,
          title: 'Nuevo pedido en VIZO',
          body,
          channelId: ORDERS_CHANNEL_ID,
          foreground: true,
          autoCancel: true,
          isExactNotification: false,
        },
      ],
    });

    if (import.meta.env.DEV) {
      console.log('[VIZO][Notifications] Notificación disparada:', {
        id,
        channelId: ORDERS_CHANNEL_ID,
        result,
      });
    }

    return { ok: true, id, display: perms.display, result };
  } catch (err) {
    console.error('[VIZO][Notifications] Excepción al disparar notificación:', err);
    return {
      ok: false,
      reason: 'exception',
      error: err?.message || String(err),
    };
  }
}
