import { scanMarkdownFences } from './markdown-fences';

/**
 * Shared zero-dependency streaming text reveal engine for TideHand Desktop & Mobile:
 * - Adaptive EMA arrival-gap + backlog pacing buffer (`StreamingRevealBuffer`)
 * - CJK, surrogate-pair, table-row, and structured `@[Label](kind:id)` boundary alignment
 * - Rolling reveal trail helpers for tail-only opacity animations
 * - Deterministic unclosed Markdown repair (`repairStreamingMarkdown`) for flicker-free streaming
 */

export const STREAM_REVEAL_DEFAULTS = {
  minLagMs: 60,
  maxLagMs: 420,
  lagPerArrivalGap: 1.2,
  comfortCharsPerSecond: 520,
  arrivalRateHeadroom: 1.25,
  arrivalGapSmoothing: 0.3,
  rateSmoothingMs: 70,
  minCharsPerSecond: 48,
  maxStepMs: 100,
  boundaryLookahead: 20,
  endDrainMs: 120,
  maxActiveTrailSpans: 32,
  wordFadeDisableLength: 12_000,
} as const;

export interface StreamingRevealChunk {
  id: number;
  length: number;
  revealedAt: number;
}

const WIDE_CHAR_RE = /[\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]/;
const BREAK_AFTER_RE = /[\s.,;:!?)\]}>，。；：！？、）】」』》…—-]/;
const TABLE_LINE_RE = /^ {0,3}\|/;
const MENTION_COMPLETE_RE = /^@\[[^\]\n]{1,120}\]\([a-z]+:[^)\n]{1,240}\)/;
const MENTION_INCOMPLETE_RE = /^@\[[^\]\n]{0,120}(?:\]\([a-z]*:?[^)\n]{0,240})?$/;

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function snapPastSurrogate(text: string, index: number): number {
  if (index > 0 && index < text.length && isHighSurrogate(text.charCodeAt(index - 1))) {
    return index + 1;
  }
  return index;
}

function isCutPoint(text: string, index: number): boolean {
  if (index <= 0 || index >= text.length) return true;
  const before = text[index - 1]!;
  const after = text[index]!;
  return /\s/.test(after) || BREAK_AFTER_RE.test(before) || WIDE_CHAR_RE.test(before) || WIDE_CHAR_RE.test(after);
}

/**
 * Aligns a candidate character offset to a natural reading and Markdown boundary:
 * - Never splits UTF-16 surrogate pairs
 * - Aligns GFM table lines (`| ...`) to complete `\n` rows
 * - Keeps structured `@[Label](kind:id)` mention tokens atomic
 * - Splits naturally on CJK characters, punctuation, and Latin word boundaries
 */
export function alignRevealBoundary(text: string, index: number, floorIndex = 0): number {
  if (index >= text.length) return text.length;
  if (index <= 0) return 0;

  // Keep GFM table lines whole so tables stream cleanly row by row without leaking partial `| cell` syntax.
  const lineStart = text.lastIndexOf('\n', Math.max(0, index - 1)) + 1;
  if (TABLE_LINE_RE.test(text.slice(lineStart, lineStart + 5))) {
    const lineEnd = text.indexOf('\n', index);
    if (lineEnd === -1) {
      const trailingRow = text.slice(lineStart).trimEnd();
      const isCompleteTableRow = trailingRow.length > 1 && trailingRow.endsWith('|');
      if (isCompleteTableRow) return text.length;
      return lineStart >= floorIndex ? lineStart : text.length;
    }
    return lineEnd + 1;
  }

  // Keep structured `@[Label](kind:id)` mention tokens atomic (labels <=120 + paths <=240 + syntax).
  const lookbackStart = Math.max(lineStart, index - 384);
  const mentionIdx = text.lastIndexOf('@[', index - 1);
  if (mentionIdx >= lookbackStart) {
    const sliceFromMention = text.slice(mentionIdx);
    const completeMatch = MENTION_COMPLETE_RE.exec(sliceFromMention);
    if (completeMatch) {
      const mentionEnd = mentionIdx + completeMatch[0].length;
      if (index < mentionEnd) {
        return mentionEnd;
      }
    } else if (MENTION_INCOMPLETE_RE.test(sliceFromMention) && mentionIdx >= floorIndex) {
      // Wait before revealing an unclosed structured mention token at the stream frontier.
      return mentionIdx;
    }
  }

  const limit = Math.min(text.length, index + STREAM_REVEAL_DEFAULTS.boundaryLookahead);
  for (let cursor = index; cursor <= limit; cursor += 1) {
    if (isCutPoint(text, cursor)) {
      return snapPastSurrogate(text, cursor);
    }
  }
  return snapPastSurrogate(text, index);
}

