/**
 * Shared draft mention state, two-step atomic backspace, prefix/suffix edit reconciliation,
 * and wire serialization for Desktop (`<textarea>`) and Mobile (`<TextInput>`).
 */

import {
  collectUniqueContextRefs,
  formatMentionToken,
  parseMentionTokens,
  type MentionKind,
  type StructuredContextRef,
} from './wire';

export interface TrackedDraftMention {
  kind: MentionKind;
  id: string;
  label: string;
  /** Exact visible substring in the composer draft, e.g. `@Architect`. */
  displayText: string;
  /** UTF-16 start offset of `@` in the draft. */
  start: number;
  /** UTF-16 exclusive end offset of the mention chip in the draft. */
  end: number;
}

export interface TrayContextRef {
  kind: 'file' | 'dir' | 'skill';
  id: string;
  label: string;
  subtitle?: string;
  size?: number;
}

export type DraftDisplaySegment =
  | { kind: 'text'; text: string }
  | { kind: 'mention'; mention: TrackedDraftMention; text: string };

function isTrackedSpanIntact(text: string, mention: TrackedDraftMention): boolean {
  if (mention.start < 0 || mention.end > text.length || mention.end <= mention.start) return false;
  return text.slice(mention.start, mention.end) === mention.displayText;
}

/**
 * Inserts a picked mention replacing `[range.start, range.end)` with `@Label `
 * (or removing the trigger when `removeTriggerOnly` is used for tray-only items).
 */
export function insertTrackedMention(
  text: string,
  tracked: readonly TrackedDraftMention[],
  range: { start: number; end: number },
  mention: { kind: MentionKind; id: string; label: string },
  options?: { appendTrailingSpace?: boolean },
): { text: string; tracked: TrackedDraftMention[]; caret: number } {
  const safeStart = Math.max(0, Math.min(range.start, text.length));
  const safeEnd = Math.max(safeStart, Math.min(range.end, text.length));
  const displayText = mention.kind === 'all' ? '@all' : `@${mention.label.trim() || mention.id}`;
  const after = text.slice(safeEnd);
  const needSpace = options?.appendTrailingSpace !== false && !after.startsWith(' ');
  const inserted = needSpace ? `${displayText} ` : displayText;
  const nextText = `${text.slice(0, safeStart)}${inserted}${after}`;
  const delta = inserted.length - (safeEnd - safeStart);

  const nextTracked: TrackedDraftMention[] = [];
  for (const item of tracked) {
    if (item.end <= safeStart) {
      nextTracked.push(item);
    } else if (item.start >= safeEnd) {
      nextTracked.push({ ...item, start: item.start + delta, end: item.end + delta });
    }
  }
  nextTracked.push({
    kind: mention.kind,
    id: mention.id,
    label: mention.label.trim() || mention.id,
    displayText,
    start: safeStart,
    end: safeStart + displayText.length,
  });
  nextTracked.sort((a, b) => a.start - b.start);

  const caret = safeStart + displayText.length + (after.startsWith(' ') || needSpace ? 1 : 0);
  return { text: nextText, tracked: nextTracked, caret };
}

/**
 * Removes `[range.start, range.end)` (used when picking a file/dir directly into the top Context Tray)
 * while preserving all unrelated tracked inline mentions.
 */
export function removeTriggerRange(
  text: string,
  tracked: readonly TrackedDraftMention[],
  range: { start: number; end: number },
): { text: string; tracked: TrackedDraftMention[]; caret: number } {
  const safeStart = Math.max(0, Math.min(range.start, text.length));
  const safeEnd = Math.max(safeStart, Math.min(range.end, text.length));
  const nextText = `${text.slice(0, safeStart)}${text.slice(safeEnd)}`;
  const delta = -(safeEnd - safeStart);
  const nextTracked: TrackedDraftMention[] = [];
  for (const item of tracked) {
    if (item.end <= safeStart) nextTracked.push(item);
    else if (item.start >= safeEnd) nextTracked.push({ ...item, start: item.start + delta, end: item.end + delta });
  }
  return { text: nextText, tracked: nextTracked, caret: safeStart };
}

/**
 * Reconciles tracked mention offsets after any arbitrary text change (typing, paste,
 * dictation, IME commit, or native deletion). Intact mentions shift by `delta`;
 * mentions whose internal characters were modified are cleanly dropped.
 */
