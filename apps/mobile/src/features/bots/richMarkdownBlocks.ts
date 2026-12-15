import { isStaticSvgMarkup } from '@tidehand/composer-kit';

export interface RichListItem {
  text: string;
  /** Nesting depth (0..4) derived from leading indentation (2 spaces or 1 tab per level). */
  depth: number;
  ordered: boolean;
  /** Display marker index for ordered items at this depth. */
  index?: number;
  /** Set for GFM task list items (`- [ ]` -> false, `- [x]` -> true). */
  checked?: boolean;
}

export type RichContentBlock =
  | { kind: 'heading'; level: 1 | 2 | 3 | 4 | 5 | 6; text: string }
  | { kind: 'paragraph'; text: string }
  | { kind: 'list'; ordered: boolean; items: string[]; richItems: RichListItem[] }
  | { kind: 'blockquote'; text: string; depth?: number }
  | { kind: 'code'; language: string; code: string }
  | { kind: 'mermaid'; code: string }
  | { kind: 'chart'; code: string }
  | { kind: 'svg'; code: string; defaultView: 'preview' | 'code' }
  | { kind: 'html'; code: string; defaultView: 'preview' | 'code' }
  | { kind: 'a2ui'; code: string; index: number }
  | { kind: 'image'; alt: string; url: string; linkHref?: string }
  | { kind: 'table'; headers: string[]; rows: string[][] }
  | { kind: 'math'; expression: string }
  | { kind: 'hr' };

