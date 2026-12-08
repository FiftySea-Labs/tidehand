/**
 * Cross-platform chat Markdown math scanner with multi-layer currency and CJK prose guards.
 *
 * Shared by Desktop (`marked` native tokenizer extensions) and Mobile (`parseRichBlocks` /
 * `parseInlineSpans`) so both platforms apply identical delimiter and disambiguation rules.
 *
 * Supported delimiters:
 * - Display block math: `$$...$$` and `\[...\]`
 * - Inline math: `$$...$$`, `\[...\]`, `\(...\)`, and guarded single `$...$`
 */

export interface ChatMathMatch {
  /** Exact raw slice consumed from the input string (including delimiters). */
  raw: string;
  /** Extracted LaTeX expression body (trimmed for display / explicit delimiters). */
  tex: string;
  /** True for display-mode math (`$$...$$`, `\[...\]`), false for inline math (`\(...\)`, `$...$`). */
  display: boolean;
}

const DISPLAY_DELIMITERS: ReadonlyArray<readonly [open: string, close: string]> = [
  ['$$', '$$'],
  ['\\[', '\\]'],
];

const LATEX_COMMAND_RE = /\\[a-zA-Z]+/u;
const CJK_SENTENCE_PUNCT_RE = /[。！？；：、，（）【】《》「」『』]/u;
const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/gu;
const STRONG_MATH_SIGNAL_RE = /[\\^_{}=<>±×÷∑∫√∞≠≤≥≈]/u;
const CURRENCY_PROSE_START_RE =
  /^\d[\d,]*(?:\.\d+)?(?:\s*[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]|\s+[A-Za-z]{2,}|\s*\/)/u;
