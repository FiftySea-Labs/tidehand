import { resolve } from 'node:path';
import solid from '@solidjs/vite-plugin';
import { defineConfig } from 'vite';
import { createViteBuildDefines, resolveBuildInfo } from './scripts/build-info.mjs';

const buildInfo = resolveBuildInfo({ rootDir: resolve(import.meta.dirname) });

export default defineConfig({
  base: './',
  define: createViteBuildDefines(buildInfo),
  plugins: [solid()],
  optimizeDeps: { exclude: ['solid-recharts'] },
  server: { host: '127.0.0.1', port: 5173, strictPort: true },
});
