import type {
  HostUpdateBlockerReason,
  HostUpdateRestartMode,
  HostUpdateUnsupportedReason,
  RemoteHostRestartingEventPayload,
  RemoteHostUpdateInstallResult,
  RemoteHostUpdateOutcome,
  RemoteHostUpdatePendingRestart,
  RemoteHostUpdateState,
} from '@tidehand/remote-protocol';
import { HostError, type Data, type Handlers } from '../../shared/host';
import type { UpdateService, UpdateState } from './updater';

export const DEFAULT_HOST_UPDATE_APPLY_DELAY_MS = 400;
export const DEFAULT_HOST_UPDATE_DRAIN_POLL_MS = 2_500;
export const DEFAULT_HOST_UPDATE_DRAIN_QUIET_MS = 3_000;
const PROGRESS_BROADCAST_MIN_INTERVAL_MS = 500;
const PROGRESS_BROADCAST_MIN_DELTA_PCT = 2;

export interface HostUpdateSupportResolution {
  nativeSupported: boolean;
  unsupportedReason?: HostUpdateUnsupportedReason;
}

export interface HostUpdateServiceOptions {
  updater: UpdateService;
  isPackaged: boolean;
  platform?: NodeJS.Platform;
  execPath?: string;
  env?: NodeJS.ProcessEnv;
  isMacCodeSigned?: () => boolean;
  isMacApplicationsFolderOk?: () => boolean;
  pauseScheduler?: () => void;
  resumeScheduler?: () => void;
  onStateBroadcast?: (state: RemoteHostUpdateState, fromUpdater: boolean) => void;
  onRestartingBroadcast?: (payload: RemoteHostRestartingEventPayload) => void;
  initialOutcome?: RemoteHostUpdateOutcome;
  applyDelayMs?: number;
  drainPollMs?: number;
  drainQuietMs?: number;
  now?: () => number;
  onLog?: (level: 'info' | 'warn' | 'error', message: string, data?: Record<string, unknown>) => void;
}

interface PendingPlan {
  mode: HostUpdateRestartMode;
  targetVersion: string;
  phase: 'downloading' | 'draining' | 'restarting';
  confirmForce: boolean;
  requestedByDeviceName?: string;
  requestedAt: number;
  restartingStartedAt?: number;
  waitingReasons: HostUpdateBlockerReason[];
  quietSinceMs: number | null;
}

/**
 * Classifies whether the current host installation supports unattended remote
 * in-place updates and returns a user-actionable `unsupportedReason` when not.
 */
export function resolveHostUpdateSupport(input: {
  isPackaged: boolean;
  updaterNativeSupported: boolean;
  platform: NodeJS.Platform;
  execPath: string;
  env: NodeJS.ProcessEnv;
  isMacCodeSigned?: boolean;
  isMacApplicationsFolderOk?: boolean;
  blockerReasons: readonly string[];
}): HostUpdateSupportResolution {
  if (!input.isPackaged && !input.updaterNativeSupported) {
    return { nativeSupported: false, unsupportedReason: 'dev_build' };
  }
  const normalizedExec = input.execPath.replace(/\\/g, '/');
  if (
    normalizedExec.startsWith('/nix/store/') ||
    normalizedExec.includes('/opt/homebrew/') ||
    normalizedExec.includes('/usr/local/Caskroom/') ||
    (input.platform === 'linux' && !input.env.APPIMAGE?.trim())
  ) {
    return { nativeSupported: false, unsupportedReason: 'package_manager_managed' };
  }
  if (input.platform === 'darwin' && input.isPackaged && input.isMacCodeSigned === false) {
    return { nativeSupported: false, unsupportedReason: 'unsigned_build' };
  }
  if (!input.updaterNativeSupported) {
    return { nativeSupported: false, unsupportedReason: 'unsupported_platform' };
  }
  if (input.isMacApplicationsFolderOk === false || input.blockerReasons.includes('move_to_applications_required')) {
    return { nativeSupported: true, unsupportedReason: 'move_to_applications_required' };
  }
  return { nativeSupported: true };
}

function cleanOptionalName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed ? trimmed.slice(0, 80) : undefined;
}

