import { splitStreamingTrail, streamingTrailReach, type StreamingRevealChunk } from '@tidehand/composer-kit';
import { createMarkdownParser } from './markdown-parser';

export interface ProseBlock {
  key: string;
  text: string;
}

const blockLexer = createMarkdownParser(false);

/**
 * Splits a Markdown prose segment into stable top-level blocks (`paragraph`, `heading`,
 * `list`, `blockquote`, `blockMath`, `hr`, etc.) so streaming updates only re-render
 * the active tail block while keeping completed preceding blocks frozen in DOM.
 */
export function splitProseBlocks(prose: string, keyPrefix: string): ProseBlock[] {
  if (!prose.trim()) return [];
  const tokens = blockLexer.lexer(prose);
  const defBlocks = tokens
    .filter((tok) => tok.type === 'def')
    .map((tok) => tok.raw.trimEnd())
    .filter(Boolean);
  const defsSuffix = defBlocks.length > 0 ? `\n\n${defBlocks.join('\n')}` : '';

  const blocks: ProseBlock[] = [];
  let blockIndex = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok.type === 'space' || tok.type === 'def') continue;
    const rawTrimmed = tok.raw.trimEnd();
    if (!rawTrimmed) continue;
    const text = defsSuffix ? `${rawTrimmed}${defsSuffix}` : rawTrimmed;
    blocks.push({
      key: `${keyPrefix}:b${blockIndex++}`,
      text,
    });
  }
  if (blocks.length === 0 && prose.trim()) {
    blocks.push({ key: `${keyPrefix}:b0`, text: prose });
  }
  return blocks;
}

/**
 * Preserves exact object identity (`===`) for unchanged leading prose blocks across
 * streaming ticks so SolidJS `<For>` never touches DOM nodes of completed paragraphs.
 */
export function reconcileProseBlocks(prev: ProseBlock[] | undefined, next: ProseBlock[]): ProseBlock[] {
  if (!prev || prev.length === 0) return next;
  let allIdentical = prev.length === next.length;
  const merged = next.map((block, idx) => {
    const existing = prev[idx];
    if (existing && existing.key === block.key && existing.text === block.text) {
      return existing;
    }
    allIdentical = false;
    return block;
  });
  return allIdentical ? prev : merged;
}

const SKIP_SUBTREE_TAGS = new Set(['pre', 'svg', 'math', 'script', 'style', 'button']);
const SKIP_CLASS_RE = /\b(?:katex|mention-chip|md-link-chip|remote-img-inline-gate|local-img-slot)\b/;
const TAG_TOKEN_RE = /<\/?([a-zA-Z][a-zA-Z0-9-]*)([^>]*)>/g;
const VOID_HTML_TAGS = new Set(['br', 'hr', 'img', 'input', 'wbr', 'col', 'source', 'area', 'base', 'meta', 'link']);

interface HtmlTextRun {
  start: number;
  end: number;
  raw: string;
  /** Visible decoded length used to match character trail reach. */
  visibleLen: number;
}

