import type { ProjectCsvPreview } from '../../../shared/projects';

const MAX_CSV_PREVIEW_ROWS = 400;
const MAX_CSV_PREVIEW_COLS = 40;

/**
 * Lightweight RFC-4180 CSV/TSV parser bounded for interactive table rendering.
 */
export function parseDelimitedPreview(content: string, delimiter: ',' | '\t' = ','): ProjectCsvPreview {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let totalRows = 0;
  let colsTruncated = false;

  const pushRow = () => {
    row.push(field);
    field = '';
    if (row.some((cell) => cell.trim() !== '')) {
      totalRows += 1;
      if (row.length > MAX_CSV_PREVIEW_COLS) {
        colsTruncated = true;
      }
      if (rows.length <= MAX_CSV_PREVIEW_ROWS) {
        rows.push(row.slice(0, MAX_CSV_PREVIEW_COLS));
      }
    }
    row = [];
  };

  for (let i = 0; i < content.length; i++) {
    const ch = content[i];
    if (inQuotes) {
      if (ch === '"') {
        if (content[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = '';
    } else if (ch === '\n') {
      pushRow();
    } else if (ch === '\r') {
      if (content[i + 1] === '\n') i += 1;
      pushRow();
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    pushRow();
  }

  const headers = rows[0] ?? [];
  const dataRows = rows.slice(1);
  return {
    headers,
    rows: dataRows,
    totalRows: Math.max(0, totalRows - 1),
    truncated: colsTruncated || totalRows - 1 > dataRows.length,
  };
}
