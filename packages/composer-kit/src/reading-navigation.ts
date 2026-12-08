/**
 * Shared pure models for dual-layer conversation navigation across Desktop and Mobile:
 * 1. Intra-reply Markdown outline extraction, active-section binary search, and floating capsule placement.
 * 2. Cross-message conversation turn derivation, active/visible turn binary search, and sliding-window rail layout.
 *
 * Strictly platform-agnostic (zero DOM or React Native dependencies).
 */

import { renderMentionDisplayText } from './wire';

export const READING_PILL_HEIGHT_PX = 30;
export const READING_PILL_GAP_PX = 8;
export const READING_PILL_MAX_WIDTH_PX = 320;
export const READING_PILL_MIN_WIDTH_PX = 140;
export const READING_LINE_SLACK_PX = 24;
export const READING_TAIL_EXIT_PX = 96;
export const READING_LONG_BAND_RATIO = 0.75;
export const MIN_OUTLINE_HEADINGS = 2;

export const TURN_NAV_MIN_ENTRIES = 4;
export const TURN_NAV_MIN_GUTTER_PX = 44;
export const TURN_NAV_TICK_PITCH_PX = 9;
export const TURN_NAV_MAX_TICKS = 48;
export const TURN_NAV_MIN_AVAIL_HEIGHT_PX = TURN_NAV_MIN_ENTRIES * TURN_NAV_TICK_PITCH_PX;
export const TURN_NAV_ACTIVE_FUDGE_PX = 40;
export const TURN_NAV_JUMP_TOP_OFFSET_PX = 12;
export const TURN_NAV_RANGE_BOTTOM_EDGE_PX = 8;
export const TURN_NAV_EXCERPT_MAX_CHARS = 160;
export const TURN_NAV_PROMPT_MAX_CHARS = 140;
export const TURN_NAV_SCRUB_EDGE_PX = 12;
export const TURN_NAV_SCRUB_ESCAPE_PX = 24;

export type HeadingLevel = 1 | 2 | 3 | 4;
export type OutlineDepth = 0 | 1 | 2;

export interface RawHeadingInput {
  readonly level: number;
  readonly text: string;
  readonly blockIndex?: number;
}

export interface OutlineEntry {
  readonly index: number;
  readonly level: HeadingLevel;
  readonly depth: OutlineDepth;
  readonly text: string;
  readonly blockIndex?: number;
}

export interface ReadingBand {
  readonly top: number;
  readonly bottom: number;
  readonly left: number;
  readonly right: number;
}

export interface RectLike {
  readonly top: number;
  readonly bottom: number;
  readonly left: number;
  readonly right: number;
  readonly height: number;
}

export interface CapsulePlacement {
  readonly top: number;
  readonly left: number;
  readonly maxWidth: number;
}

const MAX_HTML_COMMENT_STRIP_PASSES = 8;

function stripHtmlCommentsFixedPoint(raw: string): string {
  let current = raw;
  for (let pass = 0; pass < MAX_HTML_COMMENT_STRIP_PASSES; pass += 1) {
    const next = current.replace(/<!--[\s\S]*?-->/g, '');
    if (next === current) break;
    current = next;
  }
  return current;
}

