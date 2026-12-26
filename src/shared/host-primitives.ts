import type { ControlActionSummaryMeta } from '@tidehand/i18n';
import type {
  MobileActionCardBlock,
  ProactiveFeedbackUiBlock,
  SteerFallbackReason,
  SteerMode,
} from '@tidehand/remote-protocol';
import type { ImageAnnotationSummary } from './image-annotation';
import type { OutputLimitDetails } from './models/output-limit';
import type { OsPermissionErrorContext } from './system-permissions';

export type Data = Record<string, unknown>;
export type Item = Data & { id: string; version?: number };
export type ObjectRef = { kind: 'bot' | 'flow'; id: string };

export type ExecutorPermissionPolicy = 'ask' | 'workspace_auto' | 'trusted';
export type BotPermissionPolicy = ExecutorPermissionPolicy;
export type CrossProviderHandoffPolicy = 'ask_on_cross_provider' | 'trust_configured_routes' | 'strict_always_ask';

export type ControlActionKind =
  | 'schedule_create'
  | 'schedule_update'
  | 'schedule_set_enabled'
  | 'create_flow'
  | 'flow_update'
  | 'delete_flow'
  | 'bot_create'
  | 'bot_update'
  | 'bot_archive'
  | 'bot_group_manage'
  | 'skill_create'
  | 'skill_update'
  | 'save_memory'
  | 'forget_memory'
  | 'project_memory_write'
  | 'project_memory_propose'
  | 'user_profile_update'
  | 'session_create'
  | 'session_rename'
  | 'session_archive'
  | 'app_settings_update'
  | 'app_settings_reset'
  | 'bot_settings_update'
  | 'mcp_settings_update'
  | 'skill_settings_update'
  | 'proactive_config_update'
  | 'settings_link';

export type { ControlActionSummaryMeta } from '@tidehand/i18n';

export type ControlActionRecord = Item & {
  id: string;
  version: number;
  runId: string;
  botId: string;
  sessionId?: string;
  kind: ControlActionKind;
  targetId: string;
  targetName: string;
  summary: string;
  summaryMeta?: ControlActionSummaryMeta;
  settingsPath?: string;
  targetRoute?: string;
  beforeSnapshot?: Data;
  afterSnapshot?: Data;
  afterVersion: number;
  undone: boolean;
  undoneAt?: number;
  createdAt: number;
};

export type ControlActionUndoResult = {
  ok: true;
  alreadyUndone?: boolean;
  action: ControlActionRecord;
};

export type ApprovalRuleRecord = Item & {
  id: string;
  version: number;
  executor: ObjectRef;
  scopeKey: string;
  scopeLabel: string;
  toolName: string;
  createdAt: number;
  expiresAt?: number;
  lastUsedAt?: number;
  workspacePath?: string;
  policySnapshot?: ExecutorPermissionPolicy;
  executorVersion?: number;
};

export type MemoryTier = 'essential' | 'searchable';
export type { SteerFallbackReason, SteerMode };

export type SteerDeliveryResult =
  | { delivery: 'steered'; runId: string; messageId?: string }
  | { delivery: 'answered_input'; runId: string; messageId?: string; resolvedAttentionId: string }
  | {
      delivery: 'queued';
      runId: string;
      messageId?: string;
      reason: SteerFallbackReason;
      queued?: boolean;
    };

export type TurnChangeIncompleteReason =
  | 'opaque-tool'
  | 'outside-workspace'
  | 'file-too-large'
  | 'binary-file'
  | 'sensitive-file'
  | 'read-failed'
  | 'diff-too-large'
  | 'git-state-blocked'
  | 'concurrent-workspace';

export type TurnChangeFileSummary = {
  path: string;
  status: 'added' | 'modified' | 'deleted';
  additions: number;
  deletions: number;
  beforeSha256?: string;
  afterSha256?: string;
};

export type TurnChangeSetSummary = Item & {
  id: string;
  botId: string;
  sessionId: string;
  runId: string;
  anchorMessageId: string;
  cwd: string;
  projectId?: string;
  source: 'controlled-cow' | 'git-shadow' | 'hybrid';
  state: 'complete' | 'partial';
  workspaceState: 'applied' | 'undone';
  isReversible: boolean;
  incompleteReasons: TurnChangeIncompleteReason[];
  files: TurnChangeFileSummary[];
  fileCount: number;
  additions: number;
  deletions: number;
  createdAt: number;
  completedAt: number;
};

export type TurnChangeDiffLine = {
  type: 'context' | 'add' | 'del';
  oldLine?: number;
  newLine?: number;
  text: string;
};

export type TurnChangeDiffHunk = {
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: TurnChangeDiffLine[];
};

