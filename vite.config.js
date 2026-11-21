import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import fs from 'node:fs';
import path from 'node:path';

function vizoOtaAndSdkPlugin(mode) {
  const buildVersion = Date.now().toString();

  return {
    name: 'vizo-ota-version-plugin',
    configureServer(server) {
      server.middlewares.use('/version.json', (_req, res) => {
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
        res.end(JSON.stringify({ version: buildVersion }));
      });
    },
    writeBundle(options) {
      const outDir = options.dir || path.resolve(process.cwd(), 'dist');
      fs.mkdirSync(outDir, { recursive: true });

      // 1. Generar dist/version.json para actualizaciones OTA (GitHub -> Vercel)
      const versionPayload = {
        version: Date.now().toString(),
        builtAt: new Date().toISOString(),
      };
      fs.writeFileSync(
        path.join(outDir, 'version.json'),
        JSON.stringify(versionPayload, null, 2),
        'utf-8'
      );

      // 2. Inyectar variables de entorno públicas en dist/vizo.js durante el build
      const env = loadEnv(mode, process.cwd(), '');
      const vizoJsPath = path.join(outDir, 'vizo.js');
      if (fs.existsSync(vizoJsPath)) {
        let content = fs.readFileSync(vizoJsPath, 'utf-8');
        const supaUrl =
          env.VITE_SUPABASE_URL || env.VITE_VIZO_SUPABASE_URL || '';
        const supaKey =
          env.VITE_SUPABASE_ANON_KEY || env.VITE_VIZO_SUPABASE_ANON_KEY || '';

        if (supaUrl) {
          content = content.replace(/__VITE_SUPABASE_URL__/g, supaUrl);
        }
        if (supaKey) {
          content = content.replace(/__VITE_SUPABASE_ANON_KEY__/g, supaKey);
        }
        fs.writeFileSync(vizoJsPath, content, 'utf-8');
      }
    },
  };
}

export default defineConfig(({ mode }) => ({
  plugins: [react(), vizoOtaAndSdkPlugin(mode)],
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return undefined;
          if (id.includes('@mediapipe/')) return 'vendor-vision';
          if (id.includes('tesseract.js')) return 'vendor-ocr';
          if (id.includes('@supabase/')) return 'vendor-supabase';
          if (id.includes('@capacitor/')) return 'vendor-capacitor';
          if (id.includes('lucide-react')) return 'vendor-icons';
          if (id.includes('react-dom') || id.includes('react/')) {
            return 'vendor-react';
          }
          return 'vendor-misc';
        },
      },
    },
  },
  server: {
    port: 5173,
    host: true,
  },
}));
