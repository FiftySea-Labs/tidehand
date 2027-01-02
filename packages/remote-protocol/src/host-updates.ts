/**
 * Shared protocol contracts and runtime validators for Owner-only remote host
 * app update inspection, download, graceful drain, and restart (`host-update-v1`).
 */

/** Capability advertised when host & client support Owner-only remote host app updates. */
export const HOST_UPDATE_CAPABILITY = 'host-update-v1';

export type HostUpdateStatusKind =
  | 'idle'
  | 'checking'
  | 'up_to_date'
  | 'available'
  | 'downloading'
  | 'paused'
  | 'downloaded'
  | 'superseding'
  | 'installing'
  | 'error'
  | 'unsupported';

export type HostUpdateUnsupportedReason =
  | 'dev_build'
  | 'unsigned_build'
  | 'move_to_applications_required'
  | 'package_manager_managed'
  | 'unsupported_platform';

export type HostUpdateBlockerReason =
  | 'active_runs'
  | 'active_file_transfers'
  | 'runtime_download'
  | 'active_terminals'
  | 'browser_takeover'
  | 'remote_interactive_session'
  | 'updater_busy'
  | 'move_to_applications_required';

export type HostUpdateRestartMode = 'when_idle' | 'now';

export type HostUpdatePendingPhase = 'downloading' | 'draining' | 'restarting';

export interface RemoteHostUpdateReleaseInfo {
  version: string;
  releaseUrl?: string;
  publishedAt?: string;
  notes?: string;
}

export interface RemoteHostUpdateDownloadProgress {
  percent: number;
  transferredBytes: number;
  totalBytes: number;
  bytesPerSecond: number;
  resumedFromBytes?: number;
  source?: 'mirror' | 'github' | 'custom';
  pausedReason?: 'user' | 'network' | 'disk_full';
}

export interface RemoteHostUpdateReadiness {
  safeToRestart: boolean;
  reasons: HostUpdateBlockerReason[];
  activeRunCount: number;
  activeFileTransferCount: number;
  activeRuntimeDownloadCount: number;
  activeTerminalCount: number;
  browserTakeoverActive: boolean;
}

export interface RemoteHostUpdatePendingRestart {
  mode: HostUpdateRestartMode;
  targetVersion: string;
  phase: HostUpdatePendingPhase;
  requestedByDeviceName?: string;
  requestedAt: number;
  restartingStartedAt?: number;
  waitingReasons: HostUpdateBlockerReason[];
}

export interface RemoteHostUpdateOutcome {
  kind: 'succeeded' | 'failed';
  fromVersion?: string;
  targetVersion: string;
  errorCode?: string;
  at: number;
}

export interface RemoteHostUpdateState {
  currentVersion: string;
  platform: string;
  channel: 'stable' | 'beta';
  status: HostUpdateStatusKind;
  nativeSupported: boolean;
  unsupportedReason?: HostUpdateUnsupportedReason;
  availableRelease?: RemoteHostUpdateReleaseInfo;
  downloadedRelease?: RemoteHostUpdateReleaseInfo;
  downloadProgress?: RemoteHostUpdateDownloadProgress;
  lastCheckedAt?: number;
  errorCode?: string;
  previousFailedVersion?: string | null;
  readiness: RemoteHostUpdateReadiness;
  pendingRestart?: RemoteHostUpdatePendingRestart;
  lastOutcome?: RemoteHostUpdateOutcome;
}

export interface RemoteHostUpdateInstallRequest {
  expectedVersion: string;
  mode: HostUpdateRestartMode;
  confirmForce?: boolean;
}

export interface RemoteHostUpdateInstallResult {
  accepted: true;
  phase: HostUpdatePendingPhase;
  targetVersion: string;
  state: RemoteHostUpdateState;
}

export interface RemoteHostRestartingEventPayload {
  fromVersion: string;
  targetVersion: string;
  requestedByDeviceName?: string;
  startedAt: number;
}

export const HOST_UPDATE_ACTIONS = [
  'hostUpdates.getState',
  'hostUpdates.check',
  'hostUpdates.download',
  'hostUpdates.pauseDownload',
  'hostUpdates.resumeDownload',
  'hostUpdates.install',
  'hostUpdates.cancelPendingRestart',
] as const;

const STATUS_KINDS: ReadonlySet<string> = new Set<HostUpdateStatusKind>([
  'idle',
  'checking',
  'up_to_date',
  'available',
  'downloading',
  'paused',
  'downloaded',
  'superseding',
  'installing',
  'error',
  'unsupported',
]);

const UNSUPPORTED_REASONS: ReadonlySet<string> = new Set<HostUpdateUnsupportedReason>([
  'dev_build',
  'unsigned_build',
  'move_to_applications_required',
  'package_manager_managed',
  'unsupported_platform',
]);