const TRAILING_PROSE_OR_PATH_RE = /[/:;,、，。！？]$/u;
const ENV_VAR_SEGMENT_RE = /^[A-Z_][A-Z0-9_]*[/:.\-]$/u;
const DANGLING_OPEN_BRACKET_RE = /[([{]$/u;
const NUMBER_DANGLING_OPERATOR_RE = /^\d[\d,]*(?:\.\d+)?\s*[+\-*/]$/u;

function hasUnbalancedBrackets(tex: string): boolean {
  let openRoundSquare = 0;
  let closeRoundSquare = 0;
  let openBraces = 0;
  let closeBraces = 0;
  for (let i = 0; i < tex.length; i += 1) {
    const ch = tex[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '(' || ch === '[') openRoundSquare += 1;
    else if (ch === ')' || ch === ']') closeRoundSquare += 1;
    else if (ch === '{') openBraces += 1;
    else if (ch === '}') closeBraces += 1;
  }
  return openRoundSquare !== closeRoundSquare || openBraces !== closeBraces;
}

function isEscapedAt(source: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && source[i] === '\\'; i -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

function matchDelimited(source: string, open: string, close: string, display: boolean): ChatMathMatch | null {
  for (let i = open.length; i < source.length; i += 1) {
    if (source.startsWith('\\\\', i)) {
      i += 1;
      continue;
    }
    if (source.startsWith(close, i)) {
      const tex = source.slice(open.length, i).trim();
      if (!tex) return null;
      return {
        raw: source.slice(0, i + close.length),
        tex,
        display,
      };
    }
    if (source[i] === '\\' && close.startsWith('$')) {
      i += 1;
    }
  }
  return null;
}

/**
 * Determines whether a single-dollar `$...$` interior looks like currency or natural prose
 * rather than genuine inline LaTeX mathematics.
 */
export function isLikelyCurrencyOrProseMath(tex: string): boolean {
  if (!tex || !tex.trim()) return true;
  if (LATEX_COMMAND_RE.test(tex)) return false;

  if (CJK_SENTENCE_PUNCT_RE.test(tex)) return true;
  if (CURRENCY_PROSE_START_RE.test(tex)) return true;
  if (TRAILING_PROSE_OR_PATH_RE.test(tex)) return true;
  if (ENV_VAR_SEGMENT_RE.test(tex)) return true;
  if (DANGLING_OPEN_BRACKET_RE.test(tex)) return true;
  if (NUMBER_DANGLING_OPERATOR_RE.test(tex)) return true;
  if (hasUnbalancedBrackets(tex)) return true;

  const cjkMatches = tex.match(CJK_CHAR_RE);
  if (cjkMatches && cjkMatches.length >= 2 && !STRONG_MATH_SIGNAL_RE.test(tex)) {
    return true;
  }

  // Multi-word plain English prose with no mathematical operators or scripts.
  if (/\b[A-Za-z]{2,}\s+[A-Za-z]{2,}\b/u.test(tex) && !/[=<>+\-*/^_\\{}()[\]|]/u.test(tex)) {
    return true;
  }

  return false;
}

/**
 * Finds the next candidate start offset for block display math (`$$` or `\[`)
 * at the beginning of a line (with up to 3 leading spaces).
 */
export function chatMathBlockStart(source: string): number | undefined {
  const match = /(?:^|\n) {0,3}(?:\$\$|\\\[)/u.exec(source);
  if (!match) return undefined;
  return match[0].startsWith('\n') ? match.index + 1 : match.index;
}

/**
 * Parses a block-level display math token (`$$...$$` or `\[...\]`) starting at index 0.
 */
export function blockChatMath(source: string): ChatMathMatch | null {
  const indent = /^ {0,3}/u.exec(source)?.[0].length ?? 0;
  const rest = source.slice(indent);
  for (const [open, close] of DISPLAY_DELIMITERS) {
    if (!rest.startsWith(open)) continue;
    const match = matchDelimited(rest, open, close, true);
    if (!match) return null;
    const lineEnd = /^[\t ]*(?:\n+|$)/u.exec(rest.slice(match.raw.length));
    if (!lineEnd) return null;
    return {
      ...match,
      raw: source.slice(0, indent + match.raw.length + lineEnd[0].length),
    };
  }
  return null;
}

/**
 * Finds the next candidate start offset for inline math (`$$`, `\[`, `\(`, or unescaped `$`)
 * suitable for `marked` inline tokenizer `start()` hooks.
 */
export function chatMathStart(source: string): number | undefined {
  const re = /\$|\\[([\]]/gu;
  let match: RegExpExecArray | null;
  while ((match = re.exec(source)) !== null) {
    const idx = match.index;
    const token = match[0];
    if (token === '\\]') continue;
    if (token === '$') {
      if (isEscapedAt(source, idx)) continue;
      // Skip a single `$` immediately preceded by an ASCII digit (e.g. `100$`).
      if (source[idx + 1] !== '$' && idx > 0 && /\d/.test(source[idx - 1]!)) continue;
    } else if (isEscapedAt(source, idx)) {
      continue;
    }
    return idx;
  }
  return undefined;
}

/**
 * Parses an inline math token starting at index 0 of `source`.
 * Enforces five-layer currency and CJK prose guards for single-dollar `$...$` delimiters.
 */
export function inlineChatMath(source: string, prevChar?: string): ChatMathMatch | null {
  for (const [open, close] of DISPLAY_DELIMITERS) {
    if (source.startsWith(open)) {
      return matchDelimited(source, open, close, true);
    }
  }
  if (source.startsWith('\\(')) {
    return matchDelimited(source, '\\(', '\\)', false);
  }
  if (!source.startsWith('$')) return null;

  // Reject single `$` immediately preceded by `$` or an ASCII digit.
  if (prevChar && (prevChar === '$' || /\d/.test(prevChar))) return null;

  const first = source[1];
  if (first === undefined || first === '$' || first === '`' || /\s/u.test(first)) {
    return null;
  }

  for (let i = 1; i < source.length; i += 1) {
    const ch = source[i]!;
    if (ch === '\\') {
      i += 1;
      continue;
    }
    // Single-dollar inline math never crosses a line break or embeds backticks.
    if (ch === '\n' || ch === '`') return null;
    if (ch !== '$') continue;

    const before = source[i - 1] ?? '';
    const after = source[i + 1] ?? '';
    // Stop at the first unescaped closing `$` so failed currency amounts never greedily
    // swallow across multiple `$` tokens on the same line.
    if (/\s/u.test(before) || /\d/.test(after) || after === '$') {
      return null;
    }
    const tex = source.slice(1, i);
    if (isLikelyCurrencyOrProseMath(tex)) {
      return null;
    }
    return {
      raw: source.slice(0, i + 1),
      tex,
      display: false,
    };
  }
  return null;
}

/**
 * Checks whether a block-level display math expression begins on a subsequent line
 * before `endOffset` (useful for interrupting paragraphs).
 */
export function chatMathBlockInterrupts(source: string, endOffset: number): boolean {
  for (let line = source.indexOf('\n') + 1; line > 0 && line < endOffset; line = source.indexOf('\n', line) + 1) {
    if (blockChatMath(source.slice(line))) return true;
  }
  return false;
}