const STANDALONE_LINKED_IMAGE_RE =
  /^\s*\[!\[([^\]\n]*)\]\(((?:[^\s()]|\([^\s()]*\))+)(?:\s+"[^"]*")?\)\]\(((?:[^\s()]|\([^\s()]*\))+)\)\s*$/;
const STANDALONE_IMAGE_RE = /^\s*!\[([^\]\n]*)\]\(((?:[^\s()]|\([^\s()]*\))+)(?:\s+"[^"]*")?\)\s*$/;
const FENCE_OPEN_RE = /^[ \t]*(`{3,}|~{3,})([^\n]*)$/;
const UNORDERED_ITEM_RE = /^([ \t]*)[-*+]\s+(.+)$/;
const ORDERED_ITEM_RE = /^([ \t]*)(\d+)[.)]\s+(.+)$/;
const TASK_PREFIX_RE = /^\[([ xX])\]\s+([\s\S]+)$/;

function matchFenceOpen(line: string): RegExpExecArray | null {
  const m = FENCE_OPEN_RE.exec(line);
  if (!m) return null;
  // CommonMark: backtick fence info strings cannot contain backticks (prevents matching inline ```code```).
  if (m[1]![0] === '`' && (m[2] ?? '').includes('`')) return null;
  return m;
}

function isDisplayMathStart(line: string): boolean {
  return (
    /^\s*\$\$\s*$/.test(line) ||
    /^\s*\$\$(.+)\$\$\s*$/.test(line) ||
    /^\s*\\\[\s*$/.test(line) ||
    /^\s*\\\[(.+)\\\]\s*$/.test(line)
  );
}

function computeIndentDepth(indent: string): number {
  let spaces = 0;
  for (const ch of indent) {
    spaces += ch === '\t' ? 2 : 1;
  }
  return Math.max(0, Math.min(4, Math.floor(spaces / 2)));
}

function parseListItemLine(line: string): {
  depth: number;
  ordered: boolean;
  index?: number;
  text: string;
  checked?: boolean;
} | null {
  const ul = UNORDERED_ITEM_RE.exec(line);
  if (ul) {
    const rawText = ul[2]!.trim();
    const task = TASK_PREFIX_RE.exec(rawText);
    return {
      depth: computeIndentDepth(ul[1] ?? ''),
      ordered: false,
      text: task ? task[2]!.trim() : rawText,
      ...(task ? { checked: task[1]!.toLowerCase() === 'x' } : {}),
    };
  }
  const ol = ORDERED_ITEM_RE.exec(line);
  if (ol) {
    const rawText = ol[3]!.trim();
    const task = TASK_PREFIX_RE.exec(rawText);
    return {
      depth: computeIndentDepth(ol[1] ?? ''),
      ordered: true,
      index: Number.parseInt(ol[2]!, 10),
      text: task ? task[2]!.trim() : rawText,
      ...(task ? { checked: task[1]!.toLowerCase() === 'x' } : {}),
    };
  }
  return null;
}

/**
 * Pure-TS rich block tokenizer for Mobile Markdown streaming and visual parity:
 * supports H1–H6, 3+ backtick/tilde fences with info-string attributes
 * (routing mermaid/chart/svg/html/a2ui into dedicated visual blocks),
 * standalone and linked images, nested & GFM task lists, nested blockquotes,
 * display math (`$$` / `\[...\]`), GFM tables, and horizontal rules.
 */
export function parseRichBlocks(markdown: string): RichContentBlock[] {
  const blocks: RichContentBlock[] = [];
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  let i = 0;
  let a2uiCount = 0;

  const isTableStart = (idx: number) =>
    idx + 1 < lines.length &&
    lines[idx]!.includes('|') &&
    /^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/.test(lines[idx + 1]!);

  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim().length === 0) {
      i++;
      continue;
    }

    const fence = matchFenceOpen(line);
    if (fence) {
      const marker = fence[1]!;
      const markerChar = marker[0]!;
      const markerLen = marker.length;
      const info = (fence[2] ?? '').trim();
      const rawLang = (info.split(/\s+/)[0] ?? '').toLowerCase();
      const language = rawLang || 'text';
      const closeRe = new RegExp(`^[ \\t]*${markerChar === '~' ? '~' : '`'}{${markerLen},}\\s*$`);
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !closeRe.test(lines[i]!)) {
        codeLines.push(lines[i]!);
        i++;
      }
      if (i < lines.length) i++;
      const code = codeLines.join('\n');

      if (rawLang === 'mermaid' || rawLang === 'mmd') {
        blocks.push({ kind: 'mermaid', code });
      } else if (rawLang === 'chart' || rawLang === 'chart-json') {
        blocks.push({ kind: 'chart', code });
      } else if (rawLang === 'svg' || rawLang === 'svg-preview') {
        const defaultView = rawLang === 'svg-preview' || isStaticSvgMarkup(code) ? 'preview' : 'code';
        blocks.push({ kind: 'svg', code, defaultView });
      } else if (rawLang === 'html' || rawLang === 'htm' || rawLang === 'html-preview') {
        blocks.push({
          kind: 'html',
          code,
          defaultView: rawLang === 'html-preview' ? 'preview' : 'code',
        });
      } else if (rawLang === 'a2ui') {
        blocks.push({ kind: 'a2ui', code, index: a2uiCount++ });
      } else {
        blocks.push({ kind: 'code', language, code });
      }
      continue;
    }

    if (/^\s*\$\$\s*$/.test(line)) {
      const mathLines: string[] = [];
      i++;
      while (i < lines.length && !/^\s*\$\$\s*$/.test(lines[i]!)) {
        mathLines.push(lines[i]!);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({ kind: 'math', expression: mathLines.join('\n').trim() });
      continue;
    }

    const singleLineMath = /^\s*\$\$(.+)\$\$\s*$/.exec(line);
    if (singleLineMath) {
      blocks.push({ kind: 'math', expression: singleLineMath[1]!.trim() });
      i++;
      continue;
    }

    if (/^\s*\\\[\s*$/.test(line)) {
      const mathLines: string[] = [];
      i++;
      while (i < lines.length && !/^\s*\\\]\s*$/.test(lines[i]!)) {
        mathLines.push(lines[i]!);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({ kind: 'math', expression: mathLines.join('\n').trim() });
      continue;
    }

    const singleLineBracketMath = /^\s*\\\[(.+)\\\]\s*$/.exec(line);
    if (singleLineBracketMath) {
      blocks.push({ kind: 'math', expression: singleLineBracketMath[1]!.trim() });
      i++;
      continue;
    }

    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      blocks.push({ kind: 'hr' });
      i++;
      continue;
    }

    const linkedImage = STANDALONE_LINKED_IMAGE_RE.exec(line);
    if (linkedImage) {
      blocks.push({
        kind: 'image',
        alt: linkedImage[1]!.trim(),
        url: linkedImage[2]!.trim(),
        linkHref: linkedImage[3]!.trim(),
      });
      i++;
      continue;
    }

    const standaloneImage = STANDALONE_IMAGE_RE.exec(line);
    if (standaloneImage) {
      blocks.push({
        kind: 'image',
        alt: standaloneImage[1]!.trim(),
        url: standaloneImage[2]!.trim(),
      });
      i++;
      continue;
    }

    if (isTableStart(i)) {
      const splitRow = (raw: string) =>
        raw
          .trim()
          .replace(/^\|/, '')
          .replace(/\|$/, '')
          .split('|')
          .map((cell) => cell.trim());
      const headers = splitRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.includes('|') && lines[i]!.trim().length > 0) {
        rows.push(splitRow(lines[i]!));
        i++;
      }
      blocks.push({ kind: 'table', headers, rows });
      continue;
    }

    const heading = /^\s{0,3}(#{1,6})\s+(.+)$/.exec(line);
    if (heading) {
      const cleaned = heading[2]!.trim().replace(/\s+#+\s*$/, '');
      if (cleaned.length > 0) {
        blocks.push({
          kind: 'heading',
          level: heading[1]!.length as 1 | 2 | 3 | 4 | 5 | 6,
          text: cleaned,
        });
      }
      i++;
      continue;
    }

    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      let maxDepth = 1;
      while (i < lines.length && /^\s*>\s?/.test(lines[i]!)) {
        const m = /^\s*((?:>\s*)+)(.*)$/.exec(lines[i]!);
        const markers = m ? (m[1]!.match(/>/g)?.length ?? 1) : 1;
        if (markers > maxDepth) maxDepth = Math.min(3, markers);
        quoteLines.push((m ? m[2]! : lines[i]!.replace(/^\s*>\s?/, '')).trimEnd());
        i++;
      }
      blocks.push({ kind: 'blockquote', text: quoteLines.join('\n').trim(), depth: maxDepth });
      continue;
    }

    const firstListItem = parseListItemLine(line);
    if (firstListItem) {
      const richItems: RichListItem[] = [];
      const items: string[] = [];
      const rootOrdered = firstListItem.ordered;
      while (i < lines.length) {
        const cur = lines[i]!;
        if (cur.trim().length === 0) {
          // CommonMark loose list: merge blank-line-separated items belonging to the same list
          // so Mobile item spacing stays consistent with tight lists and Desktop rendering.
          let nextIdx = i + 1;
          while (nextIdx < lines.length && lines[nextIdx]!.trim().length === 0) {
            nextIdx++;
          }
          if (nextIdx < lines.length) {
            const nextParsed = parseListItemLine(lines[nextIdx]!);
            if (nextParsed && (nextParsed.depth > 0 || nextParsed.ordered === rootOrdered)) {
              i = nextIdx;
              continue;
            }
          }
          break;
        }
        const parsed = parseListItemLine(cur);
        if (parsed) {
          // Start a separate list block if root-level ordered/unordered style switches.
          if (richItems.length > 0 && parsed.depth === 0 && parsed.ordered !== rootOrdered) break;
          richItems.push(parsed);
          items.push(parsed.text);
          i++;
          continue;
        }
        // Keep plain indented continuation lines attached to the active list item while
        // allowing standalone block constructs (fences, math, quotes, headings, tables, hrs, images)
        // to break out cleanly.
        const isBlockStart =
          Boolean(matchFenceOpen(cur)) ||
          isDisplayMathStart(cur) ||
          /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(cur) ||
          STANDALONE_LINKED_IMAGE_RE.test(cur) ||
          STANDALONE_IMAGE_RE.test(cur) ||
          /^\s{0,3}#{1,6}\s+/.test(cur) ||
          /^\s*>\s?/.test(cur) ||
          isTableStart(i);
        if (richItems.length > 0 && /^[ \t]+\S/.test(cur) && !isBlockStart) {
          const last = richItems[richItems.length - 1]!;
          const nextText = `${last.text}\n${cur.trim()}`;
          last.text = nextText;
          items[items.length - 1] = nextText;
          i++;
          continue;
        }
        break;
      }
      blocks.push({ kind: 'list', ordered: rootOrdered, items, richItems });
      continue;
    }

    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i]!.trim().length > 0 &&
      !matchFenceOpen(lines[i]!) &&
      !isDisplayMathStart(lines[i]!) &&
      !/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(lines[i]!) &&
      !STANDALONE_LINKED_IMAGE_RE.test(lines[i]!) &&
      !STANDALONE_IMAGE_RE.test(lines[i]!) &&
      !/^\s{0,3}#{1,6}\s+/.test(lines[i]!) &&
      !/^\s*>\s?/.test(lines[i]!) &&
      !parseListItemLine(lines[i]!) &&
      !isTableStart(i)
    ) {
      paraLines.push(lines[i]!);
      i++;
    }
    if (paraLines.length) {
      blocks.push({ kind: 'paragraph', text: paraLines.join('\n') });
    } else {
      i++;
    }
  }

  return blocks;
}

/**
 * Structural equality helper for parsed Mobile Markdown blocks so completed
 * leading blocks retain exact object identity across streaming token updates.
 */
export function sameRichBlock(a: RichContentBlock, b: RichContentBlock): boolean {
  if (a === b) return true;
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case 'hr':
      return true;
    case 'paragraph':
      return b.kind === 'paragraph' && a.text === b.text;
    case 'heading':
      return b.kind === 'heading' && a.level === b.level && a.text === b.text;
    case 'blockquote':
      return b.kind === 'blockquote' && a.text === b.text && a.depth === b.depth;
    case 'code':
      return b.kind === 'code' && a.language === b.language && a.code === b.code;
    case 'mermaid':
    case 'chart':
      return b.kind === a.kind && a.code === b.code;
    case 'svg':
    case 'html':
      return b.kind === a.kind && a.code === b.code && a.defaultView === b.defaultView;
    case 'a2ui':
      return b.kind === 'a2ui' && a.index === b.index && a.code === b.code;
    case 'math':
      return b.kind === 'math' && a.expression === b.expression;
    case 'image':
      return b.kind === 'image' && a.alt === b.alt && a.url === b.url && a.linkHref === b.linkHref;
    case 'list': {
      if (b.kind !== 'list' || a.ordered !== b.ordered || a.richItems.length !== b.richItems.length) return false;
      for (let i = 0; i < a.richItems.length; i += 1) {
        const ai = a.richItems[i]!;
        const bi = b.richItems[i]!;
        if (
          ai.text !== bi.text ||
          ai.depth !== bi.depth ||
          ai.ordered !== bi.ordered ||
          ai.index !== bi.index ||
          ai.checked !== bi.checked
        ) {
          return false;
        }
      }
      return true;
    }
    case 'table': {
      if (b.kind !== 'table' || a.headers.length !== b.headers.length || a.rows.length !== b.rows.length) {
        return false;
      }
      for (let i = 0; i < a.headers.length; i += 1) {
        if (a.headers[i] !== b.headers[i]) return false;
      }
      for (let r = 0; r < a.rows.length; r += 1) {
        const ar = a.rows[r]!;
        const br = b.rows[r]!;
        if (ar.length !== br.length) return false;
        for (let c = 0; c < ar.length; c += 1) {
          if (ar[c] !== br[c]) return false;
        }
      }
      return true;
    }
  }
}

/**
 * Reuses prior block references for unchanged leading blocks so `React.memo`
 * block rows skip reconciliation entirely while tail text streams in.
 */
export function reconcileRichBlocks(
  prev: readonly RichContentBlock[] | undefined,
  next: RichContentBlock[],
): RichContentBlock[] {
  if (!prev || prev.length === 0) return next;
  let allIdentical = prev.length === next.length;
  const merged = next.map((block, idx) => {
    const existing = prev[idx];
    if (existing && sameRichBlock(existing, block)) {
      return existing;
    }
    allIdentical = false;
    return block;
  });
  return allIdentical ? (prev as RichContentBlock[]) : merged;
}
