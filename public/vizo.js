/**
 * VIZO Universal Web Store Connector (vizo.js)
 * Conector de 1 línea para sincronizar catálogo e inventario y enviar/rastrear pedidos en tiempo real.
 * Uso: <script src="https://tu-dominio.vercel.app/vizo.js" data-key="vz_pub_xxxx"></script>
 */
(function (global) {
  'use strict';

  const VIZO_URL =
    global.__VIZO_SUPABASE_URL__ || '__VITE_SUPABASE_URL__';
  const VIZO_ANON_KEY =
    global.__VIZO_SUPABASE_ANON_KEY__ ||
    '__VITE_SUPABASE_ANON_KEY__';

  let connectedPublicKey = null;
  const activeTrackers = new Map();

  function detectScriptKey() {
    try {
      if (document.currentScript && document.currentScript.getAttribute('data-key')) {
        return document.currentScript.getAttribute('data-key').trim();
      }
      const scripts = document.querySelectorAll('script[src*="vizo.js"], script[data-key]');
      for (let i = 0; i < scripts.length; i++) {
        const k = scripts[i].getAttribute('data-key');
        if (k) return k.trim();
      }
    } catch (_e) {
      // Ignore DOM read errors in non-browser contexts
    }
    return null;
  }

  async function callPublicGateway(action, payload = {}) {
    if (!connectedPublicKey) {
      const autoKey = detectScriptKey();
      if (autoKey) connectedPublicKey = autoKey;
    }

    if (!connectedPublicKey) {
      throw new Error('[VIZO] No se ha configurado publicKey. Ejecuta Vizo.connect(publicKey).');
    }

    const endpoint = `${VIZO_URL.replace(/\/$/, '')}/rest/v1/rpc/vizo_public_gateway`;
    const headers = {
      'Content-Type': 'application/json',
      apikey: VIZO_ANON_KEY,
      Authorization: `Bearer ${VIZO_ANON_KEY}`,
    };

    const response = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        p_public_key: connectedPublicKey,
        p_action: action,
        p_payload: payload,
      }),
    });

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`[VIZO] Error en vizo_public_gateway (${response.status}): ${errText}`);
    }

    return response.json();
  }

  const Vizo = {
    version: '1.0.0',
    supabaseUrl: VIZO_URL,

    /**
     * Conecta la tienda web con el almacén en VIZO usando su public_key
     */
    connect(publicKey) {
      if (publicKey && typeof publicKey === 'string') {
        connectedPublicKey = publicKey.trim();
      }
      return this;
    },

    /**
     * Obtiene los productos publicados en tienda (show_in_store = true) desde Supabase
     */
    async getProducts() {
      const response = await callPublicGateway('get_products', {
        domain: typeof location !== 'undefined' ? location.hostname : '',
      });
      if (Array.isArray(response)) return response;
      if (Array.isArray(response?.products)) return response.products;
      if (Array.isArray(response?.data)) return response.data;
      return [];
    },

    /**
     * Envía un pedido desde la tienda web hacia vizo_space_orders en Supabase
     */
    async sendOrder(payload = {}) {
      const orderCode =
        payload.order_code ||
        payload.order_id ||
        `ORD-${Math.floor(100000 + Math.random() * 900000)}`;

      const cust =
        payload.customer && typeof payload.customer === 'object'
          ? payload.customer
          : {};
      const deliveryObj =
        payload.delivery_info && typeof payload.delivery_info === 'object'
          ? payload.delivery_info
          : payload.delivery && typeof payload.delivery === 'object'
          ? payload.delivery
          : {};
      const metaObj =
        payload.metadata && typeof payload.metadata === 'object'
          ? payload.metadata
          : {};

      const customerName =
        payload.customer_name ||
        cust.name ||
        cust.full_name ||
        metaObj.customer_name ||
        'Cliente';
      const customerPhone =
        payload.customer_phone ||
        payload.phone ||
        payload.whatsapp ||
        cust.phone ||
        cust.whatsapp ||
        deliveryObj.phone ||
        metaObj.customer_phone ||
        '';
      const deliveryMethod =
        payload.delivery_method ||
        payload.delivery_type ||
        deliveryObj.method ||
        deliveryObj.mode ||
        deliveryObj.type ||
        metaObj.delivery_method ||
        '';
      const customerAddress =
        payload.customer_address ||
        payload.address ||
        deliveryObj.address ||
        deliveryObj.full_address ||
        cust.address ||
        cust.delivery ||
        metaObj.customer_address ||
        '';
      const customerDistrict =
        payload.customer_district ||
        payload.district ||
        payload.zone ||
        deliveryObj.district ||
        deliveryObj.zone ||
        cust.district ||
        metaObj.customer_district ||
        '';
      const addressReference =
        payload.address_reference ||
        payload.reference ||
        deliveryObj.reference ||
        deliveryObj.location_reference ||
        cust.reference ||
        metaObj.address_reference ||
        '';
      const paymentMethod =
        payload.payment_method ||
        payload.payment ||
        metaObj.payment_method ||
        '';
      const customerNotes =
        payload.customer_notes ||
        payload.notes ||
        payload.instructions ||
        deliveryObj.notes ||
        metaObj.customer_notes ||
        metaObj.notes ||
        '';

      return callPublicGateway('create_order', {
        ...payload,
        order_code: orderCode,
        customer_name: customerName,
        customer_phone: customerPhone,
        delivery_method: deliveryMethod,
        customer_address: customerAddress,
        customer_district: customerDistrict,
        address_reference: addressReference,
        payment_method: paymentMethod,
        customer_notes: customerNotes,
        delivery_info: {
          ...deliveryObj,
          ...(deliveryMethod ? { method: deliveryMethod } : {}),
          ...(customerAddress ? { address: customerAddress } : {}),
          ...(customerDistrict ? { district: customerDistrict } : {}),
          ...(addressReference ? { reference: addressReference } : {}),
        },
        metadata: {
          ...metaObj,
          ...(customerPhone ? { phone: customerPhone } : {}),
          ...(paymentMethod ? { payment_method: paymentMethod } : {}),
          ...(customerNotes ? { notes: customerNotes } : {}),
        },
        domain: typeof location !== 'undefined' ? location.hostname : '',
        timestamp: new Date().toISOString(),
      });
    },

    /**
     * Consulta cada 3s track_order en Supabase y dispara callback(status, details) cuando cambie en VIZO
     */
    trackOrder(orderCode, callback) {
      if (!orderCode || typeof callback !== 'function') {
        throw new Error('[VIZO] trackOrder requiere (orderCode, callback)');
      }

      if (activeTrackers.has(orderCode)) {
        clearInterval(activeTrackers.get(orderCode));
      }

      let lastStatus = null;

      const checkStatus = async () => {
        try {
          const data = await callPublicGateway('track_order', {
            order_code: orderCode,
          });
          const currentStatus =
            typeof data === 'string'
              ? data
              : data?.status || data?.order?.status || null;

          if (currentStatus && currentStatus !== lastStatus) {
            lastStatus = currentStatus;
            callback(currentStatus, data);
          }
        } catch (_err) {
          // Reintento en el siguiente ciclo de 3s
        }
      };

      checkStatus();
      const timerId = setInterval(checkStatus, 3000);
      activeTrackers.set(orderCode, timerId);

      return function stopTracking() {
        clearInterval(timerId);
        activeTrackers.delete(orderCode);
      };
    },
  };

  const initialKey = detectScriptKey();
  if (initialKey) {
    Vizo.connect(initialKey);
  }

  global.Vizo = Vizo;
})(typeof window !== 'undefined' ? window : globalThis);
