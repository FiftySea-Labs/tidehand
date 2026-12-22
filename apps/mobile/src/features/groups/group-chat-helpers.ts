import type { MentionCandidate } from '@tidehand/composer-kit';
import {
  attentionMatchesScopedRuns,
  formatEntitySessionSubtitle,
  type SessionTitleSource,
} from '@tidehand/remote-protocol';
import type { MobileAttentionItem } from '../attention/attentionStore';
import type { MobileBotSummary } from '../bots/botChatStore';
import type { MobileGroupMessage, MobileGroupSession } from './groupChatStore';

export function buildGroupFallbackMentionItems(
  memberBots: readonly MobileBotSummary[],
  leadBotId: string | undefined,
): MentionCandidate[] {
  const out: MentionCandidate[] = [{ kind: 'all', id: '__all__', label: 'all', subtitle: String(memberBots.length) }];
  for (const bot of memberBots) {
    out.push({
      kind: 'bot',
      id: bot.id,
      label: bot.name,
      subtitle: bot.summary || bot.role,
      groupMember: true,
      lead: leadBotId === bot.id,
    });
  }
  return out;
}

export function formatGroupHeaderTitle(params: {
  groupName: string | undefined;
  fallbackGroupLabel: string;
  activeSessionTitle: string | undefined;
  activeSessionTitleSource?: SessionTitleSource;
  sessionCount: number;
  memberCount: number;
}): string {
  if (params.activeSessionTitle && params.sessionCount > 1) {
    const baseName = params.groupName ?? params.fallbackGroupLabel;
    const subtitle = formatEntitySessionSubtitle(
      params.groupName,
      params.activeSessionTitle,
      params.activeSessionTitleSource,
    );
    return subtitle ? `${baseName} · ${subtitle}` : baseName;
  }
  return `${params.groupName ?? params.fallbackGroupLabel} (${params.memberCount})`;
}

export function selectNextGroupSessionAfterDelete(
  sessions: readonly MobileGroupSession[],
  deletedSessionId: string,
): string | undefined {
  return sessions.find((s) => s.id !== deletedSessionId && !s.archived)?.id;
}

export function filterInlineGroupAttentions(params: {
  attentions: readonly MobileAttentionItem[];
  groupChatId: string;
  groupSessionId?: string;
  liveRunIds: readonly string[];
  messages: readonly Pick<MobileGroupMessage, 'runId'>[];
}): MobileAttentionItem[] {
  const runIdSet = new Set<string>(params.liveRunIds);
  for (const msg of params.messages) {
    if (msg.runId) runIdSet.add(msg.runId);
  }
  return params.attentions.filter((item) => {
    if (item.status !== 'pending') return false;
    if (
      attentionMatchesScopedRuns(item, runIdSet, {
        groupChatId: params.groupChatId,
        groupSessionId: params.groupSessionId,
      })
    ) {
      return true;
    }
    if (item.details?.groupChatId !== params.groupChatId) return false;
    if (!params.groupSessionId) return true;
    const itemGroupSessionId =
      typeof item.details?.groupSessionId === 'string' && item.details.groupSessionId.trim()
        ? item.details.groupSessionId.trim()
        : undefined;
    return !itemGroupSessionId || itemGroupSessionId === params.groupSessionId;
  });
}
