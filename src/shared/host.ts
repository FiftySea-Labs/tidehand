import type { ControlActionSummaryMeta } from '@tidehand/i18n';
import type {
  CoreHostActionName,
  HostActionInput,
  HostActionOutput,
  MobileActionCardBlock,
  ProactiveFeedbackUiBlock,
  SteerFallbackReason,
  SteerMode,
} from '@tidehand/remote-protocol';
import type { ImageAnnotationSummary } from './image-annotation';
import type { OutputLimitDetails } from './models/output-limit';
import type { OsPermissionErrorContext } from './system-permissions';
import type { KnownStoreTable, StoreTableRecordMap } from './store-tables';
import type { RunStepSubagentMeta } from './subagents';

export type Data = Record<string, unknown>;
export type Item = Data & { id: string; version?: number };
export type ObjectRef = { kind: 'bot' | 'flow'; id: string };

export interface Store {
  get<K extends KnownStoreTable>(table: K, id: string): StoreTableRecordMap[K] | undefined;
  get<T extends Item = Item>(table: string, id: string): T | undefined;
  list<K extends KnownStoreTable>(table: K): StoreTableRecordMap[K][];
  list<T extends Item = Item>(table: string): T[];
  search?<T extends Item = Item>(table: string, ownerId: string, query: string): T[];
  searchGlobal?(query: string, limit?: number): Array<{ scope: string; id: string; ownerId?: string; body: Item }>;
  upsertProjectFileFts?(entry: import('./projects').ProjectFileFtsEntry): void;
  deleteProjectFileFts?(projectId: string, relPath: string): void;
  deleteAllProjectFilesFts?(projectId: string): void;
  searchProjectFilesFts?(params: {
    projectId?: string;
    query: string;
    limit?: number;
  }): import('./projects').ProjectFileFtsHit[];
  put<K extends KnownStoreTable, T extends StoreTableRecordMap[K]>(table: K, item: T): T;
  put<T extends Item>(table: string, item: T): T;
  /** Writes a record while emitting a narrower change scope (e.g. `runs:delta` or `runs:step`) to avoid waking lifecycle-only observers. */
  putWithScope?<T extends Item>(table: string, item: T, emitScope?: string): T;
  remove(table: KnownStoreTable | (string & {}), id: string): void;
  redactRunEvents?(runId: string): void;
  emitScopeChange?(scope: string, notify?: boolean): void;
  afterCommit?(cb: () => void): void;
  transaction<T>(write: () => T): T;
}

export type HostChangeDetail = {
  scopes?: string[];
};

export class HostError extends Error {
  constructor(
    public readonly code: string,
    public readonly details?: Data,
  ) {
    super(code);
  }
}

export interface WebhookPublicRelayStatus {
  relayConnected: boolean;
  relayMode: 'default' | 'custom' | 'lan_only' | 'disabled';
  relayOrigin?: string;
  relaySupportsWebhooks: boolean;
  localBaseUrl?: string;
  dailyUsed?: number;
  dailyLimit?: number;
  dailyResetAt?: number;
  droppedSinceLastDrain?: number;
}

export type Handler = (input: Data) => unknown | Promise<unknown>;
export type Handlers = Record<string, Handler>;

export interface RuntimeInputSchema<TInput extends Data> {
  safeParse(raw: unknown): { success: true; data: TInput } | { success: false; error: unknown };
}

export type TypedHandlerValidator<TInput extends Data> =
  | ((raw: Data) => TInput)
  | { readonly schema: RuntimeInputSchema<TInput> };

/**
 * Wraps a typed host action implementation into the standard `Handler` signature
 * with optional runtime input validation (function or Zod-compatible `safeParse` schema)
 * so domain modules can enforce strongly-typed RPC handlers incrementally.
 */
export function defineTypedHandler<TInput extends Data, TOutput>(
  impl: (input: TInput) => TOutput | Promise<TOutput>,
  validator?: TypedHandlerValidator<TInput>,
): Handler {
  return (input: Data) => {
    if (!validator) return impl(input as TInput);
    if (typeof validator === 'function') return impl(validator(input));
    const parsed = validator.schema.safeParse(input);
    if (!parsed.success) {
      const errObj = parsed.error as { issues?: unknown; message?: string } | undefined;
      throw new HostError('INVALID_INPUT', {
        ...(Array.isArray(errObj?.issues)
          ? { issues: errObj.issues }
          : typeof errObj?.message === 'string'
            ? { message: errObj.message }
            : {}),
      });
    }
    // Never let schema `.strip()` discard host/gateway-injected authorization origin metadata.
    const forwarded =
      input && Object.hasOwn(input, 'origin') && input.origin !== undefined && !Object.hasOwn(parsed.data, 'origin')
        ? ({ ...parsed.data, origin: input.origin } as TInput)
        : parsed.data;
    return impl(forwarded);
  };
}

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

