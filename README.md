# VIZO — Conector Web & Plataforma de Inventario con Visión IA

**VIZO** es una plataforma móvil y web de gestión de inventario, reconocimiento visual de productos con IA en el dispositivo y despacho de pedidos en tiempo real.

Este repositorio contiene tanto el **código fuente de VIZO** como la **guía oficial para desarrolladores web** que desean crear tiendas online, catálogos o landing pages y conectarlos directamente a un almacén de VIZO en cuestión de minutos.

---

## Guía para Desarrolladores Web: Conectar tu página a VIZO

Con el conector universal **`vizo.js`** puedes conectar cualquier página web (HTML estático, React, Next.js, Vue, Astro, Shopify custom, Webflow, etc.) al inventario y panel de pedidos de tu almacén en VIZO sin backend propio.

### Paso 1: Obtén tu llave pública en la app de VIZO
1. Abre **VIZO** y selecciona el almacén que quieres conectar.
2. Entra al ícono de **Configuración** (arriba a la derecha).
3. En la tarjeta **Tu tienda web**, copia tu **Llave de tienda** (ejemplo: `pub_xxxxxxxxxxxxxxxx`) o el script listo de 1 línea.
4. *(Opcional)* En **Opciones avanzadas**, registra el dominio de tu página web (ej. `mitienda.com`).

> **Nota:** Solo los productos que tengan activada la opción **"Mostrar en tienda"** en VIZO aparecerán al consultar el catálogo desde tu web.

---

### Paso 2: Agrega `vizo.js` en tu HTML (1 línea)

Incluye el script en el `<head>` o antes de cerrar `</body>`, reemplazando `TU_LLAVE_PUBLICA` por la llave de tu almacén:

```html
<script
  src="https://vizoapp.vercel.app/vizo.js"
  data-key="TU_LLAVE_PUBLICA"
></script>
```

Al cargarse, `vizo.js` registra automáticamente el objeto global `window.Vizo` y conecta tu almacén usando `data-key`.

Si prefieres inicializarlo dinámicamente (por ejemplo en React, Vue o Next.js):

```js
window.Vizo.connect('TU_LLAVE_PUBLICA');
```

---

### Paso 3: Referencia de la API de `window.Vizo`

#### 1. Obtener catálogo y stock en vivo: `Vizo.getProducts()`

Devuelve un arreglo con todos los productos del almacén marcados como visibles en tienda (`show_in_store = true`).

```js
const productos = await window.Vizo.getProducts();
console.log(productos);
```

**Estructura de cada producto devuelto:**

```json
[
  {
    "id": "uuid-del-producto",
    "sku": "BEB-001",
    "name": "Agua Mineral 625ml",
    "category": "Bebidas",
    "price": 2.5,
    "stock": 48,
    "image_url": "https://...",
    "show_in_store": true
  }
]
```

---

#### 2. Enviar un pedido al almacén: `Vizo.sendOrder(payload)`

Envía un nuevo pedido en tiempo real hacia la pestaña **Pedidos** de VIZO y dispara automáticamente una **notificación push** a los dispositivos con alertas activadas para ese almacén.

```js
const resultado = await window.Vizo.sendOrder({
  // Opcional: si lo omites, VIZO genera automáticamente un código como "ORD-482910"
  order_code: 'WEB-1042',

  // Datos de contacto del cliente (habilitan botones de llamada y WhatsApp en VIZO)
  customer_name: 'María López',
  customer_phone: '+51 987 654 321',

  // Modalidad y dirección de entrega (habilitan botón "Abrir en Maps" en VIZO)
  delivery_method: 'Delivery', // Ej: "Delivery" o "Recojo en tienda"
  customer_address: 'Av. Javier Prado Este 2450, Dpto 402',
  customer_district: 'San Borja',
  address_reference: 'Frente al parque, edificio gris, tocar intercomunicador 402',

  // Pago y observaciones
  payment_method: 'Yape', // Ej: "Yape", "Plin", "Efectivo", "Tarjeta", "Transferencia"
  transaction_code: 'YP-992831',
  customer_notes: 'Llamar 5 minutos antes de llegar. Traer vuelto de S/ 50.',

  // Carrito de productos
  items: [
    {
      id: 'uuid-del-producto',
      sku: 'BEB-001',
      name: 'Agua Mineral 625ml',
      qty: 3,
      price: 2.5,
    },
  ],
  total: 7.5,

  // Campos extra opcionales (se conservan y muestran en el detalle del pedido)
  metadata: {
    canal: 'tienda-web',
    cupon: 'BIENVENIDA10',
  },
});

console.log(resultado.order_code, resultado.status);
```

