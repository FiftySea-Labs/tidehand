/**
 * Cross-platform deterministic column-width estimator and CSV serializer for GFM tables.
 *
 * Unifies inline Markdown metric stripping, CJK/Latin proportional character width
 * estimation, indivisible token protection (domains, prices, ISO dates), and
 * platform-tuned Desktop & Mobile table layout planners.
 */

export type TableAlign = 'left' | 'center' | 'right' | null;

export interface DesktopTableColumnSpec {
  minWidth: number;
  nowrapHeader: boolean;
}

export interface DesktopTableLayoutPlan {
  columns: DesktopTableColumnSpec[];
  minTableWidth: number;
}

export interface MarkdownTableLayout {
  columnWidths: number[];
  totalWidth: number;
  overflows: boolean;
}

export interface TableCharWidthProfile {
  readonly cjk: number;
  readonly wideUpper: number;
  readonly wideLower: number;
  readonly upper: number;
  readonly regular: number;
}

export const DESKTOP_TABLE_CHAR_WIDTH_PROFILE: TableCharWidthProfile = Object.freeze({
  cjk: 13.5,
  wideUpper: 8.6,
  wideLower: 7.6,
  upper: 8.6,
  regular: 7.6,
});

/**
 * Tuned 13pt proportional character width profile for Mobile tables (PR #521),
 * ensuring words like "Completed" remain single-line on 393pt iPhone viewports.
 */
export const MOBILE_TABLE_CHAR_WIDTH_PROFILE: TableCharWidthProfile = Object.freeze({
  cjk: 13.5,
  wideUpper: 11.5,
  wideLower: 10.5,
  upper: 9.0,
  regular: 7.8,
});

const MOBILE_CELL_HORIZONTAL_PADDING = 24; // 12px left + 12px right
const MOBILE_CELL_WIDTH_HEADROOM = 6; // Subpixel/kerning/semibold safety headroom
const MOBILE_MIN_NARROW_COL_WIDTH = 44;
const MOBILE_MIN_TEXT_COL_WIDTH = 76;
const MOBILE_MAX_COL_WIDTH = 260;

/**
 * Strips inline Markdown syntax for visual column-width measurement and CSV export.
 */
