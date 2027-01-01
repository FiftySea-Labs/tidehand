import type { EntityAvatarConfig } from '@tidehand/avatar-kit';
import type { ConversationRuntimeSummary } from '@tidehand/composer-kit';
import type {
  FlowStepExecutionState,
  MemoryReadReceipt,
  MessageCardActionMeta,
  MessageTriggerMeta,
  MobileLocationSnapshot,
  OverlayRunSteeredInput,
  OverlaySubagentMeta,
  SessionTitleSource,
} from '@tidehand/remote-protocol';

export type MobileStepSubagentMeta = OverlaySubagentMeta;

export interface MobileBotSummary {
  id: string;
  name: string;
  role?: string;
  summary?: string;
  avatarColor?: string;
  avatar?: EntityAvatarConfig;
  hasWorkspace?: boolean;
  workspaceLabel?: string;
  starterPrompts?: string[];
  groupId?: string;
  version?: number;
  updatedAt?: number;
  lastActivityAt?: number;
  lastMessagePreview?: string;
  unreadCount?: number;
  permissionPolicy?: 'ask' | 'workspace_auto' | 'trusted';
  allowWebSearch?: boolean;
  allowShell?: boolean;
  autoCompactThreshold?: number;
  allowExtendedContextWindow?: boolean;
  dedicatedPrincipalId?: string;
  archived?: boolean;
  selection?: Record<string, unknown>;
}

export const DRAFT_NEW_SESSION_ID = '__draft_new__';

export function isDraftNewSessionId(sessionId: string | undefined | null): boolean {
  return sessionId === DRAFT_NEW_SESSION_ID;
}

export interface MobileConversationItem {
  id: string;
  botId: string;
  ownerPrincipalId?: string;
  projectId?: string;
  title: string;
  titleSource?: SessionTitleSource;
  titleNaming?: boolean;
  visibility?: 'private' | 'shared';
  purpose?: 'chat' | 'schedule' | 'call' | 'channel';
  purposeRef?: string;
  version?: number;
  updatedAt?: number;
  lastAssistantMessageAt?: number;
  lastReadAt?: number;
  readByPrincipal?: Record<string, number>;
  archived?: boolean;
  pinned?: boolean;
  planMode?: boolean;
  modelOverride?: Record<string, unknown>;
  modelOverrideUpdatedAt?: number;
  runtimeSummary?: ConversationRuntimeSummary;
}

export interface MobileChatAttachment {
  id: string;
  name: string;
  mimeType?: string;
  kind?: string;
  bytes?: number;
  width?: number;
  height?: number;
  caption?: string;
  botId?: string;
  owner?: { kind: 'bot' | 'flow'; id: string };
  /** Local cached/picked file URI used for zero-flicker thumbnail previews. */
  localUri?: string;
}

export interface MobileRunErrorDetail {
  errRef?: string;
  protocolCode?: string | number;
  protocolMessage?: string;
  reason?: string;
  field?: string;
  stderrTail?: string[];
  [key: string]: unknown;
}

export interface MobileDelegationResultMeta {
  taskId: string;
  childRunId: string;
  targetBotId: string;
  targetBotName: string;
  status: string;
  requestSummary: string;
  resultExcerpt?: string;
  durationMs?: number;
  error?: string;
  errorDetail?: MobileRunErrorDetail;
  needsVerification?: boolean;
}

export interface MobileCompactionMeta {
  beforeTokens?: number;
  afterTokens?: number;
  auto?: boolean;
}

export interface MobileChatMessage {
  id: string;
  seq?: number;
  role: 'user' | 'assistant' | 'system';
  text: string;
  createdAt: number;
  status?: string;
  pending?: boolean;
  requestId?: string;
  runId?: string;
  userMessageId?: string;
  steered?: boolean;
  attachmentIds?: string[];
  attachments?: MobileChatAttachment[];
  location?: MobileLocationSnapshot;
  cardAction?: MessageCardActionMeta;
  uiBlocks?: Array<Record<string, unknown>>;
  kind?: 'compaction' | 'delegation_result';
  compaction?: MobileCompactionMeta;
  delegation?: MobileDelegationResultMeta;
  trigger?: MessageTriggerMeta;
  memoryReads?: MemoryReadReceipt[];
  outboxEntryId?: string;
  outboxStatus?: 'queued_offline' | 'sending' | 'failed';
  outboxError?: string;
  streaming?: boolean;
}