export type TurnChangeFileDiff = TurnChangeFileSummary & {
  hunks: TurnChangeDiffHunk[];
  unifiedDiff: string;
};

export type TurnChangeSetDetail = TurnChangeSetSummary & {
  unifiedDiff: string;
  diffs: TurnChangeFileDiff[];
};

export type TurnChangeActionResult = {
  action: 'undo' | 'reapply';
  changed: boolean;
  summary: TurnChangeSetSummary;
};

export type CrossEngineRewindInfo = {
  crossed: boolean;
  previousHarness?: string;
  activeHarness?: string;
  priorTurnCount: number;
};

export type RewindPreview = {
  botId: string;
  sessionId: string;
  targetMessageId: string;
  targetMessageSeq: number;
  targetMessageText: string;
  removedMessageCount: number;
  removedUserTurns: number;
  affectedChangeSets: TurnChangeSetSummary[];
  filesToRevert: Array<{
    path: string;
    status: 'added' | 'modified' | 'deleted';
    conflict?: boolean;
    conflictReason?: string;
  }>;
  hasConflicts: boolean;
  affectedMemoryIds: string[];
  affectedCandidateIds: string[];
  crossEngineRewind?: CrossEngineRewindInfo;
};

export type RewindCommitResult = {
  sessionId: string;
  targetMessageId: string;
  targetMessageText: string;
  removedMessageCount: number;
  revertedChangeSetCount: number;
  revertedFileCount: number;
  invalidatedMemoryCount: number;
  preRollbackSnapshotId?: string;
  crossEngineRewind?: CrossEngineRewindInfo;
};

export type AttachmentKind = 'image' | 'pdf' | 'text' | 'file';

export type AttachmentOrigin = 'upload' | 'deliverable' | 'generated' | 'annotation';

export type AttachmentMeta = Item & {
  id: string;
  botId: string;
  owner?: ObjectRef;
  sessionId?: string;
  groupChatId?: string;
  messageId?: string;
  runId?: string;
  uploadedByPrincipalId?: string;
  origin?: AttachmentOrigin;
  caption?: string;
  name: string;
  mimeType: string;
  bytes: number;
  kind: AttachmentKind;
  width?: number;
  height?: number;
  dangerous?: boolean;
  sha256: string;
  createdAt: number;
  originalAttachmentId?: string;
  annotationSummary?: ImageAnnotationSummary;
};

export type ModelSelection = { effort?: string; fast?: boolean } & (
  | { kind: 'direct'; connectionId: string; modelId: string }
  | { kind: 'modelRoute'; routeId: string }
  | { kind: 'providerRoute'; routeId: string; modelKey: string }
);

export type RunStatus =
  | 'queued'
  | 'preparing'
  | 'dispatching'
  | 'running'
  | 'waiting_input'
  | 'waiting_approval'
  | 'cancelling'
  | 'succeeded'
  | 'partial'
  | 'failed'
  | 'cancelled'
  | 'interrupted';

export interface RunRequest {
  requestId: string;
  trigger:
    | 'bot_message'
    | 'group_message'
    | 'flow_manual'
    | 'object_call'
    | 'schedule'
    | 'schedule_trial'
    | 'proactive'
    | 'follow_up'
    | 'memory_review'
    | 'memory_curation'
    | 'flow_retrospective'
    | 'flow_builder'
    | 'session_title';
  executor: ObjectRef;
  target: {
    sessionId?: string;
    flowId?: string;
    reviewId?: string;
    retrospectiveId?: string;
    groupChatId?: string;
    groupSessionId?: string;
    groupRoundId?: string;
  };
  input?: Data;
  inputRefs?: string[];
  origin?: Data;
  parentRunId?: string;
  /** When true, parent run exit or cancellation does not cascade-cancel this child run. */
  detachFromParent?: boolean;
  modelOverride?: ModelSelection;
}

export type SwitchOfferCandidate = {
  connectionId: string;
  connectionName: string;
  modelId: string;
  modelName: string;
  harness: string;
  selection: ModelSelection;
  crossConnection: boolean;
  requiresHandoff: boolean;
};

export type SwitchOffer = {
  routeId: string;
  routeName: string;
  fromLabel?: string;
  reason?: string;
  /** True when the route has `autoFallback` enabled and the offer was produced for a mid-turn read-only failure. */
  autoFallbackEnabled?: boolean;
  /** Specific reason automatic mid-turn fallback did not intervene when `autoFallbackEnabled` is true. */
  autoFallbackBlockedReason?: 'handoff_policy' | 'mid_turn_output' | 'fallback_limit';
  candidate: SwitchOfferCandidate;
  alternatives?: SwitchOfferCandidate[];
};

