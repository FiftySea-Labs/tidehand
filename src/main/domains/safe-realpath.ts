import {
  realpath as callbackRealpathDefault,
  realpathSync as realpathSyncDefault,
  statSync as statSyncDefault,
} from 'node:fs';
import { realpath as promisesRealpathDefault, stat as promisesStatDefault } from 'node:fs/promises';
import { resolve } from 'node:path';

export const VIRTUAL_DRIVE_FALLBACK_CODES = new Set(['ENOENT', 'EISDIR', 'EINVAL', 'EUNKNOWN']);

export interface SafeRealpathDeps {
  promisesRealpath?: (targetPath: string) => Promise<string>;
  callbackRealpath?: (
    targetPath: string,
    cb: (err: NodeJS.ErrnoException | null, resolvedPath: string) => void,
  ) => void;
  promisesStat?: (targetPath: string) => Promise<unknown>;
}

export interface SafeRealpathSyncDeps {
  nativeRealpathSync?: (targetPath: string) => string;
  jsRealpathSync?: (targetPath: string) => string;
  statSync?: (targetPath: string) => unknown;
}

function isVirtualDriveFallbackError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
  return typeof code === 'string' && VIRTUAL_DRIVE_FALLBACK_CODES.has(code);
}

/**
 * Resolves the canonical filesystem path while remaining resilient on Windows
 * virtual filesystems (e.g. Dokan, RaiDrive, WinFsp) where native
 * `GetFinalPathNameByHandleW` used by `fs.promises.realpath` can fail with
 * `ENOENT`, `EISDIR`, `EINVAL`, or `EUNKNOWN` even on existing paths.
 *
 * Fallback chain:
 * 1. `fs.promises.realpath(targetPath)` (fast native path)
 * 2. Callback `fs.realpath(targetPath, cb)` (JS part-by-part `lstat` resolution)
 * 3. `path.resolve(targetPath)` only after `fs.promises.stat(targetPath)` verifies existence
 *
 * Callers MUST still enforce root containment (`within(root, resolved)`) on the returned path.
 */
export async function safeRealpath(targetPath: string, deps?: SafeRealpathDeps): Promise<string> {
  const promisesRealpath = deps?.promisesRealpath ?? promisesRealpathDefault;
  const callbackRealpath = deps?.callbackRealpath ?? callbackRealpathDefault;
  const promisesStat = deps?.promisesStat ?? promisesStatDefault;

  try {
    return await promisesRealpath(targetPath);
  } catch (nativeErr) {
    if (!isVirtualDriveFallbackError(nativeErr)) throw nativeErr;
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

  await promisesStat(targetPath);
  return resolve(targetPath);
}

/**
 * Synchronous companion to `safeRealpath` for sync domain paths.
 * Tries `realpathSync.native` -> JS `realpathSync` -> `statSync`-verified `path.resolve`.
 */
export function safeRealpathSync(targetPath: string, deps?: SafeRealpathSyncDeps): string {
  const nativeRealpathSync = deps?.nativeRealpathSync ?? realpathSyncDefault.native;
  const jsRealpathSync = deps?.jsRealpathSync ?? realpathSyncDefault;
  const statSync = deps?.statSync ?? statSyncDefault;

  try {
    return nativeRealpathSync(targetPath);
  } catch (nativeErr) {
    if (!isVirtualDriveFallbackError(nativeErr)) throw nativeErr;
  }

  try {
    return jsRealpathSync(targetPath);
  } catch (fallbackErr) {
    if (!isVirtualDriveFallbackError(fallbackErr)) throw fallbackErr;
  }

  statSync(targetPath);
  return resolve(targetPath);
}