export interface MobileModelPluginCapabilities {
  tools?: boolean;
  permissionGate?: boolean;
  sameTurnSteer?: boolean;
  efforts?: boolean;
  models?: boolean;
  streamingMode?: 'token' | 'step-committed';
}

export interface MobileModelPickerPrefs {
  favorites: Array<Record<string, unknown>>;
  recent: Array<Record<string, unknown>>;
}

export interface MobileModelCatalog {
  connections: Array<{
    id: string;
    name: string;
    kind?: string;
    presetId?: string;
    providerKey?: string;
    pluginCapabilities?: MobileModelPluginCapabilities;
    enabled?: boolean;
    removed?: boolean;
    disconnected?: boolean;
    status?: string;
    quota?: unknown;
  }>;
  /** True when the remote host intentionally scrubbed owner connections under non-owner ACL. */
  connectionsScrubbed?: boolean;
  models: Array<{
    id: string;
    modelId?: string;
    connectionId?: string;
    label?: string;
    name?: string;
    modelKey?: string;
    supplierLabel?: string;
    streamingMode?: 'token' | 'step-committed';
    efforts?: string[];
    defaultEffort?: string;
    fast?: boolean;
    disabled?: boolean;
    hidden?: boolean;
    available?: boolean;
  }>;
  routes: Array<{
    id: string;
    name: string;
    kind?: string;
    automatic?: boolean;
    accountPool?: boolean;
    removed?: boolean;
    enabled?: boolean;
    available?: boolean;
    connectionIds?: string[];
    candidates?: Array<{ connectionId: string; modelId?: string; enabled?: boolean; effort?: string }>;
  }>;
  pickerPrefs?: MobileModelPickerPrefs;
  selection?: Record<string, unknown>;
  botSelection?: Record<string, unknown>;
  botInheritsFlow?: boolean;
}

export interface MobileQueuedItem {
  runId: string;
  text: string;
  createdAt: number;
  lockedUntil?: number;
}

export interface MobileRunStepNote {
  id: string;
  text: string;
  createdAt: number;
  afterStepCount: number;
}

export interface MobileFailedRunSummary {
  runId: string;
  status: 'failed' | 'interrupted';
  error: string;
  errorDismissed?: boolean;
  errorDetail?: MobileRunErrorDetail;
  startedAt?: number;
  endedAt?: number;
  durationMs?: number;
  modelLabel?: string;
  reasoningText?: string;
  steps?: Array<{
    id: string;
    name?: string;
    title: string;
    status: string;
    summary?: string;
    error?: string;
    errorDetail?: string;
    subagent?: MobileStepSubagentMeta;
  }>;
  stepNotes?: MobileRunStepNote[];
  userMessageId?: string;
  /** Structured L1 trigger attribution for automated failed turns (schedules, watchers, wakeups). */
  trigger?: MessageTriggerMeta;
  /** Origin trigger kind (e.g. `bot_message`, `schedule`, `schedule_trial`, `proactive`). */
  triggerKind?: string;
  /** Associated schedule rule ID when the failed run was triggered by a schedule. */
  scheduleId?: string;
  /** False for proactive/scheduled/webhook triggers that cannot be retried via conversations.retry. */
  retryable?: boolean;
  /** Distinguishes real-time failures from hydrated history to prevent spurious haptics on reopen. */
  source?: 'live' | 'hydrated';
}

export interface MobileActiveRunStream {
  runId: string;
  status: string;
  text: string;
  reasoningText: string;
  steps: Array<{
    id: string;
    name?: string;
    title: string;
    status: string;
    summary?: string;
    error?: string;
    errorDetail?: string;
    subagent?: MobileStepSubagentMeta;
  }>;
  stepNotes?: MobileRunStepNote[];
  toolPreparing?: { active: boolean; toolName?: string; targetPath?: string };
  stepResults?: Record<string, FlowStepExecutionState>;
  uiBlocks?: Array<Record<string, unknown>>;
  steeredInputs?: OverlayRunSteeredInput[];
  trigger?: MessageTriggerMeta;
  startedAt?: number;
  error?: string;
  errorDetail?: MobileRunErrorDetail;
  endedAt?: number;
  lastSeq: number;
  needsCatchUp?: boolean;
  catchUpTargetSeq?: number;
  textReplacedSeq?: number;
}

export interface MobileHydratedActiveRun extends MobileActiveRunStream {
  sessionId?: string;
  restorePaused?: boolean;
  userPaused?: boolean;
  queuedText?: string;
}

export interface MobileConversationSearchHit {
  sessionId: string;
  messageId?: string;
  snippet: string;
  title?: string;
}
