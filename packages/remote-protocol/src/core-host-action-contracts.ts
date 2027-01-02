/**
 * Typed input/output DTO schemas for core host RPC actions.
 *
 * Re-exported from `action-contracts.ts` so callers import from a single entry point.
 */

import type { EntityAvatarConfig } from '@tidehand/avatar-kit';
import type { DismissedBotReply } from './failed-turn-recovery';

import type { SessionsOverviewRequestDto, SessionsOverviewResponseDto } from './sessions-overview';

export interface BotSummaryDto {
  id: string;
  version?: number;
  name?: string;
  role?: string;
  avatar?: EntityAvatarConfig;
  avatarColor?: string;
  archived?: boolean;
  permissionPolicy?: string;
  [key: string]: unknown;
}

export interface ConversationSessionDto {
  id: string;
  botId?: string;
  title?: string;
  archived?: boolean;
  modelOverride?: Record<string, unknown>;
  modelOverrideUpdatedAt?: number;
  updatedAt?: number;
  [key: string]: unknown;
}

export interface FlowSummaryDto {
  id: string;
  version?: number;
  name?: string;
  goal?: string;
  avatar?: EntityAvatarConfig;
  archived?: boolean;
  [key: string]: unknown;
}

export interface RunSummaryDto {
  id: string;
  status?: string;
  createdAt?: number;
  updatedAt?: number;
  restorePaused?: boolean;
  userPaused?: boolean;
  userPausedAt?: number;
  toolPreparing?: { active: true; toolName?: string; targetPath?: string };
  [key: string]: unknown;
}

export interface AttentionItemDto {
  id: string;
  runId?: string;
  kind?: string;
  status?: string;
  delegatedToOwner?: boolean;
  approvalViewMode?: 'actionable' | 'readonly_waiting';
  canCancelRequest?: boolean;
  cancelTargetRunId?: string;
  redactedCategory?: string;
  requestedByPrincipalId?: string;
  requestedByDisplayName?: string;
  [key: string]: unknown;
}

export interface ScheduleSummaryDto {
  id: string;
  name?: string;
  enabled?: boolean;
  [key: string]: unknown;
}

export interface ControlActionSummaryDto {
  id: string;
  kind?: string;
  summary?: string;
  undoneAt?: number;
  [key: string]: unknown;
}

export interface GroupChatSummaryDto {
  id: string;
  version?: number;
  name?: string;
  memberBotIds?: string[];
  leadBotId?: string;
  archived?: boolean;
  [key: string]: unknown;
}

export interface GroupSessionSummaryDto {
  id: string;
  groupChatId?: string;
  title?: string;
  archived?: boolean;
  updatedAt?: number;
  [key: string]: unknown;
}

export interface EntityGroupSummaryDto {
  id: string;
  version?: number;
  name?: string;
  order?: number;
  [key: string]: unknown;
}

export interface MemoryItemDto {
  id: string;
  botId?: string;
  tier?: string;
  text?: string;
  pinned?: boolean;
  [key: string]: unknown;
}

export interface InboxSnapshotDto {
  pending: Array<Record<string, unknown>>;
  unread: Array<Record<string, unknown>>;
  handled: Array<Record<string, unknown>>;
  counts: { actionable: number; unread: number; pendingTotal?: number; [key: string]: unknown };
  [key: string]: unknown;
}

export interface ConversationDeletePreviewDto {
  version?: number;
  messages?: number;
  messageCount?: number;
  runCount?: number;
  activeRunCount?: number;
  [key: string]: unknown;
}

export interface OkResultDto {
  ok: boolean;
}

export interface ConversationPageDto {
  items: Array<Record<string, unknown>>;
  nextBeforeSeq?: number;
  [key: string]: unknown;
}

export interface SkillOptOutDto {
  id: string;
  skillId: string;
  executor: { kind: 'bot' | 'flow'; id: string };
  createdAt?: number;
}

export interface McpOptOutDto {
  id: string;
  serverId: string;
  executor: { kind: 'bot' | 'flow'; id: string };
  createdAt?: number;
}

export interface ContextBreakdownDto {
  usedTokens: number;
  windowTokens: number;
  estimated: boolean;
  reportedSource?: 'live_run' | 'last_run';
  categories: { system: number; memory: number; tools: number; skills: number; messages: number; runtime?: number };
  messageCount: number;
  compactedCount: number;
  [key: string]: unknown;
}

