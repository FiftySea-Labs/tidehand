/**
 * Cross-platform pure Markdown editing commands shared by Desktop (CodeMirror 6)
 * and Mobile (`<TextInput>` with selection tracking).
 *
 * Every command takes `(doc, from, to, ...)` and returns a lossless `MarkdownTextEdit`
 * containing the updated full document string, minimal changed span, and next selection.
 */

export interface MarkdownTextEdit {
  text: string;
  /** Minimal changed range in the original document for efficient CodeMirror transactions. */
  changeFrom: number;
  changeTo: number;
  insertedText: string;
  selectionStart: number;
  selectionEnd: number;
}

export type InlineFormatMarker = '**' | '*' | '~~' | '`' | '==';
export type LinePrefixKind = 'bullet' | 'ordered' | 'task' | 'quote';
export type TableColumnAlign = 'left' | 'center' | 'right';

export interface ParsedGfmTable {
  headers: string[];
  alignments: TableColumnAlign[];
  rows: string[][];
}

function makeEdit(
  doc: string,
  changeFrom: number,
  changeTo: number,
  insertedText: string,
  selectionStart: number,
  selectionEnd: number,
): MarkdownTextEdit {
  const text = `${doc.slice(0, changeFrom)}${insertedText}${doc.slice(changeTo)}`;
  return {
    text,
    changeFrom,
    changeTo,
    insertedText,
    selectionStart,
    selectionEnd,
  };
}

function isExactSingleAsteriskAt(doc: string, idx: number): boolean {
  if (doc[idx] !== '*') return false;
  const prevIsStar = idx > 0 && doc[idx - 1] === '*';
  const nextIsStar = idx + 1 < doc.length && doc[idx + 1] === '*';
  // True for `*x*` or `***x***` (single star boundary on outer/inner side), false for plain `**x**`.
  if (!prevIsStar && !nextIsStar) return true;
  if (prevIsStar && nextIsStar) return true;
  return false;
}

function hasOuterMarker(doc: string, from: number, to: number, marker: InlineFormatMarker): boolean {
  const len = marker.length;
  if (from < len || to + len > doc.length) return false;
  if (doc.slice(from - len, from) !== marker || doc.slice(to, to + len) !== marker) return false;
  if (marker === '*') {
    // Do not confuse `**bold**` with `*italic*` unless wrapped in `***both***`.
    const beforeIsStar = from - 2 >= 0 && doc[from - 2] === '*';
    const afterIsStar = to + 1 < doc.length && doc[to + 1] === '*';
    if (beforeIsStar && afterIsStar) {
      const tripleBefore = from - 3 >= 0 && doc[from - 3] === '*';
      const tripleAfter = to + 2 < doc.length && doc[to + 2] === '*';
      return tripleBefore && tripleAfter;
    }
    return isExactSingleAsteriskAt(doc, from - 1) && isExactSingleAsteriskAt(doc, to);
  }
  return true;
}

function hasInnerMarker(selected: string, marker: InlineFormatMarker): boolean {
  const len = marker.length;
  if (selected.length < len * 2) return false;
  if (!selected.startsWith(marker) || !selected.endsWith(marker)) return false;
  if (marker === '*') {
    // Avoid stripping `**bold**` when toggling `*italic*`, while allowing `***bold italic***`.
    const startsDouble = selected.startsWith('**');
    const endsDouble = selected.endsWith('**');
    if (startsDouble && endsDouble) {
      return selected.startsWith('***') && selected.endsWith('***') && selected.length >= 6;
    }
  }
  return true;
}

/**
 * Toggles inline Markdown formatting (`**`, `*`, `~~`, `` ` ``, `==`) around the active selection
 * or caret. Unwraps existing formatting instead of stacking duplicate markers.
 */
