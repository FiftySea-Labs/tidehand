import type { EntityAvatarConfig } from '@tidehand/avatar-kit';
import type { ConversationRuntimeSummary } from '@tidehand/composer-kit';
import type {
  MemoryReadReceipt,
  MessageCardActionMeta,
  MessageTriggerMeta,
  MobileLocationSnapshot,
  SessionTitleSource,
} from '@tidehand/remote-protocol';
import type { BrowserProfileBinding } from '../../../shared/browser';
import type {
  A2uiSurfaceBlock,
  AttachmentMeta,
  BotPermissionPolicy,
  McpAppUiBlock,
  MemoryTier,
  ModelSelection,
  RewindCommitResult,
  RewindPreview,
  RunErrorDetail,
  SteerDeliveryResult,
  SteerMode,
  TurnChangeActionResult,
  TurnChangeSetDetail,
  TurnChangeSetSummary,
  UiBlock,
} from '../../../shared/host';

export type {
  A2uiSurfaceBlock,
  AttachmentMeta,
  BotPermissionPolicy,
  McpAppUiBlock,
  MemoryTier,
  RewindCommitResult,
  RewindPreview,
  RunErrorDetail,
  SteerDeliveryResult,
  SteerMode,
  TurnChangeActionResult,
  TurnChangeSetDetail,
  TurnChangeSetSummary,
  UiBlock,
};

export interface Bot {
  id: string;
  version: number;
  name: string;
  role: string;
  summary?: string;
  dedicatedPrincipalId?: string;
  avatarColor?: string;
  avatar?: EntityAvatarConfig;
  workspacePath?: string;
  hasWorkspace?: boolean;
  workspaceLabel?: string;
  permissionPolicy?: BotPermissionPolicy;
  allowWebSearch?: boolean;
  allowShell?: boolean;
  notificationLevel?: 'all' | 'needs_me' | 'muted';
  unreadCount?: number;
  lastActivityAt?: number;
  lastMessagePreview?: string;
  browserProfile?: BrowserProfileBinding;
  autoCompactThreshold?: number;
  allowExtendedContextWindow?: boolean;
  starterPrompts?: string[];
  groupId?: string;
  selection?: ModelSelection;
  archived: boolean;
  updatedAt: number;
}

export interface Conversation {
  id: string;
  version: number;
  botId: string;
  projectId?: string;
  title: string;
  titleSource?: SessionTitleSource;
  titleNaming?: boolean;
  purpose: 'chat' | 'schedule' | 'call' | 'channel';
  ownerPrincipalId?: string;
  forkedFromSessionId?: string;
  forkedFromMessageId?: string;
  planMode?: boolean;
  modelOverride?: ModelSelection;
  modelOverrideUpdatedAt?: number;
  pinned?: boolean;
  lastReadAt?: number;
  readByPrincipal?: Record<string, number>;
  lastAssistantMessageAt?: number;
  runtimeSummary?: ConversationRuntimeSummary;
  archived: boolean;
  updatedAt: number;
}

export interface DelegationResultMeta {
  taskId: string;
  childRunId: string;
  targetBotId: string;
  targetBotName: string;
  status: string;
  requestSummary: string;
  resultExcerpt?: string;
  durationMs?: number;
  error?: string;
  errorDetail?: RunErrorDetail;
  needsVerification?: boolean;
}

export interface AsyncBotTaskItem {
  id: string;
  parentBotId: string;
  parentSessionId?: string;
  parentRunId: string;
  targetBotId: string;
  targetBotName: string;
  childRunId: string;
  requestSummary: string;
  status: string;
  taskKind?: 'bot_delegation' | 'side_task' | 'subagent';
  subagentRole?: string;
  toolProfile?: string;
  currentStepSummary?: string;
  createdAt: number;
  updatedAt: number;
  endedAt?: number;
  durationMs?: number;
  resultExcerpt?: string;
  error?: string;
  errorDetail?: RunErrorDetail;
  needsVerification?: boolean;
}

export interface ConversationMessage {
  id: string;
  seq: number;
  role: 'user' | 'assistant' | 'system';
  text: string;
  runId?: string;
  createdAt: number;
  userMessageId?: string;
  steered?: boolean;
  attachments?: AttachmentMeta[];
  location?: MobileLocationSnapshot;
  cardAction?: MessageCardActionMeta;
  replyToMessageId?: string;
  replyPreview?: string;
  uiBlocks?: UiBlock[];
  kind?: 'compaction' | 'delegation_result' | 'handoff';
  compaction?: {
    beforeTokens: number;
    afterTokens: number;
    coveredUntilSeq: number;
    auto?: boolean;
  };
  delegation?: DelegationResultMeta;
  trigger?: MessageTriggerMeta;
  memoryReads?: MemoryReadReceipt[];
  systemNotice?: { code: string; params?: Record<string, string | number> };
}

