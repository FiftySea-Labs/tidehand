import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import solid from '@solidjs/vite-plugin';
import { createServer } from 'vite';
import { buildMainAndPreload } from './build-desktop.mjs';
import { createViteBuildDefines, resolveBuildInfo } from './build-info.mjs';
import { createRendererResolveOptions, stripLegacyKatexFontsPlugin } from './vite-renderer-plugins.mjs';

const root = resolve(import.meta.dirname, '..');
const buildInfo = resolveBuildInfo({ rootDir: root });

await buildMainAndPreload('development');

const server = await createServer({
  root,
  base: './',
  configFile: false,
  define: createViteBuildDefines(buildInfo),
  plugins: [stripLegacyKatexFontsPlugin(), solid()],
  resolve: createRendererResolveOptions(root),
  server: { host: '127.0.0.1', port: 5173, strictPort: true },
});
await server.listen();

const devUrl = 'http://127.0.0.1:5173';
const electronBin = resolve(root, 'node_modules', '.bin', process.platform === 'win32' ? 'electron.cmd' : 'electron');
const env = { ...process.env, TIDEHAND_RENDERER_DEV_URL: devUrl };
delete env.ELECTRON_RUN_AS_NODE;

const child = spawn(electronBin, ['.'], {
  cwd: root,
  env,
  stdio: 'inherit',
});

child.on('exit', async (code) => {
  await server.close();
  process.exit(code ?? 0);
});
