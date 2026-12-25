import type { MessageCardActionMeta } from '@tidehand/remote-protocol';
import type { MobileChatAttachment } from '../bots/botChatStore';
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
}

export function formatMobileBotMentionToken(bot: { id: string; name: string }): string {
  return formatMentionToken('bot', bot.id, bot.name);
}

export function renderMobileMentionText(raw: string): string {
  return renderMentionDisplayText(raw);
}

export { splitMentionSegments };