export interface SkillSummaryDto {
  id: string;
  name?: string;
  description?: string;
  enabled?: boolean;
  status?: string;
  [key: string]: unknown;
}

export interface McpServerSummaryDto {
  id: string;
  name?: string;
  enabled?: boolean;
  status?: string;
  tools?: Array<Record<string, unknown>>;
  [key: string]: unknown;
}

export interface RunEventDto {
  seq?: number;
  type?: string;
  at?: number;
  [key: string]: unknown;
}

export interface FlowVersionDto {
  version: number;
  definition?: Record<string, unknown>;
  createdAt?: number;
  [key: string]: unknown;
}

export interface GrantSummaryDto {
  id: string;
  version?: number;
  executor?: { kind: 'bot' | 'flow'; id: string };
  toolName: string;
  serverId?: string;
  serverIdentity?: string;
  schemaDigest?: string;
  access?: 'read' | 'write';
  revoked?: boolean;
  expiresAt?: number;
  ruleId?: string;
  purpose?: string;
  updatedAt?: number;
}

export interface SkillLearningSuggestionDto {
  id: string;
  version: number;
  botId: string;
  sessionId: string;
  action: 'update' | 'create';
  targetSkillId?: string;
  targetSlug?: string;
  targetSkillName: string;
  expectedRevision?: number;
  summary: string;
  rationale: string;
  draftContent: string;
  diffPreview: string;
  dedupeFingerprint: string;
  status: 'pending' | 'applied' | 'dismissed' | 'stale';
  appliedControlActionId?: string;
  createdAt: number;
  updatedAt: number;
}

/**
 * Typed input/output contract definitions for high-frequency core host RPC actions (110+ actions).
 */
export interface CoreHostActionSchemaMap {
  // Bots
  'bots.list': { input: { includeArchived?: boolean }; output: BotSummaryDto[] };
  'bots.get': { input: { id?: string; botId?: string }; output: BotSummaryDto };
  'bots.save': { input: Record<string, unknown>; output: BotSummaryDto };
  'bots.setNotificationLevel': { input: { id?: string; botId?: string; level?: string }; output: BotSummaryDto };
  'bots.revealWorkspace': { input: { botId: string }; output: { revealed: boolean } };

