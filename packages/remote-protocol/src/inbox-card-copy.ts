/**
 * Shared full-copy and diagnostic presentation helpers for Unified Inbox cards.
 * Keeps Mobile and Desktop aligned on unclipped payload fields (deferred briefings,
 * proactive notes, memory candidates, follow-ups, and run failure diagnostics).
 */

import type { UnifiedInboxItem } from './inbox';

export interface InboxItemFullCopy {
  /** Full unclipped primary title (preserving localized intent/error copy when supplied). */
  title: string;
  /** Full unclipped body text preserving line breaks; empty when redundant with `title`. */
  summary: string;
  /** Optional prior memory content for `memory_candidate` updates. */
  previousText?: string;
  /** True when the item is an undelivered `pending_briefings` entry not yet posted in chat. */
  isDeferredBriefing: boolean;
  /** Source navigation target type for explicit header links. */
  sourceLinkKind: 'chat' | 'run' | 'none';
}

export interface ResolveInboxFullCopyOptions {
  /** Pre-localized title override (e.g., from `formatLocalizedInboxTitle` or `formatInboxRunFailureMessage`). */
  localizedTitle?: string;
  /** Pre-localized summary override (e.g., `switch_offer` error summary). */
  localizedSummary?: string;
}

function cleanMultiline(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.replace(/\r\n?/g, '\n').trim();
}