const BLOCKER_REASONS: ReadonlySet<string> = new Set<HostUpdateBlockerReason>([
  'active_runs',
  'active_file_transfers',
  'runtime_download',
  'active_terminals',
  'browser_takeover',
  'remote_interactive_session',
  'updater_busy',
  'move_to_applications_required',
]);

const PENDING_PHASES: ReadonlySet<string> = new Set<HostUpdatePendingPhase>(['downloading', 'draining', 'restarting']);

const RESTART_MODES: ReadonlySet<string> = new Set<HostUpdateRestartMode>(['when_idle', 'now']);

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function nonNegInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

function cleanShortString(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, maxLen);
}

function cleanHttpsUrl(value: unknown): string | undefined {
  const str = cleanShortString(value, 512);
  if (!str) return undefined;
  return str.startsWith('https://') ? str : undefined;
}

function parseReleaseInfo(raw: unknown): RemoteHostUpdateReleaseInfo | undefined {
  const obj = asRecord(raw);
  if (!obj) return undefined;
  const version = cleanShortString(obj.version, 64);
  if (!version) return undefined;
  const releaseUrl = cleanHttpsUrl(obj.releaseUrl);
  const publishedAt = cleanShortString(obj.publishedAt, 64);
  const notes = cleanShortString(obj.notes, 2_000);
  return {
    version,
    ...(releaseUrl ? { releaseUrl } : {}),
    ...(publishedAt ? { publishedAt } : {}),
    ...(notes ? { notes } : {}),
  };
}

function parseProgress(raw: unknown): RemoteHostUpdateDownloadProgress | undefined {
  const obj = asRecord(raw);
  if (!obj || typeof obj.percent !== 'number' || !Number.isFinite(obj.percent)) return undefined;
  const resumedFromBytes =
    typeof obj.resumedFromBytes === 'number' && Number.isFinite(obj.resumedFromBytes) && obj.resumedFromBytes > 0
      ? Math.floor(obj.resumedFromBytes)
      : undefined;
  const source = obj.source === 'mirror' || obj.source === 'github' || obj.source === 'custom' ? obj.source : undefined;
  const pausedReason =
    obj.pausedReason === 'user' || obj.pausedReason === 'network' || obj.pausedReason === 'disk_full'
      ? obj.pausedReason
      : undefined;
  return {
    percent: Math.max(0, Math.min(100, Math.round(obj.percent * 10) / 10)),
    transferredBytes: nonNegInt(obj.transferredBytes),
    totalBytes: nonNegInt(obj.totalBytes),
    bytesPerSecond: nonNegInt(obj.bytesPerSecond),
    ...(resumedFromBytes !== undefined ? { resumedFromBytes } : {}),
    ...(source ? { source } : {}),
    ...(pausedReason ? { pausedReason } : {}),
  };
}

function parseBlockerList(raw: unknown): HostUpdateBlockerReason[] {
  if (!Array.isArray(raw)) return [];
  const out: HostUpdateBlockerReason[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && BLOCKER_REASONS.has(item) && !out.includes(item as HostUpdateBlockerReason)) {
      out.push(item as HostUpdateBlockerReason);
    }
    if (out.length >= 16) break;
  }
  return out;
}

function parsePendingRestart(raw: unknown): RemoteHostUpdatePendingRestart | undefined {
  const obj = asRecord(raw);
  if (!obj) return undefined;
  const mode = typeof obj.mode === 'string' && RESTART_MODES.has(obj.mode) ? (obj.mode as HostUpdateRestartMode) : null;
  const phase =
    typeof obj.phase === 'string' && PENDING_PHASES.has(obj.phase) ? (obj.phase as HostUpdatePendingPhase) : null;
  const targetVersion = cleanShortString(obj.targetVersion, 64);
  if (!mode || !phase || !targetVersion) return undefined;
  const requestedByDeviceName = cleanShortString(obj.requestedByDeviceName, 80);
  const restartingStartedAt =
    typeof obj.restartingStartedAt === 'number' &&
    Number.isFinite(obj.restartingStartedAt) &&
    obj.restartingStartedAt > 0
      ? Math.floor(obj.restartingStartedAt)
      : undefined;
  return {
    mode,
    targetVersion,
    phase,
    ...(requestedByDeviceName ? { requestedByDeviceName } : {}),
    requestedAt: nonNegInt(obj.requestedAt),
    ...(restartingStartedAt !== undefined ? { restartingStartedAt } : {}),
    waitingReasons: parseBlockerList(obj.waitingReasons),
  };
}