export type RunStepNote = {
  id: string;
  text: string;
  createdAt: number;
  /** Number of `steps` already recorded when this intermediate narration was archived. */
  afterStepCount: number;
};

export type ChildRunSummary = Item & {
  rootRunId: string;
  parentRunId: string;
  childRunId: string;
  executor: ObjectRef;
  target: ObjectRef;
  required: boolean;
  stepId?: string;
  status: string;
  createdAt: number;
  needsVerification?: boolean;
  targetName?: string;
  durationMs?: number;
  resultExcerpt?: string;
  error?: string;
};

export type RunUsage = {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  cacheWrite5mTokens?: number;
  cacheWrite1hTokens?: number;
  reasoningTokens?: number;
  cachedTokens?: number;
  totalTokens?: number;
  contextTokens?: number;
  reportedCostUsd?: number;
  incomplete?: boolean;
};

export type RunTiming = {
  queuedMs?: number;
  ttftMs?: number;
  durationMs?: number;
  generationMs?: number;
  tokensPerSec?: number;
};

export type McpAppUiBlock = {
  id: string;
  kind: 'mcp_app';
  serverId: string;
  serverName: string;
  toolName: string;
  toolLabel: string;
  resourceUri: string;
  mimeType: string;
  html: string;
  toolInput?: Data;
  toolResult?: Data;
};

export type A2uiSurfaceBlock = {
  id: string;
  kind: 'a2ui';
  surfaceId: string;
  messages: Data[];
  submittedAction?: {
    name: string;
    actionLabel?: string;
    submittedAt: number;
    summary?: string;
    values?: Record<string, unknown>;
  };
  dismissedAt?: number;
};

export type HtmlArtifactUiBlock = {
  id: string;
  kind: 'html_artifact';
  title: string;
  html: string;
  height?: number;
  source?: 'tool' | 'fence';
};

export type ImageGenerationAspectRatio = 'square' | 'landscape' | 'portrait';

export type ImageGenerationUiBlock = {
  id: string;
  kind: 'image_generation';
  status: 'generating' | 'completed' | 'failed' | 'interrupted';
  prompt?: string;
  aspectRatio?: ImageGenerationAspectRatio;
  width?: number;
  height?: number;
  attachment?: AttachmentMeta;
  error?: string;
  startedAt?: number;
  completedAt?: number;
};

export type UiBlock =
  | McpAppUiBlock
  | A2uiSurfaceBlock
  | HtmlArtifactUiBlock
  | ImageGenerationUiBlock
  | MobileActionCardBlock
  | ProactiveFeedbackUiBlock;

export type RunErrorCandidate = {
  connectionName?: string;
  modelId?: string;
  reason?: string;
};

export type RunToolLoopDetail = {
  kind: 'consecutive' | 'pingpong' | 'rotation' | 'contract';
  count: number;
  toolName?: string;
  toolLabel?: string;
};

export const TOOL_DENIAL_CODES = [
  'shell_disabled',
  'plan_mode_readonly',
  'strict_mode_disabled',
  'workspace_unbound',
  'workspace_write_disabled',
  'computer_use_disabled',
  'headless_chrome_blocked',
  'data_root_protected',
  'keychain_protected',
  'runtime_token_protected',
  'sensitive_path_protected',
  'project_metadata_protected',
  'immutable_dir_protected',
  'runtime_dir_protected',
  'outside_workspace',
  'readonly_dir_protected',
  'native_web_denied',
  'group_sharing_changed',
  'suppressed_tool',
  'unauthorized_tool',
  'user_denied',
  'approval_unavailable',
  'approval_error',
  'path_guard_denied',
  'policy_denied',
] as const;

export type ToolDenialCode = (typeof TOOL_DENIAL_CODES)[number];

const TOOL_DENIAL_CODE_SET: ReadonlySet<string> = new Set(TOOL_DENIAL_CODES);

export function isToolDenialCode(value: unknown): value is ToolDenialCode {
  return typeof value === 'string' && TOOL_DENIAL_CODE_SET.has(value);
}

export type RunToolDenialDetail = {
  code: ToolDenialCode;
  source?: 'policy' | 'user' | 'system';
  toolName?: string;
  kind?: string;
  count?: number;
};

export type RunErrorDetail = {
  code?: string;
  causeCode?: string;
  reason?: string;
  errRef?: string;
  protocolCode?: number;
  protocolMessage?: string;
  field?: string;
  stderrTail?: string[];
  candidates?: RunErrorCandidate[];
  retryAttempts?: number;
  timeoutKind?: 'idle' | 'total' | 'stall';
  timeoutMs?: number;
  lastEventType?: string;
  msSinceLastEvent?: number;
  outputLimit?: OutputLimitDetails;
  toolLoop?: RunToolLoopDetail;
  toolDenial?: RunToolDenialDetail;
  activeTools?: string[];
  osPermission?: OsPermissionErrorContext;
};

