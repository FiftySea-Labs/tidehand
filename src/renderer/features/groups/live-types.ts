import type { MessageCardActionMeta, SessionTitleSource } from '@tidehand/remote-protocol';
import type { AttachmentMeta, UiBlock } from '../../../shared/host';

export type SidebarItemKind = 'bot' | 'group' | 'flow' | 'project';
export type SidebarSortMode = 'recent' | 'manual';

export interface SidebarItemRef {
  kind: SidebarItemKind;
  id: string;
}

export interface BotGroup {
  id: string;
  version: number;
  name: string;
  order: number;
  createdAt: number;
  updatedAt: number;
}

export interface SidebarPreferences {
  id: string;
  version: number;
  sortMode: SidebarSortMode;
  pins: SidebarItemRef[];
  itemOrder: SidebarItemRef[];
  updatedAt: number;
}

import {
  formatMentionToken,
  renderMentionDisplayText as renderComposerMentionDisplayText,
  splitMentionSegments as splitComposerMentionSegments,
  type ConversationRuntimeSummary,
  type MentionTextSegment,
} from '@tidehand/composer-kit';

export type GroupDefaultResponder = 'lead' | 'mentions_only' | 'auto';
export type GroupDispatchMode = 'parallel' | 'sequential';
export type GroupRoutingReason = 'mention' | 'mention_all' | 'reply' | 'lead' | 'auto' | 'handoff';

export interface GroupSharingSource {
  kind: 'group_grant' | 'project_shared';
  principalId: string;
  principalName: string;
  projectId?: string;
  projectName?: string;
}

export interface GroupSharingSummary {
  isShared: boolean;
  sources: GroupSharingSource[];
}

export interface GroupChat {
  id: string;
  version: number;
  name: string;
  summary?: string;
  groupId?: string;
  memberBotIds: string[];
  leadBotId: string;
  defaultResponder: GroupDefaultResponder;
  allowHandoff: boolean;
  dispatchMode?: GroupDispatchMode;
  maxHops?: number;
  instructions?: string;
  sharingSummary?: GroupSharingSummary;
  archived: boolean;
  createdAt: number;
  updatedAt: number;
  lastActivityAt: number;
  lastMessagePreview?: string;
  unreadCount?: number;
  remoteGrantMode?: 'read_only' | 'chat_isolated' | 'chat_shared';
}

export interface GroupSession {
  id: string;
  version: number;
  groupChatId: string;
  projectId?: string;
  title: string;
  titleSource?: SessionTitleSource;
  titleNaming?: boolean;
  ownerPrincipalId?: string;
  visibility?: 'private' | 'shared';
  nextSeq: number;
  completedSeq: number;
  pinned?: boolean;
  lastReadAt?: number;
  readByPrincipal?: Record<string, number>;
  lastBotMessageAt?: number;
  runtimeSummary?: ConversationRuntimeSummary;
  archived: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface GroupMessage {
  id: string;
  groupChatId: string;
  groupSessionId: string;
  seq: number;
  roundId?: string;
  sender: {
    kind: 'user' | 'bot' | 'system';
    principalId?: string;
    botId?: string;
    displayName: string;
  };
  text: string;
  mentionedBotIds?: string[];
  mentionedAll?: boolean;
  replyToMessageId?: string;
  replyPreview?: string;
  runId?: string;
  routingMeta?: {
    reason: GroupRoutingReason;
    fromBotId?: string;
    confidence?: number;
    hopIndex?: number;
    maxHops?: number;
    handoffNote?: string;
  };
  attachments?: AttachmentMeta[];
  cardAction?: MessageCardActionMeta;
  uiBlocks?: UiBlock[];
  systemEvent?: 'member_joined' | 'member_left' | 'lead_changed' | 'context_seed' | 'round_capped' | 'handoff';
  hiddenNoReply?: boolean;
  createdAt: number;
}

export interface GroupMessagePage {
  items: GroupMessage[];
  nextBeforeSeq?: number;
  failedRuns?: Array<
    import('../../../shared/host').Run & {
      botId?: string;
      botName?: string;
      triggerMessageId?: string;
      groupRoundId?: string;
      retryable?: boolean;
    }
  >;
}

export interface GroupRound {
  id: string;
  groupChatId: string;
  groupSessionId: string;
  triggerMessageId: string;
  originPrincipalId: string;
  status: 'running' | 'completed' | 'cancelled' | 'failed';
  dispatchMode?: GroupDispatchMode;
  targetBotIds: string[];
  activeRunIds: string[];
  completedRunIds: string[];
  runBotIds?: Record<string, string>;
  pendingBotIds?: string[];
  visitedBotIds?: string[];
  botTurnCounts?: Record<string, number>;
  hopCount: number;
  maxHops?: number;
  replyCount: number;
  cancelled?: boolean;
  handoffNote?: string;
  createdAt: number;
  updatedAt: number;
}

export function formatBotMentionToken(bot: { id: string; name: string }): string {
  const safeName = bot.name.replace(/[[\]()]/g, '').trim() || bot.id;
  return formatMentionToken('bot', bot.id, safeName);
}

export function renderMentionDisplayText(raw: string): string {
  return renderComposerMentionDisplayText(raw);
}

export type MentionSegment = MentionTextSegment;

export function splitMentionSegments(raw: string): MentionSegment[] {
  const segments = splitComposerMentionSegments(raw, { highlightAllBroadcast: true });
  return segments.length > 0 ? segments : [{ kind: 'text', text: raw }];
}