**Campos aceptados (planos o anidados):**
`vizo.js` normaliza automáticamente tanto campos planos (`customer_name`, `customer_phone`, `delivery_method`, `customer_address`, `customer_district`, `address_reference`, `payment_method`, `transaction_code`, `customer_notes`) como objetos anidados (`customer: { name, phone, address, district, reference }`, `delivery_info: { method, address, district, reference, notes }`, `metadata: { ... }`).

**Respuesta esperada:**

```json
{
  "ok": true,
  "order_code": "WEB-1042",
  "status": "Pendiente",
  "order": {
    "id": "...",
    "order_code": "WEB-1042",
    "status": "Pendiente",
    "total": 7.5
  }
}
```

---

#### 3. Rastrear el estado del pedido en vivo: `Vizo.trackOrder(orderCode, callback)`

Consulta automáticamente el estado del pedido cada 3 segundos y ejecuta tu `callback(status, data)` cada vez que el operador en VIZO cambia el estado (por ejemplo: `Pendiente` → `Preparando` → `En camino` → `Despachado` / `Cancelado`).

Devuelve una función `stopTracking()` para detener el sondeo cuando el usuario cierre la vista.

```js
const detenerRastreo = window.Vizo.trackOrder('WEB-1042', (status, data) => {
  console.log('Nuevo estado del pedido:', status);
  document.getElementById('estado-pedido').textContent = status;

  if (status === 'Despachado' || status === 'Entregado' || status === 'Cancelado') {
    detenerRastreo();
  }
});
```

---

### Ejemplo completo en HTML + JavaScript puro

```html
<!doctype html>
<html lang="es">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Mi Tienda conectada a VIZO</title>
    <!-- 1. Conector VIZO (reemplaza TU_LLAVE_PUBLICA) -->
    <script
      src="https://vizoapp.vercel.app/vizo.js"
      data-key="TU_LLAVE_PUBLICA"
    ></script>
  </head>
  <body>
    <h1>Catálogo en vivo</h1>
    <div id="catalogo">Cargando productos...</div>

    <script>
      async function cargarCatalogo() {
        const contenedor = document.getElementById('catalogo');
        try {
          const productos = await window.Vizo.getProducts();
          if (!productos.length) {
            contenedor.innerHTML = '<p>No hay productos publicados aún.</p>';
            return;
          }

          contenedor.innerHTML = productos
            .map(
              (p) => `
                <article style="border:1px solid #ddd;padding:12px;margin:8px 0;border-radius:10px;">
                  <h3>${p.name}</h3>
                  <p>Precio: S/ ${Number(p.price).toFixed(2)} • Stock: ${p.stock}</p>
                  <button
                    onclick='comprarUno(${JSON.stringify({
                      id: p.id,
                      sku: p.sku,
                      name: p.name,
                      price: p.price,
                    })})'
                    ${p.stock <= 0 ? 'disabled' : ''}
                  >
                    ${p.stock > 0 ? 'Pedir 1 unidad' : 'Agotado'}
                  </button>
                </article>
              `
            )
            .join('');
        } catch (err) {
          contenedor.innerHTML = `<p>Error cargando catálogo: ${err.message}</p>`;
        }
      }

      async function comprarUno(producto) {
        const res = await window.Vizo.sendOrder({
          customer_name: 'Cliente Demo',
          customer_phone: '+51 999 888 777',
          delivery_method: 'Delivery',
          customer_address: 'Av. Principal 123',
          customer_district: 'Miraflores',
          address_reference: 'Puerta verde',
          payment_method: 'Yape',
          customer_notes: 'Pedido de prueba desde la web',
          items: [{ ...producto, qty: 1 }],
          total: Number(producto.price),
        });

        alert(`Pedido ${res.order_code} enviado (${res.status})`);

        // Opcional: seguir el estado del pedido en vivo
        window.Vizo.trackOrder(res.order_code, (nuevoEstado) => {
          console.log(`Pedido ${res.order_code} -> ${nuevoEstado}`);
        });
      }

      window.addEventListener('DOMContentLoaded', cargarCatalogo);
    </script>
  </body>
</html>
```

---

### Ejemplo en React / Next.js / Vite (SPA)

