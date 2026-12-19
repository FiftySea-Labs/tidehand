import { blockChatMath, inlineChatMath } from './chat-math';

export interface PdfPageCitationMatch {
  /** Exact raw matched token including brackets (e.g. `[p.14]`, `[NVDA-Q3.pdf p.14-16]`). */
  raw: string;
  /** Inclusive start offset in the input string. */
  start: number;
  /** Exclusive end offset in the input string. */
  end: number;
  /** 1-indexed target page number (range start when `endPage` is set). */
  page: number;
  /** Optional 1-indexed inclusive range end page number (`endPage >= page`). */
  endPage?: number;
  /** Optional PDF file name (ending in `.pdf`), if explicitly cited. */
  fileName?: string;
  /** Compact human-readable label (e.g. `p.14`, `p.14-16`, `NVDA-Q3.pdf p.14`). */
  label: string;
}

const MAX_CITATION_PAGE = 9999;
const MAX_FILENAME_CHARS = 160;
const FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})([^\r\n]*)/;
const BARE_PAGE_RE = /^[pP]\.\s*(\d{1,4})(?:\s*[-–—]\s*(\d{1,4}))?$/;
const FILE_PAGE_RE = /^([^\r\n[\]]{1,160}?\.pdf)(?:\s*,\s*|\s+)[pP]\.\s*(\d{1,4})(?:\s*[-–—]\s*(\d{1,4}))?$/i;

function parseCitationInner(
  inner: string,
): { page: number; endPage?: number; fileName?: string; label: string } | null {
  const trimmed = inner.trim();
  if (!trimmed || trimmed.length > MAX_FILENAME_CHARS + 32) return null;

  const bare = BARE_PAGE_RE.exec(trimmed);
  if (bare) {
    const page = Number.parseInt(bare[1]!, 10);
    if (!Number.isInteger(page) || page < 1 || page > MAX_CITATION_PAGE) return null;
    if (bare[2]) {
      const endPage = Number.parseInt(bare[2], 10);
      if (!Number.isInteger(endPage) || endPage < page || endPage > MAX_CITATION_PAGE) return null;
      return { page, endPage, label: `p.${page}-${endPage}` };
    }
    return { page, label: `p.${page}` };
  }

  const withFile = FILE_PAGE_RE.exec(trimmed);
  if (withFile) {
    const fileName = withFile[1]!.trim();
    if (!fileName || fileName.length > MAX_FILENAME_CHARS || /[\u0000-\u001f]/.test(fileName)) return null;
    const page = Number.parseInt(withFile[2]!, 10);
    if (!Number.isInteger(page) || page < 1 || page > MAX_CITATION_PAGE) return null;
    if (withFile[3]) {
      const endPage = Number.parseInt(withFile[3], 10);
      if (!Number.isInteger(endPage) || endPage < page || endPage > MAX_CITATION_PAGE) return null;
      return { page, endPage, fileName, label: `${fileName} p.${page}-${endPage}` };
    }
    return { page, fileName, label: `${fileName} p.${page}` };
  }

  return null;
}

/**
 * Scans Markdown/prose text for PDF page citations (`[p.14]`, `[p.14-16]`,
 * `[NVDA-Q3.pdf p.14]`, `[2025年Q3财报.pdf p.14-16]`) while strictly skipping:
 * - Fenced code blocks (` ``` ` / `~~~`);
 * - Inline code spans (`` `...` ``);
 * - Display & inline LaTeX math (`$$...$$`, `\[...\]`, `\(...\)`, guarded `$...$`);
 * - Markdown links/images (`[text](url)` / `![alt](url)`) and structured `@[Label](kind:id)` mentions.
 */
