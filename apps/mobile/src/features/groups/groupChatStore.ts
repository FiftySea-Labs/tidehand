import type { MessageCardActionMeta } from '@tidehand/remote-protocol';
import {
  normalizeMobileFailedRunSummary,
  type MobileChatAttachment,
  type MobileFailedRunSummary,
} from '../bots/botChatStore';
import {
  formatMentionToken,
  renderMentionDisplayText,
  splitMentionSegments,
  type ConversationRuntimeSummary,
} from '@tidehand/composer-kit';

export interface MobileBotGroup {
  id: string;
  version: number;
  name: string;
  order: number;
}

export interface MobileSidebarItemRef {
  kind: 'bot' | 'group' | 'flow';
  id: string;
}

export interface MobileSidebarPrefs {
  id: string;
  version: number;
  sortMode: 'recent' | 'manual';
  pins: MobileSidebarItemRef[];
  itemOrder: MobileSidebarItemRef[];
}

export type MobileGroupDispatchMode = 'parallel' | 'sequential';

export interface MobileGroupSharingSource {
  kind: 'group_grant' | 'project_shared';
  principalId: string;
  principalName: string;
  projectId?: string;
  projectName?: string;
}

export interface MobileGroupSharingSummary {
  isShared: boolean;
  sources: MobileGroupSharingSource[];
}

export interface MobileGroupFailedRun extends MobileFailedRunSummary {
  botId: string;
  botName: string;
  triggerMessageId?: string;
  groupRoundId?: string;
}

export function normalizeMobileGroupFailedRun(raw: unknown): MobileGroupFailedRun | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const base = normalizeMobileFailedRunSummary(raw);
  if (!base) return null;
  const rec = raw as Record<string, unknown>;
  const req = rec.request && typeof rec.request === 'object' ? (rec.request as Record<string, unknown>) : undefined;
  const executor =
    req?.executor && typeof req.executor === 'object' ? (req.executor as Record<string, unknown>) : undefined;
  const target = req?.target && typeof req.target === 'object' ? (req.target as Record<string, unknown>) : undefined;
  const input = req?.input && typeof req.input === 'object' ? (req.input as Record<string, unknown>) : undefined;
  const botId =
    typeof rec.botId === 'string' && rec.botId.trim()
      ? rec.botId.trim()
      : typeof executor?.id === 'string' && executor.id.trim()
        ? executor.id.trim()
        : '';
  if (!botId) return null;
  const botName = typeof rec.botName === 'string' && rec.botName.trim() ? rec.botName.trim() : botId;
  const triggerMessageId =
    typeof rec.triggerMessageId === 'string' && rec.triggerMessageId.trim()
      ? rec.triggerMessageId.trim()
      : typeof input?.originalUserMessageId === 'string' && input.originalUserMessageId.trim()
        ? input.originalUserMessageId.trim()
        : typeof input?.messageId === 'string' && input.messageId.trim()
          ? input.messageId.trim()
          : undefined;
  const groupRoundId =
    typeof rec.groupRoundId === 'string' && rec.groupRoundId.trim()
      ? rec.groupRoundId.trim()
      : typeof target?.groupRoundId === 'string' && target.groupRoundId.trim()
        ? target.groupRoundId.trim()
        : undefined;
  return {
    ...base,
    botId,
    botName,
    ...(triggerMessageId ? { triggerMessageId } : {}),
    ...(groupRoundId ? { groupRoundId } : {}),
    retryable: typeof rec.retryable === 'boolean' ? rec.retryable : (base.retryable ?? true),
  };
}

export interface MobileGroupChat {
  id: string;
  version: number;
  name: string;
  summary?: string;
  groupId?: string;
  memberBotIds: string[];
  leadBotId: string;
  defaultResponder: 'lead' | 'mentions_only' | 'auto';
  allowHandoff?: boolean;
  dispatchMode?: MobileGroupDispatchMode;
  maxHops?: number;
  instructions?: string;
  sharingSummary?: MobileGroupSharingSummary;
  archived?: boolean;
  lastActivityAt?: number;
  lastMessagePreview?: string;
  unreadCount?: number;
  updatedAt?: number;
  remoteGrantMode?: 'read_only' | 'chat_isolated' | 'chat_shared';
}

export interface MobileGroupSession {
  id: string;
  groupChatId: string;
  projectId?: string;
  title: string;
  titleSource?: import('@tidehand/remote-protocol').SessionTitleSource;
  titleNaming?: boolean;
  updatedAt?: number;
  lastBotMessageAt?: number;
  lastReadAt?: number;
  readByPrincipal?: Record<string, number>;
  pinned?: boolean;
  archived?: boolean;
  runtimeSummary?: ConversationRuntimeSummary;
}

export interface MobileGroupRound {
  id: string;
  groupChatId: string;
  groupSessionId: string;
  dispatchMode?: MobileGroupDispatchMode;
  targetBotIds: string[];
  activeRunIds: string[];
  completedRunIds?: string[];
  runBotIds?: Record<string, string>;
  pendingBotIds?: string[];
  visitedBotIds?: string[];
  botTurnCounts?: Record<string, number>;
  hopCount?: number;
  maxHops?: number;
  cancelled?: boolean;
  handoffNote?: string;
  status?: string;
}

export interface MobileGroupMessage {
  id: string;
  seq: number;
  roundId?: string;
  sender: {
    kind: 'user' | 'bot' | 'system';
    botId?: string;
    displayName: string;
  };
  text: string;
  attachments?: MobileChatAttachment[];
  cardAction?: MessageCardActionMeta;
  uiBlocks?: Array<Record<string, unknown>>;
  replyToMessageId?: string;
  replyPreview?: string;
  runId?: string;
  routingMeta?: {
    reason: 'mention' | 'mention_all' | 'reply' | 'lead' | 'auto' | 'handoff';
    fromBotId?: string;
    hopIndex?: number;
    maxHops?: number;
    handoffNote?: string;
  };
  systemEvent?: 'member_joined' | 'member_left' | 'lead_changed' | 'context_seed' | 'round_capped' | 'handoff';
  createdAt: number;
  streaming?: boolean;
  failedRun?: MobileGroupFailedRun;
}

export function formatMobileBotMentionToken(bot: { id: string; name: string }): string {
  return formatMentionToken('bot', bot.id, bot.name);
}

export function renderMobileMentionText(raw: string): string {
  return renderMentionDisplayText(raw);
}

export { splitMentionSegments };
