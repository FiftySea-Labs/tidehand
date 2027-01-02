/**
 * Core protocol constants, topic definitions, and error codes shared across
 * the Mac desktop host, zero-knowledge relay, and Expo React Native mobile app.
 */

export const REMOTE_PROTOCOL_VERSION = 1;

/** projects.create accepts dedicatedBot in the same transaction as project creation. */
export const PROJECT_DEDICATED_BOT_CAPABILITY = 'project-dedicated-bot-v1';

/** Host & client support smart project directory inspection (`projects.inspectDirectory`), existing-project import mode, archive recovery, and removed-project asset reclaim. */
export const PROJECT_IMPORT_LIFECYCLE_CAPABILITY = 'project-import-lifecycle-v1';

/** Capability advertised when host & client support owner remote privilege elevation (L1 confirmed). */
export const REMOTE_PRIVILEGE_ELEVATE_CAPABILITY = 'remote-privilege-elevate-v1';

/** Capability advertised when host & client support workspace skill trust management (`skills.trustWorkspace`). */
export const WORKSPACE_SKILL_TRUST_CAPABILITY = 'workspace-skill-trust-v1';

/** Capability advertised when host & client support authenticated E2EE relay endpoint migration. */
export const RELAY_MIGRATE_CAPABILITY = 'relay-migrate-v1';

/** Capability advertised when host & client support on-demand lossy attachment/artifact image previews (`remote.attachmentPreview`). */
export const ATTACHMENT_PREVIEW_CAPABILITY = 'attachment-preview-v1';

/** Capability advertised when host & client support on-demand video poster thumbnails and H.264 MP4 transcoding (`variant: 'playable_mp4'`). */
export const VIDEO_PREVIEW_CAPABILITY = 'video-preview-v1';

/** Capability advertised when host & client support temporary schedule `endAt` expiration & completion. */
export const SCHEDULE_END_TIME_CAPABILITY = 'schedule-end-time-v1';

/** Capability advertised when host & client support schedule auto-archiving, `maxRuns`, and manual archive/unarchive. */
export const SCHEDULE_ARCHIVE_CAPABILITY = 'schedule-archive-v1';

/** Capability advertised when host & client support opt-out automatic memory dismissal, single-item rollback, and suppression. */
export const MEMORY_OPT_OUT_CAPABILITY = 'memory-opt-out-v1';

/** Capability advertised when host & client support run-scoped approvals (`rememberForRun`). */
export const APPROVAL_RUN_SCOPE_CAPABILITY = 'approval-run-scope-v1';

/** Capability advertised when host & client support unified chat/workspace local file resolution & multi-format preview (`workspace.resolveFile`, `workspace.previewFile`, `workspace.listDir`, `projects.files.resolve`, and chunked `workspace_file` download). */
export const WORKSPACE_PREVIEW_CAPABILITY = 'workspace-preview-v1';

/** Capability advertised when host & client support adaptive remote HTML image optimization and progressive deferred asset hydration (`deferredAssets`, `skippedAssets`, `preferDeferredAssets`). */
export const HTML_PREVIEW_V2_CAPABILITY = 'html-preview-v2';

/** Capability advertised when host & client support synced owner model picker preferences (`pickerPrefs` in `models.list`, `models.toggleFavorite`, and `models.recordRecent`). */
export const MODEL_PICKER_PREFS_CAPABILITY = 'model-picker-prefs-v1';

export type RelayEndpointMode = 'default' | 'custom' | 'lan_only';

/**
 * Authoritative host relay endpoint descriptor delivered exclusively inside the
 * mutually authenticated E2EE channel (`session.ready` and `host:status` events).
 * Never carries `registerSecret` or `hostToken`.
 */
export interface RelayEndpointDescriptor {
  mode: RelayEndpointMode;
  /** Canonical `https://...` (or loopback `http://...`) origin; empty string `""` when `mode === 'lan_only'`. */
  url: string;
  /** Optional 43-char base64url SHA-256(SPKI) pin for self-signed bare IP:port relays. */
  spkiPin?: string;
  /** Monotonic positive integer bumped whenever host relay config changes. */
  revision: number;
  /** Host epoch timestamp (ms) when this revision was committed. */
  updatedAt: number;
}

export type RelayMigrationAckStatus = 'applied' | 'blocked';
export type RelayMigrationBlockedReason = 'PINNED_TRANSPORT_UNAVAILABLE' | 'INVALID_ENDPOINT';

export interface RelayMigrationAckPayload {
  revision: number;
  status: RelayMigrationAckStatus;
  reason?: RelayMigrationBlockedReason;
}

/** Maximum serialized frame size accepted on the remote wire (1 MiB). */
export const MAX_FRAME_BYTES = 1024 * 1024;

/** Hard WebSocket frame limit leaving headroom for protocol-level rejection. */
export const WS_MAX_PAYLOAD_BYTES = 2 * 1024 * 1024;

/** Standard chunk size for encrypted bulk attachment/artifact transfers (256 KiB). */
export const CHUNK_BYTES = 256 * 1024;