  // Conversations
  'conversations.list': {
    input: { botId: string; includeArchived?: boolean; origin?: Record<string, unknown> };
    output: ConversationSessionDto[];
  };
  'conversations.page': {
    input: {
      botId: string;
      sessionId: string;
      beforeSeq?: number;
      limit?: number;
      ifNoneMatch?: string;
      origin?: Record<string, unknown>;
    };
    output: ConversationPageDto;
  };
  'conversations.search': {
    input: {
      botId: string;
      query: string;
      includeArchived?: boolean;
      limit?: number;
      origin?: Record<string, unknown>;
    };
    output: Array<Record<string, unknown>>;
  };
  'conversations.context': {
    input: { botId: string; sessionId: string; origin?: Record<string, unknown> };
    output: ContextBreakdownDto;
  };
  'conversations.exportMarkdown': {
    input: { botId: string; sessionId: string; origin?: Record<string, unknown> };
    output: { fileName: string; markdown: string; [key: string]: unknown };
  };
  'conversations.deletePreview': {
    input: { botId: string; sessionId: string };
    output: ConversationDeletePreviewDto;
  };
  'conversations.create': {
    input: {
      botId: string;
      title?: string;
      visibility?: 'private' | 'shared';
      modelOverride?: Record<string, unknown>;
      origin?: Record<string, unknown>;
    };
    output: ConversationSessionDto;
  };
  'conversations.rename': {
    input: { botId: string; sessionId: string; title: string; expectedVersion: number };
    output: ConversationSessionDto;
  };
  'conversations.regenerateTitle': {
    input: { botId: string; sessionId: string };
    output: ConversationSessionDto;
  };
  'conversations.archive': {
    input: { botId: string; sessionId: string; expectedVersion: number };
    output: ConversationSessionDto;
  };
  'conversations.restore': {
    input: { botId: string; sessionId: string; expectedVersion: number };
    output: ConversationSessionDto;
  };
  'conversations.delete': {
    input: { botId: string; sessionId: string; expectedVersion: number; confirmed: boolean };
    output: { sessionId: string };
  };
  'conversations.deleteMessage': {
    input: { botId: string; sessionId: string; messageId: string };
    output: { messageId: string };
  };
  'conversations.setPinned': {
    input: { botId: string; sessionId: string; pinned: boolean };
    output: ConversationSessionDto;
  };
  'conversations.markRead': {
    input: { botId: string; sessionId: string; seq?: number };
    output: ConversationSessionDto;
  };
  'conversations.markUnread': {
    input: { botId: string; sessionId?: string };
    output: ConversationSessionDto | undefined;
  };
  'conversations.setPlanMode': {
    input: { botId: string; sessionId: string; enabled: boolean };
    output: ConversationSessionDto;
  };
  'conversations.setModelOverride': {
    input: { botId: string; sessionId: string; selection: Record<string, unknown> | null };
    output: ConversationSessionDto;
  };
  'conversations.send': {
    input: {
      botId: string;
      sessionId?: string;
      requestId: string;
      text?: string;
      attachmentIds?: string[];
      contextRefs?: unknown[];
      replyToMessageId?: string;
      modelOverride?: Record<string, unknown>;
      sessionModelOverride?: Record<string, unknown>;
      sessionTitle?: string;
      visibility?: 'private' | 'shared';
      cardAction?: Record<string, unknown>;
      origin?: Record<string, unknown>;
    };
    output: { sessionId: string; messageId: string; runId: string; queued?: boolean; [key: string]: unknown };
  };
  'conversations.retry': {
    input: {
      runId: string;
      botId: string;
      requestId: string;
      sessionId?: string;
      modelOverride?: Record<string, unknown>;
      origin?: Record<string, unknown>;
    };
    output: { sessionId: string; runId: string; [key: string]: unknown };
  };
  'conversations.editAndResend': {
    input: {
      botId: string;
      sessionId: string;
      messageId: string;
      text: string;
      requestId: string;
      cardAction?: Record<string, unknown>;
      [key: string]: unknown;
    };
    output: { sessionId: string; messageId: string; runId: string; [key: string]: unknown };
  };
  'conversations.compact': {
    input: { botId: string; sessionId: string; instructions?: string };
    output: {
      id: string;
      botId: string;
      sessionId: string;
      summary: string;
      coveredUntilSeq: number;
      beforeTokens: number;
      afterTokens: number;
      createdAt: number;
      [key: string]: unknown;
    };
  };
  'conversations.fork': {
    input: { botId: string; sessionId: string; messageId?: string; title?: string };
    output: ConversationSessionDto;
  };
  'conversations.setFocused': {
    input: { botId?: string; sessionId?: string | null; clientId?: string };
    output: { ok: boolean; sessionId?: string | null };
  };
  'conversations.rewindPreview': {
    input: { botId: string; sessionId: string; targetMessageId?: string; messageId?: string };
    output: {
      botId: string;
      sessionId: string;
      targetMessageId: string;
      targetMessageSeq: number;
      targetMessageText: string;
      removedMessageCount: number;
      removedUserTurns: number;
      affectedChangeSets: unknown[];
      filesToRevert: unknown[];
      hasConflicts: boolean;
      affectedMemoryIds: string[];
      affectedCandidateIds: string[];
      crossEngineRewind?: {
        crossed: boolean;
        previousHarness?: string;
        activeHarness?: string;
        priorTurnCount: number;
      };
    };
  };
  'conversations.rewindCommit': {
    input: { botId: string; sessionId: string; targetMessageId?: string; messageId?: string; restoreFiles?: boolean };
    output: {
      sessionId: string;
      targetMessageId: string;
      removedMessageCount: number;
      revertedFileCount: number;
      invalidatedMemoryCount: number;
      preRollbackSnapshotId?: string;
      crossEngineRewind?: {
        crossed: boolean;
        previousHarness?: string;
        activeHarness?: string;
        priorTurnCount: number;
      };
      [key: string]: unknown;
    };
  };
  'conversations.openBot': {
    input: {
      botId: string;
      sessionId?: string;
      limit?: number;
      includeArchived?: boolean;
      ifNoneMatch?: string;
      ifNoneMatchSessionId?: string;
    };
    output: {
      sessions: ConversationSessionDto[];
      activeSessionId: string | null;
      page: ConversationPageDto | null;
      pageUnchanged?: boolean;
      etag?: string;
      activeRuns: RunSummaryDto[];
      latestFailedRun: RunSummaryDto | null;
      dismissedFailedRun?: DismissedBotReply;
      turnChanges: Array<Record<string, unknown>>;
      controlActions: ControlActionSummaryDto[];
    };
  };
  'conversations.askSideQuestion': {
    input: { botId: string; sessionId: string; question: string; messageId?: string; [key: string]: unknown };
    output: { answer: string; [key: string]: unknown };
  };

