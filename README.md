# VIZO — Plataforma Inteligente de Inventario y Despacho Logístico

**VIZO** es una plataforma web y móvil (**Android vía Capacitor**) para la gestión inteligente de inventarios, reconocimiento visual de productos mediante cámara y control de despacho logístico en tiempo real orientada a pequeñas empresas y comercios.

---

## Problema que resuelve

Muchos negocios pequeños gestionan sus ventas en línea y su almacén con hojas de cálculo o registros manuales, lo que produce:
- **Quiebres de stock y sobreventas** al no sincronizar el inventario entre la tienda web y el almacén físico.
- **Demoras y errores en la preparación de pedidos** por falta de alertas inmediatas y seguimiento por estados.
- **Dependencia de hardware dedicado costoso** (lectores de códigos de barras o terminales industriales).

VIZO convierte cualquier teléfono Android o navegador moderno en una estación operativa capaz de reconocer productos físicamente con la cámara, ajustar inventario al instante y coordinar despachos en equipo.

---

## Funcionalidades principales

- **Reconocimiento visual de productos en tiempo real (60 FPS):**
  - Entrenamiento guiado de **4 lados/ángulos** (`0°`, `90°`, `180°`, `270°`) con detección de nitidez (Sobel 3×3) y estabilidad automática.
  - **Aumentación sintética de iluminación en memoria** (variantes de sombra y alta exposición por cada lado sin pedir fotos adicionales) + aprendizaje adaptativo continuo por uso real.
  - **Preprocesamiento fotométrico invariante a la luz** (corrección gamma adaptativa según luminancia promedio, normalización Z-Score por canal RGB, realce estructural/cromático priorizando bordes y H/S sobre brillo absoluto), votación temporal de 3 frames, ajuste automático de umbral en poca luz y control de linterna (`torch`).
  - **OCR híbrido en segundo plano** (`Tesseract.js`) como refuerzo para productos visualmente similares.
- **Sincronización en tiempo real entre tienda web y almacén:**
  - Conector web ligero (`public/vizo.js`) integrable en una línea de código para publicar catálogo (`show_in_store`), recibir pedidos y rastrear estados en vivo mediante **Supabase Realtime**.
- **Alertas Push en segundo plano (incluso con la app cerrada):**
  - Integración nativa con **Firebase Cloud Messaging (FCM HTTP v1)** y **Supabase Edge Function** (`supabase/functions/notify-new-order`) disparada por Database Webhook, con canal Android de alta prioridad (`vizo-pedidos`), ícono vectorial monocromático y deduplicación en primer plano.
- **Integridad de inventario y baja latencia:**
  - Descuento y ajuste atómico de stock mediante funciones RPC en PostgreSQL (`adjust_product_stock`, `dispatch_order_and_deduct_stock`), Optimistic UI con agrupación de ráfagas (*coalescing*) y caché offline.
- **Almacenes colaborativos (`ALM-XXXX`):**
  - Creación de múltiples espacios de almacén, invitación rápida de operadores mediante código `ALM-XXXX` y aislamiento de datos por **Row Level Security (RLS)**.

---

## Arquitectura y Stack Tecnológico

| Capa | Tecnologías |
| :--- | :--- |
| **Frontend Web & UI** | React 18, Vite 6, Tailwind CSS, Lucide Icons |
| **Aplicación Móvil** | Capacitor 8 (Android), `@capacitor/push-notifications`, `@capacitor/local-notifications`, `@capacitor/app` |
| **Visión Artificial & OCR (On-Device)** | MediaPipe Tasks Vision (`EfficientDet-Lite0`, `MobileNetV3-Small`, `InteractiveSegmenter`), WebGL/WASM, Tesseract.js |
| **Backend & Base de Datos** | Supabase (PostgreSQL, Auth, Realtime, RPCs transaccionales, Row Level Security, Edge Functions Deno) |
| **Notificaciones Push** | Firebase Cloud Messaging (FCM HTTP v1) + Database Webhooks |

### Estructura del proyecto

```text
├── android/                  # Proyecto nativo Android (Capacitor + recursos FCM/Splash)
├── public/                   # Activos PWA, modelos TFLite/WASM offline y conector web vizo.js
├── src/
│   ├── components/           # Vistas y pestañas (Despacho, Cámara, Aprender, Almacén, Conectar)
│   ├── hooks/                # Ciclo de vida de cámara 60 FPS/torch y actualizaciones OTA
│   ├── lib/                  # Motor de visión (MediaPipe), caché local, OCR, Push/Local Notifications
│   ├── services/             # Capa de datos Supabase (CRUD, Realtime, RPCs y tokens FCM)
│   └── utils/                # Preprocesamiento fotométrico Zero-GC invariante a iluminación
└── supabase/
    ├── vizo_schema.sql       # Esquema completo de tablas, políticas RLS y RPCs
    └── functions/
        └── notify-new-order/ # Edge Function (Deno) para alertas Push FCM HTTP v1
```

---

## Guía rápida de instalación y configuración

### 1. Clonar el repositorio e instalar dependencias

```bash
git clone https://github.com/nealbait-oss/VIZO.git
cd VIZO
npm install
```

### 2. Configurar variables de entorno

Copia `.env.example` como `.env` y completa tus credenciales públicas de Supabase:

```bash
cp .env.example .env
```

```env
VITE_SUPABASE_URL=https://tu-proyecto.supabase.co
VITE_SUPABASE_ANON_KEY=tu_anon_key_publica
VITE_PUBLIC_SITE_URL=https://tu-dominio.vercel.app
```

### 3. Preparar base de datos y Push en Supabase

1. Ejecuta `supabase/vizo_schema.sql` (y `supabase/enable_delete_space.sql` si deseas habilitar borrado de espacios/productos) en el **SQL Editor** de tu proyecto Supabase.
2. *(Opcional para Push con app cerrada)* Configura el secret `FIREBASE_SERVICE_ACCOUNT_JSON` en Supabase, despliega la Edge Function y crea un **Database Webhook** en `INSERT` sobre `public.vizo_space_orders`:

```bash
npx supabase link --project-ref <tu-project-ref>
npx supabase functions deploy notify-new-order --no-verify-jwt
```

### 4. Ejecutar en desarrollo web

```bash
npm run dev
```

### 5. Compilar aplicación Android (APK) con Capacitor

Requisitos: **JDK 21** y **Android SDK** configurado (`ANDROID_HOME` o `android/local.properties`).

1. *(Opcional para Push FCM)* Coloca tu archivo `google-services.json` de Firebase (`com.vizo.logistics`) en `android/app/google-services.json`.
2. Compila el bundle web, sincroniza Capacitor y genera el APK:

```bash
npm run build
npx cap sync android
cd android
./gradlew assembleDebug
```

El instalable generado estará disponible en `android/app/build/outputs/apk/debug/app-debug.apk`.
