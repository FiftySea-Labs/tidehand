import type { AttachmentMeta, UiBlock } from '../../../shared/host';

export type SidebarItemKind = 'bot' | 'group' | 'flow';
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

export type GroupDefaultResponder = 'lead' | 'mentions_only' | 'auto';
export type GroupRoutingReason = 'mention' | 'mention_all' | 'reply' | 'lead' | 'auto' | 'handoff';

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
  instructions?: string;
  archived: boolean;
  createdAt: number;
  updatedAt: number;
  lastActivityAt: number;
  remoteGrantMode?: 'read_only' | 'chat_isolated' | 'chat_shared';
}

export interface GroupSession {
  id: string;
  version: number;
  groupChatId: string;
  title: string;
  ownerPrincipalId?: string;
  visibility?: 'private' | 'shared';
  nextSeq: number;
  completedSeq: number;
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
  };
  attachments?: AttachmentMeta[];
  uiBlocks?: UiBlock[];
  systemEvent?: 'member_joined' | 'member_left' | 'lead_changed' | 'context_seed' | 'round_capped';
  hiddenNoReply?: boolean;
  createdAt: number;
}

export interface GroupMessagePage {
  items: GroupMessage[];
  nextBeforeSeq?: number;
}

export interface GroupRound {
  id: string;
  groupChatId: string;
  groupSessionId: string;
  triggerMessageId: string;
  originPrincipalId: string;
  status: 'running' | 'completed' | 'cancelled' | 'failed';
  targetBotIds: string[];
  activeRunIds: string[];
  completedRunIds: string[];
  hopCount: number;
  replyCount: number;
  createdAt: number;
  updatedAt: number;
}

const WIRE_MENTION_RE = /@\[([^\]]{1,120})\]\(bot:([A-Za-z0-9._:-]{1,128})\)/g;

export function formatBotMentionToken(bot: { id: string; name: string }): string {
  const safeName = bot.name.replace(/[\[\]()]/g, '').trim() || bot.id;
  return `@[${safeName}](bot:${bot.id})`;
}

export function renderMentionDisplayText(raw: string): string {
  return raw.replace(WIRE_MENTION_RE, (_, displayName: string) => `@${displayName}`);
}

export interface MentionSegment {
  kind: 'text' | 'mention';
  text: string;
  botId?: string;
}

export function splitMentionSegments(raw: string): MentionSegment[] {
  const segments: MentionSegment[] = [];
  let lastIndex = 0;
  for (const match of raw.matchAll(WIRE_MENTION_RE)) {
    const start = match.index ?? 0;
    if (start > lastIndex) {
      segments.push({ kind: 'text', text: raw.slice(lastIndex, start) });
    }
    segments.push({ kind: 'mention', text: `@${match[1]}`, botId: match[2] });
    lastIndex = start + match[0].length;
  }
  if (lastIndex < raw.length) {
    segments.push({ kind: 'text', text: raw.slice(lastIndex) });
  }
  return segments.length > 0 ? segments : [{ kind: 'text', text: raw }];
}