function collapseWhitespace(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

/**
 * Strips common inline Markdown & math delimiters into a clean single-line heading label
 * shared across Desktop and Mobile outline extractors.
 */
export function stripInlineMarkdownForOutline(raw: string): string {
  return collapseWhitespace(
    stripHtmlCommentsFixedPoint(raw)
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/__([^_]+)__/g, '$1')
      .replace(/(^|[\s(])\*([^*]+)\*(?=[\s).,!?:;]|$)/g, '$1$2')
      .replace(/~~([^~]+)~~/g, '$1')
      .replace(/\$([^$\n]+)\$/g, '$1')
      .replace(/\s+#+\s*$/, ''),
  );
}

/**
 * Normalizes a list of H1-H4 headings into a relative-indented outline (max 3 visual tiers: 0, 1, 2).
 * Returns an empty list when fewer than `MIN_OUTLINE_HEADINGS` valid headings exist.
 */
export function normalizeHeadingLevels(headings: readonly RawHeadingInput[]): OutlineEntry[] {
  const valid: Array<{ level: HeadingLevel; text: string; blockIndex?: number }> = [];
  for (const item of headings) {
    if (item.level < 1 || item.level > 4 || !Number.isInteger(item.level)) continue;
    const text = collapseWhitespace(item.text);
    if (!text) continue;
    valid.push({
      level: item.level as HeadingLevel,
      text,
      ...(item.blockIndex !== undefined ? { blockIndex: item.blockIndex } : {}),
    });
  }
  if (valid.length < MIN_OUTLINE_HEADINGS) return [];

  let minLevel = 4;
  for (const item of valid) {
    if (item.level < minLevel) minLevel = item.level;
  }

  return valid.map((item, index) => ({
    index,
    level: item.level,
    depth: Math.min(item.level - minLevel, 2) as OutlineDepth,
    text: item.text,
    ...(item.blockIndex !== undefined ? { blockIndex: item.blockIndex } : {}),
  }));
}

/**
 * Fence-aware pure Markdown outline extractor for H1-H4 headings.
 * Skips fenced code blocks, blockquotes, HTML comments, and empty headings.
 */
export function extractMarkdownOutline(markdown: string): OutlineEntry[] {
  if (!markdown) return [];
  const lines = markdown.split(/\r\n|\r|\n/);
  const rawHeadings: RawHeadingInput[] = [];
  let activeFenceChar: '`' | '~' | null = null;
  let activeFenceLen = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    const fenceMatch = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      const ch = marker[0] as '`' | '~';
      if (activeFenceChar === null) {
        activeFenceChar = ch;
        activeFenceLen = marker.length;
      } else if (
        activeFenceChar === ch &&
        marker.length >= activeFenceLen &&
        /^\s*$/.test(line.slice(fenceMatch[0].length))
      ) {
        activeFenceChar = null;
        activeFenceLen = 0;
      }
      continue;
    }
    if (activeFenceChar !== null) continue;
    if (/^\s{0,3}>/.test(line)) continue;

    const headingMatch = /^\s{0,3}(#{1,4})\s+(.+)$/.exec(line);
    if (!headingMatch) continue;
    const level = headingMatch[1]!.length;
    const text = stripInlineMarkdownForOutline(headingMatch[2]!);
    if (!text) continue;
    rawHeadings.push({ level, text, blockIndex: i });
  }

  return normalizeHeadingLevels(rawHeadings);
}

/**
 * Binary search for the last monotonically ordered anchor whose top coordinate
 * is at or above (or strictly above) `limit`. Missing (`null`) anchors are treated as `-Infinity`.
 */
function lastIndexAtOrBelow(
  count: number,
  limit: number,
  getTopAt: (index: number) => number | null,
  inclusive: boolean,
): number {
  let lo = 0;
  let hi = count - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const top = getTopAt(mid) ?? Number.NEGATIVE_INFINITY;
    if (inclusive ? top <= limit : top < limit) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found;
}

/**
 * Returns the index of the section currently being read (last heading at or above `readingLineY`),
 * or `-1` when the reader is still above the first heading.
 */
export function findActiveSectionIndex(
  count: number,
  readingLineY: number,
  getTopAt: (index: number) => number | null,
): number {
  if (count <= 0) return -1;
  return lastIndexAtOrBelow(count, readingLineY, getTopAt, true);
}

/**
 * Pre-screen threshold so short replies skip scroll tracking altogether.
 */
export function fillsReadingBand(height: number, band: ReadingBand): boolean {
  const bandHeight = band.bottom - band.top;
  return bandHeight > 0 && height > bandHeight * READING_LONG_BAND_RATIO;
}

/**
 * Computes floating capsule placement inside a scroll stage, or `null` when
 * the reply fits in the band, its top is visible, or too little tail remains below the pill.
 * Automatically shifts below `avoidRect` (e.g. an open find-in-chat bar) when they would overlap horizontally.
 */
