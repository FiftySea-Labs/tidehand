import { builtinModules } from 'node:module';
import { chmodSync, copyFileSync, cpSync, readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { build } from 'vite';
import { createViteBuildDefines, resolveBuildInfo } from './build-info.mjs';

const root = resolve(import.meta.dirname, '..');
const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));

const serverExternals = [
  ...builtinModules,
  ...builtinModules.map((m) => `node:${m}`),
  ...Object.keys(pkg.dependencies ?? {}).filter((dep) => !dep.startsWith('@tidehand/')),
];

function isExternal(id) {
  if (id === 'electron' || id.startsWith('electron/')) {
    throw new Error(`Forbidden Electron import detected in headless server bundle: ${id}`);
  }
  return serverExternals.some((ext) => id === ext || id.startsWith(`${ext}/`));
}

export async function buildHeadlessServer(mode = 'production') {
  const buildInfo = resolveBuildInfo({ rootDir: root });
  rmSync(resolve(root, 'out/server'), { recursive: true, force: true });
  await build({
    root,
    mode,
    configFile: false,
    publicDir: false,
    logLevel: 'warn',
    define: {
      __TIDEHAND_TEST_BUILD__: JSON.stringify(mode === 'development'),
      ...createViteBuildDefines(buildInfo),
    },
    build: {
      sourcemap: mode === 'development',
      minify: false,
      emptyOutDir: true,
      target: 'node24',
      outDir: 'out/server',
      lib: {
        entry: { cli: resolve(root, 'src/main/server/cli.ts') },
        formats: ['cjs'],
      },
      rollupOptions: {
        external: isExternal,
        output: {
          format: 'cjs',
          entryFileNames: '[name].cjs',
        },
      },
    },
  });
  const outFile = resolve(root, 'out/server/cli.cjs');
  const bundled = readFileSync(outFile, 'utf8');
  if (/require\(["']electron["']\)/.test(bundled)) {
    throw new Error('Headless server bundle must not require("electron")');
  }
  try {
    chmodSync(outFile, 0o755);
  } catch {
    // Non-POSIX filesystems ignore chmod.
  }
  cpSync(resolve(root, 'src/main/models/shims'), resolve(root, 'out/server/shims'), {
    recursive: true,
    filter: (src) => !src.endsWith('.ts'),
  });
  copyFileSync(resolve(root, 'LICENSE'), resolve(root, 'out/server/LICENSE'));
  copyFileSync(resolve(root, 'NOTICE'), resolve(root, 'out/server/NOTICE'));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const mode = process.argv.includes('--dev') ? 'development' : 'production';
  await buildHeadlessServer(mode);
  console.info(`[tidehand:build] headless server ready in out/server/cli.cjs (${mode})`);
}