export function reconcileTrackedDraftEdit(
  previousText: string,
  nextText: string,
  previousTracked: readonly TrackedDraftMention[],
  previousSelection?: { start: number; end: number },
): TrackedDraftMention[] {
  if (previousTracked.length === 0) return [];
  if (previousText === nextText) {
    return previousTracked.filter((m) => isTrackedSpanIntact(nextText, m));
  }

  const prefixLimit = Math.min(
    previousText.length,
    nextText.length,
    Math.max(0, previousSelection?.start ?? previousText.length),
  );
  let prefix = 0;
  while (prefix < prefixLimit && previousText[prefix] === nextText[prefix]) {
    prefix++;
  }

  let prevEnd = previousText.length;
  let nextEnd = nextText.length;
  const suffixLimit = Math.max(prefix, previousSelection?.end ?? prefix);
  while (prevEnd > suffixLimit && nextEnd > prefix && previousText[prevEnd - 1] === nextText[nextEnd - 1]) {
    prevEnd--;
    nextEnd--;
  }

  const delta = nextText.length - previousText.length;
  const retained: TrackedDraftMention[] = [];
  for (const mention of previousTracked) {
    if (mention.end <= prefix) {
      if (isTrackedSpanIntact(nextText, mention)) retained.push(mention);
    } else if (mention.start >= prevEnd) {
      const shifted: TrackedDraftMention = {
        ...mention,
        start: mention.start + delta,
        end: mention.end + delta,
      };
      if (isTrackedSpanIntact(nextText, shifted)) retained.push(shifted);
    }
  }
  return retained;
}

/**
 * Two-step atomic Backspace handler shared by Desktop and Mobile:
 * 1. If caret sits immediately after the automatic space following a tracked chip,
 *    delete ONLY that space and park the caret right against the chip's end.
 * 2. If caret sits at the chip's end (or inside the chip), delete the entire chip atomically.
 */
export function handleAtomicMentionBackspace(
  text: string,
  caret: number,
  tracked: readonly TrackedDraftMention[],
):
  | { handled: false }
  | { handled: true; step: 'space' | 'chip'; text: string; tracked: TrackedDraftMention[]; caret: number } {
  if (caret <= 0 || tracked.length === 0) return { handled: false };

  // Step 1: Automatic trailing space right after a chip.
  for (const mention of tracked) {
    if (caret === mention.end + 1 && text[mention.end] === ' ') {
      const nextText = `${text.slice(0, mention.end)}${text.slice(mention.end + 1)}`;
      const nextTracked = tracked.map((item) =>
        item.start > mention.end ? { ...item, start: item.start - 1, end: item.end - 1 } : item,
      );
      return {
        handled: true,
        step: 'space',
        text: nextText,
        tracked: nextTracked,
        caret: mention.end,
      };
    }
  }

  // Step 2: Caret directly at or inside a tracked chip -> delete whole chip atomically.
  for (const mention of tracked) {
    if (caret > mention.start && caret <= mention.end) {
      const removedLen = mention.end - mention.start;
      const nextText = `${text.slice(0, mention.start)}${text.slice(mention.end)}`;
      const nextTracked: TrackedDraftMention[] = [];
      for (const item of tracked) {
        if (item.start === mention.start && item.end === mention.end) continue;
        if (item.start >= mention.end) {
          nextTracked.push({ ...item, start: item.start - removedLen, end: item.end - removedLen });
        } else {
          nextTracked.push(item);
        }
      }
      return {
        handled: true,
        step: 'chip',
        text: nextText,
        tracked: nextTracked,
        caret: mention.start,
      };
    }
  }

  return { handled: false };
}

/**
 * Mobile helper: React Native `<TextInput>` fires `onChangeText` AFTER a 1-char backspace
 * has already mutated the string. Detects whether a single-character deletion touched
 * the tail of a tracked chip and promotes it to atomic chip deletion (two-step safe:
 * deleting the trailing space leaves the chip intact; deleting the last char of the chip
 * removes the entire chip).
 */
export function applyMobileTextChangeWithAtomicMentions(
  previousText: string,
  nextText: string,
  previousTracked: readonly TrackedDraftMention[],
  previousSelection?: { start: number; end: number },
): { text: string; tracked: TrackedDraftMention[]; selection?: { start: number; end: number } } {
  // Single-character deletion detection (e.g., iOS/Android soft keyboard Backspace).
  if (nextText.length === previousText.length - 1 && previousTracked.length > 0) {
    let deleteIdx = 0;
    while (deleteIdx < nextText.length && previousText[deleteIdx] === nextText[deleteIdx]) {
      deleteIdx++;
    }
    if (previousText.slice(deleteIdx + 1) === nextText.slice(deleteIdx)) {
      const hitChip = previousTracked.find((m) => deleteIdx >= m.start && deleteIdx < m.end);
      if (hitChip) {
        const res = handleAtomicMentionBackspace(previousText, hitChip.end, previousTracked);
        if (res.handled) {
          return {
            text: res.text,
            tracked: res.tracked,
            selection: { start: res.caret, end: res.caret },
          };
        }
      }
    }
  }

  return {
    text: nextText,
    tracked: reconcileTrackedDraftEdit(previousText, nextText, previousTracked, previousSelection),
  };
}

/**
 * Serializes draft text + tracked inline mentions + top context tray refs
 * into canonical wire text and deduplicated `contextRefs`.
 */
