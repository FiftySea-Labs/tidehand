import type { MessageCardActionMeta, SessionTitleSource } from '@tidehand/remote-protocol';
import type { AttachmentMeta, Item, UiBlock } from '../../shared/host';
import type { GroupSharingSummary } from '../policy/trusted-policy';
import type { GroupBotCompaction } from './group-chat-compaction';
import type { GroupBotCursor } from './group-chat-history';

export const GROUP_CHATS_TABLE = 'group_chats';
export const GROUP_SESSIONS_TABLE = 'group_sessions';
export const GROUP_MESSAGES_TABLE = 'group_messages';
export const GROUP_ROUNDS_TABLE = 'group_rounds';
export const GROUP_REQUESTS_TABLE = 'group_requests';

export type GroupDefaultResponder = 'lead' | 'mentions_only' | 'auto';
export type GroupDispatchMode = 'parallel' | 'sequential';
export type GroupExecutionLane = 'owner' | 'guest';

export interface GroupChat extends Item {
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
}

export interface GroupSession extends Item {
  id: string;
  version: number;
  groupChatId: string;
  projectId?: string;
  /** Sticky isolation marker stamped when created in or detached from a privacyIsolated project. */
  privacyIsolated?: boolean;
  title: string;
  titleSource?: SessionTitleSource;
  titlePrefix?: string;
  ownerPrincipalId?: string;
  visibility?: 'private' | 'shared';
  referencedRelPaths?: string[];
  rolloverFromSessionId?: string;
  handoffSummary?: string;
  nextSeq: number;
  completedSeq: number;
  /** Owner-lane per-BOT incremental delivery cursors. */
  botCursors: Record<string, GroupBotCursor>;
  /** Owner-lane per-BOT auto-compaction summaries. */
  botCompactions?: Record<string, GroupBotCompaction>;
  /** Guest-lane per-principal, per-BOT incremental delivery cursors (isolated from owner). */
  guestBotCursors?: Record<string, Record<string, GroupBotCursor>>;
  /** Guest-lane per-principal, per-BOT auto-compaction summaries (isolated from owner). */
  guestBotCompactions?: Record<string, Record<string, GroupBotCompaction>>;
  pinned?: boolean;
  lastReadAt?: number;
  readByPrincipal?: Record<string, number>;
  lastBotMessageAt?: number;
  archived: boolean;
  createdAt: number;
  updatedAt: number;
}

export type GroupRoutingReason = 'mention' | 'mention_all' | 'reply' | 'lead' | 'auto' | 'handoff';

export interface GroupMessage extends Item {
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

export interface GroupRound extends Item {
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

export type GroupRequestReceipt = Item & {
  fingerprint: string;
  groupChatId: string;
  groupSessionId: string;
  messageId: string;
  roundId?: string;
  runIds: string[];
  rolledOverFromSessionId?: string;
  rolloverReason?: 'daily_idle' | 'context_threshold';
};
