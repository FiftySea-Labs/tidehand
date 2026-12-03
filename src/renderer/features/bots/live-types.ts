import type { EntityAvatarConfig } from '@tidehand/avatar-kit';
import type { ConversationRuntimeSummary } from '@tidehand/composer-kit';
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
  browserProfile?: BrowserProfileBinding;
  autoCompactThreshold?: number;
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
  title: string;
  purpose: 'chat' | 'schedule' | 'call' | 'channel';
  forkedFromSessionId?: string;
  forkedFromMessageId?: string;
  planMode?: boolean;
  pinned?: boolean;
  lastReadAt?: number;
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
  createdAt: number;
  updatedAt: number;
  endedAt?: number;
  durationMs?: number;
  resultExcerpt?: string;
  error?: string;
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
  replyToMessageId?: string;
  replyPreview?: string;
  uiBlocks?: UiBlock[];
  kind?: 'compaction' | 'delegation_result';
  compaction?: {
    beforeTokens: number;
    afterTokens: number;
    coveredUntilSeq: number;
    auto?: boolean;
  };
  delegation?: DelegationResultMeta;
}

export type ConversationPage = { items: ConversationMessage[]; nextBeforeSeq?: number };

export interface ContextBreakdown {
  usedTokens: number;
  windowTokens: number;
  estimated: boolean;
  categories: {
    system: number;
    memory: number;
    tools: number;
    skills: number;
    messages: number;
  };
  messageCount: number;
  compactedCount: number;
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
  updatedAt: number;
  revision?: number;
  revisions?: { revision: number; text?: string }[];
  sourceRefs?: string[];
}

export interface MemoryBudget {
  essentialBytes: number;
  essentialLimit: number;
  essentialCount: number;
  searchableCount: number;
  totalActiveCount: number;
}

export interface MemorySuggestion {
  id: string;
  version: number;
  text: string;
  status: string;
  sourceRefs?: string[];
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
