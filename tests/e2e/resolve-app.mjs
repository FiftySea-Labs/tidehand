import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(__dirname, '../..');

/**
 * Resolves the packaged TideHand executable produced by `electron-builder` under `dist/`,
 * respecting explicit `TIDEHAND_APP_EXECUTABLE` overrides.
 */
export function resolvePackagedAppExecutable(repoRoot = REPO_ROOT, env = process.env) {
  if (env.TIDEHAND_APP_EXECUTABLE?.trim()) {
    return resolve(repoRoot, env.TIDEHAND_APP_EXECUTABLE.trim());
  }

  const candidates =
    process.platform === 'darwin'
      ? [
          'dist/mac-arm64/TideHand.app/Contents/MacOS/TideHand',
          'dist/mac-universal/TideHand.app/Contents/MacOS/TideHand',
          'dist/mac/TideHand.app/Contents/MacOS/TideHand',
        ]
      : process.platform === 'win32'
        ? ['dist/win-unpacked/TideHand.exe']
        : ['dist/linux-unpacked/tidehand', 'dist/linux-arm64-unpacked/tidehand'];

  for (const rel of candidates) {
    const abs = resolve(repoRoot, rel);
    if (existsSync(abs)) return abs;
  }

  return resolve(repoRoot, candidates[0]);
}

/**
 * Resolves the Electron launch specification for desktop E2E tests:
 * - Default mode: launches local `electron` binary directly against built `out/main/index.cjs`
 *   (fast feedback — requires only `pnpm build:desktop`, no 2-minute packaging step).
 * - Packaged mode (`packaged: true` or `TIDEHAND_E2E_PACKAGED=1` or `--packaged`):
 *   launches the real `electron-builder` bundle from `dist/`.
 */
export function resolveElectronLaunchSpec(options = {}) {
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const env = options.env ?? process.env;
  const packaged =
    options.packaged === true ||
    env.TIDEHAND_E2E_PACKAGED === '1' ||
    Boolean(env.TIDEHAND_APP_EXECUTABLE?.trim()) ||
    process.argv.includes('--packaged');

  if (packaged) {
    const executablePath = resolvePackagedAppExecutable(repoRoot, env);
    if (!existsSync(executablePath)) {
      throw new Error(
        `Packaged TideHand binary not found at ${executablePath}. Run \`pnpm package\` first or omit --packaged to run against built out/main/index.cjs.`,
      );
    }
    return { mode: 'packaged', executablePath, baseArgs: [] };
  }

  const mainEntry = resolve(repoRoot, 'out/main/index.cjs');
  if (!existsSync(mainEntry)) {
    throw new Error(`Built desktop main bundle not found at ${mainEntry}. Run \`pnpm build:desktop\` first.`);
  }
  const electronBin = resolve(
    repoRoot,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'electron.cmd' : 'electron',
  );
  if (!existsSync(electronBin)) {
    throw new Error(`Local Electron binary not found at ${electronBin}. Run \`pnpm install\` first.`);
  }
  return { mode: 'dev-bundle', executablePath: electronBin, baseArgs: [repoRoot] };
}