export function toggleInlineFormat(
  doc: string,
  rawFrom: number,
  rawTo: number,
  marker: InlineFormatMarker,
  placeholder = 'text',
): MarkdownTextEdit {
  const from = Math.max(0, Math.min(rawFrom, rawTo, doc.length));
  const to = Math.max(from, Math.min(Math.max(rawFrom, rawTo), doc.length));
  const mLen = marker.length;
  const selected = doc.slice(from, to);

  // Case 1: Selection is immediately surrounded by the marker -> unwrap outer markers.
  if (hasOuterMarker(doc, from, to, marker)) {
    return makeEdit(doc, from - mLen, to + mLen, selected, from - mLen, to - mLen);
  }

  // Case 2: Selection itself starts & ends with the marker -> unwrap inner markers.
  if (selected.length > 0 && hasInnerMarker(selected, marker)) {
    const inner = selected.slice(mLen, selected.length - mLen);
    return makeEdit(doc, from, to, inner, from, from + inner.length);
  }

  // Case 3: Collapsed caret sitting inside an already-formatted inline span on the same line -> unwrap it.
  if (from === to) {
    const lineStart = doc.lastIndexOf('\n', Math.max(0, from - 1)) + 1;
    const rawLineEnd = doc.indexOf('\n', from);
    const lineEnd = rawLineEnd < 0 ? doc.length : rawLineEnd;
    const before = doc.slice(lineStart, from);
    const after = doc.slice(from, lineEnd);
    const openIdx = before.lastIndexOf(marker);
    const closeIdx = after.indexOf(marker);
    if (openIdx >= 0 && closeIdx >= 0) {
      const absOpen = lineStart + openIdx;
      const absClose = from + closeIdx;
      const inner = doc.slice(absOpen + mLen, absClose);
      const validSingleStar =
        marker !== '*' ||
        (!doc.slice(absOpen, absOpen + 2).startsWith('**') && !doc.slice(absClose, absClose + 2).startsWith('**'));
      if (validSingleStar && inner.length > 0 && !inner.includes(marker)) {
        const nextCaret = from - mLen;
        return makeEdit(doc, absOpen, absClose + mLen, inner, nextCaret, nextCaret);
      }
    }
  }

  // Case 4: Wrap selection (or insert placeholder when selection is empty).
  const body = selected || placeholder;
  const inserted = `${marker}${body}${marker}`;
  return makeEdit(doc, from, to, inserted, from + mLen, from + mLen + body.length);
}

function getLineSpanRange(doc: string, rawFrom: number, rawTo: number): { blockFrom: number; blockTo: number } {
  const from = Math.max(0, Math.min(rawFrom, rawTo, doc.length));
  const to = Math.max(from, Math.min(Math.max(rawFrom, rawTo), doc.length));
  const blockFrom = doc.lastIndexOf('\n', Math.max(0, from - 1)) + 1;
  // If selection ends right at the beginning of a subsequent line (to > from && doc[to - 1] === '\n'),
  // keep the trailing line excluded like standard editors.
  const effectiveTo = to > from && doc[to - 1] === '\n' ? to - 1 : to;
  const nextNl = doc.indexOf('\n', effectiveTo);
  const blockTo = nextNl < 0 ? doc.length : nextNl;
  return { blockFrom, blockTo };
}

/**
 * Toggles or replaces ATX headings (`#`..`######`) across every line touched by the selection.
 * If all non-empty lines already match `level`, removes the heading prefix; otherwise replaces
 * any existing `#` prefix with the target level.
 */
