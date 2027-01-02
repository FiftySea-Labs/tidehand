/**
 * Runtime repair for `electron-updater`'s `ElectronHttpExecutor` idle timeout.
 *
 * `builder-util-runtime`'s `HttpExecutor.addTimeOutHandler` arms its socket
 * timeout on the Node `http.ClientRequest` `socket` event. Electron's
 * `net.ClientRequest` never emits `socket`, leaving blockmap, differential
 * range, and full-artifact requests without per-request read inactivity
 * protection. This module replaces `addTimeOutHandler` on
 * `ElectronHttpExecutor.prototype` with a true data-inactivity timer so
 * stalled connections abort promptly and feed into resumable failover.
 */

import { createRequire } from 'node:module';
import { join } from 'node:path';

function getRuntimeRequire(): NodeRequire {
  if (typeof require === 'function') return require;
  return createRequire(join(process.cwd(), 'package.json'));
}

const DEFAULT_IDLE_TIMEOUT_MS = 60_000;
const PATCHED_MARKER = Symbol.for('tidehand.electronUpdaterIdleTimeoutPatched');

type Listener = (...args: unknown[]) => void;

export interface IdleTimeoutResponseLike {
  on(event: string, listener: Listener): unknown;
}

export interface IdleTimeoutRequestLike {
  on(event: string, listener: Listener): unknown;
  abort(): void;
}

export type IdleTimeoutLogSink = (level: 'info' | 'warn', message: string, data?: Record<string, unknown>) => void;

/**
 * Arms a true data-inactivity timeout on an Electron `net.ClientRequest`.
 * Re-arms on redirects, response headers, and every received data chunk.
 */
export function armRequestIdleTimeout(
  request: IdleTimeoutRequestLike,
  callback: (error: Error) => void,
  timeoutMs: number = DEFAULT_IDLE_TIMEOUT_MS,
): void {
  const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_IDLE_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let settled = false;

  const settle = () => {
    settled = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const arm = () => {
    if (settled) return;
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      if (settled) return;
      settle();
      try {
        request.abort();
      } catch {
        // Ignore teardown errors; rejecting via callback unblocks the updater.
      }
      callback(new Error(`Request timed out: no data received for ${Math.round(effectiveTimeoutMs / 1000)}s`));
    }, effectiveTimeoutMs);
    timer.unref?.();
  };

  arm();
  request.on('redirect', arm);
  request.on('response', (rawResponse: unknown) => {
    arm();
    const response = rawResponse as IdleTimeoutResponseLike | null | undefined;
    if (response && typeof response.on === 'function') {
      response.on('data', arm);
      response.on('end', settle);
      response.on('error', settle);
      response.on('aborted', settle);
    }
  });
  request.on('error', settle);
  request.on('abort', settle);
}

/**
 * Idempotently patches `ElectronHttpExecutor.prototype.addTimeOutHandler` so
 * Electron updater requests enforce a real inactivity timeout.
 */
export function applyElectronUpdaterIdleTimeoutPatch(onLog?: IdleTimeoutLogSink): boolean {
  try {
    const mod = getRuntimeRequire()('electron-updater/out/electronHttpExecutor') as {
      ElectronHttpExecutor?: {
        prototype?: Record<string | symbol, unknown>;
      };
    };
    const proto = mod?.ElectronHttpExecutor?.prototype;
    if (!proto) {
      onLog?.('warn', 'ElectronHttpExecutor prototype unavailable; skipping idle timeout patch');
      return false;
    }
    if (proto[PATCHED_MARKER]) {
      return true;
    }
    proto.addTimeOutHandler = function patchedAddTimeOutHandler(
      request: IdleTimeoutRequestLike,
      callback: (error: Error) => void,
      timeout?: number,
    ) {
      armRequestIdleTimeout(request, callback, timeout && timeout > 0 ? timeout : DEFAULT_IDLE_TIMEOUT_MS);
    };
    proto[PATCHED_MARKER] = true;
    onLog?.('info', 'Installed ElectronHttpExecutor data-inactivity timeout watchdog', {
      timeoutMs: DEFAULT_IDLE_TIMEOUT_MS,
    });
    return true;
  } catch (error) {
    onLog?.('warn', 'Could not install ElectronHttpExecutor idle timeout patch', {
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}