export function computeCapsulePlacement(
  replyRect: RectLike,
  band: ReadingBand,
  avoidRect?: Pick<RectLike, 'top' | 'bottom' | 'left' | 'right'> | null,
): CapsulePlacement | null {
  const bandHeight = band.bottom - band.top;
  if (bandHeight <= 0 || replyRect.height <= bandHeight) return null;

  const left = Math.max(replyRect.left, band.left + READING_PILL_GAP_PX);
  const availableWidth = Math.round(band.right - left - READING_PILL_GAP_PX);
  const maxWidth = Math.max(READING_PILL_MIN_WIDTH_PX, Math.min(READING_PILL_MAX_WIDTH_PX, availableWidth));

  const baseTop = band.top + READING_PILL_GAP_PX;
  const collidesHorizontally =
    avoidRect != null &&
    avoidRect.bottom > baseTop &&
    avoidRect.left < left + maxWidth + READING_PILL_GAP_PX &&
    avoidRect.right > left - READING_PILL_GAP_PX;
  const top = collidesHorizontally ? avoidRect.bottom + READING_PILL_GAP_PX : baseTop;

  if (replyRect.top >= band.top - READING_PILL_GAP_PX) return null;
  if (replyRect.bottom < top + READING_PILL_HEIGHT_PX + READING_TAIL_EXIT_PX) return null;

  return {
    top: Math.round(top),
    left: Math.round(left),
    maxWidth,
  };
}

// ---------------------------------------------------------------------------
// Layer 2: Conversation Turn Navigator Model
// ---------------------------------------------------------------------------

export interface TurnSourceMessage {
  readonly id: string;
  readonly role: 'user' | 'assistant' | 'system';
  readonly text: string;
  readonly kind?: string;
  readonly createdAt?: number;
  readonly steered?: boolean;
  readonly senderLabel?: string;
  readonly attachmentNames?: readonly string[];
  readonly attachmentCount?: number;
}

export interface TurnNavEntry {
  readonly id: string;
  readonly messageIndex: number;
  readonly turnNumber: number;
  readonly promptPreview: string;
  readonly attachmentsOnly?: number;
  readonly answerExcerpt?: string;
  readonly createdAt?: number;
  readonly senderLabel?: string;
}

/**
 * Strips common Markdown syntax into a clean single-line summary for turn previews.
 */
