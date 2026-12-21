import { streamingTrailReach, type StreamingRevealChunk } from '@tidehand/composer-kit';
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
const SKIP_CLASS_RE =
  /\b(?:katex|mention-chip|md-link-chip|md-link-icon-wrap|project-wiki-link|remote-img-inline-gate|local-img-slot)\b/;
const TAG_TOKEN_RE = /<\/?([a-zA-Z][a-zA-Z0-9-]*)([^>]*)>/g;
const VOID_HTML_TAGS = new Set(['br', 'hr', 'img', 'input', 'wbr', 'col', 'source', 'area', 'base', 'meta', 'link']);
const INLINE_CLOSING_TAGS = new Set([
  'a',
  'code',
  'em',
  'strong',
  'del',
  's',
  'b',
  'i',
  'u',
  'span',
  'mark',
  'kbd',
  'sub',
  'sup',
  'small',
]);
const ENTITY_RE = /^&(?:#\d+|#x[0-9a-fA-F]+|[a-zA-Z]+);$/;

interface VisibleUnitSpan {
  rawStart: number;
  rawEnd: number;
  /** Canonical unit token used for visible-text diffing across frames. */
  token: string;
}

interface HtmlTextRun {
  start: number;
  end: number;
  raw: string;
  units: VisibleUnitSpan[];
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * Splits a raw HTML text node into atomic visible units so neither HTML entities
 * (`&amp;`, `&#x1F680;`) nor UTF-16 surrogate pairs (Emoji) can ever be split across spans.
 */
function tokenizeHtmlTextUnits(raw: string): VisibleUnitSpan[] {
  const units: VisibleUnitSpan[] = [];
  let i = 0;
  while (i < raw.length) {
    if (raw[i] === '&') {
      const semi = raw.indexOf(';', i + 1);
      if (semi > i && semi - i <= 12) {
        const ent = raw.slice(i, semi + 1);
        if (ENTITY_RE.test(ent)) {
          units.push({ rawStart: i, rawEnd: semi + 1, token: ent });
          i = semi + 1;
          continue;
        }
      }
    }
    const code = raw.charCodeAt(i);
    if (isHighSurrogate(code) && i + 1 < raw.length && isLowSurrogate(raw.charCodeAt(i + 1))) {
      units.push({ rawStart: i, rawEnd: i + 2, token: raw.slice(i, i + 2) });
      i += 2;
      continue;
    }
    units.push({ rawStart: i, rawEnd: i + 1, token: raw[i]! });
    i += 1;
  }
  return units;
}

function collectAnimatableTextRuns(html: string): HtmlTextRun[] {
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
        runs.push({ start: cursor, end: tagStart, raw, units: tokenizeHtmlTextUnits(raw) });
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
      runs.push({ start: cursor, end: html.length, raw, units: tokenizeHtmlTextUnits(raw) });
    }
  }
  return runs;
}

/**
 * Extracts the ordered list of atomic visible units from animatable HTML text runs
 * so callers can diff visible growth directly (immune to hidden Markdown syntax lengths
 * like long URLs or formatting delimiters).
 */
export function extractHtmlVisibleUnits(html: string): string[] {
  if (!html) return [];
  const runs = collectAnimatableTextRuns(html);
  const tokens: string[] = [];
  for (let i = 0; i < runs.length; i += 1) {
    const units = runs[i]!.units;
    for (let u = 0; u < units.length; u += 1) {
      tokens.push(units[u]!.token);
    }
  }
  return tokens;
}

/**
 * Finds the safest insertion offset for `.th-stream-tail-dot`: immediately after any
 * trailing inline closing tags (`</a>`, `</code>`, `</strong>`, etc.) following `anchorEnd`
 * so the dot stays on the last line inside the block tag (`</p>`, `</li>`, `</h*>`)
 * without inheriting link underlines or inline code pill styling.
 */