export type ModelRetryProgress = {
  attempt: number;
  maxAttempts?: number;
  delayMs?: number;
  active: boolean;
};

export type ToolPreparingProgress = {
  active: boolean;
  toolName?: string;
  targetPath?: string;
};

export type PromptPart =
  | { type: 'text'; text: string }
  | { type: 'image'; attachmentId: string; path: string; mimeType: string; name: string }
  | { type: 'file'; attachmentId: string; path: string; mimeType: string; name: string; inlineExcerpt?: string };

export type PromptMessage = { role: 'system' | 'user' | 'assistant'; content: string; parts?: PromptPart[] };

export type ToolAnnotations = {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
};

export type ToolApprovalTier = 'L0_auto' | 'L1_policy' | 'L2_confirm' | 'L3_destructive';
export type ToolExposureTier = 'direct' | 'deferred';

export type ToolDefinition = {
  name: string;
  description?: string;
  inputSchema: Data;
  annotations?: ToolAnnotations;
  /** Marks a tool that terminates a turn cleanly (e.g. stay-silent / no-update hooks). */
  terminalHint?: boolean;
};

export type PromptBlockSource =
  | 'identity'
  | 'anchor'
  | 'capability'
  | 'memory_guidance'
  | 'group_rules'
  | 'plan_mode'
  | 'workspace'
  | 'workspace_instructions'
  | 'runtime_env'
  | 'runtime_state'
  | 'roster'
  | 'handoff'
  | 'delegations'
  | 'flow_spec'
  | 'skill_required'
  | 'skill_catalog'
  | 'user_profile'
  | 'memory'
  | 'compaction_summary'
  | 'volatile_output_dir'
  | 'volatile_clock';

export interface PromptSegmentBlock {
  readonly id: string;
  readonly source: PromptBlockSource;
  readonly content: string;
}

export interface SystemSegments {
  readonly stable: readonly PromptSegmentBlock[];
  readonly context: readonly PromptSegmentBlock[];
  readonly volatile: readonly PromptSegmentBlock[];
}

/**
 * Typed metadata contract carried on `PreparedRun.metadata`.
 * Preserves index extensibility for domain-specific keys while giving core
 * lifecycle, cache, compaction, and capability fields compile-time types.
 */
export interface PreparedRunMetadata extends Data {
  botId?: string;
  botVersion?: number;
  flowId?: string;
  sessionId?: string;
  groupChatId?: string;
  groupChatVersion?: number;
  groupSessionId?: string;
  groupRoundId?: string;
  compactionId?: string | null;
  promptCacheKey?: string;
  warmCacheReuse?: boolean;
  nativeWarmCompaction?: boolean;
  promptCacheKeyOverride?: string;
  capabilityFingerprint?: string;
  rosterFingerprint?: string;
  runOutputDir?: string;
  runDirectoryPaths?: string[];
  runReadFilePaths?: string[];
  skillBindingDigest?: string;
  modelRouteId?: string;
  providerId?: string;
  historyEpoch?: number;
  sessionHistoryEpoch?: number;
  userMessageId?: string;
  historyIds?: string[];
  memoryIds?: string[];
  memoryEpoch?: number;
  syncSnapshot?: Data;
  handoffSystem?: string;
  workspacePath?: string;
  workspaceDocMeta?: { fileName: string; realPath?: string };
  workspaceDocDigest?: string;
  hasImages?: boolean;
  allowWebSearch?: boolean;
  allowShell?: boolean;
  computerUseEnabled?: boolean;
  permissionPolicy?: ExecutorPermissionPolicy;
  nonOwner?: boolean;
  explicitModelSwitch?: boolean;
  dagStepKind?: string;
  definitionVersion?: number;
  semanticCompaction?: boolean;
  maxOutputTokens?: number;
  deliveredUserContent?: string;
  planMode?: boolean;
  readOnlyOnly?: boolean;
  turnContext?: Data;
  handoff?: Data;
}

export type PreparedRun = {
  messages: PromptMessage[];
  systemSegments?: SystemSegments;
  selection?: ModelSelection;
  sessionMode: 'new_owned' | 'resume_owned' | 'new_ephemeral';
  sessionRef?: string;
  contextFingerprint?: string;
  tools?: ToolDefinition[];
  requiresTools?: boolean;
  resourceKeys?: Array<{ path: string; write: boolean }>;
  metadata?: PreparedRunMetadata;
};

export type AttemptPhase = 'prepared' | 'send_intent' | 'accepted' | 'rejected_unexecuted' | 'unknown' | 'terminal';
