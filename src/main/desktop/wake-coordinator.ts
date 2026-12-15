export interface WakeCoordinatorOptions {
  onPause: () => void;
  onResume: () => void;
  /** Optional split hook invoked as soon as network comes back online (even during locked Dark Wake). */
  onNetworkResume?: () => void;
  /** Optional split hook invoked when the scheduler is cleared to resume after lock/Dark Wake gating. */
  onSchedulerResume?: () => void;
  isOnline: () => boolean;
  platform?: NodeJS.Platform;
  getSystemIdleTimeSec?: () => number;
  /** Optional live screen-lock probe (e.g. `powerMonitor.getSystemIdleState(1) === 'locked'`). */
  isScreenLocked?: () => boolean;
  pollMs?: number;
  requiredOnlineReads?: number;
  maxWaitMs?: number;
  lostResumeMs?: number;
  darkWakeStabilityMs?: number;
  darkWakeTickMs?: number;
  darkWakeJumpThresholdMs?: number;
  now?: () => number;
  monotonicNow?: () => number;
}

const DEFAULT_POLL_MS = 2_000;
const DEFAULT_REQUIRED_ONLINE_READS = 2;
const DEFAULT_MAX_WAIT_MS = 30_000;
const DEFAULT_LOST_RESUME_MS = 10 * 60_000;
const DEFAULT_DARK_WAKE_STABILITY_MS = 120_000;
const DEFAULT_DARK_WAKE_TICK_MS = 1_000;
const DEFAULT_DARK_WAKE_JUMP_THRESHOLD_MS = 3_000;

/**
 * Coordinates host pause/resume across OS sleep/wake transitions.
 *
 * After `resume()`, waits until network connectivity reports online for two consecutive
 * checks (bounded by `maxWaitMs`) before restarting outbound listeners and schedules.
 * On macOS, separates network reconnection from scheduler release when resuming while
 * screen-locked (Dark Wake / Power Nap), sampling monotonic clock continuity and holding
 * schedules until `unlock-screen`, real user input (`idleTime <= 1s`), or 120s of unbroken
 * monotonic stability.
 */
export function createWakeCoordinator(options: WakeCoordinatorOptions) {
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const requiredOnlineReads = Math.max(1, options.requiredOnlineReads ?? DEFAULT_REQUIRED_ONLINE_READS);
  const maxWaitMs = options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
  const lostResumeMs = options.lostResumeMs ?? DEFAULT_LOST_RESUME_MS;
  const darkWakeStabilityMs = options.darkWakeStabilityMs ?? DEFAULT_DARK_WAKE_STABILITY_MS;
  const darkWakeTickMs = options.darkWakeTickMs ?? DEFAULT_DARK_WAKE_TICK_MS;
  const darkWakeJumpThresholdMs = options.darkWakeJumpThresholdMs ?? DEFAULT_DARK_WAKE_JUMP_THRESHOLD_MS;
  const platform = options.platform ?? process.platform;
  const now = options.now ?? Date.now;
  const monotonicNow = options.monotonicNow ?? (() => performance.now());
  const hasSplitHooks = Boolean(options.onNetworkResume || options.onSchedulerResume);

  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let lostResumeTimer: ReturnType<typeof setTimeout> | undefined;
  let darkWakeTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  let screenLocked = false;
  let suspended = false;
  let lostResumeDeferredWhileLocked = false;
  let schedulerHeldForDarkWake = false;

  function isCurrentlyScreenLocked(): boolean {
    if (screenLocked) return true;
    try {
      return options.isScreenLocked?.() === true;
    } catch {
      return false;
    }
  }

  function clearTimers(): void {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = undefined;
    }
    if (lostResumeTimer) {
      clearTimeout(lostResumeTimer);
      lostResumeTimer = undefined;
    }
    if (darkWakeTimer) {
      clearTimeout(darkWakeTimer);
      darkWakeTimer = undefined;
    }
  }

  function releaseScheduler(): void {
    if (disposed) return;
    if (darkWakeTimer) {
      clearTimeout(darkWakeTimer);
      darkWakeTimer = undefined;
    }
    schedulerHeldForDarkWake = false;
    if (hasSplitHooks) {
      options.onSchedulerResume?.();
    } else {
      options.onResume();
    }
  }

  function startDarkWakeStabilityGate(): void {
    if (darkWakeTimer) {
      clearTimeout(darkWakeTimer);
      darkWakeTimer = undefined;
    }
    schedulerHeldForDarkWake = true;
    let lastMono = monotonicNow();
    let lastWall = now();
    let stableElapsedMs = 0;

    const sample = () => {
      darkWakeTimer = undefined;
      if (disposed || !schedulerHeldForDarkWake) return;
      if (!isCurrentlyScreenLocked()) {
        releaseScheduler();
        return;
      }
      const idleSec = options.getSystemIdleTimeSec?.();
      if (typeof idleSec === 'number' && Number.isFinite(idleSec) && idleSec <= 1) {
        releaseScheduler();
        return;
      }
      const currentMono = monotonicNow();
      const currentWall = now();
      const monoDelta = currentMono - lastMono;
      const wallDelta = currentWall - lastWall;
      lastMono = currentMono;
      lastWall = currentWall;
      // On macOS, `performance.now()` pauses during sleep while `Date.now()` jumps forward;
      // check both clocks so a Dark Wake sleep-back burst always resets the stability window.
      if (Math.max(wallDelta, monoDelta) > darkWakeJumpThresholdMs) {
        stableElapsedMs = 0;
      } else {
        const elapsed = monoDelta > 0 ? monoDelta : Math.max(0, wallDelta);
        stableElapsedMs += elapsed;
        if (stableElapsedMs >= darkWakeStabilityMs) {
          releaseScheduler();
          return;
        }
      }
      darkWakeTimer = setTimeout(sample, darkWakeTickMs);
      darkWakeTimer.unref?.();
    };

    darkWakeTimer = setTimeout(sample, darkWakeTickMs);
    darkWakeTimer.unref?.();
  }

  function lockScreen(): void {
    if (disposed) return;
    screenLocked = true;
  }

  function unlockScreen(): void {
    if (disposed) return;
    screenLocked = false;
    if (schedulerHeldForDarkWake) {
      releaseScheduler();
      return;
    }
    if (suspended && lostResumeDeferredWhileLocked) {
      lostResumeDeferredWhileLocked = false;
      resume();
    }
  }

  function suspend(): void {
    if (disposed) return;
    clearTimers();
    suspended = true;
    lostResumeDeferredWhileLocked = false;
    schedulerHeldForDarkWake = false;
    options.onPause();
    lostResumeTimer = setTimeout(() => {
      lostResumeTimer = undefined;
      if (disposed) return;
      // On macOS, never let the lost-resume fallback wake schedules while the screen is locked (e.g. lid closed).
      if (platform === 'darwin' && isCurrentlyScreenLocked()) {
        lostResumeDeferredWhileLocked = true;
        return;
      }
      resume();
    }, lostResumeMs);
    lostResumeTimer.unref?.();
  }

  function resume(): void {
    if (disposed) return;
    clearTimers();
    suspended = false;
    lostResumeDeferredWhileLocked = false;
    schedulerHeldForDarkWake = false;
    const deadline = now() + maxWaitMs;
    let consecutiveOnline = 0;

    const check = () => {
      if (disposed) return;
      consecutiveOnline = options.isOnline() ? consecutiveOnline + 1 : 0;
      if (consecutiveOnline >= requiredOnlineReads || now() >= deadline) {
        pollTimer = undefined;
        if (platform === 'darwin' && isCurrentlyScreenLocked()) {
          if (hasSplitHooks) {
            options.onNetworkResume?.();
          }
          startDarkWakeStabilityGate();
          return;
        }
        if (hasSplitHooks) {
          options.onNetworkResume?.();
          options.onSchedulerResume?.();
        } else {
          options.onResume();
        }
        return;
      }
      pollTimer = setTimeout(check, pollMs);
      pollTimer.unref?.();
    };

    check();
  }

  function dispose(): void {
    disposed = true;
    suspended = false;
    lostResumeDeferredWhileLocked = false;
    schedulerHeldForDarkWake = false;
    clearTimers();
  }

  return { suspend, resume, lockScreen, unlockScreen, dispose };
}