/**
 * Adaptive smooth catch-up reveal buffer that converts bursty network/IPC chunks
 * into steady frame-paced text without inflating total perceived response time.
 */
export class StreamingRevealBuffer {
  private source = '';
  private shown = 0;
  private rate = 0;
  private carry = 0;
  private lastTickAt: number | null = null;
  private lastArrivalAt: number | null = null;
  private arrivalGapMs: number = STREAM_REVEAL_DEFAULTS.minLagMs / STREAM_REVEAL_DEFAULTS.lagPerArrivalGap;
  private arrivalCharsPerSecond = 0;

  constructor(initial = '') {
    this.source = initial;
    this.shown = initial.length;
  }

  get text(): string {
    return this.shown >= this.source.length ? this.source : this.source.slice(0, this.shown);
  }

  get shownLength(): number {
    return this.shown;
  }

  get sourceLength(): number {
    return this.source.length;
  }

  get pending(): boolean {
    return this.shown < this.source.length;
  }

  get backlog(): number {
    return Math.max(0, this.source.length - this.shown);
  }

  get targetLagMs(): number {
    const byArrival = this.arrivalGapMs * STREAM_REVEAL_DEFAULTS.lagPerArrivalGap;
    const spreadRate = Math.max(
      STREAM_REVEAL_DEFAULTS.comfortCharsPerSecond,
      this.arrivalCharsPerSecond * STREAM_REVEAL_DEFAULTS.arrivalRateHeadroom,
    );
    const byBacklog = (this.backlog * 1000) / spreadRate;
    return Math.min(STREAM_REVEAL_DEFAULTS.maxLagMs, Math.max(STREAM_REVEAL_DEFAULTS.minLagMs, byArrival, byBacklog));
  }

  update(source: string, nowMs: number): void {
    if (source === this.source) return;
    const appended = source.length > this.source.length && source.startsWith(this.source);
    if (!appended) {
      this.source = source;
      this.flush();
      return;
    }
    if (this.lastArrivalAt !== null) {
      const gap = Math.max(0, nowMs - this.lastArrivalAt);
      this.arrivalGapMs += (gap - this.arrivalGapMs) * STREAM_REVEAL_DEFAULTS.arrivalGapSmoothing;
      const instant = ((source.length - this.source.length) * 1000) / Math.max(gap, 16);
      this.arrivalCharsPerSecond =
        this.arrivalCharsPerSecond === 0
          ? instant
          : this.arrivalCharsPerSecond +
            (instant - this.arrivalCharsPerSecond) * STREAM_REVEAL_DEFAULTS.arrivalGapSmoothing;
    }
    this.lastArrivalAt = nowMs;
    if (!this.pending) {
      this.lastTickAt = nowMs;
    }
    this.source = source;
  }

  flush(): void {
    this.shown = this.source.length;
    this.rate = 0;
    this.carry = 0;
    this.lastTickAt = null;
  }

  reset(initial = ''): void {
    this.source = initial;
    this.shown = initial.length;
    this.rate = 0;
    this.carry = 0;
    this.lastTickAt = null;
    this.lastArrivalAt = null;
    this.arrivalGapMs = STREAM_REVEAL_DEFAULTS.minLagMs / STREAM_REVEAL_DEFAULTS.lagPerArrivalGap;
    this.arrivalCharsPerSecond = 0;
  }

  restartClock(nowMs: number): void {
    if (this.pending) {
      this.lastTickAt = nowMs;
    }
  }

  /**
   * Advances an immediate leading-edge beat on arrival while stamping `lastTickAt = nowMs`
   * (never a future timestamp) so high-refresh displays (120Hz) do not drop the next frame.
   */
  advanceLeadingBeat(nowMs: number, stepMs = 16): boolean {
    if (!this.pending) {
      this.lastTickAt = nowMs;
      return false;
    }
    this.lastTickAt = nowMs - Math.max(1, stepMs);
    return this.tick(nowMs);
  }