function parseOutcome(raw: unknown): RemoteHostUpdateOutcome | undefined {
  const obj = asRecord(raw);
  if (!obj) return undefined;
  const kind = obj.kind === 'succeeded' || obj.kind === 'failed' ? obj.kind : null;
  const targetVersion = cleanShortString(obj.targetVersion, 64);
  if (!kind || !targetVersion) return undefined;
  const fromVersion = cleanShortString(obj.fromVersion, 64);
  const errorCode = cleanShortString(obj.errorCode, 96);
  return {
    kind,
    ...(fromVersion ? { fromVersion } : {}),
    targetVersion,
    ...(errorCode ? { errorCode } : {}),
    at: nonNegInt(obj.at),
  };
}

/** Validates and normalizes an untrusted `RemoteHostUpdateState` payload. */
export function parseRemoteHostUpdateState(raw: unknown): RemoteHostUpdateState | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const currentVersion = cleanShortString(obj.currentVersion, 64);
  const status =
    typeof obj.status === 'string' && STATUS_KINDS.has(obj.status) ? (obj.status as HostUpdateStatusKind) : null;
  if (!currentVersion || !status) return null;

  const platform = cleanShortString(obj.platform, 32) ?? 'darwin';
  const channel = obj.channel === 'beta' ? 'beta' : 'stable';
  const nativeSupported = obj.nativeSupported === true;
  const unsupportedReason =
    typeof obj.unsupportedReason === 'string' && UNSUPPORTED_REASONS.has(obj.unsupportedReason)
      ? (obj.unsupportedReason as HostUpdateUnsupportedReason)
      : undefined;

  const readinessObj = asRecord(obj.readiness);
  const reasons = parseBlockerList(readinessObj?.reasons);
  const readiness: RemoteHostUpdateReadiness = {
    safeToRestart: readinessObj ? readinessObj.safeToRestart === true && reasons.length === 0 : reasons.length === 0,
    reasons,
    activeRunCount: nonNegInt(readinessObj?.activeRunCount),
    activeFileTransferCount: nonNegInt(readinessObj?.activeFileTransferCount),
    activeRuntimeDownloadCount: nonNegInt(readinessObj?.activeRuntimeDownloadCount),
    activeTerminalCount: nonNegInt(readinessObj?.activeTerminalCount),
    browserTakeoverActive: readinessObj?.browserTakeoverActive === true,
  };

  const availableRelease = parseReleaseInfo(obj.availableRelease);
  const downloadedRelease = parseReleaseInfo(obj.downloadedRelease);
  const downloadProgress = parseProgress(obj.downloadProgress);
  const lastCheckedAt =
    typeof obj.lastCheckedAt === 'number' && Number.isFinite(obj.lastCheckedAt) && obj.lastCheckedAt > 0
      ? Math.floor(obj.lastCheckedAt)
      : undefined;
  const errorCode = cleanShortString(obj.errorCode, 96);
  const previousFailedVersion =
    obj.previousFailedVersion === null ? null : cleanShortString(obj.previousFailedVersion, 64);
  const pendingRestart = parsePendingRestart(obj.pendingRestart);
  const lastOutcome = parseOutcome(obj.lastOutcome);

  return {
    currentVersion,
    platform,
    channel,
    status,
    nativeSupported,
    ...(unsupportedReason ? { unsupportedReason } : {}),
    ...(availableRelease ? { availableRelease } : {}),
    ...(downloadedRelease ? { downloadedRelease } : {}),
    ...(downloadProgress ? { downloadProgress } : {}),
    ...(lastCheckedAt !== undefined ? { lastCheckedAt } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(previousFailedVersion !== undefined ? { previousFailedVersion } : {}),
    readiness,
    ...(pendingRestart ? { pendingRestart } : {}),
    ...(lastOutcome ? { lastOutcome } : {}),
  };
}

/** Validates a `host.restarting` topic event payload. */
export function parseRemoteHostRestartingEvent(raw: unknown): RemoteHostRestartingEventPayload | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const fromVersion = cleanShortString(obj.fromVersion, 64);
  const targetVersion = cleanShortString(obj.targetVersion, 64);
  if (!fromVersion || !targetVersion) return null;
  const requestedByDeviceName = cleanShortString(obj.requestedByDeviceName, 80);
  return {
    fromVersion,
    targetVersion,
    ...(requestedByDeviceName ? { requestedByDeviceName } : {}),
    startedAt: nonNegInt(obj.startedAt),
  };
}

/** Validates the response from `hostUpdates.install`. */
export function parseRemoteHostUpdateInstallResult(raw: unknown): RemoteHostUpdateInstallResult | null {
  const obj = asRecord(raw);
  if (obj?.accepted !== true) return null;
  const phase =
    typeof obj.phase === 'string' && PENDING_PHASES.has(obj.phase) ? (obj.phase as HostUpdatePendingPhase) : null;
  const targetVersion = cleanShortString(obj.targetVersion, 64);
  const state = parseRemoteHostUpdateState(obj.state);
  if (!phase || !targetVersion || !state) return null;
  return {
    accepted: true,
    phase,
    targetVersion,
    state,
  };
}
