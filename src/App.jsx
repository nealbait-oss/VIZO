import React, {
  useState,
  useEffect,
  useCallback,
  useRef,
  useMemo,
  lazy,
  Suspense,
} from 'react';
import {
  ShoppingBag,
  ScanLine,
  Package,
  Check,
  X,
  Lock,
} from 'lucide-react';
import { supabase } from './lib/supabaseClient';
import { Capacitor } from '@capacitor/core';
import { useAppUpdate } from './hooks/useAppUpdate';
import { triggerNewOrderAlert } from './lib/soundEffects';
import {
  isLikelyNetworkError,
  readOfflineQueue,
  enqueueOfflineMutation,
  removeOfflineMutation,
} from './lib/offlineQueue';
import {
  readActivityLog,
  appendActivityEntry,
  revertLastActivityForProduct,
} from './lib/activityLog';
import {
  setupOrderNotifications,
  notifyNewOrder,
} from './lib/nativeNotifications';
import {
  initPushNotifications,
  getLatestPushToken,
  clearCachedPushToken,
  clearDeliveredPushNotifications,
  registerNotifiedOrderId,
  clearNotifiedOrderIds,
} from './lib/pushNotifications';
import {
  requestStartupPermissions,
  requestCameraPermission,
  requestNotificationPermission,
} from './lib/appPermissions';
import {
  MAX_SPACES_PER_USER,
  fetchUserSpaces,
  createWarehouseSpace,
  joinWarehouseSpace,
  deleteSpace,
  updateSpaceAllowedDomain,
  fetchSpaceProducts,
  registerSpaceProduct,
  updateSpaceProduct,
  adjustProductStock,
  reinforceProductFromScan,
  deleteProduct,
  fetchSpaceOrders,
  dispatchOrderAndDeductStock,
  generateClientUuid,
  hydrateProductWithEmbeddings,
  isProductStockOnlyPatch,
  subscribeToSpaceRealtime,
  readCachedUserSpaces,
  writeCachedUserSpaces,
  readCachedSpaceData,
  writeCachedSpaceData,
  clearAllOfflineCaches,
  saveDevicePushToken,
  syncSpacesPushTokens,
  readCachedSpaceNotificationPrefs,
  writeCachedSpaceNotificationPrefs,
  isSpaceNotificationEnabled,
  fetchSpaceNotificationPrefs,
  setSpaceNotificationPreference,
  removeDevicePushToken,
} from './services/vizoDataService';

import SplashScreen from './components/SplashScreen';
import AuthScreen from './components/AuthScreen';
import HeaderSpaceSelector from './components/HeaderSpaceSelector';
import VizoLogo from './components/VizoLogo';

const DespachoTab = lazy(() => import('./components/tabs/DespachoTab'));
const EscanerTab = lazy(() => import('./components/tabs/EscanerTab'));
const AprenderTab = lazy(() => import('./components/tabs/AprenderTab'));
const AlmacenTab = lazy(() => import('./components/tabs/AlmacenTab'));
const VincularTab = lazy(() => import('./components/tabs/VincularTab'));

const ACTIVE_SPACE_ID_KEY = 'vizo_active_space_id_v1';
const APP_UNLOCKED_STORAGE_KEY = 'vizo_app_unlocked';
const VIZO_APP_KEY = (
  import.meta.env.VITE_VIZO_APP_KEY || 'VIZO2026'
).trim();

const TABS = [
  { id: 'escaner', label: 'Escáner', icon: ScanLine },
  { id: 'almacen', label: 'Inventario', icon: Package },
  { id: 'despacho', label: 'Pedidos', icon: ShoppingBag },
];

function TabLoaderFallback() {
  return (
    <div className="space-y-3.5 py-2 animate-pulse">
      <div className="h-28 rounded-3xl bg-[#121215] border border-white/[0.06]" />
      <div className="h-28 rounded-3xl bg-[#121215] border border-white/[0.06]" />
    </div>
  );
}

/**
 * Verifica estrictamente si la ejecución proviene de un entorno de App autorizado:
 * 1. App Nativa (Capacitor)
 * 2. App Instalada (PWA Standalone)
 * 3. Dispositivo autorizado previamente en localStorage
 * 4. Desbloqueo único por parámetro ?key=VIZO2026 (limpiando la URL inmediatamente)
 */
function checkInitialAppEnvironment() {
  if (typeof window === 'undefined') return false;

  try {
    const url = new URL(window.location.href);
    const keyParam = url.searchParams.get('key');
    if (keyParam && keyParam.trim() === VIZO_APP_KEY) {
      localStorage.setItem(APP_UNLOCKED_STORAGE_KEY, 'true');
      url.searchParams.delete('key');
      const cleanSearch = url.searchParams.toString();
      const nextUrl =
        url.pathname + (cleanSearch ? `?${cleanSearch}` : '') + url.hash;
      window.history.replaceState({}, document.title, nextUrl);
      return true;
    }
  } catch {
    // Ignorar error de URL o localStorage
  }

  // 1. App Nativa (Capacitor)
  if (Boolean(window.Capacitor?.isNativePlatform?.())) {
    return true;
  }

  // 2. App Instalada (PWA Standalone)
  if (
    window.matchMedia?.('(display-mode: standalone)')?.matches ||
    window.navigator.standalone === true
  ) {
    return true;
  }

  // 3. Dispositivo autorizado previamente
  try {
    if (localStorage.getItem(APP_UNLOCKED_STORAGE_KEY) === 'true') {
      return true;
    }
  } catch {
    // Ignorar
  }

  return false;
}

/**
 * Pantalla de Bloqueo Web cuando se accede desde un navegador web convencional no autorizado
 */
