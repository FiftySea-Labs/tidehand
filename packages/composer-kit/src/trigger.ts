/**
 * Caret-aware trigger detection for `/` slash commands and `@` / `＠` mentions.
 *
 * Design rules:
 * - Collapsed caret only (`selectionStart === selectionEnd`).
 * - `/` triggers strictly at document start (index 0) with no whitespace to caret.
 *   Optional Chinese IME doc-start `、` (U+3001) alias maps cleanly to slash mode.
 * - `@` and full-width `＠` (U+FF20) trigger anywhere in the message when preceded
 *   by start-of-string or a non-email-word character (`[^A-Za-z0-9._%+-]`), so
 *   Chinese prose like `请@架构师` triggers immediately while `user@example.com`
 *   never false-triggers.
 * - Existing tracked mention spans are excluded so moving the caret inside or right
 *   at the end of an already-picked chip does not re-open the palette.
 */

import { reconcileTrackedDraftEdit, removeTriggerRange, type TrackedDraftMention } from './draft-state';

export type ComposerTrigger =
  | {
      mode: 'slash';
      query: string;
      start: number;
      end: number;
      alias?: 'dunhao';
    }
  | {
      mode: 'mention';
      query: string;
      start: number;
      end: number;
      fullWidth?: boolean;
    };

export interface TriggerDetectOptions {
  /** Allow `/` slash command triggering (default true). */
  allowSlash?: boolean;
  /** Allow doc-start Chinese `、` (U+3001) to trigger slash palette (default true). */
  allowDunhaoSlash?: boolean;
  /** Existing picked mention ranges that must not re-trigger the palette. */
  trackedSpans?: ReadonlyArray<{ start: number; end: number }>;
  /** Optional multi-word candidate names so spaces inside names keep the palette open. */
  candidateNames?: readonly string[];
  /** Maximum characters allowed after `@` before treating as plain prose (default 48). */
  maxMentionQueryChars?: number;
}

const EMAIL_WORD_BEFORE_AT_RE = /[A-Za-z0-9._%+-]/;
const DEFAULT_MAX_QUERY = 48;

export function isValidMentionBoundary(text: string, atIndex: number): boolean {
  if (atIndex <= 0) return true;
  const prev = text[atIndex - 1];
  if (!prev) return true;
  return !EMAIL_WORD_BEFORE_AT_RE.test(prev);
}

export function detectComposerTrigger(
  text: string,
  selectionStart: number,
  selectionEnd: number = selectionStart,
  options?: TriggerDetectOptions,
): ComposerTrigger | undefined {
  if (!text) return undefined;
  const caret = Math.max(0, Math.min(selectionStart, text.length));
  const selEnd = Math.max(0, Math.min(selectionEnd, text.length));
  if (caret !== selEnd) return undefined;

  const before = text.slice(0, caret);
  if (!before) return undefined;

  // 1. Slash command strictly at document start (index 0).
  if (options?.allowSlash !== false) {
    const firstChar = before[0];
    if (firstChar === '/' || (options?.allowDunhaoSlash !== false && firstChar === '、')) {
      const rest = before.slice(1);
      if (!/\s/.test(rest)) {
        return {
          mode: 'slash',
          query: rest,
          start: 0,
          end: caret,
          ...(firstChar === '、' ? { alias: 'dunhao' as const } : {}),
        };
      }
    }
  }

  // 2. `@` or full-width `＠` mention anywhere at caret.
  const atAscii = before.lastIndexOf('@');
  const atWide = before.lastIndexOf('＠');
  const atIdx = Math.max(atAscii, atWide);
  if (atIdx < 0) return undefined;
  if (!isValidMentionBoundary(before, atIdx)) return undefined;

  // Do not re-open when this `@` belongs to an already picked mention span.
  if (options?.trackedSpans?.some((span) => atIdx >= span.start && atIdx < span.end)) {
    return undefined;
  }

  const query = before.slice(atIdx + 1);
  const maxLen = options?.maxMentionQueryChars ?? DEFAULT_MAX_QUERY;
  if (query.length > maxLen) return undefined;
  if (/[\r\n@＠]/.test(query)) return undefined;

  if (/\s/.test(query)) {
    // Allow spaces inside query only if it does not end with whitespace and matches
    // a known multi-word candidate prefix (e.g. `@Code Reviewer`).
    if (/\s$/.test(query)) return undefined;
    const folded = query.normalize('NFKC').toLowerCase();
    const matchesMultiWord = options?.candidateNames?.some((name) =>
      name.normalize('NFKC').trim().toLowerCase().startsWith(folded),
    );
    if (!matchesMultiWord) return undefined;
  }

  return {
    mode: 'mention',
    query,
    start: atIdx,
    end: caret,
    ...(atIdx === atWide ? { fullWidth: true } : {}),
  };
}

