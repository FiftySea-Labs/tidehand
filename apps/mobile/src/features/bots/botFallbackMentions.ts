import type { MentionCandidate } from '@tidehand/composer-kit';
import { formatSessionDisplayTitle } from '@tidehand/remote-protocol';
import { getSharedMobileDraftStore, makeBotDraftKey } from '../composer/draftStore';
import { DRAFT_NEW_SESSION_ID, type MobileBotSummary, type MobileConversationItem } from './botChatStore';
import type { SessionSwitchGuard } from './sessionSwitchGuard';

export function resolveDefaultBotChatSessionId(conversations: readonly MobileConversationItem[]): string | undefined {
  return (
    conversations.find((c) => !c.archived && (!c.purpose || c.purpose === 'chat'))?.id ??
    conversations.find((c) => !c.archived)?.id ??
    conversations[0]?.id
  );
}

export function buildBotFallbackMentionItems(params: {
  botId: string;
  botName?: string;
  defaultSessionTitle: string;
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
    out.push({
      kind: 'session',
      id: conv.id,
      label: formatSessionDisplayTitle(conv.title, params.defaultSessionTitle, conv.titleSource, params.botName),
      updatedAt: conv.updatedAt,
    });
  }
  return out;
}

/**
 * Materializes a lazy `__draft_new__` (or unset) 1:1 BOT session on first send and
 * clears the ephemeral lazy-draft MMKV key so subsequent quick-new taps start clean.
 */
export async function materializeMobileBotDraftSession<TModel>(params: {
  activeHostId: string | undefined;
  botId: string;
  resolvedSessionId: string | undefined;
  draftModelOverride: TModel | undefined;
  projectId: string | undefined;
  guard: SessionSwitchGuard;
  createBotConversation: (
    botId: string,
    title?: string,
    options?: { modelOverride?: TModel; projectId?: string },
  ) => Promise<{ id: string } | undefined>;
  clearDraftModelOverride: () => void;
  setSessionId: (id: string) => void;
  onSessionResolved?: (id: string) => void;
}): Promise<string | undefined> {
  if (params.resolvedSessionId || !params.botId) return params.resolvedSessionId;
  const seq = params.guard.beginManualSwitch();
  const opts =
    params.draftModelOverride || params.projectId
      ? {
          ...(params.draftModelOverride ? { modelOverride: params.draftModelOverride } : {}),
          ...(params.projectId ? { projectId: params.projectId } : {}),
        }
      : undefined;
  const created = await params.createBotConversation(params.botId, undefined, opts);
  params.clearDraftModelOverride();
  if (created?.id) {
    getSharedMobileDraftStore()?.clearDraft(params.activeHostId, makeBotDraftKey(params.botId, DRAFT_NEW_SESSION_ID));
  }
  if (created?.id && params.guard.isCurrent(seq)) {
    params.setSessionId(created.id);
    params.onSessionResolved?.(created.id);
  }
  return created?.id;
}