/** Maximum number of active topic subscriptions allowed per connected device. */
export const MAX_TOPICS_PER_DEVICE = 32;

/** Maximum JSON nesting depth for incoming remote RPC inputs. */
export const MAX_PAYLOAD_DEPTH = 16;

/** Maximum JSON AST node count for incoming remote RPC inputs. */
export const MAX_PAYLOAD_NODES = 15_000;

/** Maximum aggregate string character length for incoming remote RPC inputs. */
export const MAX_PAYLOAD_STRING_CHARS = 800_000;

/**
 * Default context-window soft cap shared across Desktop host, Desktop renderer, and Mobile.
 * Models with physical context windows larger than this value default to this cap for
 * auto-compaction and context metering unless the BOT enables `allowExtendedContextWindow`.
 */
export const EXTENDED_CONTEXT_SOFT_CAP = 500_000;

/**
 * Previous default soft cap preserved strictly for mixed-version UI compatibility when
 * connecting to older hosts that still soft-cap models above 200K.
 */
export const LEGACY_EXTENDED_CONTEXT_SOFT_CAP = 200_000;

/** Priority lanes preventing bulk file chunks from blocking interactive traffic. */
export type RemoteLane = 'control' | 'bulk';

export type RemoteTopic =
  | 'host:status'
  | 'attention:inbox'
  | 'flows:overview'
  | `bot:${string}:sessions`
  | `group:${string}:sessions`
  | `project:${string}:fs`
  | `run:${string}`;

const ENTITY_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

export function isValidRemoteTopic(value: unknown): value is RemoteTopic {
  if (typeof value !== 'string') return false;
  if (value === 'host:status' || value === 'attention:inbox' || value === 'flows:overview') {
    return true;
  }
  const botMatch = /^bot:([^:]+):sessions$/.exec(value);
  if (botMatch) return ENTITY_ID_PATTERN.test(botMatch[1]!);
  const groupMatch = /^group:([^:]+):sessions$/.exec(value);
  if (groupMatch) return ENTITY_ID_PATTERN.test(groupMatch[1]!);
  const projectMatch = /^project:([^:]+):fs$/.exec(value);
  if (projectMatch) return ENTITY_ID_PATTERN.test(projectMatch[1]!);
  const runMatch = /^run:(.+)$/.exec(value);
  if (runMatch) return ENTITY_ID_PATTERN.test(runMatch[1]!);
  return false;
}

export type PrincipalRolePreset = 'owner' | 'family' | 'collaborator' | 'viewer' | 'custom';
export type BotGrantMode = 'none' | 'read_only' | 'chat_isolated' | 'chat_shared' | 'dedicated';
export type GroupGrantMode = 'none' | 'read_only' | 'chat_isolated' | 'chat_shared';
export type FlowGrantMode = 'none' | 'view_results' | 'run';
export type ProjectGrantMode = 'none' | 'view_only' | 'collaborate' | 'manage';
export type ProjectConversationMode = 'isolated' | 'shared';
export type MemoryAccessMode = 'none' | 'dedicated_only' | 'member_isolated' | 'full';
export type SkillAccessMode = 'none' | 'bound_safe' | 'bound_all';
export type ShellAccessMode = 'none' | 'sandboxed' | 'unsandboxed';

export interface DelegatedEntityManagementGrants {
  flows?: boolean;
  schedules?: boolean;
  projects?: boolean;
  groups?: boolean;
}

export interface ProjectGrantScope {
  /** Normalized project-relative POSIX subdirs/files hidden from this principal (max 64 per project). */
  excludedSubdirs?: string[];
  /** Project conversation visibility ceiling for this principal (defaults to `'isolated'`). */
  conversationMode?: ProjectConversationMode;
}

export type ApprovalAuthority =
  | 'owner_full'
  | 'self_including_high_risk'
  | 'low_risk_self_only'
  | 'delegate_to_owner'
  | 'none';

/** Canonical non-terminal run lifecycle statuses shared across Host, Desktop, and Mobile. */
export const ACTIVE_RUN_STATUS_LIST = [
  'queued',
  'preparing',
  'dispatching',
  'running',
  'waiting_input',
  'waiting_approval',
  'cancelling',
] as const;

export type ActiveRunStatus = (typeof ACTIVE_RUN_STATUS_LIST)[number];

/** Canonical terminal run lifecycle statuses shared across Host, Desktop, and Mobile. */
export const TERMINAL_RUN_STATUS_LIST = ['succeeded', 'partial', 'failed', 'cancelled', 'interrupted'] as const;

export type TerminalRunStatus = (typeof TERMINAL_RUN_STATUS_LIST)[number];

export const ACTIVE_RUN_STATUSES: ReadonlySet<string> = new Set(ACTIVE_RUN_STATUS_LIST);

export const TERMINAL_RUN_STATUSES: ReadonlySet<string> = new Set(TERMINAL_RUN_STATUS_LIST);

export const ALL_RUN_STATUS_SET: ReadonlySet<string> = new Set([
  ...ACTIVE_RUN_STATUS_LIST,
  ...TERMINAL_RUN_STATUS_LIST,
]);