export function parsePdfPageCitations(source: string): PdfPageCitationMatch[] {
  if (!source || !source.includes('[')) return [];

  const matches: PdfPageCitationMatch[] = [];
  const len = source.length;
  let i = 0;
  let atLineStart = true;

  while (i < len) {
    const ch = source[i]!;

    // 1. Skip CommonMark fenced code blocks at line start.
    if (atLineStart) {
      const lineEnd = source.indexOf('\n', i);
      const lineSlice = lineEnd === -1 ? source.slice(i) : source.slice(i, lineEnd);
      const fenceOpen = FENCE_OPEN_RE.exec(lineSlice);
      if (fenceOpen) {
        const marker = fenceOpen[1]!;
        const markerChar = marker[0]!;
        const info = fenceOpen[2] ?? '';
        if (!(markerChar === '`' && info.includes('`'))) {
          const closeRe = new RegExp(`^[ ]{0,3}${markerChar === '~' ? '~' : '`'}{${marker.length},}[ \\t\\r]*$`);
          i = lineEnd === -1 ? len : lineEnd + 1;
          while (i < len) {
            const nextEnd = source.indexOf('\n', i);
            const nextLine = nextEnd === -1 ? source.slice(i) : source.slice(i, nextEnd);
            i = nextEnd === -1 ? len : nextEnd + 1;
            if (closeRe.test(nextLine)) break;
          }
          atLineStart = true;
          continue;
        }
      }

      // Also skip block display math (`$$...$$` or `\[...\]`) at line start.
      const bMath = blockChatMath(source.slice(i));
      if (bMath) {
        i += bMath.raw.length;
        atLineStart = i > 0 && source[i - 1] === '\n';
        continue;
      }
    }

    if (ch === '\n') {
      i += 1;
      atLineStart = true;
      continue;
    }

    atLineStart = false;

    // 2. Skip inline code spans with matching backtick run length.
    if (ch === '`') {
      let tickLen = 1;
      while (i + tickLen < len && source[i + tickLen] === '`') tickLen += 1;
      const needle = '`'.repeat(tickLen);
      let search = i + tickLen;
      let closed = -1;
      while (search < len) {
        const idx = source.indexOf(needle, search);
        if (idx === -1) break;
        const beforeOk = idx === 0 || source[idx - 1] !== '`';
        const afterOk = idx + tickLen >= len || source[idx + tickLen] !== '`';
        if (beforeOk && afterOk) {
          closed = idx + tickLen;
          break;
        }
        search = idx + 1;
      }
      if (closed !== -1) {
        i = closed;
        continue;
      }
      i += tickLen;
      continue;
    }

    // 3. Skip inline/display math (`$$...$$`, `\[...\]`, `\(...\)`, guarded `$...$`).
    if (ch === '$' || (ch === '\\' && (source[i + 1] === '(' || source[i + 1] === '['))) {
      const prevChar = i > 0 ? source[i - 1] : undefined;
      const iMath = inlineChatMath(source.slice(i), prevChar);
      if (iMath) {
        i += iMath.raw.length;
        continue;
      }
    }

    // 4. Skip escaped characters.
    if (ch === '\\') {
      i += 2;
      continue;
    }

    // 5. Inspect `[...]` candidates.
    if (ch === '[') {
      // Do not parse image alt (`![...]`) or structured mentions (`@[...]`).
      const prev = i > 0 ? source[i - 1] : '';
      if (prev === '!' || prev === '@') {
        i += 1;
        continue;
      }
      const closeIdx = source.indexOf(']', i + 1);
      if (closeIdx === -1) {
        i += 1;
        continue;
      }
      const inner = source.slice(i + 1, closeIdx);
      if (inner.includes('\n') || inner.includes('\r') || inner.includes('[')) {
        i += 1;
        continue;
      }
      // Do not hijack Markdown links `[p.14](https://...)`.
      if (source[closeIdx + 1] === '(') {
        i = closeIdx + 1;
        continue;
      }
      const parsed = parseCitationInner(inner);
      if (parsed) {
        matches.push({
          raw: source.slice(i, closeIdx + 1),
          start: i,
          end: closeIdx + 1,
          page: parsed.page,
          ...(parsed.endPage !== undefined ? { endPage: parsed.endPage } : {}),
          ...(parsed.fileName !== undefined ? { fileName: parsed.fileName } : {}),
          label: parsed.label,
        });
        i = closeIdx + 1;
        continue;
      }
    }

    i += 1;
  }

  return matches;
}