  tick(nowMs: number, maxLagMs?: number): boolean {
    if (!this.pending) {
      this.lastTickAt = nowMs;
      return false;
    }
    const previousTick = this.lastTickAt ?? nowMs - 16;
    const dt = Math.min(STREAM_REVEAL_DEFAULTS.maxStepMs, Math.max(0, nowMs - previousTick));
    this.lastTickAt = nowMs;
    if (dt === 0) return false;

    const backlog = this.backlog;
    const effectiveLag = maxLagMs === undefined ? this.targetLagMs : Math.max(16, Math.min(maxLagMs, this.targetLagMs));
    const targetRate = Math.max(STREAM_REVEAL_DEFAULTS.minCharsPerSecond, (backlog * 1000) / effectiveLag);
    this.rate =
      this.rate === 0
        ? targetRate
        : this.rate + (targetRate - this.rate) * Math.min(1, dt / STREAM_REVEAL_DEFAULTS.rateSmoothingMs);

    const advance = (this.rate * dt) / 1000 + this.carry;
    const whole = Math.floor(advance);
    if (whole < 1) {
      this.carry = advance;
      return false;
    }

    const candidate = Math.min(this.source.length, this.shown + whole);
    const aligned = alignRevealBoundary(this.source, candidate, this.shown);
    if (aligned <= this.shown) {
      this.carry = advance - whole;
      return false;
    }
    this.carry = aligned > candidate ? 0 : advance - whole;
    this.shown = aligned;
    if (!this.pending) {
      this.rate = 0;
      this.carry = 0;
    }
    return true;
  }
}

export function streamingTrailReach(trail: readonly StreamingRevealChunk[]): number {
  let reach = 0;
  for (let i = 0; i < trail.length; i += 1) {
    reach += trail[i]!.length;
  }
  return reach;
}

export function pruneStreamingTrail(
  trail: readonly StreamingRevealChunk[],
  nowMs: number,
  fadeMs: number,
  maxSpans: number = STREAM_REVEAL_DEFAULTS.maxActiveTrailSpans,
): StreamingRevealChunk[] {
  const active: StreamingRevealChunk[] = [];
  for (let i = 0; i < trail.length; i += 1) {
    const chunk = trail[i]!;
    if (nowMs - chunk.revealedAt < fadeMs) {
      active.push(chunk);
    }
  }
  if (active.length <= maxSpans) return active;
  return active.slice(active.length - maxSpans);
}

/**
 * Splits a text run into an immutable already-settled `prefix` and a bounded list of
 * recently revealed tail slices so only the live reading frontier animates.
 */
export function splitStreamingTrail(
  text: string,
  trail: readonly StreamingRevealChunk[],
  after = 0,
): { prefix: string; chunks: Array<{ id: number; text: string; revealedAt: number }> } {
  if (!text || trail.length === 0) {
    return { prefix: text, chunks: [] };
  }
  const chunks: Array<{ id: number; text: string; revealedAt: number }> = [];
  let end = text.length;
  let skip = Math.max(0, after);
  for (let i = trail.length - 1; i >= 0 && end > 0; i -= 1) {
    const step = trail[i]!;
    if (step.length <= 0) continue;
    if (skip >= step.length) {
      skip -= step.length;
      continue;
    }
    const take = step.length - skip;
    skip = 0;
    let start = Math.max(0, end - take);
    // Avoid splitting inside a UTF-16 surrogate pair.
    if (start > 0 && start < end && isHighSurrogate(text.charCodeAt(start - 1))) {
      start += 1;
    }
    if (start >= end) continue;
    chunks.unshift({
      id: step.id,
      text: text.slice(start, end),
      revealedAt: step.revealedAt,
    });
    end = start;
  }
  return { prefix: text.slice(0, end), chunks };
}

/**
 * Computes per-sibling `after` offsets (characters remaining after each sibling)
 * so only siblings intersecting the active reveal trail run tail animations.
 */