  // Group Chats
  'groupChats.list': { input: { includeArchived?: boolean }; output: GroupChatSummaryDto[] };
  'groupChats.get': { input: { id?: string; groupChatId?: string }; output: GroupChatSummaryDto };
  'groupChats.save': { input: Record<string, unknown>; output: GroupChatSummaryDto };
  'groupChats.updateMembers': {
    input: { id?: string; groupChatId?: string; addBotIds?: string[]; removeBotIds?: string[]; leadBotId?: string };
    output: GroupChatSummaryDto;
  };
  'groupChats.archive': { input: { id?: string; groupChatId?: string }; output: GroupChatSummaryDto };
  'groupChats.restore': { input: { id?: string; groupChatId?: string }; output: GroupChatSummaryDto };
  'groupChats.deletePreview': {
    input: { id?: string; groupChatId?: string };
    output: {
      groupChatId: string;
      name: string;
      archived: boolean;
      sessionCount: number;
      messageCount: number;
      activeRunCount: number;
    };
  };
  'groupChats.delete': { input: { id?: string; groupChatId?: string }; output: { deleted: boolean; id: string } };
  'groupChats.createFromBot': {
    input: { sourceBotId?: string; botId?: string; [key: string]: unknown };
    output: { groupChat: GroupChatSummaryDto; session: GroupSessionSummaryDto };
  };
  'groupChats.sessions.list': {
    input: { groupChatId?: string; id?: string; includeArchived?: boolean; origin?: Record<string, unknown> };
    output: GroupSessionSummaryDto[];
  };
  'groupChats.sessions.create': {
    input: { groupChatId?: string; id?: string; title?: string; origin?: Record<string, unknown> };
    output: GroupSessionSummaryDto;
  };
  'groupChats.sessions.rename': {
    input: { groupChatId?: string; id?: string; groupSessionId?: string; sessionId?: string; title: string };
    output: GroupSessionSummaryDto;
  };
  'groupChats.sessions.regenerateTitle': {
    input: { groupChatId?: string; id?: string; groupSessionId?: string; sessionId?: string };
    output: GroupSessionSummaryDto;
  };
  'groupChats.sessions.setPinned': {
    input: { groupChatId?: string; id?: string; groupSessionId?: string; sessionId?: string; pinned: boolean };
    output: GroupSessionSummaryDto;
  };
  'groupChats.sessions.markRead': {
    input: {
      groupChatId?: string;
      id?: string;
      groupSessionId?: string;
      sessionId?: string;
      origin?: Record<string, unknown>;
    };
    output: GroupSessionSummaryDto;
  };
  'groupChats.sessions.markUnread': {
    input: {
      groupChatId?: string;
      id?: string;
      groupSessionId?: string;
      sessionId?: string;
      origin?: Record<string, unknown>;
    };
    output: GroupSessionSummaryDto | undefined;
  };
  'groupChats.sessions.archive': {
    input: { groupChatId?: string; id?: string; groupSessionId?: string; sessionId?: string };
    output: GroupSessionSummaryDto;
  };
  'groupChats.sessions.restore': {
    input: { groupChatId?: string; id?: string; groupSessionId?: string; sessionId?: string };
    output: GroupSessionSummaryDto;
  };
  'groupChats.sessions.delete': {
    input: { groupChatId?: string; id?: string; groupSessionId?: string; sessionId?: string; confirmed: boolean };
    output: { deleted: boolean; groupSessionId: string };
  };
  'groupChats.messages.page': {
    input: {
      groupChatId: string;
      groupSessionId?: string;
      sessionId?: string;
      beforeSeq?: number;
      limit?: number;
      origin?: Record<string, unknown>;
    };
    output: ConversationPageDto;
  };
  'groupChats.rounds.get': {
    input: { roundId?: string; id?: string };
    output: {
      id: string;
      groupChatId: string;
      groupSessionId: string;
      triggerMessageId: string;
      status: string;
      targetBotIds: string[];
      activeRunIds: string[];
      completedRunIds: string[];
      replyCount: number;
      createdAt: number;
      updatedAt: number;
      [key: string]: unknown;
    };
  };
  'groupChats.send': {
    input: {
      groupChatId?: string;
      id?: string;
      groupSessionId?: string;
      sessionId?: string;
      text: string;
      requestId: string;
      cardAction?: Record<string, unknown>;
      [key: string]: unknown;
    };
    output: { groupChatId: string; groupSessionId: string; messageId: string; roundId?: string; runIds: string[] };
  };
  'groupChats.cancelRound': {
    input: { roundId?: string; id?: string };
    output: {
      id: string;
      groupChatId: string;
      groupSessionId: string;
      status: string;
      activeRunIds: string[];
      completedRunIds: string[];
      [key: string]: unknown;
    };
  };
  'groupChats.cancelMemberRun': {
    input: { runId?: string; id?: string };
    output: RunSummaryDto;
  };
  'groupChats.retry': {
    input: {
      runId: string;
      requestId: string;
      modelOverride?: Record<string, unknown>;
      origin?: Record<string, unknown>;
    };
    output: { groupChatId: string; groupSessionId: string; roundId?: string; runId?: string };
  };