1. Agrega el script en tu `index.html` (Vite) o `layout.tsx` (Next.js con `<Script src="https://vizoapp.vercel.app/vizo.js" strategy="afterInteractive" />`).
2. Crea un helper reutilizable:

```js
// src/services/vizoStore.js
const PUBLIC_KEY = import.meta.env.VITE_VIZO_STORE_KEY; // o process.env.NEXT_PUBLIC_VIZO_STORE_KEY

function getVizoClient() {
  if (typeof window === 'undefined' || !window.Vizo) {
    throw new Error('vizo.js aún no ha cargado');
  }
  return window.Vizo.connect(PUBLIC_KEY);
}

export async function fetchStoreProducts() {
  return getVizoClient().getProducts();
}

export async function createStoreOrder(orderPayload) {
  return getVizoClient().sendOrder(orderPayload);
}

export function subscribeOrderStatus(orderCode, onStatusChange) {
  return getVizoClient().trackOrder(orderCode, onStatusChange);
}
```

---

### Buenas prácticas al integrar tu tienda web
- **Valida stock antes de confirmar el checkout:** usa `Vizo.getProducts()` para mostrar disponibilidad real y deshabilitar productos con `stock <= 0`.
- **Envía teléfono, distrito y referencia:** así el equipo en la app de VIZO podrá llamar, abrir WhatsApp o abrir Google Maps con un toque desde el detalle del pedido.
- **Guarda el `order_code` en `localStorage`:** te permitirá restaurar el seguimiento en vivo (`Vizo.trackOrder`) incluso si el cliente recarga la página.
- **Sin claves privadas en tu frontend:** la `public_key` solo permite operaciones públicas del gateway (`get_products`, `create_order`, `track_order`) y nunca expone datos administrativos ni otros almacenes.

---

## Características principales de la app VIZO

- **Visión Artificial en el dispositivo (MediaPipe MobileNetV3-Small):**
  - Entrenamiento de 4 lados por producto con **Auto-Recorte Inteligente por Saliencia** (`autoCropFocusedObject`) y normalización de luz.
  - Detección en tiempo real en la pestaña **Cámara** con guía de enfoque central y soporte de escaneo rápido para venta/despacho.
- **Interfaz POS de 3 pestañas + Gestión de Almacenes:**
  - **Cámara**, **Inventario** (con control de visibilidad en tienda web) y **Pedidos** (con ficha completa de entrega, contacto, pago y notas).
  - Soporte multi-almacén con límite de hasta **3 almacenes activos por usuario** (creados o unidos mediante código).
- **Cola Offline y Sincronización Automática:**
  - Las operaciones realizadas sin conexión se encolan en IndexedDB y se sincronizan al recuperar internet.
- **Notificaciones Push por Almacén (Android / FCM):**
  - Control independiente para activar o silenciar alertas de nuevos pedidos por cada almacén desde **Configuración**.

---

## Instalación local y desarrollo (Self-Hosting)

### Requisitos
- Node.js 18+
- Proyecto en [Supabase](https://supabase.com)
- *(Opcional para APK Android)* JDK 21 y Android SDK

### 1. Instalar dependencias y variables de entorno
```bash
npm install
cp .env.example .env
```

Completa tu `.env` con las credenciales de tu proyecto Supabase:
```env
VITE_SUPABASE_URL=https://tu-proyecto.supabase.co
VITE_SUPABASE_ANON_KEY=tu_anon_key_publica
VITE_VIZO_PUBLIC_URL=https://tu-dominio.vercel.app
```

### 2. Base de datos en Supabase
Ejecuta en el **SQL Editor** de Supabase:
1. `supabase/vizo_schema.sql` (esquema completo, RLS, `vizo_public_gateway` y límite de 3 almacenes por usuario).
2. *(Si actualizas una base existente)* `supabase/orders_and_space_notifications.sql` y `supabase/limit_user_spaces.sql`.
3. *(Opcional para push notifications)* Despliega la Edge Function `supabase/functions/notify-new-order`.

### 3. Ejecutar en desarrollo o compilar
```bash
# Servidor local
npm run dev

# Build de producción web (genera dist/ y dist/vizo.js)
npm run build

# Sincronizar y compilar APK Android
npx cap sync android
cd android
./gradlew assembleDebug
```

---

## Licencia

Uso público y educativo para desarrollo e integración de tiendas web con VIZO.