export function isActiveRunStatus(status: unknown): status is ActiveRunStatus {
  return typeof status === 'string' && ACTIVE_RUN_STATUSES.has(status);
}

export function isTerminalRunStatus(status: unknown): status is TerminalRunStatus {
  return typeof status === 'string' && TERMINAL_RUN_STATUSES.has(status);
}

export function isValidRunStatus(status: unknown): status is ActiveRunStatus | TerminalRunStatus {
  return typeof status === 'string' && ALL_RUN_STATUS_SET.has(status);
}

export type SteerMode = 'native' | 'reported' | 'queue-only';

export type SteerFallbackReason =
  | 'NO_ACTIVE_TURN'
  | 'STEER_UNSUPPORTED'
  | 'INPUT_BOUNDARY_BUSY'
  | 'CROSS_PRINCIPAL_ACTIVE_TURN'
  | 'ACTIVE_TURN_SETTLED';

/**
 * Client-facing projection of the authenticated device's effective Host ACL (M18 §3.1).
 * Never contains unauthorized BOT/Flow/Group IDs; host main process remains the sole enforcer.
 */
export interface EffectiveAclView {
  principalId: string;
  displayName: string;
  preset: PrincipalRolePreset;
  aclVersion: number;
  isOwner: boolean;
  /** Host-level toggle controlling whether remote Owner devices may elevate privileges (`true` when omitted by older hosts). */
  allowRemotePrivilegeElevation?: boolean;
  /** Authorized BOT modes visible to this principal (never leaks unauthorized botIds). */
  botModes: Record<string, Exclude<BotGrantMode, 'none'>>;
  /** Authorized Group Chat modes visible to this principal (never leaks unauthorized groupChatIds). */
  groupModes?: Record<string, Exclude<GroupGrantMode, 'none'>>;
  /** Authorized Flow modes visible to this principal. */
  flowModes: Record<string, Exclude<FlowGrantMode, 'none'>>;
  /** Authorized Project modes visible to this principal (never leaks unauthorized projectIds). */
  projectModes?: Record<string, Exclude<ProjectGrantMode, 'none'>>;
  /** Effective conversation mode per authorized Project (never leaks `excludedSubdirs` paths). */
  projectConversationModes?: Record<string, ProjectConversationMode>;
  capabilities: {
    canApproveTools: 'full' | 'self_high_risk' | 'low_risk_only' | 'delegate_to_owner' | 'none';
    workspaceBrowseAndDiff: boolean;
    workspaceApplyUndo: boolean;
    artifactDownload: boolean;
    attachmentUpload: boolean;
    canSelectBotModel: boolean;
    canToggleSchedules: boolean;
    canManagePersonalSchedules?: boolean;
    remainingPersonalScheduleSlots?: number;
    canCreateDedicatedBot?: boolean;
    remainingDedicatedBotSlots?: number;
    canManageBots?: boolean;
    canManageFlows?: boolean;
    canManageGroups?: boolean;
    canManageProjects?: boolean;
    canManageSchedules?: boolean;
    memoryAccess?: MemoryAccessMode;
    skillAccess?: SkillAccessMode;
    shellAccess?: ShellAccessMode;
    allowTrustedMode?: boolean;
    allowOverlayDirect?: boolean;
    allowHostUpdates?: boolean;
    allowHostMcpAndCua?: boolean;
    entityManagement?: DelegatedEntityManagementGrants;
  };
}

export type RemoteErrorCode =
  | 'PROTOCOL_VERSION_MISMATCH'
  | 'CLIENT_UPGRADE_REQUIRED'
  | 'HOST_UPGRADE_REQUIRED'
  | 'REMOTE_DISABLED'
  | 'REMOTE_ACTION_NOT_ALLOWED'
  | 'REMOTE_PRIVILEGE_REQUIRED'
  | 'APPROVAL_OWNER_REQUIRED'
  | 'QUOTA_EXCEEDED'
  | 'ACL_FORBIDDEN'
  | 'PAYLOAD_TOO_LARGE'
  | 'INVALID_INPUT'
  | 'INVALID_MESSAGE'
  | 'SUBSCRIPTION_LIMIT_EXCEEDED'
  | 'DEVICE_REVOKED'
  | 'DEVICE_DISABLED'
  | 'CLOCK_SKEW'
  | 'E2EE_HANDSHAKE_FAILED'
  | 'E2EE_DECRYPT_FAILED'
  | 'E2EE_REPLAY_DETECTED'
  | 'E2EE_KEY_ROTATION_REQUIRED'
  | 'PAIR_CODE_INVALID'
  | 'PAIR_PROOF_MISMATCH'
  | 'PAIR_HOST_MISMATCH'
  | 'PAIR_REJECTED'
  | 'PAIR_EXPIRED'
  | 'RATE_LIMITED'
  | 'APPLICATION_ERROR';

export class RemoteProtocolError extends Error {
  constructor(
    public readonly code: RemoteErrorCode | string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(code);
    this.name = 'RemoteProtocolError';
  }
}