export function streamingTailOffsets(
  lengths: readonly number[],
  after: number | undefined,
  reach: number,
): Array<number | undefined> {
  const offsets: Array<number | undefined> = new Array(lengths.length).fill(undefined);
  if (after === undefined || reach <= 0) return offsets;
  let rest = after;
  for (let i = lengths.length - 1; i >= 0 && rest < reach; i -= 1) {
    offsets[i] = rest;
    rest += lengths[i] ?? Number.POSITIVE_INFINITY;
  }
  return offsets;
}

const wordSegmenter =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'word' })
    : null;

/**
 * Segments a newly revealed text slice into readable word/CJK chunks while
 * preserving exact original string concatenation (`segments.join('') === text`).
 */
export function segmentRevealText(text: string): string[] {
  if (!text) return [];
  if (!wordSegmenter) {
    return Array.from(text.matchAll(/\s*\S+\s*|\s+/gu), (match) => match[0]);
  }
  const rawSegments: string[] = [];
  for (const part of wordSegmenter.segment(text)) {
    const seg = part.segment;
    if (!seg) continue;
    // Attach trailing whitespace to the preceding segment to avoid standalone invisible spans.
    if (/^\s+$/u.test(seg) && rawSegments.length > 0) {
      rawSegments[rawSegments.length - 1] += seg;
    } else {
      rawSegments.push(seg);
    }
  }
  return rawSegments;
}

function scanInlineCodeSpans(line: string): { masked: string; unclosedBackticks: number } {
  let i = 0;
  let openLen = 0;
  let openStart = -1;
  let lastCopied = 0;
  let masked = '';
  while (i < line.length) {
    if (openLen === 0 && line[i] === '\\' && i + 1 < line.length) {
      i += 2;
      continue;
    }
    if (line[i] === '`') {
      let runEnd = i;
      while (runEnd < line.length && line[runEnd] === '`') runEnd += 1;
      const runLen = runEnd - i;
      if (openLen === 0) {
        openLen = runLen;
        openStart = i;
      } else if (runLen === openLen) {
        masked += line.slice(lastCopied, openStart);
        masked += ' '.repeat(runEnd - openStart);
        lastCopied = runEnd;
        openLen = 0;
        openStart = -1;
      }
      i = runEnd;
      continue;
    }
    i += 1;
  }
  if (openLen > 0) {
    return { masked: line, unclosedBackticks: openLen };
  }
  if (lastCopied === 0) return { masked: line, unclosedBackticks: 0 };
  masked += line.slice(lastCopied);
  return { masked, unclosedBackticks: 0 };
}