function normalizeForCompare(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function resolveSourceLinkKind(item: Pick<UnifiedInboxItem, 'entity'>): 'chat' | 'run' | 'none' {
  if (item.entity.kind === 'bot' || item.entity.kind === 'group') return 'chat';
  if (item.entity.kind === 'flow') return 'run';
  return 'none';
}

function combineDistinctCopy(primary: string, secondary: string): string {
  if (!primary) return secondary;
  if (!secondary) return primary;
  const normA = normalizeForCompare(primary);
  const normB = normalizeForCompare(secondary);
  if (!normA) return secondary;
  if (!normB || normA === normB || normA.includes(normB)) return primary;
  if (normB.includes(normA)) return secondary;
  return `${primary}\n\n${secondary}`;
}

/**
 * Resolves full unclipped title, body, and auxiliary metadata for any Unified Inbox item,
 * reading full domain fields from `item.payload` before falling back to clipped `item.title`/`item.summary`.
 */
export function resolveInboxItemFullCopy(
  item: Pick<UnifiedInboxItem, 'kind' | 'title' | 'summary' | 'entity' | 'payload'>,
  options?: ResolveInboxFullCopyOptions,
): InboxItemFullCopy {
  const payload = asRecord(item.payload) ?? {};
  const sourceLinkKind = resolveSourceLinkKind(item);
  const fallbackTitle = cleanMultiline(options?.localizedTitle) || cleanMultiline(item.title);
  const fallbackSummary = cleanMultiline(options?.localizedSummary) || cleanMultiline(item.summary);

  if (item.kind === 'proactive_feedback') {
    const subkind = typeof payload.subkind === 'string' ? payload.subkind : '';
    if (subkind === 'briefing') {
      const briefing = asRecord(payload.briefing);
      const title = cleanMultiline(briefing?.title) || fallbackTitle;
      const rawSummary = cleanMultiline(briefing?.summary) || fallbackSummary;
      const summary = normalizeForCompare(rawSummary) === normalizeForCompare(title) ? '' : rawSummary;
      return {
        title,
        summary,
        isDeferredBriefing: true,
        sourceLinkKind,
      };
    }

    if (subkind === 'feedback_block') {
      const block = asRecord(payload.block);
      const title = cleanMultiline(block?.sourceLabel) || fallbackTitle;
      const reason = cleanMultiline(block?.reason);
      const messageText = cleanMultiline(payload.messageText);
      const combined = combineDistinctCopy(reason, messageText) || fallbackSummary;
      const summary = normalizeForCompare(combined) === normalizeForCompare(title) ? '' : combined;
      return {
        title,
        summary,
        isDeferredBriefing: false,
        sourceLinkKind,
      };
    }
  }

  if (item.kind === 'memory_candidate') {
    const fullText = cleanMultiline(payload.text) || fallbackTitle || fallbackSummary;
    const previousText = cleanMultiline(payload.previousText) || undefined;
    return {
      title: fullText,
      summary: '',
      ...(previousText ? { previousText } : {}),
      isDeferredBriefing: false,
      sourceLinkKind,
    };
  }

  if (item.kind === 'follow_up') {
    const followUp = asRecord(payload.followUp);
    const title = cleanMultiline(followUp?.title) || fallbackTitle;
    const rawSummary = cleanMultiline(followUp?.reason) || fallbackSummary;
    const summary = normalizeForCompare(rawSummary) === normalizeForCompare(title) ? '' : rawSummary;
    return {
      title,
      summary,
      isDeferredBriefing: false,
      sourceLinkKind,
    };
  }

  if (item.kind === 'failed_bot_turn' || item.kind === 'failed_flow_run') {
    const title = fallbackTitle;
    const rawSummary = cleanMultiline(options?.localizedSummary) || cleanMultiline(item.summary);
    const summary =
      options?.localizedTitle || normalizeForCompare(rawSummary) === normalizeForCompare(title) ? '' : rawSummary;
    return {
      title,
      summary,
      isDeferredBriefing: false,
      sourceLinkKind,
    };
  }

  if (item.kind === 'switch_offer') {
    const title = fallbackTitle;
    const rawSummary = fallbackSummary;
    const summary = normalizeForCompare(rawSummary) === normalizeForCompare(title) ? '' : rawSummary;
    return {
      title,
      summary,
      isDeferredBriefing: false,
      sourceLinkKind,
    };
  }

  const summary = normalizeForCompare(fallbackSummary) === normalizeForCompare(fallbackTitle) ? '' : fallbackSummary;
  return {
    title: fallbackTitle,
    summary,
    isDeferredBriefing: false,
    sourceLinkKind,
  };
}

/**
 * Deterministic overflow heuristic paired with native text-layout checks so expand toggles
 * stay reliable even when platform engines report clamped line counts.
 */
export function estimateInboxCopyOverflow(
  title: string,
  summary: string,
  options?: { maxTitleChars?: number; maxSummaryChars?: number; maxLines?: number },
): boolean {
  const maxTitleChars = options?.maxTitleChars ?? 68;
  const maxSummaryChars = options?.maxSummaryChars ?? 84;
  const maxLines = options?.maxLines ?? 3;
  const check = (text: string, maxChars: number): boolean => {
    const trimmed = text.trim();
    if (!trimmed) return false;
    const lines = trimmed.split('\n');
    if (lines.length > maxLines) return true;
    // Multi-paragraph content often overflows 3 visual lines once line breaks are respected.
    if (lines.length >= 3 && trimmed.length > Math.floor(maxChars * 0.55)) return true;
    return trimmed.length > maxChars;
  };
  return check(title, maxTitleChars) || check(summary, maxSummaryChars);
}

/**
 * Formats structured technical diagnostic details from a failed-run Inbox item payload.
 * Shared across Desktop and Mobile to keep failure inspection consistent.
 */
export function formatInboxDiagnosticDetails(
  payload: Record<string, unknown> | undefined,
  toolLoopSummary?: string,
): string {
  if (!payload) return '';
  const errorDetail = asRecord(payload.errorDetail);
  const rawError = typeof payload.error === 'string' ? payload.error.trim() : '';
  const reason = typeof errorDetail?.reason === 'string' ? errorDetail.reason.trim() : '';
  const protocolMessage = typeof errorDetail?.protocolMessage === 'string' ? errorDetail.protocolMessage.trim() : '';
  const errRef = typeof errorDetail?.errRef === 'string' ? errorDetail.errRef.trim() : '';
  const parts = [
    rawError,
    reason,
    toolLoopSummary?.trim() ?? '',
    protocolMessage,
    errRef ? `ref: ${errRef}` : '',
  ].filter(Boolean);
  return parts.join('\n');
}
