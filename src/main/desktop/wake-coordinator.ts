export interface WakeCoordinatorOptions {
  onPause: () => void;
  onResume: () => void;
  isOnline: () => boolean;
  pollMs?: number;
  requiredOnlineReads?: number;
  maxWaitMs?: number;
  lostResumeMs?: number;
  now?: () => number;
}

const DEFAULT_POLL_MS = 2_000;
const DEFAULT_REQUIRED_ONLINE_READS = 2;
const DEFAULT_MAX_WAIT_MS = 30_000;
const DEFAULT_LOST_RESUME_MS = 10 * 60_000;

/**
 * Coordinates host pause/resume across OS sleep/wake transitions.
 *
 * After `resume()`, waits until network connectivity reports online for two consecutive
 * checks (bounded by `maxWaitMs`) before restarting schedules and outbound listeners, so
 * freshly-woken machines do not immediately fail due to Wi-Fi re-association lag.
 */
export function createWakeCoordinator(options: WakeCoordinatorOptions) {
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const requiredOnlineReads = Math.max(1, options.requiredOnlineReads ?? DEFAULT_REQUIRED_ONLINE_READS);
  const maxWaitMs = options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
  const lostResumeMs = options.lostResumeMs ?? DEFAULT_LOST_RESUME_MS;
  const now = options.now ?? Date.now;

  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let lostResumeTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  function clearTimers(): void {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = undefined;
    }
    if (lostResumeTimer) {
      clearTimeout(lostResumeTimer);
      lostResumeTimer = undefined;
    }
  }

  function suspend(): void {
    if (disposed) return;
    clearTimers();
    options.onPause();
    lostResumeTimer = setTimeout(() => {
      lostResumeTimer = undefined;
      resume();
    }, lostResumeMs);
    lostResumeTimer.unref?.();
  }

  function resume(): void {
    if (disposed) return;
    clearTimers();
    const deadline = now() + maxWaitMs;
    let consecutiveOnline = 0;

    const check = () => {
      if (disposed) return;
      consecutiveOnline = options.isOnline() ? consecutiveOnline + 1 : 0;
      if (consecutiveOnline >= requiredOnlineReads || now() >= deadline) {
        pollTimer = undefined;
        options.onResume();
        return;
      }
      pollTimer = setTimeout(check, pollMs);
      pollTimer.unref?.();
    };

    check();
  }

  function dispose(): void {
    disposed = true;
    clearTimers();
  }

  return { suspend, resume, dispose };
}

export type WakeCoordinator = ReturnType<typeof createWakeCoordinator>;