  // Entity Groups
  'botGroups.list': { input: Record<string, unknown>; output: EntityGroupSummaryDto[] };
  'botGroups.create': { input: { name: string; initialMembers?: unknown[] | null }; output: EntityGroupSummaryDto };
  'botGroups.rename': {
    input: { id?: string; groupId?: string; name: string; expectedVersion?: number };
    output: EntityGroupSummaryDto;
  };
  'botGroups.reorder': { input: { orderedIds: string[] }; output: EntityGroupSummaryDto[] };
  'botGroups.assign': {
    input: {
      ref?: { kind: string; id: string };
      kind?: string;
      entityId?: string;
      botId?: string;
      groupChatId?: string;
      groupId?: string | null;
    };
    output: { ok: boolean; ref: { kind: string; id: string }; groupId: string | null };
  };
  'botGroups.delete': {
    input: { id?: string; groupId?: string; expectedVersion?: number };
    output: { deleted: boolean; id: string };
  };
  'flowGroups.list': { input: Record<string, unknown>; output: EntityGroupSummaryDto[] };
  'flowGroups.create': { input: { name: string }; output: EntityGroupSummaryDto };
  'flowGroups.rename': {
    input: { id?: string; groupId?: string; name: string; expectedVersion?: number };
    output: EntityGroupSummaryDto;
  };
  'flowGroups.reorder': { input: { groupIds: string[] }; output: EntityGroupSummaryDto[] };
  'flowGroups.assign': {
    input: { flowId?: string; id?: string; groupId?: string | null };
    output: { flowId: string; groupId: string | null };
  };
  'flowGroups.delete': {
    input: { id?: string; groupId?: string; expectedVersion?: number };
    output: { deleted: boolean; groupId: string; ungroupedCount: number };
  };

  // Flows
  'flows.list': { input: { includeArchived?: boolean }; output: FlowSummaryDto[] };
  'flows.get': { input: { id?: string; flowId?: string }; output: FlowSummaryDto };
  'flows.history': {
    input: { id?: string; flowId?: string; limit?: number; beforeRunId?: string };
    output: RunSummaryDto[];
  };
  'flows.version': { input: { id?: string; flowId?: string; version: number }; output: FlowSummaryDto };
  'flows.exportMarkdown': {
    input: { runId: string; includeSteps?: boolean };
    output: { markdown: string; [key: string]: unknown };
  };
  'flows.start': {
    input: {
      id?: string;
      flowId?: string;
      requestId: string;
      input?: Record<string, unknown>;
      fromStepId?: string;
      onlyStepId?: string;
      modelOverride?: Record<string, unknown>;
      origin?: Record<string, unknown>;
    };
    output: { runId: string; [key: string]: unknown };
  };
  'flows.rerun': {
    input: { id?: string; flowId?: string; runId: string; requestId: string; [key: string]: unknown };
    output: { runId: string; [key: string]: unknown };
  };
  'flows.handoffToBot': {
    input: {
      runId: string;
      requestId: string;
      botId?: string;
      groupChatId?: string;
      targetKind?: 'bot' | 'group';
      sessionMode?: 'new' | 'latest';
      sessionId?: string;
      note?: string;
      origin?: Record<string, unknown>;
    };
    output: {
      targetKind?: 'bot' | 'group';
      botId?: string;
      groupChatId?: string;
      sessionId: string;
      runId?: string;
      runIds?: string[];
      [key: string]: unknown;
    };
  };
  'flows.templates': { input: Record<string, unknown>; output: Array<Record<string, unknown>> };
  'flows.setPaused': { input: { id?: string; flowId?: string; paused: boolean }; output: FlowSummaryDto };
  'flows.saveLayout': {
    input: {
      id?: string;
      flowId?: string;
      expectedVersion?: number;
      positions?: Record<string, unknown>;
      layout?: { viewport?: { x: number; y: number; scale: number }; [key: string]: unknown };
    };
    output: FlowSummaryDto;
  };
  'flows.applyOps': {
    input: { id?: string; flowId?: string; ops: unknown[]; [key: string]: unknown };
    output: FlowSummaryDto;
  };
  'flows.rollbackVersion': {
    input: { id?: string; flowId?: string; targetVersion: number; expectedVersion?: number };
    output: FlowSummaryDto;
  };