function findTailDotInsertOffset(html: string, anchorEnd: number): number {
  let pos = anchorEnd;
  const closeTagRe = /^<\/([a-zA-Z][a-zA-Z0-9-]*)>/;
  while (pos < html.length) {
    const m = closeTagRe.exec(html.slice(pos));
    if (!m) break;
    const tag = m[1]!.toLowerCase();
    if (!INLINE_CLOSING_TAGS.has(tag)) break;
    pos += m[0].length;
  }
  return pos;
}

/**
 * Injects tail-only `.th-stream-chunk` opacity-fade spans and/or the inline breathing
 * `.th-stream-tail-dot` into the active tail prose block's rendered HTML.
 *
 * Expects `trail` chunk lengths measured in **visible atomic units** (matching
 * `extractHtmlVisibleUnits`), skips `<pre>`, `<svg>`, `<math>`, `.katex`, `.mention-chip`,
 * `.md-link-chip`, and `<button>` subtrees, never splits HTML entities or UTF-16 surrogate
 * pairs, and places the tail dot outside inline closing tags.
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

  const runs = collectAnimatableTextRuns(html);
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

  // Build surgical replacements from the end backwards in atomic visible-unit space.
  const replacements = new Map<number, string>();
  let remainingAfter = 0;
  for (let i = runs.length - 1; i >= 0; i -= 1) {
    const run = runs[i]!;
    const unitCount = run.units.length;
    const intersectsTrail = reach > 0 && remainingAfter < reach;
    if (!intersectsTrail) {
      remainingAfter += unitCount;
      continue;
    }

    // Walk `trail` backwards to slice atomic unit ranges for this run.
    const chunks: Array<{ startUnit: number; endUnit: number; revealedAt: number }> = [];
    let endUnit = unitCount;
    let skip = remainingAfter;
    for (let t = trail.length - 1; t >= 0 && endUnit > 0; t -= 1) {
      const step = trail[t]!;
      if (step.length <= 0) continue;
      if (skip >= step.length) {
        skip -= step.length;
        continue;
      }
      const take = step.length - skip;
      skip = 0;
      const startUnit = Math.max(0, endUnit - take);
      if (startUnit >= endUnit) continue;
      chunks.unshift({ startUnit, endUnit, revealedAt: step.revealedAt });
      endUnit = startUnit;
    }

    let built = endUnit > 0 ? run.raw.slice(0, run.units[endUnit - 1]!.rawEnd) : '';
    for (let c = 0; c < chunks.length; c += 1) {
      const chunk = chunks[c]!;
      const rawStart = run.units[chunk.startUnit]!.rawStart;
      const rawEnd = run.units[chunk.endUnit - 1]!.rawEnd;
      const chunkRaw = run.raw.slice(rawStart, rawEnd);
      if (!chunkRaw) continue;
      const delayMs = Math.max(-options.fadeMs, Math.min(0, Math.round(chunk.revealedAt - nowMs)));
      built += `<span class="th-stream-chunk" style="animation-delay:${delayMs}ms">${chunkRaw}</span>`;
    }
    replacements.set(i, built);
    remainingAfter += unitCount;
  }

  const lastRun = runs[runs.length - 1]!;
  const dotInsertOffset = wantDot ? findTailDotInsertOffset(html, lastRun.end) : -1;

  let out = '';
  let lastPos = 0;
  let dotInserted = false;
  for (let i = 0; i < runs.length; i += 1) {
    const replacement = replacements.get(i);
    if (replacement === undefined) continue;
    const run = runs[i]!;
    if (wantDot && !dotInserted && dotInsertOffset >= lastPos && dotInsertOffset <= run.start) {
      out += html.slice(lastPos, dotInsertOffset);
      out += dotHtml;
      out += html.slice(dotInsertOffset, run.start);
      dotInserted = true;
    } else {
      out += html.slice(lastPos, run.start);
    }
    out += replacement;
    lastPos = run.end;
  }
  if (wantDot && !dotInserted && dotInsertOffset >= lastPos) {
    out += html.slice(lastPos, dotInsertOffset);
    out += dotHtml;
    out += html.slice(dotInsertOffset);
  } else {
    out += html.slice(lastPos);
  }
  return out;
}
