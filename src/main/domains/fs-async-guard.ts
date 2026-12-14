import { constants as fsConstants } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { HostError } from '../../shared/host';
import { within } from '../platform/safe-fs';
import { safeRealpath } from './safe-realpath';

export const DEFAULT_FS_READ_TIMEOUT_MS = 10_000;
export const DEFAULT_FS_SCAN_TIMEOUT_MS = 15_000;

const MACOS_TCC_PROTECTED_SUBDIRS = [
  'Desktop',
  'Documents',
  'Downloads',
  'Library/Mobile Documents',
  'Movies',
  'Music',
  'Pictures',
] as const;

/**
 * Tracks active unsettled timed-out/aborted kernel filesystem calls per macOS
 * TCC-protected root using reference counts. Short-circuiting subsequent calls
 * to the same root prevents repeated probes from starving the default libuv
 * worker pool while a macOS privacy prompt awaits user action.
 */
const blockedTccRootCounts = new Map<string, number>();

function markTccRootBlocked(tccRoot: string, opPromise: Promise<unknown>): void {
  blockedTccRootCounts.set(tccRoot, (blockedTccRootCounts.get(tccRoot) ?? 0) + 1);
  void opPromise.finally(() => {
    const next = (blockedTccRootCounts.get(tccRoot) ?? 1) - 1;
    if (next <= 0) {
      blockedTccRootCounts.delete(tccRoot);
    } else {
      blockedTccRootCounts.set(tccRoot, next);
    }
  });
}

export function isTccRootBlocked(root: string): boolean {
  return (blockedTccRootCounts.get(resolve(root)) ?? 0) > 0;
}

function isPathInsideDir(parent: string, child: string, caseInsensitive = false): boolean {
  const lhs = caseInsensitive ? parent.toLowerCase() : parent;
  const rhs = caseInsensitive ? child.toLowerCase() : child;
  const rel = relative(lhs, rhs);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * Returns the canonical macOS TCC-protected root directory containing `targetPath`
 * (e.g. `~/Desktop`, `~/Downloads`, `~/Documents`), or `undefined` when outside
 * TCC-guarded user folders or on non-macOS platforms.
 * Matches case-insensitively on macOS APFS so `~/desktop` cannot bypass the guard.
 */
export function detectMacosTccRoot(
  targetPath: string,
  homeDir: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (platform !== 'darwin' || !targetPath || !homeDir) return undefined;
  const resolvedTarget = resolve(targetPath);
  const resolvedHome = resolve(homeDir);
  for (const sub of MACOS_TCC_PROTECTED_SUBDIRS) {
    const tccRoot = resolve(join(resolvedHome, sub));
    if (isPathInsideDir(tccRoot, resolvedTarget, true)) {
      return tccRoot;
    }
  }
  return undefined;
}

export interface FsGuardOptions {
  targetPath?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  homeDir?: string;
  platform?: NodeJS.Platform;
  /** Optional explicit TCC root override (used for deterministic tests). */
  tccRootOverride?: string;
}

/**
 * Executes an async filesystem operation with a bounded timeout, `AbortSignal`
 * cancellation, and per-root macOS TCC circuit-breaker protection so a stalled
 * OS permission prompt never freezes the main event loop or exhausts libuv threads.
 */
export async function withFsTimeout<T>(op: () => Promise<T>, options: FsGuardOptions = {}): Promise<T> {
  const { signal, targetPath, homeDir, platform, tccRootOverride } = options;
  const timeoutMs = options.timeoutMs ?? DEFAULT_FS_READ_TIMEOUT_MS;
  if (signal?.aborted) {
    throw new HostError('EXECUTION_CANCELLED');
  }

  const tccRoot = tccRootOverride ?? (targetPath ? detectMacosTccRoot(targetPath, homeDir, platform) : undefined);

  if (tccRoot && isTccRootBlocked(tccRoot)) {
    throw new HostError('FS_PERMISSION_TIMEOUT', {
      reason: `macOS folder permission for ${tccRoot} is still pending or blocked`,
      hint: 'Do not retry probing this macOS protected folder. Work inside the bound workspace or ask the user to grant access or provide the file.',
    });
  }

  let opPromise: Promise<T>;
  try {
    opPromise = Promise.resolve(op());
  } catch (syncErr) {
    return Promise.reject(syncErr);
  }
  // Prevent unhandled rejections if the race settles early on timeout or abort.
  opPromise.catch(() => {});

  return new Promise<T>((resolvePromise, rejectPromise) => {
    let settled = false;
    let opSettled = false;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (tccRoot && !opSettled) {
        markTccRootBlocked(tccRoot, opPromise);
      }
      rejectPromise(new HostError('EXECUTION_CANCELLED'));
    };

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            if (settled) return;
            settled = true;
            cleanup();
            if (tccRoot) {
              markTccRootBlocked(tccRoot, opPromise);
              rejectPromise(
                new HostError('FS_PERMISSION_TIMEOUT', {
                  reason: `Timed out waiting for macOS folder access (${timeoutMs}ms)`,
                  hint: 'macOS may be waiting for a Files & Folders permission prompt. Do not retry probing this folder; work inside the workspace or ask the user.',
                }),
              );
              return;
            }
            rejectPromise(
              new HostError('RESOURCE_UNREADABLE', {
                reason: `Filesystem operation timed out after ${timeoutMs}ms`,
              }),
            );
          }, timeoutMs)
        : undefined;
    timer?.unref?.();

    signal?.addEventListener('abort', onAbort, { once: true });

    opPromise.then(
      (value) => {
        opSettled = true;
        if (settled) return;
        settled = true;
        cleanup();
        resolvePromise(value);
      },
      (err) => {
        opSettled = true;
        if (settled) return;
        settled = true;
        cleanup();
        rejectPromise(err);
      },
    );
  });
}