export type RunStep = {
  id: string;
  kind: 'tool' | 'child_run' | 'memory';
  name: string;
  label: string;
  status: 'running' | 'confirmed' | 'failed' | 'unknown';
  startedAt: number;
  endedAt?: number;
  summary?: string;
  inputPreview?: string;
  outputPreview?: string;
  outputBytes?: number;
  outputTruncated?: boolean;
  error?: string;
  errorDetail?: string;
  subagent?: RunStepSubagentMeta;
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

export type Run = Item & {
  id: string;
  request: RunRequest;
  status: RunStatus;
  lastSeq: number;
  createdAt: number;
  queueOrder?: number;
  editLockedAt?: number;
  restorePaused?: boolean;
  restorePauseReason?: 'stale' | 'interrupted_predecessor';
  /** User-toggled single-item queue pause; skipped by pump() until explicitly resumed. */
  userPaused?: boolean;
  userPausedAt?: number;
  startedAt?: number;
  endedAt?: number;
  text: string;
  reasoning?: string;
  steps?: RunStep[];
  /** Monotonic total tool/child step count for this run, unaffected by the bounded `steps` window. */
  totalStepCount?: number;
  stepNotes?: RunStepNote[];
  uiBlocks?: UiBlock[];
  steeredInputs?: Array<{ id: string; text: string; createdAt: number }>;
  usage?: RunUsage;
  timing?: RunTiming;
  error?: string;
  errorDetail?: RunErrorDetail;
  errorDismissed?: boolean;
  modelRetryAt?: number;
  /** Ephemeral live indicator while a slow streaming tool call is still generating parameters. */
  toolPreparing?: ToolPreparingProgress;
  needsVerification?: boolean;
  actualModel?: Data;
  switchOffer?: SwitchOffer;
  result?: Data;
};

export type RunEvent = { runId: string; seq: number; type: string; payload: Data };
export interface Runs {
  start(request: RunRequest): Run;
  get(runId: string): Run | undefined;
  events(runId: string, afterSeq: number, limit?: number): RunEvent[];
  wait(runId: string, signal?: AbortSignal): Promise<Run>;
  cancel(runId: string): Run;
  resumePausedQueue?(runId: string): Run;
  liveSessionUsage?(
    botId: string,
    sessionId: string,
  ): { runId: string; usage: RunUsage; principalId?: string } | undefined;
  /** Read-only lookup of strictly in-memory active `tool_preparing` state for a running run. */
  getActiveToolPreparing?(runId: string): ToolPreparingProgress | undefined;
  settleBotApprovalsOnTrustedUpgrade?(botId: string): number;
  settleFlowApprovalsOnTrustedUpgrade?(flowId: string): number;
}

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

export interface Execution {
  run: Run;
  prepared: PreparedRun;
  signal: AbortSignal;
  attempt(source: Data): string;
  phase(attemptId: string, phase: AttemptPhase, evidence?: Data): void;
  delta(text: string): void;
  reasoningDelta?(text: string): void;
  reportUsage?(usage: RunUsage, meta?: { mode?: 'step' | 'cumulative'; receiptId?: string }): void;
  archiveInterimText?(explicitText?: string): void;
  recordStep?(step: RunStep): void;
  recordDagSteps?(stepResults: Data): void;
  recordUiBlock?(block: UiBlock): void;
  reportRetryProgress?(progress: ModelRetryProgress): void;
  reportToolPreparing?(progress: ToolPreparingProgress): void;
  stageGeneratedImage?(params: { name: string; mimeType?: string; bytes: Buffer }): AttachmentMeta;
  /** Losslessly caches an earlier tool output in the per-run spillover cache and returns its `resultId` for `read_tool_result`. */
  spillToolOutput?(toolName: string, rawText: string): { resultId: string } | undefined;
  callTool(
    attemptId: string,
    callId: string,
    name: string,
    input: Data,
    options?: { signal?: AbortSignal },
  ): Promise<unknown>;
  ask(kind: 'input' | 'approval', details: Data, options?: { signal?: AbortSignal }): Promise<Data>;
  approveNativeTool?(details: Data, options?: { signal?: AbortSignal }): Promise<Data>;
  trackWorkBranch?<T>(fn: () => Promise<T>): Promise<T>;
}
export type ExecutionResult = {
  text?: string;
  status?: 'succeeded' | 'partial' | 'failed';
  error?: string;
  data?: Data;
};

export type ValidatePreparedContext = {
  toolName?: string;
  input?: Data;
};

export interface Domains {
  handlers: Handlers;
  prepare(run: Run): PreparedRun | Promise<PreparedRun>;
  validatePrepared?(run: Run, prepared: PreparedRun, context?: ValidatePreparedContext): void;
  settle(run: Run, prepared: PreparedRun | undefined): void;
  callTool(
    execution: Execution,
    attemptId: string,
    callId: string,
    name: string,
    input: Data,
    options?: { signal?: AbortSignal },
  ): Promise<unknown>;
  approveNativeTool?(execution: Execution, details: Data, options?: { signal?: AbortSignal }): Promise<Data>;
  executeDagFlow?(
    execution: Execution,
    executeModelStep: (execution: Execution) => Promise<ExecutionResult>,
  ): Promise<ExecutionResult>;
  stageRunAttachment?(
    run: Run,
    params: { name: string; mimeType?: string; bytes: Buffer; caption?: string; origin?: AttachmentOrigin },
  ): AttachmentMeta;
  spillRunToolOutput?(runId: string, toolName: string, rawText: string): { resultId: string } | undefined;
  resolveLibraryItemForLocalAction?(itemId: string): {
    item: import('./library').LibraryItem;
    bytes: Buffer;
    localPath?: string;
  };
  invalidateLibraryWorkspaceCache?(botId?: string): void;
  syncScheduleRenamedSessions?(scheduleId: string, nextTitle: string): void;
  ensureSession(
    botId: string,
    purpose: 'schedule' | 'call',
    purposeRef: string,
    title?: string,
    ownership?: { ownerPrincipalId?: string; visibility?: 'private' | 'shared' },
  ): string;
  createChatSession?(
    botId: string,
    title?: string,
    ownership?: { ownerPrincipalId?: string; visibility?: 'private' | 'shared' },
  ): string;
  appendSteeredMessage?(
    botId: string,
    sessionId: string,
    runId: string,
    text: string,
    attachmentIds?: string[],
    messageId?: string,
    meta?: { replyToMessageId?: string; replyPreview?: string; location?: unknown },
  ): Item;
  resolveSteerContext?(run: Run, text: string): Promise<string | undefined> | string | undefined;
  tick?(now: number): void;
  close?(): void | Promise<void>;
}

export interface NativeCompactionRequest {
  readonly botId: string;
  readonly sessionId: string;
  readonly harnessSessionKey: string;
  readonly expectedFingerprint: string;
  readonly cwd?: string;
  readonly selection?: ModelSelection;
  readonly instructions?: string;
  readonly signal: AbortSignal;
}

export interface NativeCompactionResult {
  readonly status: 'compacted' | 'unsupported' | 'session_missing' | 'failed';
  readonly summary?: string;
  readonly updatedHandle?: string;
  readonly usage?: Data;
  readonly reason?: string;
}

export interface Models {
  handlers: Handlers;
  execute(execution: Execution): Promise<ExecutionResult>;
  compactNativeSession?(request: NativeCompactionRequest): Promise<NativeCompactionResult>;
  steer?(runId: string, message: PromptMessage): Promise<'steered' | 'unsupported' | 'no_active_turn'>;
  steerCapability?(selection?: ModelSelection, scope?: ObjectRef['kind']): SteerMode;
  prepareConfiguredRuntimes?(): void;
  activeRuntimeDownloadCount?(): number;
  supportsReadOnly?(selection?: ModelSelection, scope?: ObjectRef['kind']): boolean;
  searchWebWithCodex?(
    query: string,
    signal: AbortSignal,
  ): Promise<{
    query: string;
    provider: string;
    answer?: string;
    results: Array<{ title: string; url: string; snippet: string }>;
  } | null>;
  probeColdStart?(options?: { language?: 'en' | 'zh-CN'; refresh?: boolean }): Promise<
    import('./onboarding').OnboardingReadinessSnapshot['candidates'] extends infer _
      ? {
          candidates: import('./onboarding').ColdStartModelCandidate[];
          detectedLocalReadyCount: number;
          localImportCount: number;
          localImportSources: string[];
          probedAt: number;
        }
      : never
  >;
  invalidateColdStartProbe?(): void;
  close?(): void | Promise<void>;
}

export type TypedHostResponse<T = unknown> =
  | { ok: true; value: T; offlineFallback?: boolean }
  | { ok: false; error: { code: string; details?: Data } };
export type HostResponse = TypedHostResponse<unknown>;

export interface TideHandBridge {
  setPresentation(language: 'en' | 'zh-CN', theme: 'auto' | 'light' | 'dark'): void;
  getAppearanceBootstrap(): import('./appearance').AppearanceBootstrapSnapshot | undefined;
  invoke<K extends CoreHostActionName>(
    action: K,
    input?: HostActionInput<K>,
  ): Promise<TypedHostResponse<HostActionOutput<K>>>;
  invoke(action: string, input?: Data): Promise<HostResponse>;
  logBatch?(entries: import('./diagnostics').RendererLogEntry[]): void;
  notifyNetworkChange?(online: boolean): void;
  getPathForFile?(file: File): string;
  subscribePty?(listener: (event: import('./terminals').PtyPushEvent) => void): () => void;
  subscribeOverlay?(listener: (state: import('./overlay').OverlayStateSnapshot) => void): () => void;
  subscribe(
    listener: (event: {
      runId?: string;
      seq?: number;
      scopes?: string[];
      navigate?: string;
      pairUri?: string;
      askPrefill?: { prompt?: string; botId?: string; projectId?: string };
      mcpInstall?: import('./mcp-install-link').McpInstallLinkResult;
      hostContextChanged?: boolean;
      language?: 'en' | 'zh-CN';
      behavior?: import('./settings-places').DesktopBehavior;
      runtime?: import('./model-runtimes').RuntimeStatus;
      appearance?: import('./appearance').AppearanceSnapshot;
      appLock?: import('./app-lock').AppLockState;
    }) => void,
  ): () => void;
}
