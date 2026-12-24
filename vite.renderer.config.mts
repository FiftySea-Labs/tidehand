import { resolve } from 'node:path';
import solid from '@solidjs/vite-plugin';
import { defineConfig } from 'vite';
import { createViteBuildDefines, resolveBuildInfo } from './scripts/build-info.mjs';
import {
  createRendererResolveOptions,
  createRendererRolldownOptions,
  stripLegacyKatexFontsPlugin,
} from './scripts/vite-renderer-plugins.mjs';

const rootDir = resolve(import.meta.dirname);
const buildInfo = resolveBuildInfo({ rootDir });

export default defineConfig({
  base: './',
  define: createViteBuildDefines(buildInfo),
  plugins: [stripLegacyKatexFontsPlugin(), solid()],
  resolve: createRendererResolveOptions(rootDir),
  build: {
    rolldownOptions: createRendererRolldownOptions(),
  },
  server: { host: '127.0.0.1', port: 5173, strictPort: true },
});