const ITALIC_OPENER_PREV_RE = /[\s([{（【「『"']/;

function hasUnclosedSingleStarItalic(maskedOutsideBold: string): boolean {
  // Mask optional leading blockquote markers (`> `) and bullet list markers (`* `).
  const withoutListPrefix = maskedOutsideBold.replace(/^((?:[ \t]*>[ \t]?)*[ \t]*)\*([ \t]+)/, (m) =>
    ' '.repeat(m.length),
  );
  let open = false;
  for (let i = 0; i < withoutListPrefix.length; i += 1) {
    const ch = withoutListPrefix[i]!;
    if (ch === '\\' && i + 1 < withoutListPrefix.length) {
      i += 1;
      continue;
    }
    if (ch !== '*') continue;
    const prev = i > 0 ? withoutListPrefix[i - 1]! : '';
    const next = i + 1 < withoutListPrefix.length ? withoutListPrefix[i + 1]! : '';
    const leftFlanking = next.length > 0 && !/\s/.test(next);
    const rightFlanking = prev.length > 0 && !/\s/.test(prev);
    if (!open) {
      if (leftFlanking && (prev === '' || ITALIC_OPENER_PREV_RE.test(prev))) {
        open = true;
      }
    } else if (rightFlanking) {
      open = false;
    }
  }
  return open;
}

function repairTrailingInlineMarkdown(line: string): string {
  // 1. Scan CommonMark inline code spans of arbitrary backtick length first.
  //    If currently inside an unclosed code span, close with matching backticks and return immediately
  //    so code contents are never rewritten by link/emphasis heuristics.
  const codeScan = scanInlineCodeSpans(line);
  if (codeScan.unclosedBackticks > 0) {
    return `${line}${'`'.repeat(codeScan.unclosedBackticks)}`;
  }

  let out = line;
  let masked = codeScan.masked;

  // 2. Strip incomplete trailing markdown link/image syntax outside completed code spans
  //    (`[label](https://...` -> `label`), leaving structured `@[Label](kind:id)` mentions untouched.
  const incompleteLink = /(^|[^@!])\[([^\]\n]+)\]\([^)\n]*$/.exec(masked);
  if (incompleteLink) {
    const startIdx = incompleteLink.index + incompleteLink[1]!.length;
    const labelStart = startIdx + 1;
    const labelEnd = labelStart + incompleteLink[2]!.length;
    const originalLabel = out.slice(labelStart, labelEnd);
    out = `${out.slice(0, startIdx)}${originalLabel}`;
    masked = `${masked.slice(0, startIdx)}${incompleteLink[2]!}`;
  } else {
    const incompleteImg = /!\[([^\]\n]*)\]\([^)\n]*$/.exec(masked);
    if (incompleteImg) {
      out = out.slice(0, incompleteImg.index);
      masked = masked.slice(0, incompleteImg.index);
    }
  }

  // 3. Balance dangling `**` bold delimiters (ignoring pure horizontal rules).
  if (!/^\s*\*{3,}\s*$/.test(masked)) {
    const boldMatches = masked.match(/\*\*/g);
    if (boldMatches && boldMatches.length % 2 === 1) {
      const stripped = out.replace(/\*\*$/, '');
      if (stripped !== out) {
        out = stripped;
        masked = masked.slice(0, -2);
      } else {
        out = `${out}**`;
        masked = `${masked}**`;
      }
    }
  }

  // 4. Balance dangling `~~` strikethrough delimiters.
  const strikeMatches = masked.match(/~~/g);
  if (strikeMatches && strikeMatches.length % 2 === 1) {
    const stripped = out.replace(/~~$/, '');
    if (stripped !== out) {
      out = stripped;
      masked = masked.slice(0, -2);
    } else {
      out = `${out}~~`;
      masked = `${masked}~~`;
    }
  }

  // 5. Balance dangling single `*` italic delimiters using CommonMark flanking rules
  //    so multiplication (`2 * 3 = 6`) and blockquote lists (`> * item`) are never altered.
  const withoutBold = masked.replace(/\*\*/g, '  ');
  if (hasUnclosedSingleStarItalic(withoutBold)) {
    out = `${out}*`;
  }

  return out;
}

function repairTrailingProseChunk(prose: string): string {
  if (!prose) return prose;
  const lines = prose.split('\n');

  // If an unclosed `$$` or `\[` display math block is open at the end, close it gently.
  let openDollarMath = false;
  let openBracketMath = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!openBracketMath && /^\s*\$\$\s*$/.test(line)) {
      openDollarMath = !openDollarMath;
    } else if (!openDollarMath && /^\s*\\\[\s*$/.test(line)) {
      openBracketMath = true;
    } else if (openBracketMath && /^\s*\\\]\s*$/.test(line)) {
      openBracketMath = false;
    }
  }
  if (openDollarMath) {
    return `${prose}\n$$`;
  }
  if (openBracketMath) {
    return `${prose}\n\\]`;
  }

  // Only repair the last non-empty line so settled paragraphs stay byte-identical.
  const lastIdx = lines.length - 1;
  const lastLine = lines[lastIdx]!;
  if (!lastLine.trim() || TABLE_LINE_RE.test(lastLine)) {
    return prose;
  }
  const repaired = repairTrailingInlineMarkdown(lastLine);
  if (repaired === lastLine) return prose;
  lines[lastIdx] = repaired;
  return lines.join('\n');
}

/**
 * Deterministically closes dangling inline/block Markdown syntax at the streaming frontier
 * without modifying fenced code blocks or settled preceding paragraphs.
 */
export function repairStreamingMarkdown(raw: string): string {
  if (!raw) return raw;
  const chunks = scanMarkdownFences(raw);
  if (chunks.length === 0) return raw;
  const last = chunks[chunks.length - 1]!;
  if (last.kind !== 'prose') {
    // Inside a fenced code block (open or closed): leave code completely untouched.
    return raw;
  }
  const repairedLast = repairTrailingProseChunk(last.text);
  if (repairedLast === last.text) return raw;
  const prefixLength = raw.length - last.text.length;
  return `${raw.slice(0, prefixLength)}${repairedLast}`;
}