/**
 * Owner-only remote host update coordinator (`host-update-v1`).
 *
 * Bridges TideHand's desktop `UpdateService` to remote clients with:
 * - Optimistic `expectedVersion` locking;
 * - Auto-chaining download -> drain/relaunch;
 * - Graceful `when_idle` drain with `scheduler.pause()` admission control and quiet-window confirmation;
 * - Pre-quit `host.restarting` broadcast + 400 ms grace delay so remote ACKs flush cleanly;
 * - Throttled Owner-only state push notifications.
 */
export function createHostUpdateService(options: HostUpdateServiceOptions) {
  const now = options.now ?? Date.now;
  const platform = options.platform ?? process.platform;
  const execPath = options.execPath ?? process.execPath;
  const env = options.env ?? process.env;
  const applyDelayMs = options.applyDelayMs ?? DEFAULT_HOST_UPDATE_APPLY_DELAY_MS;
  const drainPollMs = options.drainPollMs ?? DEFAULT_HOST_UPDATE_DRAIN_POLL_MS;
  const drainQuietMs = options.drainQuietMs ?? DEFAULT_HOST_UPDATE_DRAIN_QUIET_MS;

  let cachedMacSigned: boolean | undefined;
  let pendingPlan: PendingPlan | null = null;
  let lastOutcome: RemoteHostUpdateOutcome | undefined = options.initialOutcome;
  let schedulerPausedByDrain = false;
  let drainTimer: ReturnType<typeof setInterval> | undefined;
  let applyTimer: ReturnType<typeof setTimeout> | undefined;
  let lastBroadcastAt = 0;
  let lastBroadcastStatus = '';
  let lastBroadcastPendingPhase = '';
  let lastBroadcastPercent = -1;
  let lastAttempt = 1;
  let trailingProgress: UpdateState | undefined;
  let progressTimer: ReturnType<typeof setTimeout> | undefined;

  function clearTrailingProgress(): void {
    if (progressTimer) clearTimeout(progressTimer);
    progressTimer = undefined;
    trailingProgress = undefined;
  }

  let disposed = false;

  function checkMacSignedOnce(): boolean | undefined {
    if (!options.isMacCodeSigned) return undefined;
    if (cachedMacSigned === undefined) {
      try {
        cachedMacSigned = Boolean(options.isMacCodeSigned());
      } catch {
        cachedMacSigned = false;
      }
    }
    return cachedMacSigned;
  }

  function resolveSupport(base: UpdateState): HostUpdateSupportResolution {
    let appsFolderOk: boolean | undefined;
    if (options.isMacApplicationsFolderOk) {
      try {
        appsFolderOk = Boolean(options.isMacApplicationsFolderOk());
      } catch {
        appsFolderOk = false;
      }
    }
    return resolveHostUpdateSupport({
      isPackaged: options.isPackaged,
      updaterNativeSupported: base.nativeSupported,
      platform,
      execPath,
      env,
      isMacCodeSigned: checkMacSignedOnce(),
      isMacApplicationsFolderOk: appsFolderOk,
      blockerReasons: base.blockerReasons,
    });
  }

  function clearDrainTimer(): void {
    if (drainTimer) {
      clearInterval(drainTimer);
      drainTimer = undefined;
    }
  }

  function clearApplyTimer(): void {
    if (applyTimer) {
      clearTimeout(applyTimer);
      applyTimer = undefined;
    }
  }

  function pauseSchedulerForDrain(): void {
    if (schedulerPausedByDrain) return;
    schedulerPausedByDrain = true;
    try {
      options.pauseScheduler?.();
    } catch {
      // Best-effort scheduler admission pause.
    }
  }

  function resumeSchedulerAfterDrain(): void {
    if (!schedulerPausedByDrain) return;
    schedulerPausedByDrain = false;
    try {
      options.resumeScheduler?.();
    } catch {
      // Best-effort scheduler resume.
    }
  }

  function toPendingView(plan: PendingPlan | null): RemoteHostUpdatePendingRestart | undefined {
    if (!plan) return undefined;
    return {
      mode: plan.mode,
      targetVersion: plan.targetVersion,
      phase: plan.phase,
      ...(plan.requestedByDeviceName ? { requestedByDeviceName: plan.requestedByDeviceName } : {}),
      requestedAt: plan.requestedAt,
      ...(plan.restartingStartedAt !== undefined ? { restartingStartedAt: plan.restartingStartedAt } : {}),
      waitingReasons: [...plan.waitingReasons],
    };
  }

  function buildState(base: UpdateState = options.updater.getState()): RemoteHostUpdateState {
    const support = resolveSupport(base);
    const reasons = [...base.blockerReasons] as HostUpdateBlockerReason[];
    if (
      support.unsupportedReason === 'move_to_applications_required' &&
      !reasons.includes('move_to_applications_required')
    ) {
      reasons.unshift('move_to_applications_required');
    }
    return {
      currentVersion: base.currentVersion,
      platform,
      channel: base.preferences.channel,
      status: base.status,
      nativeSupported: support.nativeSupported,
      ...(support.unsupportedReason ? { unsupportedReason: support.unsupportedReason } : {}),
      ...(base.availableRelease ? { availableRelease: base.availableRelease } : {}),
      ...(base.downloadedRelease ? { downloadedRelease: base.downloadedRelease } : {}),
      ...(base.downloadProgress ? { downloadProgress: base.downloadProgress } : {}),
      ...(base.lastCheckedAt !== undefined ? { lastCheckedAt: base.lastCheckedAt } : {}),
      ...(base.errorCode ? { errorCode: base.errorCode } : {}),
      ...(base.previousFailedVersion !== undefined ? { previousFailedVersion: base.previousFailedVersion } : {}),
      readiness: {
        safeToRestart: reasons.length === 0,
        reasons,
        activeRunCount: base.activeRunCount,
        activeFileTransferCount: base.activeFileTransferCount,
        activeRuntimeDownloadCount: base.activeRuntimeDownloadCount,
        activeTerminalCount: base.activeTerminalCount,
        browserTakeoverActive: base.browserTakeoverActive,
      },
      ...(pendingPlan ? { pendingRestart: toPendingView(pendingPlan) } : {}),
      ...(lastOutcome ? { lastOutcome } : {}),
    };
  }

  function broadcastState(force = false, base?: UpdateState): void {
    if (disposed || !options.onStateBroadcast) return;
    const snap = buildState(base);
    const pendingPhase = snap.pendingRestart?.phase ?? '';
    const pct = snap.downloadProgress?.percent ?? -1;
    const t = now();
    const attempt = base?.downloadProgress?.attempt ?? 1;
    const transition = snap.status !== lastBroadcastStatus || pendingPhase !== lastBroadcastPendingPhase;
    if (!force && !transition && attempt === lastAttempt) {
      if (!base?.downloadProgress) return;
      const remaining = PROGRESS_BROADCAST_MIN_INTERVAL_MS - (t - lastBroadcastAt);
      const smallDelta = pct < 100 && Math.abs(pct - lastBroadcastPercent) < PROGRESS_BROADCAST_MIN_DELTA_PCT;
      if (remaining > 0 || smallDelta) {
        trailingProgress = base;
        if (!progressTimer) {
          progressTimer = setTimeout(
            () => {
              if (trailingProgress) broadcastState(true, trailingProgress);
            },
            remaining > 0 ? remaining : PROGRESS_BROADCAST_MIN_INTERVAL_MS,
          );
          progressTimer.unref?.();
        }
        return;
      }
    }
    clearTrailingProgress();
    lastAttempt = attempt;
    lastBroadcastAt = t;
    lastBroadcastStatus = snap.status;
    lastBroadcastPendingPhase = pendingPhase;
    lastBroadcastPercent = pct;
    options.onStateBroadcast(snap, base !== undefined);
  }

  function failPendingPlan(errorCode: string): void {
    const plan = pendingPlan;
    clearDrainTimer();
    clearApplyTimer();
    pendingPlan = null;
    resumeSchedulerAfterDrain();
    if (plan) {
      lastOutcome = {
        kind: 'failed',
        fromVersion: options.updater.getState().currentVersion,
        targetVersion: plan.targetVersion,
        errorCode,
        at: now(),
      };
    }
    broadcastState(true);
  }

  function triggerDelayedRelaunch(plan: PendingPlan): void {
    if (disposed) return;
    clearDrainTimer();
    // Pause new scheduled triggers across the 400 ms pre-quit grace delay even when entering from idle.
    pauseSchedulerForDrain();
    plan.phase = 'restarting';
    plan.waitingReasons = [];
    const currentVersion = options.updater.getState().currentVersion;
    const startedAt = now();
    plan.restartingStartedAt = startedAt;
    const forceRestart = plan.mode === 'now' && plan.confirmForce;
    options.onLog?.('info', 'Remote host update relaunch scheduled', {
      fromVersion: currentVersion,
      targetVersion: plan.targetVersion,
      mode: plan.mode,
      force: forceRestart,
      requestedBy: plan.requestedByDeviceName,
    });
    options.onRestartingBroadcast?.({
      fromVersion: currentVersion,
      targetVersion: plan.targetVersion,
      ...(plan.requestedByDeviceName ? { requestedByDeviceName: plan.requestedByDeviceName } : {}),
      startedAt,
    });
    broadcastState(true);

    clearApplyTimer();
    applyTimer = setTimeout(() => {
      applyTimer = undefined;
      if (disposed || pendingPlan !== plan) return;
      void options.updater
        .installAndRestart({ force: forceRestart })
        .then((res) => {
          if (res.started || pendingPlan !== plan) return;
          const blockedReasons = (res.reasons ?? []) as HostUpdateBlockerReason[];
          if (res.blocked && !forceRestart && !blockedReasons.includes('move_to_applications_required')) {
            plan.mode = 'when_idle';
            plan.restartingStartedAt = undefined;
            startDraining(plan, blockedReasons);
            return;
          }
          failPendingPlan(res.reason ?? 'UPDATE_INSTALL_BLOCKED');
        })
        .catch((error) => {
          if (pendingPlan === plan) {
            const code = error instanceof HostError ? error.code : 'UPDATE_INSTALL_FAILED';
            failPendingPlan(code);
          }
        });
    }, applyDelayMs);
    applyTimer.unref?.();
  }

  function evaluateDrainTick(): void {
    const plan = pendingPlan;
    if (disposed || !plan || plan.phase !== 'draining') {
      clearDrainTimer();
      return;
    }
    const snap = buildState();
    if (snap.status === 'superseding') {
      // Wait for background superseding check/download to settle instead of killing the drain plan.
      plan.quietSinceMs = null;
      return;
    }
    if (snap.status !== 'downloaded') {
      failPendingPlan(snap.errorCode ?? 'UPDATE_NOT_READY');
      return;
    }
    const downloadedVersion = snap.downloadedRelease?.version ?? snap.availableRelease?.version;
    if (downloadedVersion && downloadedVersion !== plan.targetVersion) {
      failPendingPlan('UPDATE_VERSION_CHANGED');
      return;
    }
    if (snap.unsupportedReason === 'move_to_applications_required' || !snap.nativeSupported) {
      failPendingPlan(snap.unsupportedReason ?? 'UPDATE_INSTALL_UNSUPPORTED');
      return;
    }
    const reasons = snap.readiness.reasons;
    if (reasons.length > 0) {
      const changed = reasons.join(',') !== plan.waitingReasons.join(',');
      plan.waitingReasons = reasons;
      plan.quietSinceMs = null;
      if (changed) broadcastState(true);
      return;
    }
    const t = now();
    if (plan.quietSinceMs === null) {
      plan.quietSinceMs = t;
      if (plan.waitingReasons.length > 0) {
        plan.waitingReasons = [];
        broadcastState(true);
      }
      if (drainQuietMs <= 0) {
        triggerDelayedRelaunch(plan);
      }
      return;
    }
    if (t - plan.quietSinceMs >= drainQuietMs) {
      triggerDelayedRelaunch(plan);
    }
  }

  function startDraining(plan: PendingPlan, initialReasons: HostUpdateBlockerReason[]): void {
    plan.phase = 'draining';
    plan.waitingReasons = initialReasons;
    plan.quietSinceMs = initialReasons.length === 0 ? now() : null;
    pauseSchedulerForDrain();
    clearDrainTimer();
    drainTimer = setInterval(() => {
      evaluateDrainTick();
    }, drainPollMs);
    drainTimer.unref?.();
    broadcastState(true);
  }

  function advanceDownloadedPlan(plan: PendingPlan): void {
    const snap = buildState();
    if (snap.unsupportedReason === 'move_to_applications_required' || !snap.nativeSupported) {
      failPendingPlan(snap.unsupportedReason ?? 'UPDATE_INSTALL_UNSUPPORTED');
      return;
    }
    if (snap.readiness.safeToRestart || (plan.mode === 'now' && plan.confirmForce)) {
      triggerDelayedRelaunch(plan);
      return;
    }
    // Downgrade unconfirmed `now` requests to graceful `when_idle` so force-kill never fires without confirmForce.
    if (plan.mode === 'now' && !plan.confirmForce) {
      plan.mode = 'when_idle';
    }
    startDraining(plan, snap.readiness.reasons);
  }

  const unsubscribeUpdater = options.updater.subscribe((next) => {
    if (disposed) return;
    const plan = pendingPlan;
    if (plan && next.status === 'idle') {
      failPendingPlan('UPDATE_VERSION_CHANGED');
      return;
    }
    if (plan && plan.phase === 'downloading') {
      if (next.status === 'downloaded') {
        const downloadedVersion = next.downloadedRelease?.version ?? next.availableRelease?.version;
        if (downloadedVersion && downloadedVersion !== plan.targetVersion) {
          failPendingPlan('UPDATE_VERSION_CHANGED');
          return;
        }
        advanceDownloadedPlan(plan);
        return;
      }
      if (
        next.status === 'error' ||
        next.status === 'paused' ||
        next.status === 'up_to_date' ||
        next.status === 'unsupported'
      ) {
        failPendingPlan(
          next.errorCode ?? (next.status === 'paused' ? 'UPDATE_DOWNLOAD_PAUSED' : 'UPDATE_DOWNLOAD_FAILED'),
        );
        return;
      }
    }
    broadcastState(false, next);
  });

  async function handleDownload(): Promise<RemoteHostUpdateState> {
    const base = options.updater.getState();
    const support = resolveSupport(base);
    if (support.unsupportedReason === 'move_to_applications_required') {
      throw new HostError('UPDATE_MOVE_TO_APPLICATIONS_REQUIRED');
    }
    if (!support.nativeSupported) {
      throw new HostError('UPDATE_INSTALL_UNSUPPORTED', { reason: support.unsupportedReason });
    }
    if (base.status === 'downloaded' || base.status === 'downloading' || base.status === 'superseding') {
      return buildState();
    }
    if (!base.availableRelease) {
      throw new HostError('UPDATE_NO_AVAILABLE_RELEASE');
    }
    void options.updater.downloadAvailableUpdate(false);
    await Promise.resolve();
    broadcastState(true);
    return buildState();
  }

  async function handleInstall(input: Data): Promise<RemoteHostUpdateInstallResult> {
    const expectedVersion = typeof input.expectedVersion === 'string' ? input.expectedVersion.trim() : '';
    const mode = input.mode === 'now' || input.mode === 'when_idle' ? input.mode : null;
    const confirmForce = input.confirmForce === true;
    const requestedByDeviceName = cleanOptionalName(input._deviceName);

    if (!expectedVersion || expectedVersion.length > 64) {
      throw new HostError('INVALID_INPUT', { field: 'expectedVersion' });
    }
    if (!mode) {
      throw new HostError('INVALID_INPUT', { field: 'mode' });
    }

    const base = options.updater.getState();
    if (base.status === 'installing' || pendingPlan?.phase === 'restarting') {
      throw new HostError('UPDATE_ALREADY_RESTARTING');
    }
    if (base.status === 'checking') {
      throw new HostError('UPDATE_CHECK_IN_PROGRESS');
    }

    const support = resolveSupport(base);
    if (support.unsupportedReason === 'move_to_applications_required') {
      throw new HostError('UPDATE_MOVE_TO_APPLICATIONS_REQUIRED');
    }
    if (!support.nativeSupported) {
      throw new HostError('UPDATE_INSTALL_UNSUPPORTED', { reason: support.unsupportedReason });
    }

    const targetRelease = base.downloadedRelease ?? base.availableRelease;
    if (!targetRelease) {
      throw new HostError('UPDATE_NO_AVAILABLE_RELEASE');
    }
    if (targetRelease.version !== expectedVersion) {
      throw new HostError('UPDATE_VERSION_CHANGED', {
        expectedVersion,
        actualVersion: targetRelease.version,
      });
    }

    const snap = buildState(base);
    if (mode === 'now' && !snap.readiness.safeToRestart && !confirmForce) {
      throw new HostError('UPDATE_FORCE_CONFIRM_REQUIRED', {
        reasons: snap.readiness.reasons,
      });
    }

    // Replace any earlier non-restarting drain plan without prematurely resuming scheduler before evaluating next phase.
    clearDrainTimer();
    clearApplyTimer();

    const plan: PendingPlan = {
      mode,
      targetVersion: expectedVersion,
      phase: base.status === 'downloaded' ? 'draining' : 'downloading',
      confirmForce,
      ...(requestedByDeviceName ? { requestedByDeviceName } : {}),
      requestedAt: now(),
      waitingReasons: [],
      quietSinceMs: null,
    };
    pendingPlan = plan;

    if (base.status === 'downloaded') {
      advanceDownloadedPlan(plan);
    } else {
      resumeSchedulerAfterDrain();
      plan.phase = 'downloading';
      broadcastState(true);
      if (base.status !== 'downloading' && base.status !== 'superseding') {
        void options.updater.downloadAvailableUpdate(false);
        await Promise.resolve();
        if (pendingPlan !== plan) {
          throw new HostError(lastOutcome?.errorCode ?? 'UPDATE_DOWNLOAD_FAILED');
        }
      }
    }

    const nextState = buildState();
    return {
      accepted: true,
      phase: plan.phase,
      targetVersion: expectedVersion,
      state: nextState,
    };
  }

  function handleCancelPendingRestart(): { cancelled: boolean; state: RemoteHostUpdateState } {
    if (options.updater.getState().status === 'installing' || pendingPlan?.phase === 'restarting') {
      throw new HostError('UPDATE_ALREADY_RESTARTING');
    }
    const hadPending = pendingPlan !== null;
    clearDrainTimer();
    clearApplyTimer();
    pendingPlan = null;
    resumeSchedulerAfterDrain();
    if (hadPending) {
      broadcastState(true);
    }
    return { cancelled: hadPending, state: buildState() };
  }

  const handlers: Handlers = {
    'hostUpdates.getState': () => buildState(),
    'hostUpdates.check': async () => {
      if (pendingPlan?.phase === 'restarting' || options.updater.getState().status === 'installing') {
        throw new HostError('UPDATE_ALREADY_RESTARTING');
      }
      if (pendingPlan?.phase === 'draining') {
        throw new HostError('UPDATE_DRAIN_IN_PROGRESS');
      }
      await options.updater.checkForUpdates();
      broadcastState(true);
      return buildState();
    },
    'hostUpdates.download': () => handleDownload(),
    'hostUpdates.pauseDownload': () => {
      options.updater.pauseDownload();
      broadcastState(true);
      return buildState();
    },
    'hostUpdates.resumeDownload': () => handleDownload(),
    'hostUpdates.install': (input) => handleInstall(input),
    'hostUpdates.cancelPendingRestart': () => handleCancelPendingRestart(),
  };

  function dispose(): void {
    disposed = true;
    unsubscribeUpdater();
    clearTrailingProgress();
    clearDrainTimer();
    clearApplyTimer();
    pendingPlan = null;
    resumeSchedulerAfterDrain();
  }

  return {
    handlers,
    getState: () => buildState(),
    getPendingRestart: () => toPendingView(pendingPlan),
    isSchedulerPausedForUpdate: () => schedulerPausedByDrain,
    dispose,
  };
}

export type HostUpdateService = ReturnType<typeof createHostUpdateService>;
