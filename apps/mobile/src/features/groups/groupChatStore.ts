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

export interface MobileGroupChat {
  id: string;
  version: number;
  name: string;
  summary?: string;
  groupId?: string;
  memberBotIds: string[];
  leadBotId: string;
  defaultResponder: 'lead' | 'mentions_only' | 'auto';
  instructions?: string;
  archived?: boolean;
  lastActivityAt?: number;
  updatedAt?: number;
  remoteGrantMode?: 'read_only' | 'chat_isolated' | 'chat_shared';
}

export interface MobileGroupSession {
  id: string;
  groupChatId: string;
  title: string;
  updatedAt?: number;
}

export interface MobileGroupRound {
  id: string;
  groupChatId: string;
  groupSessionId: string;
  targetBotIds: string[];
  activeRunIds: string[];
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
  replyToMessageId?: string;
  replyPreview?: string;
  runId?: string;
  routingMeta?: {
    reason: 'mention' | 'mention_all' | 'reply' | 'lead' | 'auto' | 'handoff';
  };
  createdAt: number;
}

const WIRE_MENTION_RE = /@\[([^\]]{1,120})\]\(bot:([A-Za-z0-9._:-]{1,128})\)/g;

export function formatMobileBotMentionToken(bot: { id: string; name: string }): string {
  const safeName = bot.name.replace(/[\[\]()]/g, '').trim() || bot.id;
  return `@[${safeName}](bot:${bot.id})`;
}

export function renderMobileMentionText(raw: string): string {
  return raw.replace(WIRE_MENTION_RE, (_, displayName: string) => `@${displayName}`);
}
