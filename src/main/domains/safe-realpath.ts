import {
  lstatSync as lstatSyncDefault,
  realpath as callbackRealpathDefault,
  realpathSync as realpathSyncDefault,
} from 'node:fs';
import { lstat as promisesLstatDefault, realpath as promisesRealpathDefault } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

export const VIRTUAL_DRIVE_FALLBACK_CODES = new Set(['ENOENT', 'EISDIR', 'EINVAL', 'EUNKNOWN']);

export interface LstatLike {
  isSymbolicLink(): boolean;
}

export interface SafeRealpathDeps {
  promisesRealpath?: (targetPath: string) => Promise<string>;
  callbackRealpath?: (
    targetPath: string,
    cb: (err: NodeJS.ErrnoException | null, resolvedPath: string) => void,
  ) => void;
  promisesLstat?: (targetPath: string) => Promise<LstatLike>;
  /** @internal Test-only platform override so Windows fallback paths can be verified on macOS/Linux. */
  platform?: NodeJS.Platform;
}

export interface SafeRealpathSyncDeps {
  nativeRealpathSync?: (targetPath: string) => string;
  jsRealpathSync?: (targetPath: string) => string;
  lstatSync?: (targetPath: string) => LstatLike;
  /** @internal Test-only platform override so Windows fallback paths can be verified on macOS/Linux. */
  platform?: NodeJS.Platform;
}

function isVirtualDriveFallbackError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
  return typeof code === 'string' && VIRTUAL_DRIVE_FALLBACK_CODES.has(code);
}

/**
 * Verifies via `lstat` that `resolvedPath` exists and that neither the target
 * nor any ancestor path component is a symbolic link or reparse point.
 * Fails closed by throwing `originalError` if any component is a symlink or cannot be inspected.
 */
async function assertNoSymlinkComponents(
  resolvedPath: string,
  promisesLstat: (targetPath: string) => Promise<LstatLike>,
  originalError: unknown,
): Promise<void> {
  try {
    let current = resolvedPath;
    while (true) {
      const info = await promisesLstat(current);
      if (info.isSymbolicLink()) {
        throw originalError;
      }
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  } catch {
    throw originalError;
  }
}

function assertNoSymlinkComponentsSync(
  resolvedPath: string,
  lstatSync: (targetPath: string) => LstatLike,
  originalError: unknown,
): void {
  try {
    let current = resolvedPath;
    while (true) {
      const info = lstatSync(current);
      if (info.isSymbolicLink()) {
        throw originalError;
      }
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  } catch {
    throw originalError;
  }
}

/**
 * Resolves the canonical filesystem path while remaining resilient on Windows
 * virtual filesystems (e.g. Dokan, RaiDrive, WinFsp) where native
 * `GetFinalPathNameByHandleW` used by `fs.promises.realpath` can fail with
 * `ENOENT`, `EISDIR`, `EINVAL`, or `EUNKNOWN` even on existing paths.
 *
 * Security invariants:
 * - On non-Windows platforms (`process.platform !== 'win32'`), native `realpath`
 *   errors are always rethrown immediately with zero fallback.
 * - On Windows, Tier 2 tries callback `fs.realpath` (JS part-by-part `lstat` resolution).
 * - If Tier 2 also fails with a virtual-drive error, Tier 3 walks the target AND
 *   every ancestor component with `lstat` (never symlink-following `stat`), rejecting
 *   any symbolic link / reparse point fail-closed by rethrowing the original error.
 *
 * Callers MUST still enforce root containment (`within(root, resolved)`) on the returned path.
 */
export async function safeRealpath(targetPath: string, deps?: SafeRealpathDeps): Promise<string> {
  const platform = deps?.platform ?? process.platform;
  const promisesRealpath = deps?.promisesRealpath ?? promisesRealpathDefault;
  const callbackRealpath = deps?.callbackRealpath ?? callbackRealpathDefault;
  const promisesLstat = deps?.promisesLstat ?? promisesLstatDefault;

  let nativeErr: unknown;
  try {
    return await promisesRealpath(targetPath);
  } catch (err) {
    if (platform !== 'win32' || !isVirtualDriveFallbackError(err)) throw err;
    nativeErr = err;
  }

  try {
    return await new Promise<string>((resolvePromise, rejectPromise) => {
      callbackRealpath(targetPath, (err, resolvedPath) => {
        if (err) rejectPromise(err);
        else resolvePromise(resolvedPath);
      });
    });
  } catch (fallbackErr) {
    if (!isVirtualDriveFallbackError(fallbackErr)) throw fallbackErr;
  }

  const resolved = resolve(targetPath);
  await assertNoSymlinkComponents(resolved, promisesLstat, nativeErr);
  return resolved;
}

/**
 * Synchronous companion to `safeRealpath` for sync domain paths.
 * Strictly Windows-only fallback: `realpathSync.native` -> JS `realpathSync` ->
 * ancestor-`lstatSync`-verified `path.resolve` (fail-closed on any symlink or error).
 */
export function safeRealpathSync(targetPath: string, deps?: SafeRealpathSyncDeps): string {
  const platform = deps?.platform ?? process.platform;
  const nativeRealpathSync = deps?.nativeRealpathSync ?? realpathSyncDefault.native;
  const jsRealpathSync = deps?.jsRealpathSync ?? realpathSyncDefault;
  const lstatSync = deps?.lstatSync ?? lstatSyncDefault;

  let nativeErr: unknown;
  try {
    return nativeRealpathSync(targetPath);
  } catch (err) {
    if (platform !== 'win32' || !isVirtualDriveFallbackError(err)) throw err;
    nativeErr = err;
  }

  try {
    return jsRealpathSync(targetPath);
  } catch (fallbackErr) {
    if (!isVirtualDriveFallbackError(fallbackErr)) throw fallbackErr;
  }

  const resolved = resolve(targetPath);
  assertNoSymlinkComponentsSync(resolved, lstatSync, nativeErr);
  return resolved;
}