  // Runs
  'runs.list': {
    input: {
      botId?: string;
      flowId?: string;
      sessionId?: string;
      activeSessionId?: string;
      groupChatId?: string;
      groupSessionId?: string;
      status?: string;
      limit?: number;
      projection?: 'summary' | 'chat';
    };
    output: RunSummaryDto[];
  };
  'runs.get': { input: { id?: string; runId?: string }; output: RunSummaryDto };
  'runs.events': { input: { id?: string; runId?: string; afterSeq?: number; limit?: number }; output: RunEventDto[] };
  'runs.listAllSteps': {
    input: { id?: string; runId?: string; offset?: number; limit?: number };
    output: { steps: Array<Record<string, unknown>>; total: number; offset: number; hasMore: boolean };
  };
  'runs.children': {
    input: { runId: string };
    output: Array<{
      id: string;
      rootRunId: string;
      parentRunId: string;
      childRunId: string;
      executor: { kind: string; id: string };
      target: { kind: string; id: string };
      required: boolean;
      status: string;
      targetName?: string;
      durationMs?: number;
      resultExcerpt?: string;
      error?: string;
      [key: string]: unknown;
    }>;
  };
  'runs.steerCapability': {
    input: { botId: string; sessionId?: string };
    output: { mode: 'native' | 'reported' | 'queue-only' | string; supported: boolean };
  };
  'runs.cancel': { input: { id?: string; runId?: string }; output: RunSummaryDto };
  'runs.updateQueued': { input: { id?: string; runId?: string; text: string }; output: RunSummaryDto };
  'runs.resumePausedQueue': { input: { id?: string; runId?: string }; output: RunSummaryDto };
  'runs.queue.pause': { input: { id?: string; runId?: string }; output: RunSummaryDto };
  'runs.queue.resume': { input: { id?: string; runId?: string }; output: RunSummaryDto };
  'runs.queue.merge': {
    input: { botId: string; sessionId: string; runIds: string[] };
    output: { run: RunSummaryDto; mergedRunIds: string[] };
  };
  'runs.lockQueuedEdit': {
    input: { id?: string; runId?: string; locked: boolean };
    output: { runId: string; locked: boolean };
  };
  'runs.reorderQueued': { input: { botId: string; sessionId: string; runIds: string[] }; output: { runIds: string[] } };
  'runs.steerActive': {
    input: { botId: string; sessionId: string; text: string; requestId?: string; attachmentIds?: string[] };
    output: {
      delivery: string;
      runId?: string;
      messageId?: string;
      reason?: string;
      queued?: boolean;
      resolvedAttentionId?: string;
    };
  };
  'runs.promoteQueuedToSteer': {
    input: { id?: string; runId?: string };
    output: { delivery: string; runId?: string; [key: string]: unknown };
  };
  'runs.splitQueuedToNewSession': {
    input: { id?: string; runId?: string };
    output: { sessionId: string; messageId?: string; runId?: string; [key: string]: unknown };
  };
  'settings.sessionTitle.get': {
    input: Record<string, unknown>;
    output: { enabled: boolean };
  };
  'settings.sessionTitle.set': {
    input: { enabled: boolean };
    output: { id: string; enabled: boolean; updatedAt?: number };
  };