export function serializeDraftToWire(
  rawText: string,
  tracked: readonly TrackedDraftMention[],
  trayRefs: readonly TrayContextRef[] = [],
): { wireText: string; contextRefs: StructuredContextRef[] } {
  const intact = tracked.filter((m) => isTrackedSpanIntact(rawText, m)).sort((a, b) => b.start - a.start);

  let out = rawText;
  for (const mention of intact) {
    const token = formatMentionToken(mention.kind, mention.id, mention.label);
    out = `${out.slice(0, mention.start)}${token}${out.slice(mention.end)}`;
  }

  const trimmedWire = out.trim();
  const extraRefs: StructuredContextRef[] = trayRefs.map((ref) => ({
    kind: ref.kind,
    id: ref.id,
    label: ref.label,
  }));
  const contextRefs = collectUniqueContextRefs(trimmedWire, extraRefs);
  return { wireText: trimmedWire, contextRefs };
}

/**
 * Splits live composer draft text into plain text and highlighted mention chips
 * for both Desktop highlight backdrop and Mobile `<TextInput>` children rendering.
 */
export function splitDraftDisplaySegments(
  text: string,
  tracked: readonly TrackedDraftMention[],
): DraftDisplaySegment[] {
  if (!text) return [];
  const intact = tracked.filter((m) => isTrackedSpanIntact(text, m)).sort((a, b) => a.start - b.start);
  if (intact.length === 0) return [{ kind: 'text', text }];

  const segments: DraftDisplaySegment[] = [];
  let cursor = 0;
  for (const mention of intact) {
    if (mention.start < cursor) continue;
    if (mention.start > cursor) {
      segments.push({ kind: 'text', text: text.slice(cursor, mention.start) });
    }
    segments.push({ kind: 'mention', mention, text: text.slice(mention.start, mention.end) });
    cursor = mention.end;
  }
  if (cursor < text.length) {
    segments.push({ kind: 'text', text: text.slice(cursor) });
  }
  return segments;
}

/**
 * Removes any tracked inline `attachment` mention spans whose IDs are no longer
 * present in `validAttachmentIds` (e.g. after deleting a staged attachment chip).
 */
export function pruneTrackedAttachmentMentions(
  text: string,
  tracked: readonly TrackedDraftMention[],
  validAttachmentIds: ReadonlySet<string>,
): { text: string; tracked: TrackedDraftMention[]; changed: boolean } {
  const orphans = tracked
    .filter((item) => item.kind === 'attachment' && !validAttachmentIds.has(item.id) && isTrackedSpanIntact(text, item))
    .sort((a, b) => b.start - a.start);
  if (orphans.length === 0) {
    return { text, tracked: [...tracked], changed: false };
  }
  let nextText = text;
  let nextTracked: TrackedDraftMention[] = [...tracked];
  for (const orphan of orphans) {
    const hasTrailingSpace = nextText[orphan.end] === ' ';
    const removeEnd = hasTrailingSpace ? orphan.end + 1 : orphan.end;
    const removedLen = removeEnd - orphan.start;
    nextText = `${nextText.slice(0, orphan.start)}${nextText.slice(removeEnd)}`;
    nextTracked = nextTracked
      .filter((item) => !(item.start === orphan.start && item.end === orphan.end))
      .map((item) =>
        item.start >= removeEnd ? { ...item, start: item.start - removedLen, end: item.end - removedLen } : item,
      );
  }
  return { text: nextText, tracked: nextTracked, changed: true };
}

/**
 * Hydrates canonical persisted wire text (containing `@[Label](kind:id)` tokens) back into
 * editable composer draft `{ text, tracked }` state (e.g. for history Up/Down recall).
 *
 * Historical `attachment` tokens whose IDs are not present in `validAttachmentIds` are
 * downgraded to plain `@Label` text so orphan-attachment pruning does not erase the prompt.
 */
export function hydrateWireToDraft(
  wireText: string,
  options?: { validAttachmentIds?: ReadonlySet<string> },
): { text: string; tracked: TrackedDraftMention[] } {
  if (!wireText) return { text: '', tracked: [] };
  const tokens = parseMentionTokens(wireText);
  if (tokens.length === 0) return { text: wireText, tracked: [] };

  let text = '';
  let cursor = 0;
  const tracked: TrackedDraftMention[] = [];

  for (const tok of tokens) {
    if (tok.start > cursor) {
      text += wireText.slice(cursor, tok.start);
    }
    const displayText = tok.kind === 'all' ? '@all' : `@${tok.label}`;
    const start = text.length;
    text += displayText;
    const keepTracked = tok.kind !== 'attachment' || Boolean(options?.validAttachmentIds?.has(tok.id));
    if (keepTracked) {
      tracked.push({
        kind: tok.kind,
        id: tok.id,
        label: tok.label,
        displayText,
        start,
        end: start + displayText.length,
      });
    }
    cursor = tok.end;
  }

  if (cursor < wireText.length) {
    text += wireText.slice(cursor);
  }
  return { text, tracked };
}
