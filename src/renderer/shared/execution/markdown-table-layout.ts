/**
 * Deterministic column-width estimator and CSV serializer for Desktop GFM tables.
 *
 * Ensures short headers and indivisible tokens (domains, prices, ISO dates) retain
 * readable minimum widths so multi-column tables activate horizontal scrolling instead
 * of being crushed into vertical character strips inside fixed-measure prose columns.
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

function estimateVisualPx(text: string): number {
  let units = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      (code >= 0x3000 && code <= 0x9fff) ||
      (code >= 0xac00 && code <= 0xd7af) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      units += 13.5;
    } else if (code >= 0x41 && code <= 0x5a) {
      units += 8.6;
    } else {
      units += 7.6;
    }
  }
  return Math.ceil(units);
}

/**
 * Estimates the widest indivisible Latin/numeric/domain/price token inside a cell
 * (e.g. `filmwits.com`, `$12.08`, `2026-12-08`) so column sizing prevents mid-token slicing.
 */
function estimateMaxTokenPx(cleanText: string): number {
  let maxPx = 0;
  for (const token of cleanText.split(/\s+/)) {
    if (!token) continue;
    if (/^[!-~]+$/.test(token)) {
      const px = estimateVisualPx(token);
      if (px > maxPx) maxPx = px;
    }
  }
  return maxPx;
}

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
    const headerPx = estimateVisualPx(cleanHeader);
    let maxCellPx = headerPx;
    let maxTokenPx = estimateMaxTokenPx(cleanHeader);

    for (let r = 0; r < rows.length; r += 1) {
      const cleanCell = stripInlineMarkdownForMetrics(rows[r]?.[c] ?? '');
      const cellPx = estimateVisualPx(cleanCell);
      if (cellPx > maxCellPx) maxCellPx = cellPx;
      const tokenPx = estimateMaxTokenPx(cleanCell);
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

function escapeCsvField(raw: string): string {
  const clean = stripInlineMarkdownForMetrics(raw);
  if (/[",\r\n]/.test(clean)) {
    return `"${clean.replaceAll('"', '""')}"`;
  }
  return clean;
}

export function serializeTableToCsv(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  const lines = [headers.map(escapeCsvField).join(',')];
  for (const row of rows) {
    lines.push(headers.map((_, idx) => escapeCsvField(row[idx] ?? '')).join(','));
  }
  return lines.join('\n');
}
