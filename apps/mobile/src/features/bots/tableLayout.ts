/**
 * Deterministic column-width calculator for mobile Markdown tables.
 *
 * Goals:
 * - Narrow tables (natural width <= containerWidth) expand proportionally to
 *   fill 100% of the card width so there is no awkward empty right margin or
 *   truncated horizontal row divider.
 * - Wide tables (natural width > containerWidth) keep consistent per-column
 *   widths shared across the header and every data row so columns align
 *   cleanly while enabling smooth horizontal scrolling.
 * - Compact index columns (e.g. `#`, `1`, `2`) stay narrow instead of wasting
 *   horizontal space, while CJK full-width characters are weighted realistically.
 */

export interface MarkdownTableLayout {
  columnWidths: number[];
  totalWidth: number;
  overflows: boolean;
}

const CELL_HORIZONTAL_PADDING = 24; // 12px left + 12px right
const CELL_WIDTH_HEADROOM = 6; // Subpixel/kerning/semibold safety headroom to prevent single-letter wraps
const MIN_NARROW_COL_WIDTH = 44;
const MIN_TEXT_COL_WIDTH = 76;
const MAX_COL_WIDTH = 260;

function stripInlineMarkdown(text: string): string {
  return text
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .trim();
}

/**
 * Estimates rendered visual width in pixels at 13px proportional font size
 * (accounting for wider Latin glyphs such as m/w/M/W and uppercase letters).
 */
function estimateTextVisualWidth(raw: string): number {
  const clean = stripInlineMarkdown(raw);
  if (!clean) return 0;
  let units = 0;
  for (const ch of clean) {
    const code = ch.codePointAt(0) ?? 0;
    // CJK Unified Ideographs, Hiragana, Katakana, Hangul, Fullwidth forms
    if (
      (code >= 0x3000 && code <= 0x9fff) ||
      (code >= 0xac00 && code <= 0xd7af) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      units += 13.5;
    } else if (ch === 'M' || ch === 'W') {
      units += 11.5;
    } else if (ch === 'm' || ch === 'w') {
      units += 10.5;
    } else if (code >= 0x41 && code <= 0x5a) {
      units += 9.0;
    } else {
      units += 7.8;
    }
  }
  return Math.ceil(units);
}

function estimateMaxTokenPx(raw: string): number {
  const clean = stripInlineMarkdown(raw);
  let maxPx = 0;
  for (const token of clean.split(/\s+/)) {
    if (!token || !/^[!-~]+$/.test(token)) continue;
    const px = estimateTextVisualWidth(token);
    if (px > maxPx) maxPx = px;
  }
  return maxPx;
}

export function computeMarkdownTableLayout(
  headers: readonly string[],
  rows: readonly (readonly string[])[],
  containerWidth: number,
): MarkdownTableLayout {
  const colCount = headers.length;
  if (colCount === 0) {
    return { columnWidths: [], totalWidth: 0, overflows: false };
  }

  const naturalWidths: number[] = [];
  const isCompactIndexCol: boolean[] = [];

  for (let c = 0; c < colCount; c++) {
    let maxTextPx = estimateTextVisualWidth(headers[c] ?? '');
    let maxTokenPx = estimateMaxTokenPx(headers[c] ?? '');
    let maxCleanLen = stripInlineMarkdown(headers[c] ?? '').length;
    for (let r = 0; r < rows.length; r++) {
      const cell = rows[r]?.[c] ?? '';
      const px = estimateTextVisualWidth(cell);
      const tokenPx = estimateMaxTokenPx(cell);
      const len = stripInlineMarkdown(cell).length;
      if (px > maxTextPx) maxTextPx = px;
      if (tokenPx > maxTokenPx) maxTokenPx = tokenPx;
      if (len > maxCleanLen) maxCleanLen = len;
    }
    const compact = maxCleanLen <= 3 && maxTextPx <= 32;
    isCompactIndexCol.push(compact);
    const cellExtra = CELL_HORIZONTAL_PADDING + CELL_WIDTH_HEADROOM;
    const minW = compact ? MIN_NARROW_COL_WIDTH : Math.max(MIN_TEXT_COL_WIDTH, Math.min(180, maxTokenPx + cellExtra));
    naturalWidths.push(Math.max(minW, Math.min(MAX_COL_WIDTH, maxTextPx + cellExtra)));
  }

  const naturalTotal = naturalWidths.reduce((sum, w) => sum + w, 0);
  const safeContainer = Math.max(0, Math.floor(containerWidth));

  if (safeContainer <= 0 || naturalTotal >= safeContainer) {
    return {
      columnWidths: naturalWidths,
      totalWidth: naturalTotal,
      overflows: safeContainer > 0 && naturalTotal > safeContainer,
    };
  }

  // Narrow table: distribute surplus width across non-compact columns (or all columns if all compact)
  // so the table cleanly fills 100% of the card width.
  const surplus = safeContainer - naturalTotal;
  const flexIndices = naturalWidths.map((_, idx) => idx).filter((idx) => !isCompactIndexCol[idx]);
  const targetIndices = flexIndices.length > 0 ? flexIndices : naturalWidths.map((_, idx) => idx);
  const weightSum = targetIndices.reduce((sum, idx) => sum + naturalWidths[idx]!, 0) || targetIndices.length;

  const expanded = [...naturalWidths];
  let distributed = 0;
  for (let i = 0; i < targetIndices.length; i++) {
    const idx = targetIndices[i]!;
    const share =
      i === targetIndices.length - 1 ? surplus - distributed : Math.floor((surplus * naturalWidths[idx]!) / weightSum);
    expanded[idx] = naturalWidths[idx]! + share;
    distributed += share;
  }

  return {
    columnWidths: expanded,
    totalWidth: safeContainer,
    overflows: false,
  };
}
