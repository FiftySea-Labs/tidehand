import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import solid from '@solidjs/vite-plugin';
import { build } from 'vite';
import { createViteBuildDefines, resolveBuildInfo } from './build-info.mjs';
import { buildMacosPermissionsAddon } from './build-macos-permissions.mjs';
import {
  createRendererResolveOptions,
  createRendererRolldownOptions,
  stripLegacyKatexFontsPlugin,
} from './vite-renderer-plugins.mjs';

const root = resolve(import.meta.dirname, '..');
const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));

/**
 * Loads an optional `KEY=VALUE` build environment file when `TIDEHAND_BUILD_ENV_FILE`
 * is explicitly provided (never overrides variables already set in `process.env`).
 */
function loadOptionalBuildEnv() {
  const envFile = process.env.TIDEHAND_BUILD_ENV_FILE?.trim();
  if (!envFile) return;
  const fullPath = resolve(root, envFile);
  if (!existsSync(fullPath)) return;
  for (const rawLine of readFileSync(fullPath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (key && process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

loadOptionalBuildEnv();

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
  const hiddenSourcemaps = process.env.TIDEHAND_SOURCEMAPS_HIDDEN === '1';
  const define = {
    __TIDEHAND_TEST_BUILD__: JSON.stringify(isTestBuild),
    __TIDEHAND_TELEMETRY_ENDPOINT__: JSON.stringify(process.env.TIDEHAND_TELEMETRY_ENDPOINT?.trim() || ''),
    __TIDEHAND_SENTRY_DSN__: JSON.stringify(process.env.TIDEHAND_SENTRY_DSN_DESKTOP?.trim() || ''),
    __TIDEHAND_TELEMETRY_ENV__: JSON.stringify(
      process.env.TIDEHAND_TELEMETRY_ENV?.trim() || (mode === 'development' ? 'development' : 'production'),
    ),
    ...createViteBuildDefines(buildInfo),
  };
  const commonBuild = {
    sourcemap: mode === 'development' ? true : hiddenSourcemaps ? 'hidden' : false,
    minify: mode === 'production',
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
        entry: { 'browser-sw-preload': resolve(root, 'src/main/browser/service-worker-preload.ts') },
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
        entry: { 'video-worker-preload': resolve(root, 'src/main/desktop/video-worker-preload.ts') },
        formats: ['cjs'],
      },
    },
  });

  // Sandboxed browser-context bundle for WebCodecs/mediabunny video transcoding & poster extraction.
  await build({
    root,
    mode,
    configFile: false,
    logLevel: 'warn',
    build: {
      outDir: 'out/main',
      emptyOutDir: false,
      sourcemap: false,
      minify: mode === 'production',
      target: 'chrome134',
      lib: {
        entry: resolve(root, 'src/main/desktop/video-worker.ts'),
        name: 'TideHandVideoWorker',
        formats: ['iife'],
        fileName: () => 'video-worker.js',
      },
    },
  });

  writeFileSync(
    resolve(root, 'out/main/video-worker.html'),
    `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self' blob:; worker-src 'self' blob:;" />
  <title>TideHand Video Worker</title>
</head>
<body>
  <script src="./video-worker.js"></script>
</body>
</html>
`,
    'utf8',
  );

  // Ship standalone `.mjs` runtime shims alongside `out/main/index.cjs` so
  // isolated Node workers run identically in dev and packaged Electron builds.
  cpSync(resolve(root, 'src/main/models/shims'), resolve(root, 'out/main/shims'), {
    recursive: true,
    filter: (src) => !src.endsWith('.ts'),
  });

  if (process.platform === 'darwin') {
    const nativeResult = buildMacosPermissionsAddon();
    if (nativeResult.built) {
      console.info(`[tidehand:build] compiled macOS permissions addon (${nativeResult.outputPath})`);
    }
  }
}

export async function buildRenderer(mode = 'production') {
  const buildInfo = resolveBuildInfo({ rootDir: root });
  const hiddenSourcemaps = process.env.TIDEHAND_SOURCEMAPS_HIDDEN === '1';
  await build({
    root,
    mode,
    base: './',
    configFile: false,
    logLevel: 'warn',
    define: createViteBuildDefines(buildInfo),
    plugins: [stripLegacyKatexFontsPlugin(), solid()],
    resolve: createRendererResolveOptions(root),
    build: {
      outDir: 'out/renderer',
      emptyOutDir: true,
      sourcemap: mode === 'development' ? true : hiddenSourcemaps ? 'hidden' : false,
      rolldownOptions: createRendererRolldownOptions(),
    },
  });

  // Ship local pdfjs-dist CMaps and Standard Fonts inside out/renderer/pdfjs/ for zero-CDN CJK PDF rendering.
  const pdfjsRoot = resolve(root, 'node_modules/pdfjs-dist');
  const pdfjsCmaps = resolve(pdfjsRoot, 'cmaps');
  const pdfjsFonts = resolve(pdfjsRoot, 'standard_fonts');
  if (existsSync(pdfjsCmaps)) {
    cpSync(pdfjsCmaps, resolve(root, 'out/renderer/pdfjs/cmaps'), { recursive: true });
  }
  if (existsSync(pdfjsFonts)) {
    cpSync(pdfjsFonts, resolve(root, 'out/renderer/pdfjs/standard_fonts'), { recursive: true });
  }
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
