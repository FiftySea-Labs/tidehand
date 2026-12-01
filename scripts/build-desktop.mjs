import { readFileSync, rmSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import solid from '@solidjs/vite-plugin';
import { build } from 'vite';
import { createViteBuildDefines, resolveBuildInfo } from './build-info.mjs';

const root = resolve(import.meta.dirname, '..');
const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));

const nodeExternals = [
  'electron',
  'electron-updater',
  ...builtinModules,
  ...builtinModules.map((m) => `node:${m}`),
  ...Object.keys(pkg.dependencies ?? {}).filter((dep) => !dep.startsWith('@tidehand/')),
];

function isExternal(id) {
  return nodeExternals.some((ext) => id === ext || id.startsWith(`${ext}/`));
}

export async function buildMainAndPreload(mode = 'production') {
  const buildInfo = resolveBuildInfo({ rootDir: root });
  const isTestBuild =
    process.env.TIDEHAND_TEST_BUILD === '1' ||
    mode === 'development' ||
    /-(?:alpha|beta|rc|test|dev|canary|staging|preview)(?:\.[0-9A-Za-z-]+)?$/i.test(pkg.version ?? '');
  const define = {
    __TIDEHAND_TEST_BUILD__: JSON.stringify(isTestBuild),
    ...createViteBuildDefines(buildInfo),
  };
  const commonBuild = {
    sourcemap: mode === 'development',
    minify: false,
    emptyOutDir: false,
    target: 'node24',
    rollupOptions: {
      external: isExternal,
      output: {
        format: 'cjs',
        entryFileNames: '[name].cjs',
      },
    },
  };

  await build({
    root,
    mode,
    configFile: false,
    logLevel: 'warn',
    define,
    build: {
      ...commonBuild,
      outDir: 'out/main',
      lib: {
        entry: { index: resolve(root, 'src/main/index.ts') },
        formats: ['cjs'],
      },
    },
  });

  await build({
    root,
    mode,
    configFile: false,
    logLevel: 'warn',
    define,
    build: {
      ...commonBuild,
      outDir: 'out/main',
      lib: {
        entry: { preload: resolve(root, 'src/main/preload.ts') },
        formats: ['cjs'],
      },
    },
  });

  await build({
    root,
    mode,
    configFile: false,
    logLevel: 'warn',
    define,
    build: {
      ...commonBuild,
      outDir: 'out/main',
      lib: {
        entry: { 'browser-page-preload': resolve(root, 'src/main/browser/page-preload.ts') },
        formats: ['cjs'],
      },
    },
  });
}

export async function buildRenderer(mode = 'production') {
  const buildInfo = resolveBuildInfo({ rootDir: root });
  await build({
    root,
    mode,
    base: './',
    configFile: false,
    logLevel: 'warn',
    define: createViteBuildDefines(buildInfo),
    plugins: [solid()],
    optimizeDeps: { exclude: ['solid-recharts'] },
    build: {
      outDir: 'out/renderer',
      emptyOutDir: true,
    },
  });
}

const isDirectEntry = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectEntry) {
  const mode = process.argv.includes('--dev') ? 'development' : 'production';
  const mainOnly = process.argv.includes('--main-only');
  if (!mainOnly) {
    rmSync(resolve(root, 'out'), { recursive: true, force: true });
  }
  await buildMainAndPreload(mode);
  if (!mainOnly) {
    await buildRenderer(mode);
  }
  console.info(`[tidehand:build] desktop artifacts ready in out/ (${mode})`);
}