  // Attention & Inbox
  'attention.list': { input: Record<string, unknown>; output: AttentionItemDto[] };
  'attention.respond': {
    input: {
      attentionId: string;
      requestId: string;
      expectedVersion: number;
      decision?: string;
      answer?: unknown;
      rememberForSession?: boolean;
      rememberRule?: boolean;
    };
    output: { id: string; version: number; [key: string]: unknown };
  };
  'attention.cancelRequest': {
    input: {
      attentionId: string;
      expectedVersion?: number;
      requestId?: string;
    };
    output: {
      attentionId: string;
      runId: string;
      cancelled: boolean;
      status: string;
      version?: number;
    };
  };
  'inbox.snapshot': { input: { includeHandled?: boolean; origin?: Record<string, unknown> }; output: InboxSnapshotDto };
  'sessions.overview': { input: SessionsOverviewRequestDto; output: SessionsOverviewResponseDto };
  'inbox.dismiss': {
    input: { itemId?: string; itemIds?: string[]; origin?: Record<string, unknown> };
    output: { dismissedIds: string[]; skippedIds: string[]; undoToken?: string };
  };
  'inbox.undismiss': {
    input: { itemId?: string; itemIds?: string[]; origin?: Record<string, unknown> };
    output: { restoredCount: number };
  };
  'inbox.batchAction': {
    input: {
      action: string;
      targets: Array<{ itemId: string; expectedVersion?: number; extra?: Record<string, unknown> }>;
      origin?: Record<string, unknown>;
    };
    output: { action: string; appliedCount: number; failedCount: number; undoToken?: string; results: unknown[] };
  };
  'inbox.markAllRead': {
    input: { origin?: Record<string, unknown> };
    output: { markedCount: number; undoToken?: string };
  };
  'inbox.undo': {
    input: { undoToken: string; origin?: Record<string, unknown> };
    output: { restoredCount: number; kind: string };
  };

  // Memory
  'memory.get': {
    input: { botId: string; id?: string; memoryId?: string };
    output: { memory: MemoryItemDto | null; status: 'active' | 'paused' | 'retired' | 'deleted' };
  };
  'memory.list': { input: { botId: string; includeRetired?: boolean }; output: MemoryItemDto[] };
  'memory.search': { input: { botId: string; query: string; limit?: number }; output: MemoryItemDto[] };
  'memory.budget': {
    input: { botId: string };
    output: {
      essentialBytes: number;
      essentialLimit: number;
      essentialCount: number;
      pinnedBytes: number;
      pinnedLimit: number;
      pinnedCount: number;
      expiredActiveCount: number;
      retiredCount: number;
      searchableCount: number;
      totalActiveCount: number;
      latestUndoableBatch: Record<string, unknown> | null;
    };
  };
  'memory.save': { input: { botId: string; text: string; [key: string]: unknown }; output: MemoryItemDto };
  'memory.delete': {
    input: { botId: string; id?: string; memoryId?: string; expectedVersion: number };
    output: { id: string };
  };
  'memory.candidates': { input: { botId: string }; output: Array<Record<string, unknown>> };

  // Skills & MCP Tools
  'skills.list': { input: Record<string, unknown>; output: SkillSummaryDto[] };
  'skills.listSystem': { input: Record<string, unknown>; output: SkillSummaryDto[] };
  'skills.listForExecutor': {
    input: { executor: { kind: 'bot' | 'flow'; id: string } };
    output: {
      globalSkills: SkillSummaryDto[];
      workspaceSkills: SkillSummaryDto[];
      systemSkills: SkillSummaryDto[];
      workspaceTrusted?: boolean;
      workspacePath?: string;
      workspaceSkillCount?: number;
    };
  };
  'skills.inspect': { input: { id?: string; skillId?: string }; output: SkillSummaryDto };
  'skills.listOptOuts': { input: { executor?: { kind: 'bot' | 'flow'; id: string } }; output: SkillOptOutDto[] };
  'skills.clearOptOuts': { input: { executor: { kind: 'bot' | 'flow'; id: string } }; output: { cleared: number } };
  'skills.setEnabled': { input: { id?: string; skillId?: string; enabled: boolean }; output: SkillSummaryDto };
  'skills.trustWorkspace': {
    input: {
      workspacePath?: string;
      executor?: { kind: 'bot' | 'flow'; id: string };
      trusted?: boolean;
      confirmedHighRisk?: boolean;
    };
    output: {
      workspacePath?: string;
      trusted: boolean;
      trustedWorkspaceSkillRoots?: string[];
    };
  };
  'skills.bind': {
    input: { executor: { kind: 'bot' | 'flow'; id: string }; skillId: string; required?: boolean };
    output: { id: string; definitionVersion?: number };
  };
  'skills.unbind': {
    input: { executor: { kind: 'bot' | 'flow'; id: string }; skillId: string };
    output: { id: string; definitionVersion?: number };
  };
  'tools.list': { input: Record<string, unknown>; output: McpServerSummaryDto[] };
  'tools.listOptOuts': { input: { executor?: { kind: 'bot' | 'flow'; id: string } }; output: McpOptOutDto[] };
  'tools.clearOptOuts': { input: { executor: { kind: 'bot' | 'flow'; id: string } }; output: { cleared: number } };
  'tools.setEnabled': { input: { id?: string; serverId?: string; enabled: boolean }; output: McpServerSummaryDto };
  'tools.bindServer': {
    input: { executor: { kind: 'bot' | 'flow'; id: string }; serverId: string; access?: 'read' | 'write' };
    output: { serverId: string; count: number; grants: Array<Record<string, unknown>> };
  };
  'tools.unbindServer': {
    input: { executor: { kind: 'bot' | 'flow'; id: string }; serverId: string };
    output: { serverId: string; revoked: number };
  };
  'grants.list': { input: Record<string, unknown>; output: GrantSummaryDto[] };

