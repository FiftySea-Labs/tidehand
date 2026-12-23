import { resolve } from 'node:path';
import solid from '@solidjs/vite-plugin';
import { defineConfig } from 'vitest/config';
import { createViteBuildDefines, resolveBuildInfo } from './scripts/build-info.mjs';

const rootDir = resolve(import.meta.dirname);
const buildInfo = resolveBuildInfo({ rootDir });

export default defineConfig({
  root: rootDir,
  define: createViteBuildDefines(buildInfo),
  plugins: [solid()],
  resolve: {
    conditions: ['development', 'browser'],
  },
  test: {
    environment: 'jsdom',
    setupFiles: ['tests/renderer/vitest-setup.ts'],
    include: ['tests/renderer/**/*.test.tsx'],
    globals: false,
    restoreMocks: true,
    clearMocks: true,
    isolate: true,
  },
});
