import {
  chatMathStart,
  inlineChatMath,
  splitMentionSegments,
  trimBareUrlPunctuation,
  type MentionKind,
} from '@tidehand/composer-kit';

export type InlineMarkdownSpan =
  | { kind: 'text'; text: string }
  | { kind: 'bold'; text: string; children?: InlineMarkdownSpan[] }
  | { kind: 'italic'; text: string; children?: InlineMarkdownSpan[] }
  | { kind: 'bold_italic'; text: string; children?: InlineMarkdownSpan[] }
  | { kind: 'strike'; text: string; children?: InlineMarkdownSpan[] }
  | { kind: 'math'; text: string }
  | { kind: 'code'; text: string }
  | { kind: 'mention'; mentionKind: MentionKind; id: string; label: string; text: string }
  | { kind: 'image'; alt: string; url: string; linkHref?: string }
  | { kind: 'link'; label: string; url: string };

const MAX_INLINE_NESTING_DEPTH = 3;
const HAS_NESTED_INLINE_HINT_RE = /[`[\]*_~$]|https?:\/\/|\\\(|@\[/;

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

function parseNestedChildren(inner: string, depth: number): InlineMarkdownSpan[] | undefined {
  if (depth >= MAX_INLINE_NESTING_DEPTH || !HAS_NESTED_INLINE_HINT_RE.test(inner)) {
    return undefined;
  }
  const nested = parseInlineSpansInner(inner, depth + 1);
  if (nested.length === 1 && nested[0]?.kind === 'text' && nested[0].text === inner) {
    return undefined;
  }
  return nested;
}

function parseInlineSpansInner(input: string, depth: number): InlineMarkdownSpan[] {
  const spans: InlineMarkdownSpan[] = [];
  // Group indices:
  // 1: `code`
  // 2: ***bold_italic***
  // 3: **bold**
  // 4: __bold__ (word-boundary guarded via lookbehind/lookahead)
  // 5: ~~strike~~
  // 6: *italic*
  // 7: _italic_ (snake_case guarded)
  // 8: @[Label](kind:id) structured mention wire token
  // 9,10,11: [![alt](imgUrl)](linkHref)
  // 12,13: ![alt](imgUrl)
  // 14,15: [label](url)
  // 16: bare https?:// url
  const tokenRe =
    /`([^`\n]+)`|\*\*\*([^*\n]+)\*\*\*|\*\*([^*\n]+)\*\*|(?<![A-Za-z0-9_])__([^_\n]+)__(?![A-Za-z0-9_])|~~([^~\n]+)~~|\*([^*\n]+)\*|(?<![A-Za-z0-9_])_([^_\n]+)_(?![A-Za-z0-9_])|(@\[[^\]]{1,240}\]\((?:bot|all|file|dir|attachment|skill|flow|session)(?:\+uri)?:[^)\r\n]{1,512}\))|\[!\[([^\]\n]*)\]\(((?:[^\s()]|\([^\s()]*\))+)(?:\s+"[^"]*")?\)\]\(((?:[^\s()]|\([^\s()]*\))+)\)|!\[([^\]\n]*)\]\(((?:[^\s()]|\([^\s()]*\))+)(?:\s+"[^"]*")?\)|\[([^\]\n]+)\]\(((?:[^\s()]|\([^\s()]*\))+)\)|(https?:\/\/[^\s<>[\]\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]+)/g;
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
      const children = parseNestedChildren(match[2], depth);
      spans.push(
        children ? { kind: 'bold_italic', text: match[2], children } : { kind: 'bold_italic', text: match[2] },
      );
    } else if (match[3] !== undefined) {
      const children = parseNestedChildren(match[3], depth);
      spans.push(children ? { kind: 'bold', text: match[3], children } : { kind: 'bold', text: match[3] });
    } else if (match[4] !== undefined) {
      const children = parseNestedChildren(match[4], depth);
      spans.push(children ? { kind: 'bold', text: match[4], children } : { kind: 'bold', text: match[4] });
    } else if (match[5] !== undefined) {
      const children = parseNestedChildren(match[5], depth);
      spans.push(children ? { kind: 'strike', text: match[5], children } : { kind: 'strike', text: match[5] });
    } else if (match[6] !== undefined) {
      const children = parseNestedChildren(match[6], depth);
      spans.push(children ? { kind: 'italic', text: match[6], children } : { kind: 'italic', text: match[6] });
    } else if (match[7] !== undefined) {
      const children = parseNestedChildren(match[7], depth);
      spans.push(children ? { kind: 'italic', text: match[7], children } : { kind: 'italic', text: match[7] });
    } else if (match[8] !== undefined) {
      const parsedMention = splitMentionSegments(match[8]).find((seg) => seg.kind === 'mention');
      if (parsedMention && parsedMention.kind === 'mention') {
        spans.push({
          kind: 'mention',
          mentionKind: parsedMention.mentionKind,
          id: parsedMention.id,
          label: parsedMention.label,
          text: parsedMention.text,
        });
      } else {
        spans.push({ kind: 'text', text: match[8] });
      }
    } else if (match[9] !== undefined && match[10] !== undefined && match[11] !== undefined) {
      spans.push({ kind: 'image', alt: match[9].trim(), url: match[10].trim(), linkHref: match[11].trim() });
    } else if (match[12] !== undefined && match[13] !== undefined) {
      spans.push({ kind: 'image', alt: match[12].trim(), url: match[13].trim() });
    } else if (match[14] !== undefined && match[15] !== undefined) {
      spans.push({ kind: 'link', label: match[14], url: match[15] });
    } else if (match[16] !== undefined) {
      const { url, trailing } = trimBareUrlPunctuation(match[16]);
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

/**
 * Parses inline Markdown spans (code, bold+italic, bold (`**`/`__`), strike,
 * italic (`*`/`_` with snake_case guard), images & linked images, links, bare URLs)
 * alongside currency-guarded inline LaTeX math with earliest-position precedence
 * and bounded recursive parsing for links/code inside emphasis spans.
 */
export function parseInlineSpans(input: string): InlineMarkdownSpan[] {
  return parseInlineSpansInner(input, 0);
}