/**
 * Async equivalent of `readBoundedFile`: opens without following symlinks,
 * enforces root containment and byte limits, rejects binary NUL payloads, and
 * decodes strict UTF-8 without blocking the main-process event loop.
 */
export async function readBoundedFileAsync(
  filePath: string,
  rootDir: string,
  maxBytes: number,
  options: FsGuardOptions = {},
): Promise<string> {
  return withFsTimeout(
    async () => {
      const resolvedRoot = await safeRealpath(rootDir);
      const resolvedFile = await safeRealpath(filePath);
      if (!within(resolvedRoot, resolvedFile)) {
        throw new HostError('RESOURCE_OUT_OF_SCOPE');
      }
      const noFollow = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
      const nonBlock = typeof fsConstants.O_NONBLOCK === 'number' ? fsConstants.O_NONBLOCK : 0;
      let handle;
      try {
        handle = await open(resolvedFile, fsConstants.O_RDONLY | noFollow | nonBlock);
      } catch {
        throw new HostError('RESOURCE_UNREADABLE');
      }
      try {
        const info = await handle.stat();
        if (!info.isFile()) throw new HostError('RESOURCE_UNREADABLE');
        if (info.size > maxBytes) {
          throw new HostError('FILE_TOO_LARGE', { maxBytes });
        }
        const buf = Buffer.alloc(info.size);
        let offset = 0;
        while (offset < info.size) {
          const { bytesRead } = await handle.read(buf, offset, info.size - offset, offset);
          if (bytesRead <= 0) break;
          offset += bytesRead;
        }
        const slice = buf.subarray(0, offset);
        if (slice.subarray(0, Math.min(slice.length, 512)).includes(0)) {
          throw new HostError('RESOURCE_UNREADABLE');
        }
        try {
          return new TextDecoder('utf-8', { fatal: true }).decode(slice);
        } catch {
          throw new HostError('RESOURCE_UNREADABLE');
        }
      } finally {
        await handle.close();
      }
    },
    { targetPath: filePath, timeoutMs: options.timeoutMs ?? DEFAULT_FS_READ_TIMEOUT_MS, ...options },
  );
}

/** Yields control back to the event loop during long directory walks. */
export function yieldEventLoop(): Promise<void> {
  return new Promise((resolvePromise) => setImmediate(resolvePromise));
}

export function resetTccGuardForTests(): void {
  blockedTccRootCounts.clear();
}

export function isTccRootBlockedForTests(root: string): boolean {
  return isTccRootBlocked(root);
}
