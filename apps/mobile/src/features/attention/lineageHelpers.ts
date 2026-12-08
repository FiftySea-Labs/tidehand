import { attentionMatchesScopedRuns, formatDelegationChainLabel } from '@tidehand/remote-protocol';
import type { MobileAttentionItem } from './attentionStore';

export function filterInlineBotAttentions(params: {
  attentions: readonly MobileAttentionItem[];
  botId: string;
  sessionId?: string;
  activeStreamRunId?: string;
  messages: readonly { runId?: string }[];
}): MobileAttentionItem[] {
  const knownRunIds = new Set<string>();
  if (params.activeStreamRunId) knownRunIds.add(params.activeStreamRunId);
  for (const msg of params.messages) {
    if (msg.runId) knownRunIds.add(msg.runId);
  }
  const activeSessionId = params.sessionId?.trim() || undefined;
  return params.attentions.filter((item) => {
    if (item.status !== 'pending') return false;
    if (attentionMatchesScopedRuns(item, knownRunIds, { botId: params.botId, sessionId: activeSessionId })) {
      return true;
    }
    const details = item.details;
    if (!details) return false;
    // Delegated child/grandchild attentions match strictly through run/root lineage above
    // so they never bleed into unrelated sessions of a delegated target BOT.
    const hasNonEmptyStr = (value: unknown): boolean => typeof value === 'string' && value.trim().length > 0;
    const hasAncestorRunIds =
      Array.isArray(details.ancestorRunIds) && details.ancestorRunIds.some((id) => hasNonEmptyStr(id));
    if (
      hasAncestorRunIds ||
      hasNonEmptyStr(details.parentRunId) ||
      hasNonEmptyStr(details.rootRunId) ||
      hasNonEmptyStr(details.rootBotId) ||
      hasNonEmptyStr(details.rootSessionId)
    ) {
      return false;
    }
    const executorObj =
      details.executor && typeof details.executor === 'object'
        ? (details.executor as Record<string, unknown>)
        : undefined;
    const itemBotId =
      typeof details.botId === 'string'
        ? details.botId
        : executorObj?.kind === 'bot' && typeof executorObj.id === 'string'
          ? executorObj.id
          : undefined;
    if (itemBotId !== params.botId) return false;
    const itemSessionId =
      typeof details.sessionId === 'string' && details.sessionId.trim() ? details.sessionId.trim() : undefined;
    if (activeSessionId) {
      return itemSessionId === activeSessionId;
    }
    return true;
  });
}

export function resolveMobileAttentionActorSubtitle(
  item: MobileAttentionItem,
  fallbackActorLabel: string | undefined,
  translateAny: (key: string, params?: Record<string, string | number>) => string,
  options?: { omitRoot?: boolean },
): string | undefined {
  const chain = formatDelegationChainLabel(item, { omitRoot: options?.omitRoot === true });
  return chain ? translateAny('attention.ui.delegatedFrom', { chain }) : fallbackActorLabel;
}

export function resolveMobileAttentionHeaderTitle(params: {
  isSwitchOffer: boolean;
  isLocationRequest: boolean;
  intentTitle: string;
  switchOfferLabel: string;
  locationLabel: string;
}): string {
  if (params.isSwitchOffer) return params.switchOfferLabel;
  if (params.isLocationRequest) return params.locationLabel;
  return params.intentTitle;
}

export function formatMobileAttentionExpiry(
  expiresAt: number | undefined,
  translateAny: (key: string, params?: Record<string, string | number>) => string,
): string {
  if (!expiresAt) return '';
  const diffMs = expiresAt - Date.now();
  if (diffMs <= 60_000) return translateAny('attention.ui.expiresSoon');
  const mins = Math.ceil(diffMs / 60_000);
  if (mins < 60) return translateAny('attention.ui.expiresInMinutes', { minutes: mins });
  return translateAny('attention.ui.expiresInHours', { hours: Math.max(1, Math.round(diffMs / 3_600_000)) });
}

export function resolveMobileAttentionSourceIds(details: Record<string, unknown>): {
  sourceBotId?: string;
  sourceFlowId?: string;
  sourceSessionId?: string;
} {
  const executorObj =
    details.executor && typeof details.executor === 'object'
      ? (details.executor as Record<string, unknown>)
      : undefined;
  return {
    sourceBotId:
      typeof details.botId === 'string'
        ? details.botId
        : executorObj?.kind === 'bot' && typeof executorObj.id === 'string'
          ? executorObj.id
          : undefined,
    sourceFlowId:
      typeof details.flowId === 'string'
        ? details.flowId
        : executorObj?.kind === 'flow' && typeof executorObj.id === 'string'
          ? executorObj.id
          : undefined,
    sourceSessionId: typeof details.sessionId === 'string' ? details.sessionId : undefined,
  };
}