export function stripInlineMarkdownForMetrics(raw: string): string {
  return raw
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, '$1')
    .replace(/(?<!\w)_([^_\n]+)_(?!\w)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Estimates rendered visual width in pixels for plain text using the supplied character profile.
 */
export function estimateTableVisualPx(
  cleanText: string,
  profile: TableCharWidthProfile = DESKTOP_TABLE_CHAR_WIDTH_PROFILE,
): number {
  if (!cleanText) return 0;
  let units = 0;
  for (const ch of cleanText) {
    const code = ch.codePointAt(0) ?? 0;
    // CJK Unified Ideographs, Hiragana, Katakana, Hangul, Fullwidth forms
    if (
      (code >= 0x3000 && code <= 0x9fff) ||
      (code >= 0xac00 && code <= 0xd7af) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      units += profile.cjk;
    } else if (ch === 'M' || ch === 'W') {
      units += profile.wideUpper;
    } else if (ch === 'm' || ch === 'w') {
      units += profile.wideLower;
    } else if (code >= 0x41 && code <= 0x5a) {
      units += profile.upper;
    } else {
      units += profile.regular;
    }
  }
  return Math.ceil(units);
}

/**
 * Estimates the widest indivisible Latin/numeric/domain/price token inside a cell
 * (e.g. `filmwits.com`, `$12.08`, `2026-12-08`) so column sizing prevents mid-token slicing.
 */
export function estimateTableMaxTokenPx(
  cleanText: string,
  profile: TableCharWidthProfile = DESKTOP_TABLE_CHAR_WIDTH_PROFILE,
): number {
  let maxPx = 0;
  for (const token of cleanText.split(/\s+/)) {
    if (!token || !/^[!-~]+$/.test(token)) continue;
    const px = estimateTableVisualPx(token, profile);
    if (px > maxPx) maxPx = px;
  }
  return maxPx;
}

/**
 * Computes minimum column widths and header-wrap hints for Desktop GFM tables so
 * multi-column tables activate horizontal scrolling rather than crushing columns.
 */
export function computeDesktopTableLayout(
  headers: readonly string[],
  rows: readonly (readonly string[])[],
): DesktopTableLayoutPlan {
  const colCount = headers.length;
  if (colCount === 0) return { columns: [], minTableWidth: 0 };

  const CELL_PAD_X = 24;
  const columns: DesktopTableColumnSpec[] = [];
  let minTableWidth = 0;

  for (let c = 0; c < colCount; c += 1) {
    const cleanHeader = stripInlineMarkdownForMetrics(headers[c] ?? '');
    const headerPx = estimateTableVisualPx(cleanHeader, DESKTOP_TABLE_CHAR_WIDTH_PROFILE);
    let maxCellPx = headerPx;
    let maxTokenPx = estimateTableMaxTokenPx(cleanHeader, DESKTOP_TABLE_CHAR_WIDTH_PROFILE);

    for (let r = 0; r < rows.length; r += 1) {
      const cleanCell = stripInlineMarkdownForMetrics(rows[r]?.[c] ?? '');
      const cellPx = estimateTableVisualPx(cleanCell, DESKTOP_TABLE_CHAR_WIDTH_PROFILE);
      if (cellPx > maxCellPx) maxCellPx = cellPx;
      const tokenPx = estimateTableMaxTokenPx(cleanCell, DESKTOP_TABLE_CHAR_WIDTH_PROFILE);
      if (tokenPx > maxTokenPx) maxTokenPx = tokenPx;
    }

    const headerFloor = Math.min(148, headerPx + CELL_PAD_X);
    const tokenFloor = Math.min(188, maxTokenPx + CELL_PAD_X);
    const contentDesired =
      maxCellPx <= 128
        ? Math.max(64, maxCellPx + CELL_PAD_X)
        : maxCellPx <= 240
          ? Math.min(196, Math.max(128, Math.ceil(maxCellPx * 0.78) + CELL_PAD_X))
          : Math.min(256, Math.max(176, Math.ceil(maxCellPx * 0.52) + CELL_PAD_X));

    const minWidth = Math.max(56, headerFloor, tokenFloor, contentDesired);
    const nowrapHeader = headerPx + CELL_PAD_X <= 148;
    columns.push({ minWidth, nowrapHeader });
    minTableWidth += minWidth;
  }

  return { columns, minTableWidth };
}

/**
 * Deterministic column-width calculator for Mobile Markdown tables.
 *
 * - Narrow tables (natural width <= containerWidth) expand proportionally to fill 100%.
 * - Wide tables (natural width > containerWidth) keep aligned per-column widths and overflow cleanly.
 * - Compact index columns (`#`, `1`, `2`) stay narrow while CJK and wide Latin glyphs are weighted realistically.
 */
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
  const minWidths: number[] = [];
  const isCompactIndexCol: boolean[] = [];

  for (let c = 0; c < colCount; c += 1) {
    const cleanHeader = stripInlineMarkdownForMetrics(headers[c] ?? '');
    let maxTextPx = estimateTableVisualPx(cleanHeader, MOBILE_TABLE_CHAR_WIDTH_PROFILE);
    let maxTokenPx = estimateTableMaxTokenPx(cleanHeader, MOBILE_TABLE_CHAR_WIDTH_PROFILE);
    let maxCleanLen = cleanHeader.length;
    for (let r = 0; r < rows.length; r += 1) {
      const cleanCell = stripInlineMarkdownForMetrics(rows[r]?.[c] ?? '');
      const px = estimateTableVisualPx(cleanCell, MOBILE_TABLE_CHAR_WIDTH_PROFILE);
      const tokenPx = estimateTableMaxTokenPx(cleanCell, MOBILE_TABLE_CHAR_WIDTH_PROFILE);
      const len = cleanCell.length;
      if (px > maxTextPx) maxTextPx = px;
      if (tokenPx > maxTokenPx) maxTokenPx = tokenPx;
      if (len > maxCleanLen) maxCleanLen = len;
    }
    const compact = maxCleanLen <= 3 && maxTextPx <= 32;
    isCompactIndexCol.push(compact);
    const cellExtra = MOBILE_CELL_HORIZONTAL_PADDING + MOBILE_CELL_WIDTH_HEADROOM;
    const minW = compact
      ? MOBILE_MIN_NARROW_COL_WIDTH
      : Math.max(MOBILE_MIN_TEXT_COL_WIDTH, Math.min(180, maxTokenPx + cellExtra));
    minWidths.push(minW);
    naturalWidths.push(Math.max(minW, Math.min(MOBILE_MAX_COL_WIDTH, maxTextPx + cellExtra)));
  }

  const naturalTotal = naturalWidths.reduce((sum, w) => sum + w, 0);
  const safeContainer = Math.max(0, Math.floor(containerWidth));

  // Two-column tables on mobile fit cleanly inside the viewport whenever both columns can
  // stay above their indivisible-token minimums, adapting directionally for key/value and
  // wide-left/compact-right layouts while preserving horizontal scroll for unbreakable tokens.
  if (colCount === 2 && safeContainer >= 240 && naturalTotal > safeContainer) {
    const min0 = minWidths[0]!;
    const min1 = minWidths[1]!;
    if (min0 + min1 <= safeContainer) {
      if (naturalWidths[1]! <= Math.floor(safeContainer * 0.35)) {
        const col1 = Math.max(min1, naturalWidths[1]!);
        const col0 = safeContainer - col1;
        if (col0 >= min0) {
          return {
            columnWidths: [col0, col1],
            totalWidth: safeContainer,
            overflows: false,
          };
        }
      } else {
        const labelCap = Math.max(MOBILE_MIN_TEXT_COL_WIDTH, Math.floor(safeContainer * 0.42));
        const col0 = Math.max(min0, Math.min(naturalWidths[0]!, labelCap));
        const col1 = safeContainer - col0;
        if (col1 >= Math.max(140, min1)) {
          return {
            columnWidths: [col0, col1],
            totalWidth: safeContainer,
            overflows: false,
          };
        }
      }
    }
  }

  if (safeContainer <= 0 || naturalTotal >= safeContainer) {
    return {
      columnWidths: naturalWidths,
      totalWidth: naturalTotal,
      overflows: safeContainer > 0 && naturalTotal > safeContainer,
    };
  }

  const surplus = safeContainer - naturalTotal;
  const flexIndices = naturalWidths.map((_, idx) => idx).filter((idx) => !isCompactIndexCol[idx]);
  const targetIndices = flexIndices.length > 0 ? flexIndices : naturalWidths.map((_, idx) => idx);
  const weightSum = targetIndices.reduce((sum, idx) => sum + naturalWidths[idx]!, 0) || targetIndices.length;

  const expanded = [...naturalWidths];
  let distributed = 0;
  for (let i = 0; i < targetIndices.length; i += 1) {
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

function escapeCsvField(raw: string): string {
  const clean = stripInlineMarkdownForMetrics(raw);
  if (/[",\r\n]/.test(clean)) {
    return `"${clean.replaceAll('"', '""')}"`;
  }
  return clean;
}

/**
 * Serializes a GFM table's headers and rows into RFC-4180 CSV text with inline Markdown stripped.
 */
export function serializeTableToCsv(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  const lines = [headers.map(escapeCsvField).join(',')];
  for (const row of rows) {
    lines.push(headers.map((_, idx) => escapeCsvField(row[idx] ?? '')).join(','));
  }
  return lines.join('\n');
}
