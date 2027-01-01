/**
 * Restart readiness & unattended idle auto-relaunch policy for desktop updates.
 * Combines multi-dimensional blocker checks with bounded idle/quiet/cooldown
 * gating so updates never interrupt active BOT/Flow runs or file transfers.
 */

export type UpdateSystemIdleState = 'active' | 'idle' | 'locked' | 'unknown';

export type UpdateBlockerReason =
  | 'active_runs'
  | 'active_file_transfers'
  | 'runtime_download'
  | 'active_terminals'
  | 'browser_takeover'
  | 'remote_interactive_session'
  | 'updater_busy'
  | 'move_to_applications_required';

export interface UpdateReadinessInput {
  activeRunCount: number;
  activeFileTransferCount: number;
  activeRuntimeDownloadCount: number;
  activeTerminalCount?: number;
  browserTakeoverActive?: boolean;
  remoteInteractiveActive: boolean;
  updaterBusy: boolean;
  isMacApplicationsFolderOk: boolean;
  /** When true, also blocks if a mobile client was actively interacting recently. */
  unattended?: boolean;
}

export interface UpdateReadinessResult {
  safeToRestart: boolean;
  reasons: UpdateBlockerReason[];
  activeRunCount: number;
  activeFileTransferCount: number;
  activeRuntimeDownloadCount: number;
  activeTerminalCount: number;
  browserTakeoverActive: boolean;
}

export const AUTO_UPDATE_IDLE_THRESHOLD_SECONDS = 10 * 60;
export const AUTO_UPDATE_BUSY_QUIET_PERIOD_MS = 60 * 1_000;
export const AUTO_UPDATE_RESUME_COOLDOWN_MS = 60 * 1_000;

export type IdleAutoInstallBlockReason =
  | 'disabled'
  | 'not_downloaded'
  | 'suppressed_previous_failure'
  | 'relaunching'
  | 'busy'
  | 'recent_busy'
  | 'recent_resume'
  | 'screen_state_unknown'
  | 'user_active'
  | 'move_to_applications_required';

export interface IdleAutoInstallInput {
  enabled: boolean;
  status: string;
  isInstalling: boolean;
  suppressedByFailure: boolean;
  readiness: UpdateReadinessResult;
  idleState: UpdateSystemIdleState;
  idleTimeSeconds: number;
  nowMs: number;
  lastBusyAtMs: number | null;
  lastResumeAtMs: number | null;
  idleThresholdSeconds?: number;
  busyQuietPeriodMs?: number;
  resumeCooldownMs?: number;
}

/** Evaluates all active desktop workloads that must not be abruptly killed by an update restart. */
export function evaluateUpdateReadiness(input: UpdateReadinessInput): UpdateReadinessResult {
  const activeTerminalCount = Math.max(0, input.activeTerminalCount ?? 0);
  const browserTakeoverActive = input.browserTakeoverActive === true;
  const reasons: UpdateBlockerReason[] = [];
  if (!input.isMacApplicationsFolderOk) reasons.push('move_to_applications_required');
  if (input.activeRunCount > 0) reasons.push('active_runs');
  if (input.activeFileTransferCount > 0) reasons.push('active_file_transfers');
  if (input.activeRuntimeDownloadCount > 0) reasons.push('runtime_download');
  if (activeTerminalCount > 0) reasons.push('active_terminals');
  if (browserTakeoverActive) reasons.push('browser_takeover');
  if (input.unattended && input.remoteInteractiveActive) reasons.push('remote_interactive_session');
  if (input.updaterBusy) reasons.push('updater_busy');
  return {
    safeToRestart: reasons.length === 0,
    reasons,
    activeRunCount: input.activeRunCount,
    activeFileTransferCount: input.activeFileTransferCount,
    activeRuntimeDownloadCount: input.activeRuntimeDownloadCount,
    activeTerminalCount,
    browserTakeoverActive,
  };
}

export function getIdleUpdateEligibilityBlocker(
  input: Pick<IdleAutoInstallInput, 'enabled' | 'status' | 'isInstalling' | 'suppressedByFailure'>,
): IdleAutoInstallBlockReason | null {
  if (!input.enabled) return 'disabled';
  if (input.status !== 'downloaded') return 'not_downloaded';
  if (input.isInstalling) return 'relaunching';
  if (input.suppressedByFailure) return 'suppressed_previous_failure';
  return null;
}

/**
 * Determines whether an opt-in unattended idle auto-relaunch may proceed right now.
 * Returns `null` when safe to launch, or a deterministic block reason otherwise.
 */
export function getIdleAutoInstallBlockReason(input: IdleAutoInstallInput): IdleAutoInstallBlockReason | null {
  const idleThresholdSeconds = input.idleThresholdSeconds ?? AUTO_UPDATE_IDLE_THRESHOLD_SECONDS;
  const busyQuietPeriodMs = input.busyQuietPeriodMs ?? AUTO_UPDATE_BUSY_QUIET_PERIOD_MS;
  const resumeCooldownMs = input.resumeCooldownMs ?? AUTO_UPDATE_RESUME_COOLDOWN_MS;

  const blocker = getIdleUpdateEligibilityBlocker(input);
  if (blocker) return blocker;
  if (input.readiness.reasons.includes('move_to_applications_required')) {
    return 'move_to_applications_required';
  }
  if (!input.readiness.safeToRestart) return 'busy';
  if (input.lastBusyAtMs !== null && input.nowMs - input.lastBusyAtMs < busyQuietPeriodMs) {
    return 'recent_busy';
  }
  if (input.lastResumeAtMs !== null && input.nowMs - input.lastResumeAtMs < resumeCooldownMs) {
    return 'recent_resume';
  }
  // A locked screen is a valid unattended state; unreadable state fails closed.
  if (input.idleState === 'unknown') return 'screen_state_unknown';
  if (input.idleState === 'active') return 'user_active';
  if (input.idleTimeSeconds < idleThresholdSeconds) return 'user_active';
  return null;
}