export function toggleHeading(
  doc: string,
  rawFrom: number,
  rawTo: number,
  level: 1 | 2 | 3 | 4 | 5 | 6,
): MarkdownTextEdit {
  const { blockFrom, blockTo } = getLineSpanRange(doc, rawFrom, rawTo);
  const lines = doc.slice(blockFrom, blockTo).split('\n');
  const targetPrefix = `${'#'.repeat(level)} `;
  const nonEmpty = lines.filter((l) => l.trim().length > 0);
  const allMatchTarget =
    nonEmpty.length > 0 &&
    nonEmpty.every((l) => {
      const m = l.match(/^(\s*)(#{1,6})\s+/);
      return m?.[2]?.length === level;
    });

  const updated = lines.map((line) => {
    const existing = line.match(/^(\s*)(#{1,6})\s+(.*)$/);
    if (allMatchTarget) {
      return existing ? `${existing[1]}${existing[3]}` : line;
    }
    if (existing) {
      return `${existing[1]}${targetPrefix}${existing[3]}`;
    }
    const lead = line.match(/^(\s*)(.*)$/);
    return `${lead?.[1] ?? ''}${targetPrefix}${lead?.[2] ?? ''}`;
  });

  const inserted = updated.join('\n');
  const nextPos = blockFrom + inserted.length;
  return makeEdit(doc, blockFrom, blockTo, inserted, nextPos, nextPos);
}

const BULLET_RE = /^(\s*)([-*+])\s+(.*)$/;
const TASK_RE = /^(\s*)([-*+])\s+\[([ xX])\]\s+(.*)$/;
const ORDERED_RE = /^(\s*)(\d+)\.\s+(.*)$/;
const QUOTE_RE = /^(\s*)>\s?(.*)$/;

/**
 * Toggles bullet (`- `), ordered (`1. `), task (`- [ ] `), or blockquote (`> `) prefixes
 * cleanly across single or multi-line selections.
 */
export function toggleLineListPrefix(
  doc: string,
  rawFrom: number,
  rawTo: number,
  kind: LinePrefixKind,
): MarkdownTextEdit {
  const { blockFrom, blockTo } = getLineSpanRange(doc, rawFrom, rawTo);
  const lines = doc.slice(blockFrom, blockTo).split('\n');
  const nonEmpty = lines.filter((l) => l.trim().length > 0);

  const matchesKind = (line: string): boolean => {
    if (kind === 'task') return TASK_RE.test(line);
    if (kind === 'bullet') return BULLET_RE.test(line) && !TASK_RE.test(line);
    if (kind === 'ordered') return ORDERED_RE.test(line);
    return QUOTE_RE.test(line);
  };

  const allAlreadyTarget = nonEmpty.length > 0 && nonEmpty.every(matchesKind);
  let orderNum = 1;

  const updated = lines.map((line) => {
    if (lines.length > 1 && line.trim().length === 0) return line;

    if (kind === 'quote') {
      const qm = line.match(QUOTE_RE);
      if (allAlreadyTarget) return qm ? `${qm[1]}${qm[2]}` : line;
      if (qm) return line;
      return `> ${line}`;
    }

    // For list kinds (bullet / ordered / task), strip any mutually-exclusive list prefix first.
    const tm = line.match(TASK_RE);
    const bm = !tm ? line.match(BULLET_RE) : null;
    const om = !tm && !bm ? line.match(ORDERED_RE) : null;
    const indent = tm?.[1] ?? bm?.[1] ?? om?.[1] ?? line.match(/^(\s*)/)?.[1] ?? '';
    const rest = tm?.[4] ?? bm?.[3] ?? om?.[3] ?? line.slice(indent.length);

    if (allAlreadyTarget) {
      return `${indent}${rest}`;
    }
    if (kind === 'task') return `${indent}- [ ] ${rest}`;
    if (kind === 'bullet') return `${indent}- ${rest}`;
    const num = orderNum++;
    return `${indent}${num}. ${rest}`;
  });

  const inserted = updated.join('\n');
  const nextEnd = blockFrom + inserted.length;
  return makeEdit(doc, blockFrom, blockTo, inserted, lines.length > 1 ? blockFrom : nextEnd, nextEnd);
}

/**
 * Inserts a Markdown link `[label](url)` at the active selection/caret.
 */
export function insertMarkdownLink(
  doc: string,
  rawFrom: number,
  rawTo: number,
  url = 'https://',
  labelPlaceholder = 'link text',
): MarkdownTextEdit {
  const from = Math.max(0, Math.min(rawFrom, rawTo, doc.length));
  const to = Math.max(from, Math.min(Math.max(rawFrom, rawTo), doc.length));
  const selected = doc.slice(from, to);
  const label = selected || labelPlaceholder;
  const inserted = `[${label}](${url})`;
  if (selected) {
    // Select the URL placeholder so the user can immediately type or paste a URL.
    const urlStart = from + label.length + 3;
    return makeEdit(doc, from, to, inserted, urlStart, urlStart + url.length);
  }
  return makeEdit(doc, from, to, inserted, from + 1, from + 1 + label.length);
}

const HTTP_URL_RE = /^https?:\/\/[^\s<>]+$/i;

/**
 * When text is selected and the user pastes an `http(s)://` URL, automatically converts it to
 * `[selected](url)` unless the selection itself is already a URL or contains line breaks.
 */
export function pasteUrlOverSelection(
  doc: string,
  rawFrom: number,
  rawTo: number,
  pastedText: string,
): MarkdownTextEdit | null {
  const from = Math.max(0, Math.min(rawFrom, rawTo, doc.length));
  const to = Math.max(from, Math.min(Math.max(rawFrom, rawTo), doc.length));
  if (to <= from) return null;
  const cleanUrl = pastedText.trim();
  if (!HTTP_URL_RE.test(cleanUrl)) return null;
  const selected = doc.slice(from, to);
  if (!selected.trim() || selected.includes('\n') || HTTP_URL_RE.test(selected.trim())) return null;
  const inserted = `[${selected}](${cleanUrl})`;
  return makeEdit(doc, from, to, inserted, from + inserted.length, from + inserted.length);
}

/**
 * Inserts a fenced code block around the active selection or at the caret.
 */
export function insertCodeBlock(doc: string, rawFrom: number, rawTo: number, lang = ''): MarkdownTextEdit {
  const from = Math.max(0, Math.min(rawFrom, rawTo, doc.length));
  const to = Math.max(from, Math.min(Math.max(rawFrom, rawTo), doc.length));
  const selected = doc.slice(from, to);
  const needsLeadingNl = from > 0 && doc[from - 1] !== '\n';
  const needsTrailingNl = to < doc.length && doc[to] !== '\n';
  const prefix = `${needsLeadingNl ? '\n' : ''}\`\`\`${lang}\n`;
  const suffix = `\n\`\`\`${needsTrailingNl ? '\n' : ''}`;
  const inserted = `${prefix}${selected}${suffix}`;
  const caretPos = from + prefix.length;
  return makeEdit(doc, from, to, inserted, caretPos, caretPos + selected.length);
}

/**
 * Inserts a display math block (`$$\n...\n$$`) around the active selection or at the caret.
 */
export function insertMathBlock(doc: string, rawFrom: number, rawTo: number): MarkdownTextEdit {
  const from = Math.max(0, Math.min(rawFrom, rawTo, doc.length));
  const to = Math.max(from, Math.min(Math.max(rawFrom, rawTo), doc.length));
  const selected = doc.slice(from, to);
  const needsLeadingNl = from > 0 && doc[from - 1] !== '\n';
  const needsTrailingNl = to < doc.length && doc[to] !== '\n';
  const prefix = `${needsLeadingNl ? '\n' : ''}$$\n`;
  const suffix = `\n$$${needsTrailingNl ? '\n' : ''}`;
  const inserted = `${prefix}${selected}${suffix}`;
  const caretPos = from + prefix.length;
  return makeEdit(doc, from, to, inserted, caretPos, caretPos + selected.length);
}

/**
 * Splits a single GFM table line into unescaped cells.
 */
function splitGfmTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) trimmed = trimmed.slice(0, -1);
  const cells: string[] = [];
  let cur = '';
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (ch === '\\' && trimmed[i + 1] === '|') {
      cur += '|';
      i += 1;
      continue;
    }
    if (ch === '|') {
      cells.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

function parseDelimiterCell(raw: string): TableColumnAlign | null {
  const s = raw.trim();
  if (!/^:?-{1,}:?$/.test(s)) return null;
  if (s.startsWith(':') && s.endsWith(':')) return 'center';
  if (s.endsWith(':')) return 'right';
  return 'left';
}

/**
 * Parses raw GFM pipe-table Markdown into structured headers, column alignments, and body rows.
 * Returns `null` if the text is not a valid GFM pipe table.
 */
export function parseGfmTable(rawMarkdown: string): ParsedGfmTable | null {
  const lines = rawMarkdown
    .trim()
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2) return null;
  const headerCells = splitGfmTableRow(lines[0]!);
  const delimCells = splitGfmTableRow(lines[1]!);
  if (headerCells.length === 0 || delimCells.length !== headerCells.length) return null;
  const alignments: TableColumnAlign[] = [];
  for (const dc of delimCells) {
    const align = parseDelimiterCell(dc);
    if (!align) return null;
    alignments.push(align);
  }
  const colCount = headerCells.length;
  const rows = lines.slice(2).map((line) => {
    const cells = splitGfmTableRow(line);
    const normalized = cells.slice(0, colCount);
    while (normalized.length < colCount) normalized.push('');
    return normalized;
  });
  return { headers: headerCells, alignments, rows };
}

function escapeTableCell(value: string): string {
  return value.replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').trim();
}

/**
 * Serializes a `ParsedGfmTable` back into clean, canonical GFM pipe-table Markdown.
 */
export function serializeGfmTable(table: ParsedGfmTable): string {
  const colCount = Math.max(1, table.headers.length);
  const headers = Array.from({ length: colCount }, (_, i) => escapeTableCell(table.headers[i] ?? ''));
  const alignments = Array.from({ length: colCount }, (_, i) => {
    const a = table.alignments[i] ?? 'left';
    return a === 'center' ? ':---:' : a === 'right' ? '---:' : ':---';
  });
  const lines = [
    `| ${headers.join(' | ')} |`,
    `| ${alignments.join(' | ')} |`,
    ...table.rows.map((row) => {
      const cells = Array.from({ length: colCount }, (_, i) => escapeTableCell(row[i] ?? ''));
      return `| ${cells.join(' | ')} |`;
    }),
  ];
  return lines.join('\n');
}
