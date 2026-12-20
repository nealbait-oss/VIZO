# VIZO — Plataforma de Inventario con Visión IA On-Device & Conector E-Commerce

[![React](https://img.shields.io/badge/React-18-61DAFB?logo=react&logoColor=white)](https://react.dev/)
[![Vite](https://img.shields.io/badge/Vite-6-646CFF?logo=vite&logoColor=white)](https://vitejs.dev/)
[![Capacitor](https://img.shields.io/badge/Capacitor-Android_8-119EFF?logo=capacitor&logoColor=white)](https://capacitorjs.com/)
[![Supabase](https://img.shields.io/badge/Supabase-Postgres_%7C_Realtime_%7C_Edge-3ECF8E?logo=supabase&logoColor=white)](https://supabase.com/)
[![Vision](https://img.shields.io/badge/Vision_IA-Zero--GC_~11ms%2Fframe-10B981)](#arquitectura-y-motor-de-visión-por-computadora)
[![Live Gateway](https://img.shields.io/badge/Gateway-vizoapp.vercel.app-000000?logo=vercel)](https://vizoapp.vercel.app)

**VIZO** es una plataforma móvil (Android / PWA) y web de **gestión de inventario, reconocimiento visual de productos con IA en el dispositivo y despacho de pedidos en tiempo real**, acompañada de un **conector universal embebible (`vizo.js`)** que permite conectar cualquier tienda web externa a un almacén de VIZO en 1 sola línea sin backend propio.

---

## Capturas de la aplicación

| Escáner IA en vivo | Inventario y stock | Pedidos web en tiempo real | Configuración multi-almacén |
| :---: | :---: | :---: | :---: |
| <img src="docs/screenshots/01-escaner.png" alt="Escáner IA de VIZO" width="210" /> | <img src="docs/screenshots/02-inventario.png" alt="Inventario de VIZO" width="210" /> | <img src="docs/screenshots/03-pedidos.png" alt="Pedidos en tiempo real de VIZO" width="210" /> | <img src="docs/screenshots/04-configuracion.png" alt="Configuración y notificaciones por almacén" width="210" /> |
| Modo Entrada/Salida, ráfaga, código de barras y detección visual | Búsqueda, filtros, control de stock y publicación en web | Contacto rápido (Copiar/WhatsApp), entrega y seguimiento | Notificaciones push por almacén, código de equipo y tienda web |

---

## Arquitectura y Motor de Visión por Computadora

El núcleo diferencial de VIZO es un **pipeline de visión artificial 100% *on-device*** escrito en JavaScript puro con búferes preasignados (**Zero-GC sobre `TypedArray`s**), diseñado para correr a **~10–13 ms/frame** en móviles sin depender de OpenCV/WASM ni enviar imágenes a servidores externos:

```mermaid
flowchart LR
  A["Frame cámara 60 FPS"] --> B["Máscara de mano\n(YCbCr + CIELAB + BFS borde)"]
  B --> C["Fondo 4-bordes + Otsu\n+ Convex Hull / approxPolyDP"]
  C --> D["Homografía 3×3\n(warpPerspective 224×224)"]
  D --> E["Normalización CLAHE 8×8\nen espacio CIELAB"]
  E --> F["Fusión Multimodal\nMobileNetV3 + 64D + ORB-128"]
  F --> G["Ranking por Similitud Coseno\n+ Pesos dinámicos por oclusión"]
```

### Aspectos técnicos clave
- **Invarianza a iluminación y sombras (`src/utils/visionPreprocess.js`):** ecualización adaptativa **CLAHE 8×8 en espacio CIELAB** (canal `L*` con preservación proporcional de crominancia `a*`/`b*`), manteniendo alta similitud ante baja luz, sombra partida y contraluz.
- **Control de nitidez antes de aprender (`computeRoiSharpnessMetrics`):** combinación de **Varianza del Laplaciano + Tenengrad** normalizada por exposición sobre el ROI central para descartar capturas borrosas en la cuenta regresiva de 3 s.
- **Recorte y rectificación automática de perspectiva (`src/utils/visionPerspective.js`):** detección de contorno dominante, `approxPolyDP` y **transformación de perspectiva bilineal 3×3 (`quad_warp`)**, con *fallback* inteligente a caja orientada por PCA 2D (`oriented_bbox`) o `contour_bbox` para botellas/empaques curvos.
- **Robustez ante mano humana y oclusión parcial:**
  - Enmascaramiento de piel (`YCbCr` + `CIELAB`) propagado por **BFS desde los 4 bordes exteriores** con barrera de densidad de textura (evita falsos positivos en etiquetas color durazno/naranja que no tocan el borde).
  - Neutralización de píxeles residuales de dedos antes de extraer *embeddings* y ajuste dinámico de pesos que prioriza **MobileNetV3** + pasada *center-crop* (`0.50`) cuando hay oclusión lateral.
- **Caché compacta y velocidad:** compresión de vectores `Float32` a `Int16` en Base64 (>60% reducción en `localStorage` con fidelidad >0.9999) y suite automatizada de pruebas (`npm test`: **8/8 pruebas aprobadas**).

---

## Stack Tecnológico

| Capa | Tecnologías |
| :--- | :--- |
| **Frontend & Mobile** | React 18, Vite 6, Tailwind CSS, Capacitor 8 (Android APK + PWA), IndexedDB (cola offline) |
| **Visión Artificial & OCR** | MediaPipe Tasks Vision (`MobileNetV3-Small`), pipeline propio Zero-GC (`CLAHE-LAB`, Homografía 3×3, `ORB-128`, `YCbCr` Hand Mask), Tesseract.js |
| **Backend & Realtime** | Supabase (PostgreSQL, Row Level Security, RPC `vizo_public_gateway`, Realtime WebSockets, Edge Functions Deno) |
| **Notificaciones & Web SDK** | Firebase Cloud Messaging (FCM) con control por almacén, SDK embebible `public/vizo.js` desplegado en Vercel |

---

## Guía para Desarrolladores Web: Conectar tu página a VIZO

Con el conector universal **`vizo.js`** puedes conectar cualquier página web (HTML estático, React, Next.js, Vue, Astro, Shopify custom, Webflow, etc.) al inventario y panel de pedidos de tu almacén en VIZO sin backend propio.

### Paso 1: Obtén tu llave pública en la app de VIZO
1. Abre **VIZO** y selecciona el almacén que quieres conectar.
2. Entra al ícono de **Configuración** (arriba a la derecha).
3. En la tarjeta **Tu tienda web**, copia tu **Llave de tienda** (ejemplo: `pub_xxxxxxxxxxxxxxxx`) o el script listo de 1 línea.
4. *(Opcional)* En **Opciones avanzadas**, registra el dominio de tu página web (ej. `mitienda.com`).

> **Nota:** Solo los productos que tengan activada la opción **"En web" / "Mostrar en tienda"** en VIZO aparecerán al consultar el catálogo desde tu web.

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

## Instalación local, pruebas y compilación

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

### 3. Ejecutar, probar y compilar
```bash
# Ejecutar pruebas unitarias del motor de visión (CLAHE, homografía, mano humana, latencia)
npm test

# Servidor local de desarrollo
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
