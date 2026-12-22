import type { MentionCandidate } from '@tidehand/composer-kit';
import type { MobileBotSummary, MobileConversationItem } from './botChatStore';

export function buildBotFallbackMentionItems(params: {
  botId: string;
  bots: readonly MobileBotSummary[];
  flows: readonly { id: string; name: string; archived?: boolean }[];
  conversations: readonly MobileConversationItem[];
  resolvedSessionId?: string;
}): MentionCandidate[] {
  const out: MentionCandidate[] = [];
  for (const peer of params.bots) {
    if (peer.archived || peer.id === params.botId) continue;
    out.push({ kind: 'bot', id: peer.id, label: peer.name, subtitle: peer.summary || peer.role });
  }
  for (const flow of params.flows) {
    if (flow.archived) continue;
    out.push({ kind: 'flow', id: flow.id, label: flow.name });
  }
  for (const conv of params.conversations.slice(0, 10)) {
    if (conv.archived || conv.id === params.resolvedSessionId) continue;
    out.push({ kind: 'session', id: conv.id, label: conv.title, updatedAt: conv.updatedAt });
  }
  return out;
}