  // Schedules, Models, Control Actions
  'schedules.list': {
    input: Record<string, unknown>;
    output: { rules: ScheduleSummaryDto[]; occurrences: Array<Record<string, unknown>> };
  };
  'schedules.readiness': {
    input: {
      scheduleId?: string;
      id?: string;
      target?: { kind: 'bot' | 'flow'; id: string };
      kind?: 'bot' | 'flow';
      targetId?: string;
    };
    output: {
      ready: boolean;
      target: { kind: 'bot' | 'flow'; id: string };
      targetName: string;
      blockers: Array<{
        code: string;
        severity: 'blocking' | 'warning';
        executor: { kind: 'bot' | 'flow'; id: string };
        executorName: string;
        currentPolicy: 'ask' | 'workspace_auto' | 'trusted';
        canUpgradeToTrusted: boolean;
        stepId?: string;
        stepTitle?: string;
        toolName?: string;
        serverId?: string;
        serverName?: string;
      }>;
    };
  };
  'models.list': {
    input: Record<string, unknown>;
    output: {
      connections: Array<Record<string, unknown>>;
      models: Array<Record<string, unknown>>;
      routes: Record<string, unknown>;
      [key: string]: unknown;
    };
  };
  'models.readinessSummary': {
    input: { language?: string; refresh?: boolean };
    output: {
      readyCount: number;
      hasReadyModel: boolean;
      detectedLocalReadyCount: number;
      defaultModelLabel?: string;
      defaultConnectionKind?: string;
      isFreeDefault?: boolean;
      [key: string]: unknown;
    };
  };
  'models.toggleFavorite': {
    input: { selection: Record<string, unknown> };
    output: {
      favorites: Array<Record<string, unknown>>;
      recent: Array<Record<string, unknown>>;
    };
  };
  'models.recordRecent': {
    input: { selection: Record<string, unknown> };
    output: {
      favorites: Array<Record<string, unknown>>;
      recent: Array<Record<string, unknown>>;
    };
  };
  'controlActions.list': {
    input: { botId?: string; sessionId?: string; runId?: string };
    output: ControlActionSummaryDto[];
  };
  'controlActions.undo': {
    input: { actionId?: string; id?: string };
    output: { ok: true; alreadyUndone?: boolean; action: ControlActionSummaryDto };
  };
  'skills.suggestions.list': {
    input: { botId?: string; status?: 'pending' | 'applied' | 'dismissed' | 'stale' | 'all'; limit?: number };
    output: SkillLearningSuggestionDto[];
  };
  'skills.suggestions.apply': {
    input: { id: string; expectedRevision?: number; forceReplace?: boolean };
    output: {
      applied: true;
      suggestionId: string;
      skillId: string;
      skillName: string;
      skillVersion: number;
      controlActionId?: string;
    };
  };
  'skills.suggestions.dismiss': {
    input: { id: string };
    output: { dismissed: true; suggestionId: string };
  };
  'skills.suggestions.settings': {
    input: Record<string, unknown>;
    output: { enabled: boolean; version: number; updatedAt: number };
  };
  'skills.suggestions.saveSettings': {
    input: { enabled: boolean; expectedVersion?: number };
    output: { enabled: boolean; version: number; updatedAt: number };
  };
}

export type CoreHostActionName = keyof CoreHostActionSchemaMap;
export type HostActionInput<K extends CoreHostActionName> = CoreHostActionSchemaMap[K]['input'];
export type HostActionOutput<K extends CoreHostActionName> = CoreHostActionSchemaMap[K]['output'];