const NO_LEAD_SPACE_BEFORE_AT_RE = /[\s\n([{"'（【「]$/;

export interface TriggerInsertResult {
  text: string;
  tracked: TrackedDraftMention[];
  caret: number;
  /** False when an identical bare trigger was already active at the caret (idempotent guard). */
  inserted: boolean;
  /** True when an automatic leading space was prepended before `@`. */
  addedLeadSpace: boolean;
}

/**
 * Idempotently inserts `@` (at caret with smart leading space) or `/` (at empty document start)
 * while keeping existing tracked inline mention offsets intact.
 *
 * Prevents duplicate `@ @` insertion when the user taps/clicks a trigger button while an empty
 * `@` trigger is already active at the caret.
 */
export function insertTriggerAtCaret(
  text: string,
  tracked: readonly TrackedDraftMention[],
  selection: { start: number; end: number },
  sigil: '@' | '/',
): TriggerInsertResult {
  const safeStart = Math.max(0, Math.min(selection.start, text.length));
  const safeEnd = Math.max(safeStart, Math.min(selection.end, text.length));

  if (sigil === '/') {
    if (text === '/') {
      return { text, tracked: [...tracked], caret: 1, inserted: false, addedLeadSpace: false };
    }
    if (text.trim().length > 0) {
      return { text, tracked: [...tracked], caret: safeEnd, inserted: false, addedLeadSpace: false };
    }
    return { text: '/', tracked: [], caret: 1, inserted: true, addedLeadSpace: false };
  }

  if (safeStart === safeEnd) {
    const existing = detectComposerTrigger(text, safeStart, safeEnd, {
      allowSlash: false,
      trackedSpans: tracked,
    });
    if (existing?.mode === 'mention' && existing.query === '' && existing.end === safeStart) {
      return { text, tracked: [...tracked], caret: safeStart, inserted: false, addedLeadSpace: false };
    }
  }

  const before = text.slice(0, safeStart);
  const after = text.slice(safeEnd);
  const needLeadSpace = before.length > 0 && !NO_LEAD_SPACE_BEFORE_AT_RE.test(before);
  const snippet = needLeadSpace ? ' @' : '@';
  const nextText = `${before}${snippet}${after}`;
  const nextTracked = reconcileTrackedDraftEdit(text, nextText, tracked, { start: safeStart, end: safeEnd });
  const caret = before.length + snippet.length;
  return {
    text: nextText,
    tracked: nextTracked,
    caret,
    inserted: true,
    addedLeadSpace: needLeadSpace,
  };
}

/**
 * Removes a bare (empty-query) `@` or `/` trigger when toggling the button off or switching
 * palette modes, optionally cleaning up the automatic leading space added by `insertTriggerAtCaret`.
 * Never deletes user-typed filter text (`trigger.query !== ''`).
 */
export function removeBareTriggerAtCaret(
  text: string,
  tracked: readonly TrackedDraftMention[],
  trigger: ComposerTrigger,
  options?: { hadLeadSpace?: boolean },
): { text: string; tracked: TrackedDraftMention[]; caret: number; removed: boolean } {
  if (trigger.query !== '') {
    return { text, tracked: [...tracked], caret: trigger.end, removed: false };
  }
  const removeStart =
    trigger.mode === 'mention' && options?.hadLeadSpace && trigger.start > 0 && text[trigger.start - 1] === ' '
      ? trigger.start - 1
      : trigger.start;
  const result = removeTriggerRange(text, tracked, { start: removeStart, end: trigger.end });
  return { ...result, removed: true };
}