export type WakeCoordinator = ReturnType<typeof createWakeCoordinator>;

export function bindWakePowerMonitor(
  coordinator: Pick<WakeCoordinator, 'suspend' | 'resume' | 'lockScreen' | 'unlockScreen'>,
  monitor: {
    on(event: 'suspend' | 'resume' | 'lock-screen' | 'unlock-screen', listener: () => void): unknown;
  },
): void {
  monitor.on('suspend', () => coordinator.suspend());
  monitor.on('resume', () => coordinator.resume());
  monitor.on('lock-screen', () => coordinator.lockScreen());
  monitor.on('unlock-screen', () => coordinator.unlockScreen());
}

export function createDesktopWakeCoordinator(deps: {
  getHost: () =>
    | {
        diagnostics: { markSuspended(): void; markResumed(): void };
        pause(): void;
        resume(): void;
        resumeNetwork?(): void;
        resumeScheduler?(): void;
        onChannelsSystemResume(): void;
        onNetworkOnlineResume(): void;
        updates: { onSystemResume(): void };
      }
    | undefined;
  getRemoteClients: () => { onSystemSuspend(): Promise<void>; onSystemResume(): Promise<void> } | undefined;
  resetModelProxyCache: () => void;
  syncTrayState: () => void;
  isOnline: () => boolean;
  getSystemIdleTimeSec: () => number;
  isScreenLocked?: () => boolean;
  platform?: NodeJS.Platform;
}): WakeCoordinator {
  return createWakeCoordinator({
    onPause: () => {
      const host = deps.getHost();
      host?.diagnostics.markSuspended();
      host?.pause();
      void deps.getRemoteClients()?.onSystemSuspend();
      deps.syncTrayState();
    },
    onResume: () => {
      const host = deps.getHost();
      deps.resetModelProxyCache();
      host?.diagnostics.markResumed();
      host?.resume();
      host?.onChannelsSystemResume();
      host?.updates.onSystemResume();
      void deps.getRemoteClients()?.onSystemResume();
      deps.syncTrayState();
    },
    onNetworkResume: () => {
      const host = deps.getHost();
      deps.resetModelProxyCache();
      if (host?.resumeNetwork) {
        host.resumeNetwork();
      } else {
        host?.onNetworkOnlineResume();
      }
      host?.updates.onSystemResume();
      void deps.getRemoteClients()?.onSystemResume();
    },
    onSchedulerResume: () => {
      const host = deps.getHost();
      host?.diagnostics.markResumed();
      if (host?.resumeScheduler) {
        host.resumeScheduler();
      } else {
        host?.resume();
      }
      deps.syncTrayState();
    },
    isOnline: deps.isOnline,
    platform: deps.platform ?? process.platform,
    getSystemIdleTimeSec: deps.getSystemIdleTimeSec,
    isScreenLocked: deps.isScreenLocked,
  });
}