function decodeHtmlEntityLength(raw: string): number {
  return raw.replace(/&(?:#\d+|#x[0-9a-fA-F]+|[a-zA-Z]+);/g, 'X').length;
}

/**
 * Maps a visible-character range `[visStart, visEnd)` inside an HTML text run
 * (which may contain `&amp;`, `&lt;`, etc.) back to exact raw string offsets
 * without ever splitting inside an HTML entity.
 */
function sliceRawHtmlText(raw: string, visStart: number, visEnd: number): string {
  if (visStart >= visEnd) return '';
  let vis = 0;
  let rawStart = -1;
  let rawEnd = raw.length;
  let i = 0;
  while (i < raw.length) {
    if (vis === visStart && rawStart === -1) rawStart = i;
    if (vis === visEnd) {
      rawEnd = i;
      break;
    }
    if (raw[i] === '&') {
      const semi = raw.indexOf(';', i + 1);
      if (semi > i && semi - i <= 10 && /^&(?:#\d+|#x[0-9a-fA-F]+|[a-zA-Z]+);$/.test(raw.slice(i, semi + 1))) {
        i = semi + 1;
        vis += 1;
        continue;
      }
    }
    i += 1;
    vis += 1;
  }
  if (rawStart === -1) return '';
  return raw.slice(rawStart, rawEnd);
}

/**
 * Injects tail-only `.th-stream-chunk` opacity-fade spans and/or the inline breathing
 * `.th-stream-tail-dot` into the active tail prose block's rendered HTML.
 *
 * Skips `<pre>`, `<svg>`, `<math>`, `.katex`, `.mention-chip`, `.md-link-chip`, and `<button>`
 * subtrees, never splits HTML entities, and synchronizes `animation-delay` negatively to
 * `revealedAt - nowMs` so consecutive streaming frames never blink back to opacity 0.
 */
export function annotateStreamingTailHtml(
  html: string,
  trail: readonly StreamingRevealChunk[],
  nowMs: number,
  options: { fadeMs: number; dotState: 'live' | 'exiting' | 'hidden' },
): string {
  if (!html) return html;
  const reach = streamingTrailReach(trail);
  const wantDot = options.dotState !== 'hidden';
  if (reach <= 0 && !wantDot) return html;

  const runs: HtmlTextRun[] = [];
  const skipDepthStack: boolean[] = [];
  let skipCount = 0;

  let cursor = 0;
  TAG_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null = TAG_TOKEN_RE.exec(html);
  while (match !== null) {
    const tagStart = match.index;
    const tagEnd = tagStart + match[0].length;
    if (tagStart > cursor && skipCount === 0) {
      const raw = html.slice(cursor, tagStart);
      if (raw.length > 0 && raw.trim().length > 0) {
        runs.push({ start: cursor, end: tagStart, raw, visibleLen: decodeHtmlEntityLength(raw) });
      }
    }

    const fullTag = match[0];
    const tagName = match[1]!.toLowerCase();
    const attrs = match[2] ?? '';
    const isClosing = fullTag.startsWith('</');
    const isSelfClosing = fullTag.endsWith('/>') || VOID_HTML_TAGS.has(tagName);

    if (isClosing) {
      const wasSkipped = skipDepthStack.pop();
      if (wasSkipped) skipCount = Math.max(0, skipCount - 1);
    } else if (!isSelfClosing) {
      const shouldSkip = SKIP_SUBTREE_TAGS.has(tagName) || SKIP_CLASS_RE.test(attrs);
      skipDepthStack.push(shouldSkip);
      if (shouldSkip) skipCount += 1;
    }

    cursor = tagEnd;
    match = TAG_TOKEN_RE.exec(html);
  }
  if (cursor < html.length && skipCount === 0) {
    const raw = html.slice(cursor);
    if (raw.length > 0 && raw.trim().length > 0) {
      runs.push({ start: cursor, end: html.length, raw, visibleLen: decodeHtmlEntityLength(raw) });
    }
  }

  const dotHtml = wantDot
    ? `<span class="th-stream-tail-dot${options.dotState === 'exiting' ? ' is-exiting' : ''}" aria-hidden="true"></span>`
    : '';

  if (runs.length === 0) {
    if (!wantDot) return html;
    // Append dot cleanly inside the last closing block tag when the block holds only chips/math.
    const lastClose = /<\/(?:p|li|h[1-6]|blockquote)>\s*$/i.exec(html);
    if (lastClose) {
      return `${html.slice(0, lastClose.index)}${dotHtml}${html.slice(lastClose.index)}`;
    }
    return `${html}${dotHtml}`;
  }

  // Build surgical replacements from the end backwards for runs intersecting the active trail.
  const replacements = new Map<number, string>();
  let remainingAfter = 0;
  for (let i = runs.length - 1; i >= 0; i -= 1) {
    const run = runs[i]!;
    const isLastRun = i === runs.length - 1;
    const intersectsTrail = reach > 0 && remainingAfter < reach;
    if (!intersectsTrail && !(isLastRun && wantDot)) {
      remainingAfter += run.visibleLen;
      continue;
    }

    if (intersectsTrail) {
      // Represent visible characters with placeholders matching length so `splitStreamingTrail`
      // computes exact chunk boundaries, then map back to entity-safe raw HTML slices.
      const dummyVisible = 'x'.repeat(run.visibleLen);
      const split = splitStreamingTrail(dummyVisible, trail, remainingAfter);
      let visOffset = split.prefix.length;
      let built = sliceRawHtmlText(run.raw, 0, visOffset);
      for (let c = 0; c < split.chunks.length; c += 1) {
        const chunk = split.chunks[c]!;
        const chunkRaw = sliceRawHtmlText(run.raw, visOffset, visOffset + chunk.text.length);
        visOffset += chunk.text.length;
        if (!chunkRaw) continue;
        const delayMs = Math.max(-options.fadeMs, Math.min(0, Math.round(chunk.revealedAt - nowMs)));
        built += `<span class="th-stream-chunk" style="animation-delay:${delayMs}ms">${chunkRaw}</span>`;
      }
      if (isLastRun && wantDot) built += dotHtml;
      replacements.set(i, built);
    } else if (isLastRun && wantDot) {
      replacements.set(i, `${run.raw}${dotHtml}`);
    }

    remainingAfter += run.visibleLen;
  }

  if (replacements.size === 0) return html;

  let out = '';
  let lastPos = 0;
  for (let i = 0; i < runs.length; i += 1) {
    const replacement = replacements.get(i);
    if (replacement === undefined) continue;
    const run = runs[i]!;
    out += html.slice(lastPos, run.start);
    out += replacement;
    lastPos = run.end;
  }
  out += html.slice(lastPos);
  return out;
}