export type ConversationPage = { items: ConversationMessage[]; nextBeforeSeq?: number };

export interface ContextBreakdown {
  usedTokens: number;
  windowTokens: number;
  effectiveAutoCompactWindow?: number;
  autoCompactAtTokens?: number;
  allowExtendedContextWindow?: boolean;
  estimated: boolean;
  reportedSource?: 'live_run' | 'last_run';
  categories: {
    system: number;
    memory: number;
    tools: number;
    skills: number;
    messages: number;
    runtime?: number;
  };
  messageCount: number;
  compactedCount: number;
  preCompactionReady?: boolean;
  lastCompaction?: {
    beforeTokens: number;
    afterTokens: number;
    coveredUntilSeq: number;
    createdAt: number;
    summary: string;
  };
}

export interface Memory {
  id: string;
  version: number;
  text: string;
  tier?: MemoryTier;
  enabled: boolean;
  status?: 'active' | 'paused' | 'retired';
  ownerPrincipalId?: string;
  visibility?: 'private' | 'shared';
  pinned?: boolean;
  pinnedAt?: number;
  until?: string;
  userEdited?: boolean;
  sourceKind?: 'manual' | 'auto_chat' | 'auto_review';
  lastAutoUpdate?: {
    at: number;
    previousText: string;
    previousVersion: number;
    source: 'auto_chat' | 'auto_review';
    batchId?: string;
    controlActionId?: string;
    acknowledged?: boolean;
  };
  retiredAt?: number;
  retiredReason?: 'expired' | 'merged' | 'contradicted' | 'obsolete' | 'rejected_by_user' | 'user';
  retiredNote?: string;
  retiredBatchId?: string;
  createdAt?: number;
  updatedAt: number;
  revision?: number;
  revisions?: { revision: number; text?: string }[];
  sourceRefs?: string[];
}

export interface MemoryCurationItemView {
  op: 'added' | 'updated' | 'merged' | 'demoted' | 'retired' | 'expired';
  primaryId: string;
  affectedIds: string[];
  textPreview: string;
  reason?: string;
}

export interface MemoryCurationBatchView {
  id: string;
  version: number;
  botId: string;
  trigger: 'scheduled' | 'manual' | 'expiry_sweep' | 'global_tidy' | 'review_auto_settle';
  status: 'applied' | 'undone' | 'partially_undone' | 'no_op' | 'failed';
  localDate: string;
  counts: {
    added?: number;
    updated?: number;
    merged: number;
    demoted: number;
    retired: number;
    expired: number;
  };
  items: MemoryCurationItemView[];
  skippedConflictIds?: string[];
  createdAt: number;
  undoneAt?: number;
  undoable: boolean;
}

export interface MemoryUndoConflictView {
  memoryId: string;
  kind: 'modified_after_batch' | 'hard_deleted' | 'source_deleted' | 'superseded_by_later_batch';
  textPreview: string;
  currentTextPreview?: string;
}

export interface MemoryUndoPreviewView {
  batchId: string;
  canStrictUndo: boolean;
  alreadyUndone: boolean;
  totalAffected: number;
  restorableCount: number;
  conflicts: MemoryUndoConflictView[];
}

export interface MemoryCurationSettingsView {
  botId: string;
  version: number;
  enabled: boolean;
  cadence: 'daily' | 'weekly' | 'off';
}

export interface MemoryBudget {
  essentialBytes: number;
  essentialLimit: number;
  essentialCount: number;
  pinnedBytes?: number;
  pinnedLimit?: number;
  pinnedCount?: number;
  expiredActiveCount?: number;
  retiredCount?: number;
  searchableCount: number;
  totalActiveCount: number;
  latestUndoableBatch?: MemoryCurationBatchView | null;
}

export interface MemorySuggestion {
  id: string;
  version: number;
  text: string;
  status: string;
  sourceRefs?: string[];
  until?: string;
}

export interface FollowUp {
  id: string;
  version: number;
  title: string;
  reason?: string;
  status: string;
  condition: 'time' | 'blocked' | 'missing_input';
  sessionId: string;
  dueAt?: number;
  runId?: string;
}
