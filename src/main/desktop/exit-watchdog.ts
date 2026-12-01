import { spawn } from 'node:child_process';
import { join } from 'node:path';

const DEFAULT_SHUTDOWN_TIMEOUT_MS = 8_000;
const DEFAULT_POSIX_WATCHDOG_SECONDS = 10;
const FILE_REQUEST_RESOURCES = new Set(['FSReqCallback', 'FSReqPromise']);

const POSIX_WATCHDOG_SCRIPT = [
  'start=$(ps -o lstart= -p "$0") || exit 0',
  'sleep "$1"',
  '[ "$(ps -o lstart= -p "$0" 2>/dev/null)" = "$start" ] || exit 0',
  'kill -9 "$0"',
  'mkdir -p "$(dirname "$2")"',
  'printf \'{"ts":"%s","level":"fatal","scope":"lifecycle","msg":"TideHand did not exit within %ss (%s open file handles) and was forcefully stopped by exit-watchdog"}\\n\' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" "$3" >> "$2"',
].join('\n');

export interface BoundedShutdownResult {
  timedOut: boolean;
  error?: unknown;
}

/**
 * Runs an async shutdown routine with a strict wall-clock ceiling so hanging child
 * processes or SQLite locks can never trap `before-quit` indefinitely.
 */
export async function runBoundedShutdown(
  shutdownFn: () => Promise<void>,
  timeoutMs = DEFAULT_SHUTDOWN_TIMEOUT_MS,
  onTimeout?: () => void,
): Promise<BoundedShutdownResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  try {
    await Promise.race([
      shutdownFn(),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          onTimeout?.();
          resolve();
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
    return { timedOut };
  } catch (error) {
    return { timedOut, error };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Arms a detached POSIX shell watchdog on `process.once('exit')` that verifies the PID
 * start timestamp (`ps -o lstart=`) before sending `SIGKILL` if the process remains stuck
 * in native teardown after Node's exit event.
 */
export function armPosixExitWatchdog(logsDir: string, limitSeconds = DEFAULT_POSIX_WATCHDOG_SECONDS): void {
  if (process.platform === 'win32') return;
  process.once('exit', () => {
    let fileRequests = 0;
    try {
      const resources =
        (process as unknown as { getActiveResourcesInfo?: () => string[] }).getActiveResourcesInfo?.() ?? [];
      fileRequests = resources.filter((name) => FILE_REQUEST_RESOURCES.has(name)).length;
    } catch {
      fileRequests = 0;
    }
    try {
      const logPath = join(logsDir, 'exit-watchdog.ndjson');
      spawn(
        '/bin/sh',
        [
          '-c',
          POSIX_WATCHDOG_SCRIPT,
          String(process.pid),
          String(Math.max(2, Math.round(limitSeconds))),
          logPath,
          String(fileRequests),
        ],
        { detached: true, stdio: 'ignore' },
      ).unref();
    } catch {
      // Never throw during process exit.
    }
  });
}
