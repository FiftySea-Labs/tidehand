import { chatMathStart, inlineChatMath, trimBareUrlPunctuation } from '@tidehand/composer-kit';

export type InlineMarkdownSpan =
  | { kind: 'text'; text: string }
  | { kind: 'bold'; text: string }
  | { kind: 'italic'; text: string }
  | { kind: 'strike'; text: string }
  | { kind: 'math'; text: string }
  | { kind: 'code'; text: string }
  | { kind: 'link'; label: string; url: string };

function parseInlinePlainWithMath(segment: string, out: InlineMarkdownSpan[]): void {
  if (!segment) return;
  let cursor = 0;
  while (cursor < segment.length) {
    const rel = chatMathStart(segment.slice(cursor));
    if (rel === undefined) break;
    const absIdx = cursor + rel;
    const prev = absIdx > 0 ? segment[absIdx - 1] : undefined;
    const found = inlineChatMath(segment.slice(absIdx), prev);
    if (found) {
      if (absIdx > cursor) {
        out.push({ kind: 'text', text: segment.slice(cursor, absIdx) });
      }
      out.push({ kind: 'math', text: found.tex });
      cursor = absIdx + found.raw.length;
    } else {
      const next = absIdx + 1;
      out.push({ kind: 'text', text: segment.slice(cursor, next) });
      cursor = next;
    }
  }
  if (cursor < segment.length) {
    out.push({ kind: 'text', text: segment.slice(cursor) });
  }
}

function findNextValidMathAt(
  input: string,
  fromIndex: number,
): { index: number; rawLength: number; tex: string } | null {
  let cursor = fromIndex;
  while (cursor < input.length) {
    const rel = chatMathStart(input.slice(cursor));
    if (rel === undefined) return null;
    const absIdx = cursor + rel;
    const prev = absIdx > 0 ? input[absIdx - 1] : undefined;
    const found = inlineChatMath(input.slice(absIdx), prev);
    if (found) {
      return { index: absIdx, rawLength: found.raw.length, tex: found.tex };
    }
    cursor = absIdx + 1;
  }
  return null;
}

/**
 * Parses inline Markdown spans (code, bold, strike, italic, links, bare URLs) alongside
 * currency-guarded inline LaTeX math, ensuring earliest-position precedence so formulas
 * like `$a * b * c$` are not split by `*...*` emphasis rules.
 */
export function parseInlineSpans(input: string): InlineMarkdownSpan[] {
  const spans: InlineMarkdownSpan[] = [];
  const tokenRe =
    /`([^`\n]+)`|\*\*([^*\n]+)\*\*|~~([^~\n]+)~~|\*([^*\n]+)\*|\[([^\]\n]+)\]\(((?:[^\s()]|\([^\s()]*\))+)\)|(https?:\/\/[^\s<>[\]\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]+)/g;
  let lastIndex = 0;

  while (lastIndex < input.length) {
    tokenRe.lastIndex = lastIndex;
    const match = tokenRe.exec(input);
    const mathMatch = findNextValidMathAt(input, lastIndex);

    if (mathMatch && (!match || mathMatch.index <= match.index)) {
      if (mathMatch.index > lastIndex) {
        spans.push({ kind: 'text', text: input.slice(lastIndex, mathMatch.index) });
      }
      spans.push({ kind: 'math', text: mathMatch.tex });
      lastIndex = mathMatch.index + mathMatch.rawLength;
      continue;
    }

    if (!match) break;

    if (match.index > lastIndex) {
      spans.push({ kind: 'text', text: input.slice(lastIndex, match.index) });
    }
    if (match[1] !== undefined) {
      spans.push({ kind: 'code', text: match[1] });
    } else if (match[2] !== undefined) {
      spans.push({ kind: 'bold', text: match[2] });
    } else if (match[3] !== undefined) {
      spans.push({ kind: 'strike', text: match[3] });
    } else if (match[4] !== undefined) {
      spans.push({ kind: 'italic', text: match[4] });
    } else if (match[5] !== undefined && match[6] !== undefined) {
      spans.push({ kind: 'link', label: match[5], url: match[6] });
    } else if (match[7] !== undefined) {
      const { url, trailing } = trimBareUrlPunctuation(match[7]);
      if (url) {
        spans.push({ kind: 'link', label: url, url });
      }
      if (trailing) {
        parseInlinePlainWithMath(trailing, spans);
      }
    }
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < input.length) {
    spans.push({ kind: 'text', text: input.slice(lastIndex) });
  }
  return spans.length > 0 ? spans : [{ kind: 'text', text: input }];
}
