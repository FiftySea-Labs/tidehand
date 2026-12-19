/**
 * Shared full-copy and diagnostic presentation helpers for Unified Inbox cards.
 * Keeps Mobile and Desktop aligned on unclipped payload fields (deferred briefings,
 * proactive notes, memory candidates, follow-ups, skill suggestions, and run failure diagnostics).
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

const WIDE_CHAR_RE =
  /[\u1100-\u115F\u2E80-\u303E\u3040-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE10-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6]/;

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
 * Computes approximate visual display width of a single line in half-width units:
 * full-width CJK / East Asian characters count as 2 units, narrow/ASCII characters count as 1.
 */
export function visualTextWidth(line: string): number {
  let width = 0;
  for (const ch of line) {
    const code = ch.codePointAt(0) ?? 0;
    if (code > 0xffff || WIDE_CHAR_RE.test(ch)) {
      width += 2;
    } else {
      width += 1;
    }
  }
  return width;
}

/**
 * Estimates whether a multiline string visually exceeds `maxLines` given a per-line
 * half-width character capacity (`weightedCharsPerLine`, e.g., 46 ≈ 23 CJK or 46 Latin chars).
 */
export function estimateTextLineOverflow(text: string, maxLines: number, weightedCharsPerLine: number): boolean {
  const trimmed = cleanMultiline(text);
  if (!trimmed || maxLines <= 0 || weightedCharsPerLine <= 0) return false;
  let totalLines = 0;
  for (const segment of trimmed.split('\n')) {
    const segWidth = visualTextWidth(segment);
    totalLines += Math.max(1, Math.ceil(segWidth / weightedCharsPerLine));
    if (totalLines > maxLines) return true;
  }
  return false;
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

  if (item.kind === 'project_memory_proposal') {
    const projectName = cleanMultiline(payload.projectName);
    const targetFileName = cleanMultiline(payload.targetFileName) || 'MEMORY.md';
    const heading =
      projectName && targetFileName ? `${projectName} · ${targetFileName}` : fallbackTitle || targetFileName;
    const proposed = cleanMultiline(payload.proposedContent) || fallbackSummary;
    const rationale = cleanMultiline(payload.rationale);
    return {
      title: heading,
      summary: rationale || proposed,
      ...(proposed && rationale ? { detailBody: proposed } : {}),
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

  if (item.kind === 'skill_learning_suggestion') {
    const targetSkillName = cleanMultiline(payload.targetSkillName);
    const rawTitle = cleanMultiline(payload.summary) || fallbackTitle;
    const prefixedTitle =
      targetSkillName && !rawTitle.startsWith(`${targetSkillName} ·`) ? `${targetSkillName} · ${rawTitle}` : rawTitle;
    const rawSummary = cleanMultiline(payload.rationale) || fallbackSummary;
    const summary = normalizeForCompare(rawSummary) === normalizeForCompare(prefixedTitle) ? '' : rawSummary;
    return {
      title: prefixedTitle,
      summary,
      isDeferredBriefing: false,
      sourceLinkKind,
    };
  }

  if (item.kind === 'schedule_or_watcher_paused') {
    const detailReason = cleanMultiline(payload.pausedReason) || cleanMultiline(payload.reason);
    const rawSummary = detailReason.length > fallbackSummary.length ? detailReason : fallbackSummary;
    const summary = normalizeForCompare(rawSummary) === normalizeForCompare(fallbackTitle) ? '' : rawSummary;
    return {
      title: fallbackTitle,
      summary,
      isDeferredBriefing: false,
      sourceLinkKind,
    };
  }

  if (item.kind === 'remote_privilege_elevated') {
    const fullDetail = cleanMultiline(payload.summary);
    const rawSummary = fullDetail.length > fallbackSummary.length ? fullDetail : fallbackSummary;
    const summary = normalizeForCompare(rawSummary) === normalizeForCompare(fallbackTitle) ? '' : rawSummary;
    return {
      title: fallbackTitle,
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
 * Deterministic CJK-aware visual overflow heuristic paired with native text-layout checks
 * so expand toggles remain reliable even when platform engines report clamped line counts.
 */
export function estimateInboxCopyOverflow(
  title: string,
  summary: string,
  options?: {
    maxLines?: number;
    maxTitleLines?: number;
    maxSummaryLines?: number;
    titleWeightedCharsPerLine?: number;
    summaryWeightedCharsPerLine?: number;
  },
): boolean {
  const maxTitleLines = options?.maxTitleLines ?? options?.maxLines ?? 3;
  const maxSummaryLines = options?.maxSummaryLines ?? options?.maxLines ?? 3;
  const titleWeightedCharsPerLine = options?.titleWeightedCharsPerLine ?? 42;
  const summaryWeightedCharsPerLine = options?.summaryWeightedCharsPerLine ?? 46;
  return (
    estimateTextLineOverflow(title, maxTitleLines, titleWeightedCharsPerLine) ||
    estimateTextLineOverflow(summary, maxSummaryLines, summaryWeightedCharsPerLine)
  );
}

/**
 * Formats structured technical diagnostic details from a failed-run Inbox item payload,
 * deduplicating repeated error lines across `error`, `errorDetail.reason`, and `protocolMessage`.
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
  const candidates = [rawError, reason, toolLoopSummary?.trim() ?? '', protocolMessage, errRef ? `ref: ${errRef}` : ''];
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const part of candidates) {
    if (!part) continue;
    const key = normalizeForCompare(part);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    unique.push(part);
  }
  return unique.join('\n');
}