function WebLockedScreen({ onUnlock }) {
  const [tapCount, setTapCount] = useState(0);
  const [modalOpen, setModalOpen] = useState(false);
  const [operatorKey, setOperatorKey] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const tapTimerRef = useRef(null);

  useEffect(() => {
    return () => {
      if (tapTimerRef.current) clearTimeout(tapTimerRef.current);
    };
  }, []);

  const handleLockIconTap = () => {
    if (tapTimerRef.current) clearTimeout(tapTimerRef.current);

    const nextCount = tapCount + 1;
    if (nextCount >= 5) {
      setTapCount(0);
      setOperatorKey('');
      setErrorMsg('');
      setModalOpen(true);
      return;
    }

    setTapCount(nextCount);
    tapTimerRef.current = setTimeout(() => {
      setTapCount(0);
    }, 2200);
  };

  const handleUnlockSubmit = (e) => {
    e.preventDefault();
    if (operatorKey.trim() === VIZO_APP_KEY) {
      try {
        localStorage.setItem(APP_UNLOCKED_STORAGE_KEY, 'true');
      } catch {
        // Ignorar
      }
      setModalOpen(false);
      onUnlock?.();
    } else {
      setErrorMsg('Clave de operador inválida');
    }
  };

  return (
    <div className="min-h-[100dvh] w-full bg-[#050505] text-white flex flex-col items-center justify-center px-6 pt-safe pb-safe select-none">
      <div className="max-w-xs w-full flex flex-col items-center text-center space-y-5">
        {/* Icono VIZO / candado en superficie oscura con detector de 5 toques */}
        <button
          type="button"
          onClick={handleLockIconTap}
          aria-label="Estado de seguridad"
          className="w-16 h-16 rounded-2xl bg-[#0A0A0B] border border-white/[0.08] flex items-center justify-center active:scale-95 transition focus:outline-none cursor-default"
        >
          <div className="relative flex items-center justify-center">
            <VizoLogo className="w-9 h-9 opacity-80" />
            <Lock className="w-3.5 h-3.5 text-zinc-400 absolute -bottom-1 -right-1" />
          </div>
        </button>

        <div className="space-y-2">
          <h1 className="text-base font-mono font-semibold tracking-wider text-zinc-200 uppercase">
            VIZO API Bridge
          </h1>
          <p className="text-xs text-[#8E8E93] leading-relaxed">
            Servicio de sincronización activo. La interfaz operativa está
            restringida a la aplicación instalada.
          </p>
        </div>

        <div className="pt-2 inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-[#121215] border border-white/[0.08]">
          <span className="w-1.5 h-1.5 rounded-full bg-[#10B981]" />
          <span className="text-[11px] font-mono text-zinc-400">
            Gateway Status: Online
          </span>
        </div>
      </div>

      {/* Modal discreto de desbloqueo tras tocar 5 veces seguidas el candado */}
      {modalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/90 p-5">
          <div className="w-full max-w-xs max-h-[90dvh] overflow-y-auto no-scrollbar rounded-3xl bg-[#121215] border border-white/[0.08] p-5 shadow-2xl space-y-4 animate-sheet-up">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-white">
                Acceso de operador
              </h3>
              <button
                type="button"
                onClick={() => setModalOpen(false)}
                aria-label="Cerrar"
                className="w-11 h-11 rounded-full bg-[#1A1A1E] border border-white/[0.06] flex items-center justify-center text-[#8E8E93] hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleUnlockSubmit} className="space-y-3">
              <input
                type="password"
                required
                autoFocus
                value={operatorKey}
                onChange={(e) => {
                  setOperatorKey(e.target.value);
                  if (errorMsg) setErrorMsg('');
                }}
                placeholder="Clave de autorización"
                className="w-full min-h-[44px] px-4 py-3 rounded-2xl bg-[#1A1A1E] border border-white/[0.06] text-sm text-white placeholder:text-[#8E8E93] focus:outline-none focus:ring-2 focus:ring-[#10B981]/50"
              />

              {errorMsg && (
                <p className="text-xs text-red-400 text-center">{errorMsg}</p>
              )}

              <button
                type="submit"
                className="w-full min-h-[44px] py-3 rounded-2xl bg-[#10B981] hover:bg-[#13C27B] text-black font-semibold text-xs transition"
              >
                Autorizar dispositivo
              </button>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

export default function App() {
  const [isAppEnvironment, setIsAppEnvironment] = useState(() =>
    checkInitialAppEnvironment()
  );

  const { updateAvailable, isUpdating, applyUpdate } = useAppUpdate();

  const [booting, setBooting] = useState(true);
  const [user, setUser] = useState(null);
  const [spacesLoaded, setSpacesLoaded] = useState(false);
  const [spaces, setSpaces] = useState([]);
  const [activeSpace, setActiveSpace] = useState(null);
  const [products, setProducts] = useState([]);
  const [orders, setOrders] = useState([]);
  const productsRef = useRef(products);
  const ordersRef = useRef(orders);
  const activeSpaceIdRef = useRef(activeSpace?.id || null);
  const pendingCreatePromisesRef = useRef(new Map());
  const inFlightStockRef = useRef(new Map());
  const pendingDeltaToSendRef = useRef(new Map());
  const pendingOrderStockCountRef = useRef(new Map());
  const orderQueuesRef = useRef(new Map());
  const pendingProductEditsRef = useRef(new Map());
  const editSeqRef = useRef(0);
  const cacheWriteTimerRef = useRef(null);
  const cacheIdleIdRef = useRef(null);
  const pendingCacheSpaceIdRef = useRef(null);
  const pushTokenRef = useRef(getLatestPushToken());
  const userIdRef = useRef(null);
  const notifiedOrderIdsRef = useRef(new Set());
  const notifiedOrderTimersRef = useRef(new Map());

  productsRef.current = products;
  ordersRef.current = orders;
  activeSpaceIdRef.current = activeSpace?.id || null;
  const [activeTab, setActiveTab] = useState('escaner');
  const [pendingOfflineCount, setPendingOfflineCount] = useState(0);
  const [activityEntries, setActivityEntries] = useState([]);
  const [trainWizardState, setTrainWizardState] = useState({
    product: null,
    initialSku: '',
    returnTab: 'escaner',
  });
  const offlineFlushInFlightRef = useRef(false);
  const offlineFlushFnRef = useRef(null);
  const [toastMessage, setToastMessage] = useState('');
  const [permissionsState, setPermissionsState] = useState({
    notifications: 'prompt',
    camera: 'prompt',
  });
  const [startupPermsSettled, setStartupPermsSettled] = useState(false);
  const [spaceNotifPrefs, setSpaceNotifPrefs] = useState({});
  const spaceNotifPrefsRef = useRef({});
  spaceNotifPrefsRef.current = spaceNotifPrefs;

  // Modal de bienvenida cuando el usuario aún no tiene almacenes en Supabase
  const [onboardingModalOpen, setOnboardingModalOpen] = useState(false);
  const [onboardingMode, setOnboardingMode] = useState('create'); // 'create' | 'join'
  const [newBusinessName, setNewBusinessName] = useState('');
  const [joinCodeValue, setJoinCodeValue] = useState('');
  const [onboardingBusy, setOnboardingBusy] = useState(false);
  const [onboardingError, setOnboardingError] = useState('');

  const showToast = useCallback((msg) => {
    setToastMessage(msg);
  }, []);

  const cancelScheduledCacheWrite = useCallback(() => {
    pendingCacheSpaceIdRef.current = null;
    if (cacheWriteTimerRef.current) {
      clearTimeout(cacheWriteTimerRef.current);
      cacheWriteTimerRef.current = null;
    }
    if (
      cacheIdleIdRef.current !== null &&
      typeof window !== 'undefined' &&
      typeof window.cancelIdleCallback === 'function'
    ) {
      window.cancelIdleCallback(cacheIdleIdRef.current);
      cacheIdleIdRef.current = null;
    }
  }, []);

  // Debounce 800ms + requestIdleCallback para persistir snapshot sin congelar toques en el hilo principal
  const scheduleWriteCachedSpaceData = useCallback((spaceId) => {
    if (!spaceId) return;
    pendingCacheSpaceIdRef.current = spaceId;
    if (cacheWriteTimerRef.current) {
      clearTimeout(cacheWriteTimerRef.current);
      cacheWriteTimerRef.current = null;
    }
    if (
      cacheIdleIdRef.current !== null &&
      typeof window !== 'undefined' &&
      typeof window.cancelIdleCallback === 'function'
    ) {
      window.cancelIdleCallback(cacheIdleIdRef.current);
      cacheIdleIdRef.current = null;
    }

    cacheWriteTimerRef.current = setTimeout(() => {
      cacheWriteTimerRef.current = null;
      const targetSpaceId = pendingCacheSpaceIdRef.current;
      if (!targetSpaceId || targetSpaceId !== activeSpaceIdRef.current) return;

      const persist = () => {
        cacheIdleIdRef.current = null;
        if (!targetSpaceId || targetSpaceId !== activeSpaceIdRef.current) return;
        writeCachedSpaceData(targetSpaceId, {
          products: productsRef.current,
          orders: ordersRef.current,
        });
      };

      if (
        typeof window !== 'undefined' &&
        typeof window.requestIdleCallback === 'function'
      ) {
        cacheIdleIdRef.current = window.requestIdleCallback(persist, {
          timeout: 1200,
        });
      } else {
        persist();
      }
    }, 800);
  }, []);

  const hasPendingStockForProduct = useCallback((productId) => {
    if (!productId) return false;
    const spaceId = activeSpaceIdRef.current;
    const queuedOffline = spaceId
      ? readOfflineQueue(spaceId).some(
          (item) => item.type === 'stock_delta' && item.productId === productId
        )
      : false;
    return (
      queuedOffline ||
      inFlightStockRef.current.has(productId) ||
      (pendingDeltaToSendRef.current.get(productId)?.deltaSum || 0) !== 0 ||
      (pendingOrderStockCountRef.current.get(productId) || 0) > 0
    );
  }, []);

  const clearOrderNotificationDedupe = useCallback(() => {
    notifiedOrderTimersRef.current.forEach((timerId) => clearTimeout(timerId));
    notifiedOrderTimersRef.current.clear();
    notifiedOrderIdsRef.current.clear();
    clearNotifiedOrderIds();
  }, []);

  const tryClaimOrderNotification = useCallback((orderId) => {
    if (!orderId) return true;
    const key = String(orderId).trim();
    if (!key) return true;
    if (notifiedOrderIdsRef.current.has(key)) {
      return false;
    }

    notifiedOrderIdsRef.current.add(key);
    registerNotifiedOrderId(key, 60000);

    const existingTimer = notifiedOrderTimersRef.current.get(key);
    if (existingTimer) clearTimeout(existingTimer);
    const timerId = setTimeout(() => {
      notifiedOrderIdsRef.current.delete(key);
      notifiedOrderTimersRef.current.delete(key);
    }, 60000);
    notifiedOrderTimersRef.current.set(key, timerId);
    return true;
  }, []);

  useEffect(() => {
    return () => {
      cancelScheduledCacheWrite();
      clearOrderNotificationDedupe();
    };
  }, [cancelScheduledCacheWrite, clearOrderNotificationDedupe]);

  useEffect(() => {
    if (!toastMessage) return;
    const t = setTimeout(() => setToastMessage(''), 2600);
    return () => clearTimeout(t);
  }, [toastMessage]);

  // Escuchar cambios a modo standalone (por ejemplo, cuando el usuario instala la PWA desde el navegador)
  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return undefined;
    const mql = window.matchMedia('(display-mode: standalone)');
    const handleChange = (e) => {
      if (e.matches) setIsAppEnvironment(true);
    };
    mql.addEventListener?.('change', handleChange);
    return () => mql.removeEventListener?.('change', handleChange);
  }, []);

  // 1. Verificar sesión real en Supabase Auth (solo si el entorno de App está autorizado)
  useEffect(() => {
    if (!isAppEnvironment) return undefined;

    let mounted = true;

    async function initSession() {
      let resolvedUser = null;
      try {
        const { data } = await supabase.auth.getSession();
        if (data?.session?.user) {
          resolvedUser = data.session.user;
        }
      } catch {
        resolvedUser = null;
      }

      if (!mounted) return;
      setUser(resolvedUser);
      setBooting(false);
    }

    initSession();

    const { data: authSub } = supabase.auth.onAuthStateChange(
      (_event, session) => {
        setUser(session?.user || null);
      }
    );

    return () => {
      mounted = false;
      authSub?.subscription?.unsubscribe();
    };
  }, [isAppEnvironment]);

  // Solicitar permisos de Notificaciones y Cámara secuencialmente antes de abrir el stream de cámara
  useEffect(() => {
    if (!isAppEnvironment || booting) return undefined;

    let active = true;
    const timer = setTimeout(() => {
      requestStartupPermissions()
        .then((result) => {
          if (!active) return;
          if (result) {
            setPermissionsState({
              notifications: result.notifications || 'prompt',
              camera: result.camera || 'prompt',
            });
          }
          setStartupPermsSettled(true);
        })
        .catch(() => {
          if (active) setStartupPermsSettled(true);
        });
    }, 150);

    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [isAppEnvironment, booting]);

  const handlePushTokenReceived = useCallback((token) => {
    if (!token) return;
    pushTokenRef.current = token;
    const spaceId = activeSpaceIdRef.current;
    const uid = userIdRef.current;
    if (uid && Array.isArray(spaces) && spaces.length > 0) {
      syncSpacesPushTokens({
        spaces,
        prefsMap: spaceNotifPrefsRef.current,
        userId: uid,
        token,
        platform: Capacitor.getPlatform?.() || 'android',
      });
    } else if (spaceId && uid) {
      saveDevicePushToken({
        spaceId,
        userId: uid,
        token,
        platform: Capacitor.getPlatform?.() || 'android',
      });
    }
  }, [spaces]);

  const handleOpenOrderTab = useCallback(({ tab } = {}) => {
    setActiveTab(tab || 'despacho');
  }, []);

  const handleForegroundPushNotification = useCallback(
    ({ orderId, notification } = {}) => {
      const orderSpaceId =
        notification?.data?.space_id || activeSpaceIdRef.current;
      if (
        orderSpaceId &&
        !isSpaceNotificationEnabled(spaceNotifPrefsRef.current, orderSpaceId)
      ) {
        return;
      }
      if (!tryClaimOrderNotification(orderId)) return;
      const orderCode =
        notification?.data?.order_code || 'Nuevo pedido';
      triggerNewOrderAlert();
      notifyNewOrder({
        id: orderId || undefined,
        order_code: notification?.data?.order_code || '',
        customer_name: notification?.body || 'Cliente',
        items: [],
      });
      showToast(notification?.title || `Nuevo pedido ${orderCode}`.trim());
    },
    [tryClaimOrderNotification, showToast]
  );

  // Asegurar canal de notificaciones nativas y registro FCM al iniciar sesión
  useEffect(() => {
    if (!isAppEnvironment || booting || !user?.id) return undefined;
    userIdRef.current = user.id;

    if (permissionsState.notifications === 'granted') {
      setupOrderNotifications();
    }

    let unsubscribePush = () => {};
    let active = true;

    initPushNotifications({
      onToken: (token) => {
        if (!active) return;
        handlePushTokenReceived(token);
      },
      onOpenOrderTab: handleOpenOrderTab,
      onForegroundNotification: handleForegroundPushNotification,
    }).then((res) => {
      if (typeof res?.unsubscribe === 'function') {
        if (active) {
          unsubscribePush = res.unsubscribe;
        } else {
          res.unsubscribe();
        }
      }
      if (active && res?.token) {
        pushTokenRef.current = res.token;
      }
    });

    return () => {
      active = false;
      unsubscribePush();
    };
  }, [
    isAppEnvironment,
    booting,
    user?.id,
    permissionsState.notifications,
    handlePushTokenReceived,
    handleOpenOrderTab,
    handleForegroundPushNotification,
  ]);

  // Sincronizar token FCM y preferencias para todos los almacenes vinculados del usuario
  useEffect(() => {
    if (!isAppEnvironment || !user?.id || !spacesLoaded) return;
    const token = pushTokenRef.current || getLatestPushToken();
    if (!token) return;
    syncSpacesPushTokens({
      spaces,
      prefsMap: spaceNotifPrefs,
      userId: user.id,
      token,
      platform: Capacitor.getPlatform?.() || 'android',
    });
  }, [isAppEnvironment, user?.id, spacesLoaded, spaces, spaceNotifPrefs]);

  const handleToggleSpaceNotifications = useCallback(
    async (targetSpaceId, nextEnabled) => {
      if (!targetSpaceId || !user?.id) return;
      if (nextEnabled && permissionsState.notifications !== 'granted') {
        const perm = await requestNotificationPermission().catch(() => 'prompt');
        setPermissionsState((prev) => ({
          ...prev,
          notifications: perm || prev.notifications,
        }));
      }

      const nextMap = {
        ...spaceNotifPrefsRef.current,
        [targetSpaceId]: Boolean(nextEnabled),
      };
      setSpaceNotifPrefs(nextMap);
      writeCachedSpaceNotificationPrefs(user.id, nextMap);

      const token = pushTokenRef.current || getLatestPushToken() || '';
      await setSpaceNotificationPreference({
        spaceId: targetSpaceId,
        userId: user.id,
        enabled: Boolean(nextEnabled),
        token,
        platform: Capacitor.getPlatform?.() || 'android',
      });

      const sp = spaces.find((s) => s.id === targetSpaceId);
      const spName = sp?.name || 'almacén';
      showToast(
        nextEnabled
          ? `Notificaciones activadas para ${spName}`
          : `Notificaciones silenciadas para ${spName}`
      );
    },
    [user?.id, permissionsState.notifications, spaces, showToast]
  );

  const handleRetryCameraPermission = useCallback(async () => {
    const status = await requestCameraPermission();
    setPermissionsState((prev) => ({ ...prev, camera: status }));
    return status;
  }, []);

  // 2. Cargar almacenes reales desde Supabase (`vizo_spaces`) dependiendo de user?.id
  const userId = user?.id || null;
  useEffect(() => {
    if (!isAppEnvironment || !userId) {
      setSpaces([]);
      setActiveSpace(null);
      setSpacesLoaded(false);
      return;
    }

    let active = true;

    async function loadSpaces() {
      setSpaceNotifPrefs(readCachedSpaceNotificationPrefs(userId));

      const cachedList = readCachedUserSpaces(userId);
      if (cachedList.length > 0 && active) {
        setSpaces(cachedList);
        const savedId = localStorage.getItem(ACTIVE_SPACE_ID_KEY);
        const cachedSelected =
          cachedList.find((s) => s.id === savedId) || cachedList[0] || null;
        setActiveSpace((prev) => prev || cachedSelected);
      }

      try {
        const [list, syncedPrefs] = await Promise.all([
          fetchUserSpaces({ id: userId }),
          fetchSpaceNotificationPrefs(userId, getLatestPushToken() || ''),
        ]);
        if (!active) return;
        setSpaceNotifPrefs(syncedPrefs);
        setSpaces(list);
        writeCachedUserSpaces(userId, list);

        const savedSpaceId = localStorage.getItem(ACTIVE_SPACE_ID_KEY);
        const selected =
          list.find((s) => s.id === savedSpaceId) || list[0] || null;
        setActiveSpace(selected);
      } catch {
        if (!active) return;
        // Conservar snapshot en caché si falla la red
        if (cachedList.length === 0) {
          setSpaces((prev) => prev);
        }
      } finally {
        if (active) setSpacesLoaded(true);
      }
    }

    loadSpaces();
    return () => {
      active = false;
    };
  }, [isAppEnvironment, userId]);

  // 3. Cargar productos y pedidos reales + Supabase Realtime (pedidos + inventario)
  useEffect(() => {
    const spaceId = activeSpace?.id;
    if (!isAppEnvironment || !spaceId) {
      setProducts([]);
      setOrders([]);
      setPendingOfflineCount(0);
      setActivityEntries([]);
      return;
    }

    let active = true;

    try {
      localStorage.setItem(ACTIVE_SPACE_ID_KEY, spaceId);
    } catch {
      // Ignorar
    }

    setPendingOfflineCount(readOfflineQueue(spaceId).length);
    setActivityEntries(readActivityLog(spaceId));

    const cachedSnapshot = readCachedSpaceData(spaceId);
    if (cachedSnapshot && active) {
      setProducts(cachedSnapshot.products);
      setOrders(cachedSnapshot.orders);
    } else if (active) {
      setProducts([]);
      setOrders([]);
    }

    async function loadSpaceData() {
      try {
        if (offlineFlushFnRef.current) {
          await offlineFlushFnRef.current(spaceId);
        }
        const [prdList, ordList] = await Promise.all([
          fetchSpaceProducts(spaceId),
          fetchSpaceOrders(spaceId),
        ]);
        if (!active) return;

        const offlinePendingOrders = new Map(
          readOfflineQueue(spaceId)
            .filter((item) => item.type === 'order_status')
            .map((item) => [item.orderId, item])
        );

        setProducts((prev) => {
          const serverIds = new Set(prdList.map((r) => r.id));
          const next = prdList.map((serverItem) => {
            const localItem = prev.find((p) => p.id === serverItem.id);
            if (!localItem) return serverItem;

            const hasPendingStock = hasPendingStockForProduct(serverItem.id);
            const pendingEdits = pendingProductEditsRef.current.get(
              serverItem.id
            );
            if (!hasPendingStock && !pendingEdits) return serverItem;

            const merged = {
              ...serverItem,
              ...(hasPendingStock ? { stock: localItem.stock } : {}),
            };
            if (pendingEdits) {
              for (const key of Object.keys(pendingEdits)) {
                if (key in localItem) {
                  merged[key] = localItem[key];
                }
              }
            }
            return merged;
          });

          for (const localItem of prev) {
            if (
              pendingCreatePromisesRef.current.has(localItem.id) &&
              !serverIds.has(localItem.id)
            ) {
              next.unshift(localItem);
            }
          }

          scheduleWriteCachedSpaceData(spaceId);
          return next;
        });

        setOrders(
          offlinePendingOrders.size > 0
            ? ordList.map((o) => {
                const pendingOrd = offlinePendingOrders.get(o.id);
                return pendingOrd
                  ? { ...o, status: pendingOrd.nextStatus }
                  : o;
              })
            : ordList
        );
      } catch {
        // Mantener el snapshot válido en pantalla ante fallos temporales de red
      }
    }

    loadSpaceData();

    const unsubscribe = subscribeToSpaceRealtime(spaceId, {
      onNewOrder: (incomingOrder) => {
        setOrders((prev) => {
          const exists = prev.some((o) => o.id === incomingOrder.id);
          if (exists) return prev;
          const next = [incomingOrder, ...prev];
          scheduleWriteCachedSpaceData(spaceId);
          return next;
        });
        if (!isSpaceNotificationEnabled(spaceNotifPrefsRef.current, spaceId)) {
          return;
        }
        if (!tryClaimOrderNotification(incomingOrder.id)) {
          return;
        }
        triggerNewOrderAlert();
        notifyNewOrder(incomingOrder);
        showToast(
          `Nuevo pedido de ${incomingOrder.customer_name || 'Cliente'}`
        );
      },
      onOrderUpdated: (updatedOrder) => {
        setOrders((prev) => {
          const next = prev.map((o) =>
            o.id === updatedOrder.id ? { ...o, ...updatedOrder } : o
          );
          scheduleWriteCachedSpaceData(spaceId);
          return next;
        });
      },
      onProductUpserted: (rawUpserted, meta = {}) => {
        if (!rawUpserted?.id) return;
        setProducts((prev) => {
          const existing = prev.find((p) => p.id === rawUpserted.id);
          const hasPendingStock = hasPendingStockForProduct(rawUpserted.id);
          const pendingEdits = pendingProductEditsRef.current.get(
            rawUpserted.id
          );

          // Si solo cambió stock / updated_at, evitar hydrateProductWithEmbeddings y saveCachedProductEmbeddings
          if (
            meta?.eventType === 'UPDATE' &&
            existing &&
            isProductStockOnlyPatch(existing, rawUpserted)
          ) {
            const next = prev.map((p) => {
              if (p.id !== rawUpserted.id) return p;
              return {
                ...p,
                ...(hasPendingStock ? {} : { stock: rawUpserted.stock }),
                updated_at: rawUpserted.updated_at || p.updated_at,
              };
            });
            scheduleWriteCachedSpaceData(spaceId);
            return next;
          }

          const upsertedProduct = hydrateProductWithEmbeddings(rawUpserted);
          let next;
          if (existing) {
            const merged = {
              ...existing,
              ...upsertedProduct,
              ...(hasPendingStock ? { stock: existing.stock } : {}),
            };
            if (pendingEdits) {
              for (const key of Object.keys(pendingEdits)) {
                if (key in existing) {
                  merged[key] = existing[key];
                }
              }
            }
            next = prev.map((p) =>
              p.id === upsertedProduct.id ? merged : p
            );
          } else {
            next = [upsertedProduct, ...prev];
          }

          scheduleWriteCachedSpaceData(spaceId);
          return next;
        });
      },
      onProductDeleted: (deletedId) => {
        setProducts((prev) => {
          const next = prev.filter((p) => p.id !== deletedId);
          scheduleWriteCachedSpaceData(spaceId);
          return next;
        });
      },
      onSubscribed: (isReconnect) => {
        // Re-sincronizar cola offline y estado remoto al reconectar Realtime
        if (active && offlineFlushFnRef.current) {
          offlineFlushFnRef.current(spaceId).then((flushedAny) => {
            if ((flushedAny || isReconnect) && active) {
              loadSpaceData();
            }
          });
        } else if (isReconnect && active) {
          loadSpaceData();
        }
      },
    });

    const handleOnlineReconnect = () => {
      if (!active) return;
      if (offlineFlushFnRef.current) {
        offlineFlushFnRef.current(spaceId).then((flushedAny) => {
          if (flushedAny && active) {
            loadSpaceData();
          }
        });
      }
    };
    window.addEventListener('online', handleOnlineReconnect);

    return () => {
      active = false;
      window.removeEventListener('online', handleOnlineReconnect);
      cancelScheduledCacheWrite();
      unsubscribe();
    };
  }, [
    isAppEnvironment,
    activeSpace?.id,
    showToast,
    hasPendingStockForProduct,
    scheduleWriteCachedSpaceData,
    cancelScheduledCacheWrite,
  ]);

  const handleDeleteSpace = useCallback(
    async (spaceId) => {
      await deleteSpace(spaceId, {
        activeSpaceStorageKey: ACTIVE_SPACE_ID_KEY,
      });

      const remaining = spaces.filter((s) => s.id !== spaceId);
      setSpaces(remaining);
      if (userId) {
        writeCachedUserSpaces(userId, remaining);
      }

      if (remaining.length > 0) {
        const nextSpace = remaining[0];
        setActiveSpace(nextSpace);
        showToast(`Espacio eliminado • Cambiado a ${nextSpace.name}`);
      } else {
        setActiveSpace(null);
        setProducts([]);
        setOrders([]);
        setSpacesLoaded(true);
        setActiveTab('escaner');
        showToast('Espacio eliminado');
      }
    },
    [spaces, userId, showToast]
  );

  const handleSaveAllowedDomain = useCallback(
    async (domain) => {
      if (!activeSpace) return;
      try {
        const updated = await updateSpaceAllowedDomain(activeSpace.id, domain);
        if (updated) {
          setActiveSpace(updated);
          setSpaces((prev) =>
            prev.map((s) => (s.id === updated.id ? updated : s))
          );
        }
      } catch (err) {
        showToast(err?.message || 'Error al guardar dominio');
      }
    },
    [activeSpace, showToast]
  );

  const waitPendingCreate = useCallback(async (productId) => {
    if (!productId) return false;
    const pendingPromise = pendingCreatePromisesRef.current.get(productId);
    if (!pendingPromise) return true;
    const ok = await pendingPromise;
    return Boolean(ok);
  }, []);

  const flushOfflineQueue = useCallback(
    async (targetSpaceId = activeSpaceIdRef.current) => {
      if (!targetSpaceId || offlineFlushInFlightRef.current) return false;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        return false;
      }

      const snapshot = readOfflineQueue(targetSpaceId);
      if (snapshot.length === 0) {
        if (targetSpaceId === activeSpaceIdRef.current) {
          setPendingOfflineCount(0);
        }
        return false;
      }

      offlineFlushInFlightRef.current = true;
      let flushedAny = false;

      try {
        for (const item of snapshot) {
          if (item.type === 'stock_delta') {
            const canProceed = await waitPendingCreate(item.productId);
            if (!canProceed) {
              removeOfflineMutation(targetSpaceId, item.id);
              continue;
            }
            try {
              await adjustProductStock(item.productId, item.delta);
              removeOfflineMutation(targetSpaceId, item.id);
              flushedAny = true;
            } catch (err) {
              if (isLikelyNetworkError(err)) {
                break;
              }
              // Error lógico permanente (ej. producto eliminado): descartar para destrabar cola
              removeOfflineMutation(targetSpaceId, item.id);
            }
          } else if (item.type === 'order_status') {
            try {
              await dispatchOrderAndDeductStock(
                item.orderId,
                item.nextStatus,
                item.stockAdjustments || []
              );
              removeOfflineMutation(targetSpaceId, item.id);
              flushedAny = true;
            } catch (err) {
              if (isLikelyNetworkError(err)) {
                break;
              }
              removeOfflineMutation(targetSpaceId, item.id);
              showToast(err?.message || 'Un pedido offline requirió revisión');
            }
          }
        }
      } finally {
        offlineFlushInFlightRef.current = false;
        if (targetSpaceId === activeSpaceIdRef.current) {
          const remaining = readOfflineQueue(targetSpaceId).length;
          setPendingOfflineCount(remaining);
          if (flushedAny && remaining === 0) {
            showToast('Cambios offline sincronizados');
          }
        }
      }

      return flushedAny;
    },
    [waitPendingCreate, showToast]
  );

  offlineFlushFnRef.current = flushOfflineQueue;

  const openTrainWizard = useCallback(
    ({ product = null, initialSku = '', returnTab = null } = {}) => {
      setTrainWizardState((prev) => ({
        product: product || null,
        initialSku: initialSku || '',
        returnTab:
          returnTab ||
          (activeTab === 'aprender' ? prev.returnTab : activeTab) ||
          'escaner',
      }));
      setActiveTab('aprender');
    },
    [activeTab]
  );

  // Optimistic UI (0 ms) con UUID definitivo generado en cliente (cero temp_ y cero colisiones con Realtime)
  const handleRegisterProduct = useCallback(
    async (productPayload) => {
      if (!activeSpace) return null;
      const spaceId = activeSpace.id;
      const clientUuid = productPayload.id || generateClientUuid();
      const optimisticSamples = Array.isArray(productPayload.visual_samples)
        ? productPayload.visual_samples.filter(Boolean)
        : [];
      const optimisticProduct = {
        id: clientUuid,
        space_id: spaceId,
        sku: (productPayload.sku || `VZ-${Date.now().toString().slice(-4)}`)
          .trim()
          .toUpperCase(),
        name: (productPayload.name || '').trim(),
        category: (productPayload.category || 'General').trim(),
        price: Number(Number(productPayload.price || 0).toFixed(2)),
        stock: Math.max(0, Number.parseInt(productPayload.stock ?? 0, 10) || 0),
        image_url:
          productPayload.image_url || optimisticSamples[0]?.thumb || '',
        show_in_store: Boolean(productPayload.show_in_store ?? true),
        visual_samples: optimisticSamples,
        embedding: Array.isArray(productPayload.embedding)
          ? productPayload.embedding
          : [],
        ocr_keywords: Array.isArray(productPayload.ocr_keywords)
          ? productPayload.ocr_keywords
          : [],
        created_at: new Date().toISOString(),
      };

      setProducts((prev) => {
        const next = [optimisticProduct, ...prev];
        return next;
      });
      scheduleWriteCachedSpaceData(spaceId);

      const syncTask = (async () => {
        try {
          const created = await registerSpaceProduct(spaceId, {
            ...productPayload,
            id: clientUuid,
          });
          if (created?.id) {
            setProducts((prev) => {
              const next = prev.map((p) => {
                if (p.id !== created.id) return p;
                const hasPendingStock = hasPendingStockForProduct(created.id);
                const pendingEdits = pendingProductEditsRef.current.get(
                  created.id
                );
                const merged = {
                  ...created,
                  ...(hasPendingStock ? { stock: p.stock } : {}),
                };
                if (pendingEdits) {
                  for (const key of Object.keys(pendingEdits)) {
                    if (key in p) merged[key] = p[key];
                  }
                }
                return merged;
              });
              return next;
            });
            scheduleWriteCachedSpaceData(spaceId);
            return true;
          }
          return false;
        } catch (err) {
          setProducts((prev) => prev.filter((p) => p.id !== clientUuid));
          scheduleWriteCachedSpaceData(spaceId);
          pendingDeltaToSendRef.current.delete(clientUuid);
          inFlightStockRef.current.delete(clientUuid);
          pendingOrderStockCountRef.current.delete(clientUuid);
          pendingProductEditsRef.current.delete(clientUuid);
          showToast(err?.message || 'Error al guardar producto');
          return false;
        } finally {
          pendingCreatePromisesRef.current.delete(clientUuid);
        }
      })();

      pendingCreatePromisesRef.current.set(clientUuid, syncTask);
      return optimisticProduct;
    },
    [activeSpace, hasPendingStockForProduct, scheduleWriteCachedSpaceData, showToast]
  );

  // Optimistic UI (0 ms) al editar producto/huellas con rollback por campo (no destructivo)
  const handleUpdateProduct = useCallback(
    (productId, updates) => {
      const currentItem = productsRef.current.find((p) => p.id === productId);
      if (!currentItem || !updates || typeof updates !== 'object') return;

      const spaceId = activeSpace?.id;
      const updateKeys = Object.keys(updates);
      const prevFields = {};
      for (const k of updateKeys) {
        prevFields[k] = currentItem[k];
      }

      const opSeq = ++editSeqRef.current;
      const existingMap = pendingProductEditsRef.current.get(productId) || {};
      const nextEditMap = { ...existingMap };
      for (const k of updateKeys) {
        nextEditMap[k] = opSeq;
      }
      pendingProductEditsRef.current.set(productId, nextEditMap);

      setProducts((prev) =>
        prev.map((p) => (p.id === productId ? { ...p, ...updates } : p))
      );
      if (spaceId) scheduleWriteCachedSpaceData(spaceId);

      (async () => {
        const canProceed = await waitPendingCreate(productId);
        if (!canProceed) {
          const curEdits = pendingProductEditsRef.current.get(productId);
          if (curEdits) {
            for (const k of updateKeys) {
              if (curEdits[k] === opSeq) delete curEdits[k];
            }
            if (Object.keys(curEdits).length === 0) {
              pendingProductEditsRef.current.delete(productId);
            }
          }
          return;
        }

        try {
          const updated = await updateSpaceProduct(productId, updates);
          const curEdits = pendingProductEditsRef.current.get(productId) || {};
          const keysToApplyFromServer = new Set();
          for (const k of updateKeys) {
            if (curEdits[k] === opSeq) {
              delete curEdits[k];
              keysToApplyFromServer.add(k);
            }
          }
          if (Object.keys(curEdits).length === 0) {
            pendingProductEditsRef.current.delete(productId);
          }

          if (updated) {
            setProducts((prev) => {
              const hasPendingStock = hasPendingStockForProduct(productId);
              return prev.map((p) => {
                if (p.id !== productId) return p;
                const merged = { ...p };
                for (const [k, val] of Object.entries(updated)) {
                  if (k === 'stock' && hasPendingStock) continue;
                  if (curEdits[k] && !keysToApplyFromServer.has(k)) continue;
                  merged[k] = val;
                }
                return merged;
              });
            });
            if (spaceId) scheduleWriteCachedSpaceData(spaceId);
          }
        } catch (err) {
          const curEdits = pendingProductEditsRef.current.get(productId) || {};
          const rollbackPatch = {};
          for (const k of updateKeys) {
            if (curEdits[k] === opSeq) {
              delete curEdits[k];
              rollbackPatch[k] = prevFields[k];
            }
          }
          if (Object.keys(curEdits).length === 0) {
            pendingProductEditsRef.current.delete(productId);
          }

          if (Object.keys(rollbackPatch).length > 0) {
            setProducts((prev) =>
              prev.map((p) =>
                p.id === productId ? { ...p, ...rollbackPatch } : p
              )
            );
            if (spaceId) scheduleWriteCachedSpaceData(spaceId);
          }
          showToast(err?.message || 'Error al actualizar producto');
        }
      })();
    },
    [
      activeSpace?.id,
      waitPendingCreate,
      hasPendingStockForProduct,
      scheduleWriteCachedSpaceData,
      showToast,
    ]
  );

  // Coalescing de ráfagas +1 / -1 por producto: envío inmediato en 1er toque y delta neto acumulado al resolver
  const flushPendingStockForProduct = useCallback(
    async (productId, spaceId) => {
      if (inFlightStockRef.current.has(productId)) return;
      inFlightStockRef.current.set(productId, true);

      try {
        while (true) {
          const queued = pendingDeltaToSendRef.current.get(productId);
          if (!queued) break;
          pendingDeltaToSendRef.current.delete(productId);

          const { deltaSum, appliedSum, waiters } = queued;
          if (deltaSum === 0) {
            for (const w of waiters) w.resolve(null);
            continue;
          }

          const canProceed = await waitPendingCreate(productId);
          if (!canProceed) {
            for (const w of waiters) w.resolve(null);
            continue;
          }

          try {
            const updated = await adjustProductStock(productId, deltaSum);
            const stillSameSpace =
              !spaceId || spaceId === activeSpaceIdRef.current;

            if (stillSameSpace) {
              const morePendingDelta =
                pendingDeltaToSendRef.current.get(productId)?.deltaSum || 0;
              const orderPending =
                pendingOrderStockCountRef.current.get(productId) || 0;
              const hasOfflineStockPending = spaceId
                ? readOfflineQueue(spaceId).some(
                    (item) =>
                      item.type === 'stock_delta' &&
                      item.productId === productId
                  )
                : false;

              if (
                updated &&
                morePendingDelta === 0 &&
                orderPending === 0 &&
                !hasOfflineStockPending
              ) {
                setProducts((prev) =>
                  prev.map((p) =>
                    p.id === productId
                      ? {
                          ...p,
                          stock: updated.stock,
                          updated_at: updated.updated_at || p.updated_at,
                        }
                      : p
                  )
                );
                if (spaceId) scheduleWriteCachedSpaceData(spaceId);
              } else if (hasOfflineStockPending && spaceId && offlineFlushFnRef.current) {
                offlineFlushFnRef.current(spaceId);
              }
            }

            for (const w of waiters) w.resolve(updated || null);
          } catch (err) {
            const stillSameSpace =
              !spaceId || spaceId === activeSpaceIdRef.current;
            if (isLikelyNetworkError(err) && spaceId) {
              const targetProd = productsRef.current.find(
                (p) => p.id === productId
              );
              const nextQueue = enqueueOfflineMutation(spaceId, {
                type: 'stock_delta',
                productId,
                productName: targetProd?.name || null,
                delta: deltaSum,
              });
              if (stillSameSpace) {
                setPendingOfflineCount(nextQueue.length);
              }
              for (const w of waiters) {
                w.resolve({ offlineQueued: true, delta: deltaSum });
              }
            } else {
              if (stillSameSpace && appliedSum !== 0) {
                setProducts((prev) =>
                  prev.map((p) =>
                    p.id === productId
                      ? {
                          ...p,
                          stock: Math.max(0, Number(p.stock || 0) - appliedSum),
                        }
                      : p
                  )
                );
                if (spaceId) scheduleWriteCachedSpaceData(spaceId);
              }
              showToast(err?.message || 'Error al ajustar stock');
              for (const w of waiters) w.reject(err);
            }
          }
        }
      } finally {
        inFlightStockRef.current.delete(productId);
        if (pendingDeltaToSendRef.current.has(productId)) {
          flushPendingStockForProduct(productId, spaceId);
        }
      }
    },
    [waitPendingCreate, scheduleWriteCachedSpaceData, showToast]
  );

  const handleAdjustStockDelta = useCallback(
    (productId, delta, meta = {}) => {
      const safeDelta = Number.parseInt(delta, 10) || 0;
      const currentItem = productsRef.current.find((p) => p.id === productId);
      if (!currentItem || safeDelta === 0) return Promise.resolve(null);

      const spaceId = activeSpace?.id;
      const prevStock = Number(currentItem.stock || 0);
      const nextStock = Math.max(0, prevStock + safeDelta);
      const actualAppliedDelta = nextStock - prevStock;

      setProducts((prev) =>
        prev.map((p) =>
          p.id === productId
            ? { ...p, stock: Math.max(0, Number(p.stock || 0) + safeDelta) }
            : p
        )
      );
      if (spaceId) {
        scheduleWriteCachedSpaceData(spaceId);
        if (meta?.isUndo) {
          setActivityEntries(
            revertLastActivityForProduct(spaceId, productId, meta.undoDelta)
          );
        } else if (!meta?.skipActivity && actualAppliedDelta !== 0) {
          const isOffline =
            typeof navigator !== 'undefined' && navigator.onLine === false;
          setActivityEntries(
            appendActivityEntry(spaceId, {
              productId,
              productName: currentItem.name || 'Producto',
              sku: currentItem.sku || null,
              delta: actualAppliedDelta,
              source: meta?.source || 'scanner',
              offlinePending: isOffline,
            })
          );
        }
      }

      return new Promise((resolve, reject) => {
        const existing = pendingDeltaToSendRef.current.get(productId) || {
          deltaSum: 0,
          appliedSum: 0,
          waiters: [],
        };
        existing.deltaSum += safeDelta;
        existing.appliedSum += actualAppliedDelta;
        existing.waiters.push({ resolve, reject });
        pendingDeltaToSendRef.current.set(productId, existing);

        if (!inFlightStockRef.current.has(productId)) {
          flushPendingStockForProduct(productId, spaceId);
        }
      });
    },
    [activeSpace?.id, scheduleWriteCachedSpaceData, flushPendingStockForProduct]
  );

  const handleReinforceProductScan = useCallback(
    async (product, scanEmbedding) => {
      if (!product?.id) return;
      const canProceed = await waitPendingCreate(product.id);
      if (!canProceed) return;

      const liveProduct =
        productsRef.current.find((p) => p.id === product.id) || product;
      if (!liveProduct?.id) return;

      const spaceId = activeSpace?.id;
      try {
        await reinforceProductFromScan(liveProduct, scanEmbedding, {
          onLocalPatch: ({ patch, changed }) => {
            if (!changed || !patch) return;
            setProducts((prev) =>
              prev.map((p) =>
                p.id === liveProduct.id ? { ...p, ...patch } : p
              )
            );
            if (spaceId) scheduleWriteCachedSpaceData(spaceId);
          },
        });
      } catch {
        // El refuerzo es en segundo plano; no interrumpir operación en cámara
      }
    },
    [activeSpace?.id, waitPendingCreate, scheduleWriteCachedSpaceData]
  );

  const handleDeleteProduct = useCallback(
    async (productId) => {
      const deletedIdx = productsRef.current.findIndex(
        (p) => p.id === productId
      );
      const deletedItem =
        deletedIdx >= 0 ? productsRef.current[deletedIdx] : null;
      const spaceId = activeSpace?.id;

      setProducts((prev) => prev.filter((p) => p.id !== productId));
      if (spaceId) scheduleWriteCachedSpaceData(spaceId);

      const canProceed = await waitPendingCreate(productId);
      if (!canProceed) {
        showToast('Producto eliminado');
        return;
      }

      try {
        await deleteProduct(productId, { spaceId });
        showToast('Producto eliminado');
      } catch (err) {
        if (deletedItem) {
          setProducts((prev) => {
            if (prev.some((p) => p.id === productId)) return prev;
            const next = [...prev];
            const insertAt = Math.min(Math.max(0, deletedIdx), next.length);
            next.splice(insertAt, 0, deletedItem);
            return next;
          });
          if (spaceId) scheduleWriteCachedSpaceData(spaceId);
        }
        showToast(err?.message || 'Error al eliminar producto');
        throw err;
      }
    },
    [activeSpace?.id, waitPendingCreate, scheduleWriteCachedSpaceData, showToast]
  );

  // Optimistic UI (0 ms) + RPC transaccional dispatch_order_and_deduct_stock con rollback por ítem
  const handleUpdateOrderStatus = useCallback(
    (orderId, nextStatus) => {
      const prevOrder = ordersRef.current.find((o) => o.id === orderId);
      if (!prevOrder) return;

      const spaceId = activeSpace?.id;
      const prevStatus = prevOrder.status || 'Pendiente';
      const prevUpdatedAt = prevOrder.updated_at;
      if (prevStatus === nextStatus) return;

      const shouldDeduct =
        prevStatus === 'Pendiente' &&
        nextStatus !== 'Pendiente' &&
        nextStatus !== 'Anulado';
      const shouldRestore =
        (prevStatus === 'Preparando' || prevStatus === 'Enviado') &&
        nextStatus === 'Anulado';

      const stockAdjustmentsMap = new Map();
      if (shouldDeduct || shouldRestore) {
        let items = prevOrder.items;
        if (typeof items === 'string') {
          try {
            items = JSON.parse(items);
          } catch {
            items = [];
          }
        }
        if (Array.isArray(items)) {
          const currentProducts = productsRef.current;
          const sign = shouldDeduct ? -1 : 1;
          for (const item of items) {
            if (!item || typeof item !== 'object') continue;
            const qty = Math.max(
              1,
              Number(item.qty ?? item.quantity ?? 1) || 1
            );
            const itemName = String(item.name || '').trim().toLowerCase();
            const itemSku = String(item.sku || '').trim().toUpperCase();
            const match = currentProducts.find(
              (p) =>
                (item.product_id && p.id === item.product_id) ||
                (item.id && p.id === item.id) ||
                (itemSku && String(p.sku || '').toUpperCase() === itemSku) ||
                (itemName &&
                  String(p.name || '').trim().toLowerCase() === itemName)
            );
            if (match?.id) {
              stockAdjustmentsMap.set(
                match.id,
                (stockAdjustmentsMap.get(match.id) || 0) + sign * qty
              );
            }
          }
        }
      }

      const stockAdjustments = [];
      for (const [pid, delta] of stockAdjustmentsMap.entries()) {
        if (!delta) continue;
        const prod = productsRef.current.find((p) => p.id === pid);
        const prevStock = Number(prod?.stock || 0);
        const nextStock = Math.max(0, prevStock + delta);
        const actualAppliedDelta = nextStock - prevStock;
        stockAdjustments.push({
          productId: pid,
          delta,
          actualAppliedDelta,
        });

        pendingOrderStockCountRef.current.set(
          pid,
          (pendingOrderStockCountRef.current.get(pid) || 0) + 1
        );
      }

      const deltaByProductId = new Map(
        stockAdjustments.map((a) => [a.productId, a.delta])
      );

      setOrders((prev) =>
        prev.map((o) =>
          o.id === orderId
            ? { ...o, status: nextStatus, updated_at: new Date().toISOString() }
            : o
        )
      );

      if (deltaByProductId.size > 0) {
        setProducts((prev) =>
          prev.map((p) => {
            const delta = deltaByProductId.get(p.id);
            return delta
              ? { ...p, stock: Math.max(0, Number(p.stock || 0) + delta) }
              : p;
          })
        );
      }

      if (spaceId) {
        scheduleWriteCachedSpaceData(spaceId);
        if (stockAdjustments.length > 0) {
          let nextLog = null;
          for (const adj of stockAdjustments) {
            if (!adj.actualAppliedDelta) continue;
            const prod = productsRef.current.find((p) => p.id === adj.productId);
            nextLog = appendActivityEntry(spaceId, {
              productId: adj.productId,
              productName: prod?.name || 'Producto',
              sku: prod?.sku || null,
              delta: adj.actualAppliedDelta,
              source: 'despacho',
              note: prevOrder.order_code
                ? `Pedido ${prevOrder.order_code}`
                : 'Despacho pedido',
              offlinePending:
                typeof navigator !== 'undefined' && navigator.onLine === false,
            });
          }
          if (nextLog) setActivityEntries(nextLog);
        }
      }

      const prevOrderQueue = orderQueuesRef.current.get(orderId) || Promise.resolve();
      const orderTask = prevOrderQueue
        .catch(() => {})
        .then(async () => {
          try {
            const result = await dispatchOrderAndDeductStock(
              orderId,
              nextStatus,
              stockAdjustments
            );

            const isLatestOrderTask =
              orderQueuesRef.current.get(orderId) === orderTask;
            if (result?.order && isLatestOrderTask) {
              setOrders((prev) =>
                prev.map((o) =>
                  o.id === orderId ? { ...o, ...result.order } : o
                )
              );
            }

            const updatedMap = new Map(
              (result?.updated_stocks || [])
                .filter((u) => u?.id)
                .map((u) => [u.id, u])
            );

            if (stockAdjustments.length > 0) {
              setProducts((prev) =>
                prev.map((p) => {
                  const adj = stockAdjustments.find(
                    (a) => a.productId === p.id
                  );
                  if (!adj) return p;

                  const prevOrderCnt =
                    pendingOrderStockCountRef.current.get(p.id) || 1;
                  const remainingOrderCount = Math.max(0, prevOrderCnt - 1);
                  if (remainingOrderCount === 0) {
                    pendingOrderStockCountRef.current.delete(p.id);
                  } else {
                    pendingOrderStockCountRef.current.set(
                      p.id,
                      remainingOrderCount
                    );
                  }

                  const hasOtherStockPending =
                    remainingOrderCount > 0 ||
                    inFlightStockRef.current.has(p.id) ||
                    (pendingDeltaToSendRef.current.get(p.id)?.deltaSum || 0) !==
                      0;

                  const serverStockRow = updatedMap.get(p.id);
                  if (hasOtherStockPending) {
                    return p;
                  }
                  if (serverStockRow) {
                    return {
                      ...p,
                      stock: serverStockRow.stock,
                      updated_at: serverStockRow.updated_at || p.updated_at,
                    };
                  }
                  if (result?.already_updated) {
                    return {
                      ...p,
                      stock: Math.max(
                        0,
                        Number(p.stock || 0) - adj.actualAppliedDelta
                      ),
                    };
                  }
                  return p;
                })
              );
            }
            if (spaceId) scheduleWriteCachedSpaceData(spaceId);
          } catch (err) {
            if (isLikelyNetworkError(err) && spaceId) {
              if (stockAdjustments.length > 0) {
                for (const adj of stockAdjustments) {
                  const prevOrderCnt =
                    pendingOrderStockCountRef.current.get(adj.productId) || 1;
                  const remainingOrderCount = Math.max(0, prevOrderCnt - 1);
                  if (remainingOrderCount === 0) {
                    pendingOrderStockCountRef.current.delete(adj.productId);
                  } else {
                    pendingOrderStockCountRef.current.set(
                      adj.productId,
                      remainingOrderCount
                    );
                  }
                }
              }
              const nextQueue = enqueueOfflineMutation(spaceId, {
                type: 'order_status',
                orderId,
                nextStatus,
                stockAdjustments,
              });
              if (spaceId === activeSpaceIdRef.current) {
                setPendingOfflineCount(nextQueue.length);
              }
              scheduleWriteCachedSpaceData(spaceId);
              showToast('Sin conexión • Cambio guardado para sincronizar');
              return;
            }

            setOrders((prev) =>
              prev.map((o) =>
                o.id === orderId
                  ? { ...o, status: prevStatus, updated_at: prevUpdatedAt }
                  : o
              )
            );

            if (stockAdjustments.length > 0) {
              const adjMap = new Map(
                stockAdjustments.map((a) => [a.productId, a.actualAppliedDelta])
              );
              setProducts((prev) =>
                prev.map((p) => {
                  if (!adjMap.has(p.id)) return p;
                  const applied = adjMap.get(p.id);
                  const prevOrderCnt =
                    pendingOrderStockCountRef.current.get(p.id) || 1;
                  const remainingOrderCount = Math.max(0, prevOrderCnt - 1);
                  if (remainingOrderCount === 0) {
                    pendingOrderStockCountRef.current.delete(p.id);
                  } else {
                    pendingOrderStockCountRef.current.set(
                      p.id,
                      remainingOrderCount
                    );
                  }
                  return {
                    ...p,
                    stock: Math.max(0, Number(p.stock || 0) - applied),
                  };
                })
              );
            }

            if (spaceId) scheduleWriteCachedSpaceData(spaceId);
            showToast(err?.message || 'Error al actualizar pedido');
          }
        })
        .finally(() => {
          if (orderQueuesRef.current.get(orderId) === orderTask) {
            orderQueuesRef.current.delete(orderId);
          }
        });

      orderQueuesRef.current.set(orderId, orderTask);
    },
    [activeSpace?.id, scheduleWriteCachedSpaceData, showToast]
  );

  const activeDeliveriesCount = useMemo(
    () =>
      orders.filter(
        (o) =>
          o.status === 'Pendiente' ||
          o.status === 'Preparando' ||
          o.status === 'Enviado'
      ).length,
    [orders]
  );

  // Si no es entorno de App autorizado, mostrar únicamente WebLockedScreen (después de todos los hooks)
  if (!isAppEnvironment) {
    return <WebLockedScreen onUnlock={() => setIsAppEnvironment(true)} />;
  }

  const handleAuthenticated = (loggedUser) => {
    setUser(loggedUser);
  };

  const handleSignOut = async () => {
    cancelScheduledCacheWrite();
    clearOrderNotificationDedupe();
    const tokenToRemove = pushTokenRef.current || getLatestPushToken();
    if (tokenToRemove) {
      await removeDevicePushToken(tokenToRemove, user?.id).catch(() => {});
    }
    pushTokenRef.current = null;
    userIdRef.current = null;
    clearCachedPushToken();
    clearDeliveredPushNotifications();
    await supabase.auth.signOut();
    clearAllOfflineCaches(ACTIVE_SPACE_ID_KEY);
    pendingCreatePromisesRef.current.clear();
    inFlightStockRef.current.clear();
    pendingDeltaToSendRef.current.clear();
    pendingOrderStockCountRef.current.clear();
    orderQueuesRef.current.clear();
    pendingProductEditsRef.current.clear();
    setUser(null);
    setSpaces([]);
    setActiveSpace(null);
    setSpaceNotifPrefs({});
    setProducts([]);
    setOrders([]);
    setPendingOfflineCount(0);
    setActivityEntries([]);
    setSpacesLoaded(false);
  };

  const handleCreateSpace = async ({ name, location }) => {
    if (spaces.length >= MAX_SPACES_PER_USER) {
      throw new Error(
        `Has alcanzado el límite máximo de ${MAX_SPACES_PER_USER} almacenes por usuario.`
      );
    }
    const created = await createWarehouseSpace({
      name,
      location: location || 'Principal',
      user,
    });
    setSpaces((prev) => {
      const next = [created, ...prev.filter((s) => s.id !== created.id)];
      if (userId) writeCachedUserSpaces(userId, next);
      return next;
    });
    setActiveSpace(created);
    setProducts([]);
    setOrders([]);
    showToast(`${created.name} creado`);
  };

  const handleJoinSpace = async ({ joinCode }) => {
    const cleanCode = (joinCode || '').trim().toUpperCase();
    const alreadyMember = spaces.some(
      (s) =>
        (s.join_code || s.warehouse_code || '').trim().toUpperCase() ===
        cleanCode
    );
    if (!alreadyMember && spaces.length >= MAX_SPACES_PER_USER) {
      throw new Error(
        `Has alcanzado el límite máximo de ${MAX_SPACES_PER_USER} almacenes por usuario.`
      );
    }
    const joined = await joinWarehouseSpace({ joinCode: cleanCode, user });
    setSpaces((prev) => {
      const next = [joined, ...prev.filter((s) => s.id !== joined.id)];
      if (userId) writeCachedUserSpaces(userId, next);
      return next;
    });
    setActiveSpace(joined);
    showToast(`Conectado a ${joined.name}`);
  };

  const handleOnboardingSubmit = async (e) => {
    e.preventDefault();
    if (onboardingBusy) return;
    setOnboardingError('');
    setOnboardingBusy(true);

    try {
      if (onboardingMode === 'create') {
        if (!newBusinessName.trim()) return;
        await handleCreateSpace({
          name: newBusinessName.trim(),
          location: 'Principal',
        });
      } else {
        if (!joinCodeValue.trim()) return;
        await handleJoinSpace({
          joinCode: joinCodeValue.trim().toUpperCase(),
        });
      }
      setOnboardingModalOpen(false);
    } catch (err) {
      setOnboardingError(err?.message || 'No se pudo completar la operación.');
    } finally {
      setOnboardingBusy(false);
    }
  };

  return (
    <div className="min-h-[100dvh] w-full bg-[#050505] text-white">
      <div className="max-w-md mx-auto min-h-screen h-[100dvh] border-x border-white/[0.06] bg-[#050505] flex flex-col relative overflow-hidden">
        {booting ? (
          <SplashScreen />
        ) : !user ? (
          <div className="flex-1 overflow-y-auto no-scrollbar">
            <AuthScreen onAuthenticated={handleAuthenticated} />
          </div>
        ) : spacesLoaded && !activeSpace ? (
          /* Estado vacío real: Sin almacenes */
          <div className="flex-1 flex flex-col items-center justify-center px-6 text-center bg-[#050505] pt-safe pb-safe">
            <VizoLogo
              variant="full"
              className="w-56 sm:w-64 max-w-[74vw] mx-auto h-auto object-contain mb-6"
            />

            <h1 className="text-xl sm:text-2xl font-bold text-white tracking-tight max-w-[270px]">
              Empieza a controlar tu inventario
            </h1>
            <p className="text-xs sm:text-sm text-[#8E8E93] mt-2 max-w-[260px]">
              Crea tu almacén o únete al de tu equipo para gestionar productos y pedidos en tiempo real.
            </p>

            <div className="mt-7 w-full max-w-[290px] space-y-3 rounded-3xl bg-[#111114] border border-white/10 p-4">
              <button
                type="button"
                onClick={() => {
                  setOnboardingMode('create');
                  setNewBusinessName('');
                  setOnboardingError('');
                  setOnboardingModalOpen(true);
                }}
                className="w-full min-h-[48px] py-3 rounded-2xl bg-[#10B981] hover:bg-[#13C27B] active:scale-[0.98] text-black font-semibold text-sm shadow-[0_6px_20px_rgba(16,185,129,0.25)] transition"
              >
                Crear mi almacén
              </button>

              <button
                type="button"
                onClick={() => {
                  setOnboardingMode('join');
                  setJoinCodeValue('');
                  setOnboardingError('');
                  setOnboardingModalOpen(true);
                }}
                className="w-full min-h-[48px] py-3 rounded-2xl bg-[#1A1A1E] border border-white/10 hover:border-white/20 text-white font-medium text-sm transition"
              >
                Unirme con código
              </button>
            </div>

            {onboardingModalOpen && (
              <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/90 p-5">
                <div className="w-full max-w-sm max-h-[90dvh] overflow-y-auto no-scrollbar rounded-3xl bg-[#121215] border border-white/[0.08] p-6 shadow-2xl space-y-4 text-left animate-sheet-up">
                  <div className="flex items-center justify-between">
                    <h3 className="text-base font-semibold text-white">
                      {onboardingMode === 'create'
                        ? 'Crear mi almacén'
                        : 'Unirme con código'}
                    </h3>
                    <button
                      type="button"
                      onClick={() => setOnboardingModalOpen(false)}
                      aria-label="Cerrar"
                      className="w-11 h-11 rounded-full bg-[#1A1A1E] border border-white/[0.06] flex items-center justify-center text-[#8E8E93] hover:text-white"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>

                  <form onSubmit={handleOnboardingSubmit} className="space-y-4">
                    {onboardingMode === 'create' ? (
                      <input
                        type="text"
                        required
                        autoFocus
                        value={newBusinessName}
                        onChange={(e) => setNewBusinessName(e.target.value)}
                        placeholder="Nombre de tu negocio"
                        className="w-full min-h-[46px] px-4 py-3 rounded-2xl bg-[#1A1A1E] border border-white/[0.06] text-sm text-white placeholder:text-[#8E8E93] focus:outline-none focus:ring-2 focus:ring-[#10B981]/50"
                      />
                    ) : (
                      <input
                        type="text"
                        required
                        autoFocus
                        value={joinCodeValue}
                        onChange={(e) =>
                          setJoinCodeValue(e.target.value.toUpperCase())
                        }
                        placeholder="Código de equipo (ALM-XXXX)"
                        className="w-full min-h-[46px] px-4 py-3 rounded-2xl bg-[#1A1A1E] border border-white/[0.06] text-center font-mono text-base font-semibold tracking-wider text-white placeholder:text-[#8E8E93] placeholder:font-sans placeholder:font-normal placeholder:tracking-normal focus:outline-none focus:ring-2 focus:ring-[#10B981]/50"
                      />
                    )}

                    {onboardingError && (
                      <p className="text-xs text-red-400 text-center">
                        {onboardingError}
                      </p>
                    )}

                    <button
                      type="submit"
                      disabled={onboardingBusy}
                      className="w-full min-h-[48px] py-3.5 rounded-2xl bg-[#10B981] hover:bg-[#13C27B] text-black font-semibold text-sm transition disabled:opacity-50"
                    >
                      {onboardingBusy
                        ? 'Guardando...'
                        : onboardingMode === 'create'
                        ? 'Crear mi almacén'
                        : 'Unirme al almacén'}
                    </button>
                  </form>
                </div>
              </div>
            )}
          </div>
        ) : (
          <>
            <HeaderSpaceSelector
              spaces={spaces}
              activeSpace={activeSpace}
              onSelectSpace={setActiveSpace}
              onCreateSpace={handleCreateSpace}
              onJoinSpace={handleJoinSpace}
              onSignOut={handleSignOut}
              updateAvailable={updateAvailable}
              isUpdating={isUpdating}
              onApplyUpdate={applyUpdate}
              pendingOfflineCount={pendingOfflineCount}
              onSyncOfflineNow={() => flushOfflineQueue(activeSpace?.id)}
              onOpenVincular={() =>
                setActiveTab((prev) =>
                  prev === 'vincular' ? 'escaner' : 'vincular'
                )
              }
              isVincularActive={activeTab === 'vincular'}
              spaceNotifPrefs={spaceNotifPrefs}
              maxSpaces={MAX_SPACES_PER_USER}
            />

            <main
              className={`flex-1 overflow-y-auto no-scrollbar px-4 sm:px-5 pt-2.5 ${
                activeTab === 'aprender' ? 'pb-8' : 'pb-28'
              }`}
            >
              <Suspense fallback={<TabLoaderFallback />}>
                {activeTab === 'despacho' && (
                  <DespachoTab
                    orders={orders}
                    activityEntries={activityEntries}
                    onUpdateStatus={handleUpdateOrderStatus}
                    showToast={showToast}
                  />
                )}

                {activeTab === 'escaner' && (
                  <EscanerTab
                    products={products}
                    onAdjustStockDelta={handleAdjustStockDelta}
                    onReinforceProductScan={handleReinforceProductScan}
                    onOpenTrainWizard={({ product = null, initialSku = '' } = {}) =>
                      openTrainWizard({ product, initialSku, returnTab: 'escaner' })
                    }
                    cameraPermission={permissionsState.camera}
                    startupPermsSettled={startupPermsSettled}
                    onRetryCameraPermission={handleRetryCameraPermission}
                    showToast={showToast}
                  />
                )}

                {activeTab === 'aprender' && (
                  <AprenderTab
                    products={products}
                    initialProduct={trainWizardState.product}
                    initialSku={trainWizardState.initialSku}
                    onUpdateProduct={handleUpdateProduct}
                    onRegisterProduct={handleRegisterProduct}
                    onClose={() => {
                      const dest = trainWizardState.returnTab || 'almacen';
                      setTrainWizardState({
                        product: null,
                        initialSku: '',
                        returnTab: 'escaner',
                      });
                      setActiveTab(dest);
                    }}
                    cameraPermission={permissionsState.camera}
                    onRetryCameraPermission={handleRetryCameraPermission}
                    showToast={showToast}
                  />
                )}

                {activeTab === 'almacen' && (
                  <AlmacenTab
                    products={products}
                    onUpdateProduct={handleUpdateProduct}
                    onAdjustStockDelta={handleAdjustStockDelta}
                    onRegisterProduct={handleRegisterProduct}
                    onDeleteProduct={handleDeleteProduct}
                    onOpenTrainWizard={({ product = null, initialSku = '' } = {}) =>
                      openTrainWizard({ product, initialSku, returnTab: 'almacen' })
                    }
                    showToast={showToast}
                  />
                )}

                {activeTab === 'vincular' && (
                  <VincularTab
                    activeSpace={activeSpace}
                    spaces={spaces}
                    spaceNotifPrefs={spaceNotifPrefs}
                    onToggleSpaceNotifications={handleToggleSpaceNotifications}
                    onSaveAllowedDomain={handleSaveAllowedDomain}
                    onDeleteSpace={handleDeleteSpace}
                    onBack={() => setActiveTab('escaner')}
                    showToast={showToast}
                  />
                )}
              </Suspense>
            </main>

            {toastMessage && (
              <div
                className={`fixed left-1/2 -translate-x-1/2 z-40 max-w-[320px] w-[calc(100%-2.5rem)] pointer-events-none animate-sheet-up ${
                  activeTab === 'aprender'
                    ? 'bottom-[calc(1.5rem+env(safe-area-inset-bottom,0px))]'
                    : 'bottom-[calc(6.5rem+env(safe-area-inset-bottom,0px))]'
                }`}
              >
                <div className="flex items-center justify-center gap-2 px-4 py-3 rounded-2xl bg-[#1A1A1E] border border-white/[0.12] text-white text-xs font-medium shadow-2xl">
                  <Check className="w-4 h-4 text-[#10B981] shrink-0" />
                  <span className="truncate">{toastMessage}</span>
                </div>
              </div>
            )}

            {/* Barra inferior ergonómica de 3 pestañas principales con safe-area */}
            {activeTab !== 'aprender' && (
              <nav className="sticky bottom-0 z-30 bg-[#050505]/95 border-t border-white/[0.06] px-4 pt-2 pb-[calc(0.75rem+env(safe-area-inset-bottom,0px))]">
                <div className="grid grid-cols-3 gap-1.5 rounded-3xl bg-[#121215] border border-white/[0.08] p-1.5">
                  {TABS.map((tab) => {
                    const Icon = tab.icon;
                    const isActive = activeTab === tab.id;
                    const showBadge =
                      tab.id === 'despacho' && activeDeliveriesCount > 0;

                    return (
                      <button
                        key={tab.id}
                        type="button"
                        onClick={() => setActiveTab(tab.id)}
                        className={`relative min-h-[52px] flex flex-col items-center justify-center py-2 px-1 rounded-2xl transition active:scale-[0.96] ${
                          isActive
                            ? 'bg-[#1A1A1E] border border-[#10B981]/35 text-[#10B981] shadow-[0_0_14px_rgba(16,185,129,0.16)]'
                            : 'border border-transparent text-[#8E8E93] hover:text-white'
                        }`}
                      >
                        <div className="relative">
                          <Icon className="w-5 h-5" />
                          {showBadge && (
                            <span className="absolute -top-1 -right-2.5 min-w-[17px] h-[17px] px-1 rounded-full bg-[#10B981] text-black font-mono text-[10px] font-bold flex items-center justify-center shadow-[0_0_8px_rgba(16,185,129,0.5)]">
                              {activeDeliveriesCount}
                            </span>
                          )}
                        </div>
                        <span
                          className={`mt-1 text-[11px] leading-none truncate max-w-full ${
                            isActive ? 'font-semibold text-white' : 'font-medium'
                          }`}
                        >
                          {tab.label}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </nav>
            )}
          </>
        )}
      </div>
    </div>
  );
}
