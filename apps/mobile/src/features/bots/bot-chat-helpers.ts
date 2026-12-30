import { tMobile, type MobileLanguage } from '../../i18n';
import { formatCompactTokens } from './modelSelection';

export const MAX_DRAFT_ATTACHMENTS = 8;
export const ATTACHMENT_UPLOAD_CONCURRENCY = 2;

export interface MobileCompactionDividerDisplay {
  title: string;
  delta?: string;
  label: string;
}

/**
 * Formats the localized compaction divider title and compact `before → after`
 * token delta (matching Desktop `MessageItem.tsx` editorial grammar).
 */
export function formatMobileCompactionDivider(
  language: MobileLanguage,
  compaction?: { beforeTokens?: number; afterTokens?: number; auto?: boolean },
): MobileCompactionDividerDisplay {
  const title = compaction?.auto
    ? tMobile(language, 'mobile.bots.autoCompactedContext')
    : tMobile(language, 'mobile.bots.contextCompacted');
  const hasDelta =
    typeof compaction?.beforeTokens === 'number' &&
    Number.isFinite(compaction.beforeTokens) &&
    compaction.beforeTokens >= 0 &&
    typeof compaction?.afterTokens === 'number' &&
    Number.isFinite(compaction.afterTokens) &&
    compaction.afterTokens >= 0;
  const delta = hasDelta
    ? `${formatCompactTokens(compaction!.beforeTokens)} → ${formatCompactTokens(compaction!.afterTokens)}`
    : undefined;
  return {
    title,
    ...(delta ? { delta } : {}),
    label: delta ? `${title} · ${delta}` : title,
  };
}

export function computeRemainingAttachmentSlots(currentCount: number, max = MAX_DRAFT_ATTACHMENTS): number {
  const safeCount = Number.isFinite(currentCount) ? Math.max(0, Math.floor(currentCount)) : 0;
  return Math.max(0, max - safeCount);
}

export function appendDraftLine(prevDraft: string, nextLine: string): string {
  const trimmedNext = nextLine.trim();
  if (!trimmedNext) return prevDraft;
  const trimmedPrev = prevDraft.trim();
  return trimmedPrev ? `${trimmedPrev}\n${trimmedNext}` : trimmedNext;
}

export function isImageAttachmentDescriptor(input: { kind?: string; mimeType?: string }): boolean {
  if (input.kind === 'image') return true;
  return typeof input.mimeType === 'string' && input.mimeType.toLowerCase().startsWith('image/');
}

export function buildQuotedMessagePrefix(
  quote: { text: string; isExcerpt?: boolean; imageName?: string } | null,
  imageLabel: string,
  renderDisplayText: (text: string) => string,
): string {
  if (!quote) return '';
  if (quote.text.trim()) {
    const rendered = renderDisplayText(quote.text).trim();
    if (quote.isExcerpt) {
      return rendered.replace(/\s*\n+\s*/g, ' ').slice(0, 280);
    }
    return (rendered.split('\n')[0] ?? '').slice(0, 160);
  }
  if (quote.imageName) {
    return `[${imageLabel}: ${quote.imageName}]`;
  }
  return '';
}

export interface SessionContextSyncPlan {
  reset: boolean;
  fetch: boolean;
}

/**
 * Decides whether the active session context meter should reset, fetch fresh
 * usage from the host, or retain the last known snapshot across brief reconnects.
 */
export function resolveSessionContextSyncPlan(params: {
  scopeChanged: boolean;
  hasTarget: boolean;
  connectionKind: string;
}): SessionContextSyncPlan {
  if (params.connectionKind === 'revoked' || params.connectionKind === 'unpaired' || !params.hasTarget) {
    return { reset: true, fetch: false };
  }
  if (params.connectionKind !== 'online') {
    return { reset: params.scopeChanged, fetch: false };
  }
  return { reset: params.scopeChanged, fetch: true };
}

export interface BotHeaderRunSummary {
  runningCount: number;
  hasAwaiting: boolean;
  hasErr: boolean;
}

export function computeBotHeaderRunSummary(
  conversations: readonly { archived?: boolean; runtimeSummary?: { state?: string } }[],
  isStreaming: boolean,
): BotHeaderRunSummary {
  let runningCount = 0;
  let hasAwaiting = false;
  let hasErr = false;
  for (const conv of conversations) {
    if (conv.archived) continue;
    const st = conv.runtimeSummary?.state;
    if (st === 'awaiting') hasAwaiting = true;
    else if (st === 'error') hasErr = true;
    else if (st === 'running') runningCount += 1;
  }
  if (isStreaming && runningCount === 0) {
    runningCount = 1;
  }
  return { runningCount, hasAwaiting, hasErr };
}

export interface RawOpenBotPayload<TSession, TMessage> {
  sessions?: TSession[];
  activeSessionId?: string | null;
  activeRuns?: unknown;
  etag?: string;
  pageUnchanged?: boolean;
  latestFailedRun?: unknown;
  dismissedFailedRun?: unknown;
  page?: {
    items?: TMessage[];
    messages?: TMessage[];
    nextBeforeSeq?: number;
    hasMore?: boolean;
  } | null;
}

export function normalizeOpenBotResponse<TSession, TMessage, TRun, TFailed>(
  raw: RawOpenBotPayload<TSession, TMessage> | null | undefined,
  fallbackEtag: string | undefined,
  normalizeRuns: (rawRuns: unknown) => TRun[],
  normalizeFailed: (rawFailed: unknown) => TFailed | null,
): {
  sessions: TSession[];
  activeSessionId?: string;
  activeRuns?: TRun[];
  latestFailedRun?: TFailed | null;
  pageUnchanged?: boolean;
  etag?: string;
  page?: {
    messages: TMessage[];
    nextBeforeSeq?: number;
    hasMore: boolean;
    etag?: string;
  };
} {
  const sessions = Array.isArray(raw?.sessions) ? raw.sessions : [];
  const activeSessionId =
    typeof raw?.activeSessionId === 'string' && raw.activeSessionId ? raw.activeSessionId : undefined;
  const activeRuns = normalizeRuns(raw?.activeRuns);
  const hasLatestFailedField = Boolean(raw && typeof raw === 'object' && 'latestFailedRun' in raw);
  const latestFailedRun = hasLatestFailedField
    ? normalizeFailed(raw?.latestFailedRun ?? raw?.dismissedFailedRun)
    : undefined;
  const etag = typeof raw?.etag === 'string' ? raw.etag : raw?.pageUnchanged === true ? fallbackEtag : undefined;
  const common = {
    sessions,
    activeSessionId,
    ...(etag ? { etag } : {}),
    ...(activeRuns.length > 0 ? { activeRuns } : {}),
    ...(hasLatestFailedField ? { latestFailedRun } : {}),
  };
  if (raw?.pageUnchanged === true && activeSessionId) {
    return { ...common, pageUnchanged: true };
  }
  const rawPage = raw?.page;
  if (!activeSessionId || !rawPage) return common;
  const messages = Array.isArray(rawPage.items)
    ? rawPage.items
    : Array.isArray(rawPage.messages)
      ? rawPage.messages
      : [];
  const nextBeforeSeq = typeof rawPage.nextBeforeSeq === 'number' ? rawPage.nextBeforeSeq : undefined;
  return {
    ...common,
    page: {
      messages,
      nextBeforeSeq,
      hasMore: Boolean(rawPage.hasMore || nextBeforeSeq !== undefined),
      ...(typeof raw?.etag === 'string' ? { etag: raw.etag } : {}),
    },
  };
}