export function normalizeTurnExcerpt(raw: string, maxChars = TURN_NAV_EXCERPT_MAX_CHARS): string {
  if (!raw) return '';
  const cleaned = stripHtmlCommentsFixedPoint(raw)
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/^\s*[-+*]\s+/gm, '')
    .replace(/[*`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars - 1).trimEnd()}…` : cleaned;
}

/**
 * Extracts a concise single-line user prompt preview, prioritizing the user's own text over quoted lines.
 */
export function extractPromptPreview(rawText: string, maxChars = TURN_NAV_PROMPT_MAX_CHARS): string {
  if (!rawText) return '';
  const display = renderMentionDisplayText(rawText);
  const lines = display.split(/\r\n|\r|\n/);
  const ownLine = lines.find((line) => {
    const trimmed = line.trim();
    return trimmed.length > 0 && !trimmed.startsWith('>');
  });
  const fallbackLine = lines.find((line) => line.trim().length > 0) ?? '';
  const candidate = collapseWhitespace((ownLine ?? fallbackLine).replace(/^\s*>\s?/, ''));
  if (!candidate) return '';
  return candidate.length > maxChars ? `${candidate.slice(0, maxChars - 1).trimEnd()}…` : candidate;
}

/**
 * Derives chronological conversation turn entries from loaded messages.
 * Skips system/compaction/delegation markers and mid-run steered follow-ups so each tick
 * represents a real user-initiated turn paired with its latest assistant answer summary.
 */
export function deriveTurnNavEntries(messages: readonly TurnSourceMessage[]): TurnNavEntry[] {
  const entries: Array<{
    id: string;
    messageIndex: number;
    turnNumber: number;
    promptPreview: string;
    attachmentsOnly?: number;
    answerExcerpt?: string;
    createdAt?: number;
    senderLabel?: string;
  }> = [];

  for (let index = 0; index < messages.length; index += 1) {
    const msg = messages[index]!;
    if (msg.kind === 'compaction' || msg.kind === 'delegation_result' || msg.role === 'system') {
      continue;
    }

    if (msg.role === 'user') {
      if (msg.steered) continue;
      let preview = extractPromptPreview(msg.text);
      const names = (msg.attachmentNames ?? []).filter((name) => name.trim().length > 0);
      if (!preview && names.length > 0) {
        preview = names.join(' · ').slice(0, TURN_NAV_PROMPT_MAX_CHARS);
      }
      const attachmentCount = msg.attachmentCount ?? names.length;
      if (!preview && attachmentCount <= 0) continue;

      entries.push({
        id: msg.id,
        messageIndex: index,
        turnNumber: entries.length + 1,
        promptPreview: preview,
        ...(!preview && attachmentCount > 0 ? { attachmentsOnly: attachmentCount } : {}),
        ...(msg.createdAt !== undefined ? { createdAt: msg.createdAt } : {}),
        ...(msg.senderLabel ? { senderLabel: msg.senderLabel } : {}),
      });
      continue;
    }

    if (msg.role === 'assistant' && entries.length > 0) {
      const excerpt = normalizeTurnExcerpt(msg.text);
      if (excerpt) {
        entries[entries.length - 1]!.answerExcerpt = excerpt;
      }
    }
  }

  return entries;
}

/**
 * Determines whether the scroll stage has enough outer margin for the side turn rail
 * without encroaching on the centered message column.
 */
export function hasTurnRailRoom(containerWidthPx: number, contentWidthPx: number): boolean {
  if (containerWidthPx <= 0 || contentWidthPx <= 0) return false;
  const effectiveContent = Math.min(containerWidthPx, contentWidthPx);
  return (containerWidthPx - effectiveContent) / 2 >= TURN_NAV_MIN_GUTTER_PX;
}

/**
 * Returns the index of the turn currently being read (last turn top at or above `thresholdTop`),
 * falling back to `0` when scrolled above the first turn, or `-1` when empty.
 */
export function pickActiveTurnIndex(
  count: number,
  thresholdTop: number,
  getTopAt: (index: number) => number | null,
): number {
  if (count <= 0) return -1;
  const idx = lastIndexAtOrBelow(count, thresholdTop, getTopAt, true);
  return Math.max(0, idx);
}

export interface TurnVisibleRange {
  readonly startIndex: number;
  readonly endIndex: number;
}

/**
 * Returns the inclusive index range of turns intersecting `[viewTop, viewBottom)`.
 */
export function pickVisibleTurnRange(
  count: number,
  viewTop: number,
  viewBottom: number,
  getTopAt: (index: number) => number | null,
): TurnVisibleRange | null {
  if (count <= 0) return null;
  const endIndex = lastIndexAtOrBelow(count, viewBottom, getTopAt, false);
  if (endIndex < 0) return null;
  const startIndex = Math.min(endIndex, Math.max(0, lastIndexAtOrBelow(count, viewTop, getTopAt, true)));
  return { startIndex, endIndex };
}

export interface TurnRailWindowPlan {
  readonly startIndex: number;
  readonly slotCount: number;
  readonly capacity: number;
  readonly pitchPx: number;
  readonly hiddenBefore: number;
}

/**
 * Plans a constant-pitch sliding window over turn ticks with hysteresis around `anchorStart`
 * so long sessions never compress ticks into unreadable slivers or jitter on small scrolls.
 */
export function planTurnRailWindow(input: {
  readonly entryCount: number;
  readonly availableHeightPx: number;
  readonly activeIndex: number | null;
  readonly anchorStart?: number | null;
  readonly frozenStart?: number | null;
}): TurnRailWindowPlan {
  const capacity = Math.min(
    TURN_NAV_MAX_TICKS,
    Math.max(TURN_NAV_MIN_ENTRIES, Math.floor(Math.max(0, input.availableHeightPx) / TURN_NAV_TICK_PITCH_PX)),
  );
  const pitchPx = TURN_NAV_TICK_PITCH_PX;
  const entryCount = Math.max(0, input.entryCount);
  if (entryCount <= capacity) {
    return { startIndex: 0, slotCount: entryCount, capacity, pitchPx, hiddenBefore: 0 };
  }

  const active =
    input.activeIndex === null ? null : Math.min(Math.max(0, Math.round(input.activeIndex)), entryCount - 1);

  const place = (guess: number): TurnRailWindowPlan => {
    let start = Math.max(0, Math.round(guess));
    for (let pass = 0; pass < 2; pass += 1) {
      const ticks = capacity - (start > 0 ? 1 : 0);
      const maxStart = Math.max(0, entryCount - ticks);
      if (input.frozenStart == null && active !== null && active > start + ticks - 1) {
        start = active - ticks + 1;
      }
      start = Math.min(Math.max(0, start), maxStart);
    }
    const slotCount = Math.max(1, capacity - (start > 0 ? 1 : 0));
    return { startIndex: start, slotCount, capacity, pitchPx, hiddenBefore: start };
  };

  if (input.frozenStart != null) return place(input.frozenStart);
  if (active === null) return place(entryCount);

  const margin = Math.max(1, Math.min(8, Math.floor(capacity / 8)));
  const half = Math.floor((capacity - 1) / 2);
  if (input.anchorStart != null) {
    const raw = Math.max(0, Math.round(input.anchorStart));
    const anchor = Math.min(raw, Math.max(0, entryCount - (capacity - (raw > 0 ? 1 : 0))));
    const ticks = capacity - (anchor > 0 ? 1 : 0);
    if (active >= anchor + margin && active <= anchor + ticks - 1 - margin) {
      return place(anchor);
    }
  }
  return place(active - half);
}

/**
 * Advances a frozen scrubbing window by one tick in `dir` (`-1` up, `+1` down).
 */
export function stepTurnRailWindow(input: {
  readonly start: number;
  readonly dir: number;
  readonly entryCount: number;
  readonly capacity: number;
}): { readonly start: number; readonly targetIndex: number } | null {
  const dir = input.dir < 0 ? -1 : 1;
  const ticksAt = (start: number) => Math.max(1, input.capacity - (start > 0 ? 1 : 0));
  const maxStart = Math.max(0, input.entryCount - (input.entryCount > input.capacity ? ticksAt(1) : ticksAt(0)));
  const next = Math.min(Math.max(0, input.start + dir), maxStart);
  if (next === input.start) return null;
  const targetIndex = Math.min(Math.max(0, input.entryCount - 1), dir > 0 ? next + ticksAt(next) - 1 : next);
  return { start: next, targetIndex };
}

/**
 * Determines auto-advance direction when dragging near the top or bottom edge of the rail.
 * Escapes immediately (`0`) if the pointer moves horizontally away from the rail.
 */
export function pickTurnScrubEdgeDirection(input: {
  readonly clientX: number;
  readonly clientY: number;
  readonly railLeft: number;
  readonly railRight: number;
  readonly bandTop: number;
  readonly bandBottom: number;
  readonly startIndex: number;
  readonly slotCount: number;
  readonly entryCount: number;
}): -1 | 0 | 1 {
  if (
    input.clientX < input.railLeft - TURN_NAV_SCRUB_ESCAPE_PX ||
    input.clientX > input.railRight + TURN_NAV_SCRUB_ESCAPE_PX
  ) {
    return 0;
  }
  if (input.clientY <= input.bandTop + TURN_NAV_SCRUB_EDGE_PX) {
    return input.startIndex > 0 ? -1 : 0;
  }
  if (input.clientY >= input.bandBottom - TURN_NAV_SCRUB_EDGE_PX) {
    return input.startIndex + input.slotCount < input.entryCount ? 1 : 0;
  }
  return 0;
}

/**
 * Progressive visual emphasis factor (`0..1`) around a hovered or scrubbed tick.
 */
export function planTurnTickEmphasis(distance: number | null): number {
  if (distance === null) return 0;
  if (distance === 0) return 1;
  if (distance === 1) return 0.65;
  if (distance === 2) return 0.35;
  return 0;
}
