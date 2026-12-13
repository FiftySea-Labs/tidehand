/**
 * Built-in zero-dependency native Office & PDF document tools (`domain: 'docs'`,
 * deferred exposure, P2-6).
 *
 * Reuses TideHand's bundled `fflate` (ZIP) and `pdf-extract.ts` to read and create
 * standard OOXML `.xlsx`, `.docx`, `.pptx` documents and inspect `.pdf` / `.csv` files
 * strictly inside the executor's authorized workspace or Flow isolated output sandbox.
 * Generated documents can be delivered directly via `attach_file`.
 */

import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { dirname, extname, isAbsolute, relative, resolve } from 'node:path';
import { strFromU8, strToU8, zipSync } from 'fflate';
import { z } from 'zod';
import { HostError, type Data, type Execution, type Store } from '../../shared/host';
import { BoundedZipError, extractBoundedZip } from '../policy/bounded-zip';
import type { PrincipalAclPolicy } from '../remote/acl';
import { DEFAULT_FS_READ_TIMEOUT_MS, withFsTimeout } from './fs-async-guard';
import {
  createElectronOffscreenRenderer,
  renderMarkdownToHtml,
  type HtmlOffscreenRenderer,
} from './html-offscreen-renderer';
import { extractPdfText } from './pdf-extract';
import { within } from './skills';
import {
  defineBuiltinTool,
  MAX_LIFECYCLE_INPUT_CHARS,
  parseToolArguments,
  type BuiltinToolSpec,
} from './tool-registry';
import { isSensitiveWorkspacePath, type TurnChanges } from './turn-changes';
import {
  getRunReadFilePaths,
  resolveAuthorizedReadRoots,
  resolveExecutorWorkspace,
  resolveRunReadFileTarget,
  resolveTrustedExternalReadTarget,
  type ReadGrantRow,
} from './workspace-tools';

const MAX_READ_DOC_BYTES = 16 * 1024 * 1024;
const MAX_SHEET_ROWS_RETURNED = 200;
const MAX_SHEET_COLS_RETURNED = 50;

const SECRET_TOKEN_RE =
  /\b(?:sk-[a-zA-Z0-9_-]{16,}|gh[pousr]_[a-zA-Z0-9]{20,}|xox[baprs]-[a-zA-Z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|Bearer\s+[a-zA-Z0-9._-]{16,})\b/g;

function redact(text: string): string {
  return text.replace(SECRET_TOKEN_RE, '[REDACTED]');
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function unescapeXml(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function colIndexToLetters(idx: number): string {
  let n = idx + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function colLettersToIndex(letters: string): number {
  let acc = 0;
  for (let i = 0; i < letters.length; i++) {
    acc = acc * 26 + (letters.charCodeAt(i) - 64);
  }
  return Math.max(0, acc - 1);
}

// ---------------------------------------------------------------------------
// Minimal RFC-4180 CSV parser & standard OOXML (.xlsx / .docx / .pptx) codecs
// ---------------------------------------------------------------------------

function parseCsvRows(text: string, delimiter = ','): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell);
      if (row.some((v) => v.length > 0)) rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

const MAX_OFFICE_ZIP_ENTRIES = 2_000;
const MAX_OFFICE_ENTRY_BYTES = 32 * 1024 * 1024;
const MAX_OFFICE_TOTAL_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
const MAX_OFFICE_COMPRESSION_RATIO = 100;

function extractOfficeZip(
  buffer: Uint8Array,
  formatLabel: 'XLSX' | 'DOCX' | 'PPTX',
  selectEntry: (name: string) => boolean,
): Record<string, Uint8Array> {
  try {
    return extractBoundedZip(buffer, {
      maxEntries: MAX_OFFICE_ZIP_ENTRIES,
      maxTotalCdEntries: MAX_OFFICE_ZIP_ENTRIES,
      maxEntryBytes: MAX_OFFICE_ENTRY_BYTES,
      maxTotalBytes: MAX_OFFICE_TOTAL_UNCOMPRESSED_BYTES,
      maxCompressionRatio: MAX_OFFICE_COMPRESSION_RATIO,
      selectEntry,
      checkUnselectedLimits: false,
      rejectUnsafePaths: true,
    }).files;
  } catch (err) {
    if (err instanceof BoundedZipError) {
      if (
        err.reason === 'too_many_entries' ||
        err.reason === 'entry_too_large' ||
        err.reason === 'expanded_size_exceeded' ||
        err.reason === 'compression_ratio_exceeded' ||
        err.reason === 'size_mismatch'
      ) {
        throw new HostError('DOCUMENT_TOO_LARGE', {
          reason: `${formatLabel} archive rejected: ${err.message}`,
          zipReason: err.reason,
        });
      }
      throw new HostError('INVALID_DOCUMENT', {
        reason: `${formatLabel} archive is invalid: ${err.message}`,
        zipReason: err.reason,
      });
    }
    throw new HostError('INVALID_DOCUMENT', { reason: `Failed to read ${formatLabel} archive.` });
  }
}

function isRelevantXlsxEntry(name: string): boolean {
  return (
    name === 'xl/sharedStrings.xml' ||
    name === 'xl/workbook.xml' ||
    name === 'xl/_rels/workbook.xml.rels' ||
    /^xl\/worksheets\/[^/]+\.xml$/i.test(name)
  );
}

function readXlsxWorkbook(
  buffer: Uint8Array,
  requestedSheet?: string,
): {
  sheets: string[];
  activeSheet: string;
  rows: string[][];
} {
  const files = extractOfficeZip(buffer, 'XLSX', isRelevantXlsxEntry);
  const sharedStrings: string[] = [];
  if (files['xl/sharedStrings.xml']) {
    const sstXml = strFromU8(files['xl/sharedStrings.xml']);
    for (const siMatch of sstXml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) {
      const chunks: string[] = [];
      for (const tMatch of siMatch[1]!.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)) {
        chunks.push(unescapeXml(tMatch[1]!));
      }
      sharedStrings.push(chunks.join(''));
    }
  }

  const relTargets = new Map<string, string>();
  if (files['xl/_rels/workbook.xml.rels']) {
    const relsXml = strFromU8(files['xl/_rels/workbook.xml.rels']);
    for (const rMatch of relsXml.matchAll(/<Relationship\b([^>]*)\/?>/g)) {
      const attrs = rMatch[1] ?? '';
      const idMatch = /\bId="([^"]+)"/.exec(attrs);
      const targetMatch = /\bTarget="([^"]+)"/.exec(attrs);
      if (idMatch?.[1] && targetMatch?.[1]) {
        const rawTarget = targetMatch[1].replace(/^\/+/, '');
        relTargets.set(idMatch[1], rawTarget.startsWith('xl/') ? rawTarget : `xl/${rawTarget}`);
      }
    }
  }

  const sheetEntries: Array<{ name: string; target: string }> = [];
  if (files['xl/workbook.xml']) {
    const wbXml = strFromU8(files['xl/workbook.xml']);
    let idx = 1;
    for (const m of wbXml.matchAll(/<sheet\b([^>]*)\/?>/g)) {
      const attrs = m[1] ?? '';
      const nameMatch = /\bname="([^"]+)"/.exec(attrs);
      if (!nameMatch?.[1]) continue;
      const ridMatch = /\br:id="([^"]+)"/.exec(attrs);
      const resolvedTarget =
        (ridMatch?.[1] ? relTargets.get(ridMatch[1]) : undefined) ?? `xl/worksheets/sheet${idx}.xml`;
      sheetEntries.push({ name: unescapeXml(nameMatch[1]), target: resolvedTarget });
      idx++;
    }
  }
  if (sheetEntries.length === 0) {
    const fallbackTargets = Object.keys(files)
      .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
      .sort();
    fallbackTargets.forEach((t, idx) => sheetEntries.push({ name: `Sheet${idx + 1}`, target: t }));
  }
  if (sheetEntries.length === 0) {
    throw new HostError('INVALID_DOCUMENT', { reason: 'Workbook contains no worksheets.' });
  }

  const chosen = requestedSheet
    ? (sheetEntries.find((s) => s.name.toLowerCase() === requestedSheet.toLowerCase()) ?? sheetEntries[0]!)
    : sheetEntries[0]!;
  const sheetBuf = files[chosen.target];
  if (!sheetBuf) {
    throw new HostError('INVALID_DOCUMENT', { reason: `Worksheet XML "${chosen.target}" not found.` });
  }

  const sheetXml = strFromU8(sheetBuf);
  const rows: string[][] = [];
  for (const rowMatch of sheetXml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    const cells: string[] = [];
    for (const cMatch of rowMatch[1]!.matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)) {
      const attrs = cMatch[1]!;
      const body = cMatch[2]!;
      const refMatch = /r="([A-Z]+)\d+"/.exec(attrs);
      const colIdx = refMatch ? colLettersToIndex(refMatch[1]!) : cells.length;
      const typeMatch = /t="([^"]+)"/.exec(attrs);
      const cellType = typeMatch?.[1];
      let val = '';
      if (cellType === 'inlineStr') {
        const chunks: string[] = [];
        for (const tMatch of body.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)) {
          chunks.push(unescapeXml(tMatch[1]!));
        }
        val = chunks.join('');
      } else {
        const vMatch = /<v>([\s\S]*?)<\/v>/.exec(body);
        const raw = vMatch ? unescapeXml(vMatch[1]!) : '';
        if (cellType === 's') {
          const idx = Number.parseInt(raw, 10);
          val = Number.isFinite(idx) && sharedStrings[idx] !== undefined ? sharedStrings[idx]! : '';
        } else if (cellType === 'b') {
          val = raw === '1' ? 'TRUE' : 'FALSE';
        } else {
          val = raw;
        }
      }
      if (colIdx < MAX_SHEET_COLS_RETURNED) {
        while (cells.length <= colIdx) cells.push('');
        cells[colIdx] = redact(val);
      }
    }
    rows.push(cells);
  }

  return {
    sheets: sheetEntries.map((s) => s.name),
    activeSheet: chosen.name,
    rows,
  };
}

function buildXlsxBytes(
  sheets: Array<{ name: string; rows: Array<Array<string | number | boolean | null>> }>,
): Uint8Array {
  const entries: Record<string, Uint8Array> = {};
  const sheetOverrides: string[] = [];
  const wbSheets: string[] = [];
  const wbRels: string[] = [];

  sheets.forEach((sheet, idx) => {
    const n = idx + 1;
    const safeName = escapeXml(
      sheet.name
        .replace(/[:\\/?*[\]]/g, '')
        .trim()
        .slice(0, 31) || `Sheet${n}`,
    );
    sheetOverrides.push(
      `<Override PartName="/xl/worksheets/sheet${n}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
    );
    wbSheets.push(`<sheet name="${safeName}" sheetId="${n}" r:id="rId${n}"/>`);
    wbRels.push(
      `<Relationship Id="rId${n}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${n}.xml"/>`,
    );

    const rowXml = sheet.rows
      .map((row, rIdx) => {
        const rNum = rIdx + 1;
        const cellsXml = row
          .map((val, cIdx) => {
            if (val === null || val === undefined) return '';
            const ref = `${colIndexToLetters(cIdx)}${rNum}`;
            if (typeof val === 'number' && Number.isFinite(val)) {
              return `<c r="${ref}"><v>${val}</v></c>`;
            }
            if (typeof val === 'boolean') {
              return `<c r="${ref}" t="b"><v>${val ? 1 : 0}</v></c>`;
            }
            return `<c r="${ref}" t="inlineStr"><is><t>${escapeXml(String(val))}</t></is></c>`;
          })
          .join('');
        return `<row r="${rNum}">${cellsXml}</row>`;
      })
      .join('');

    entries[`xl/worksheets/sheet${n}.xml`] = strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rowXml}</sheetData></worksheet>`,
    );
  });

  entries['[Content_Types].xml'] = strToU8(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
      `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
      `<Default Extension="xml" ContentType="application/xml"/>` +
      `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
      `${sheetOverrides.join('')}</Types>`,
  );
  entries['_rels/.rels'] = strToU8(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
      `</Relationships>`,
  );
  entries['xl/workbook.xml'] = strToU8(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
      `<sheets>${wbSheets.join('')}</sheets></workbook>`,
  );
  entries['xl/_rels/workbook.xml.rels'] = strToU8(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${wbRels.join('')}</Relationships>`,
  );

  return zipSync(entries, { level: 6 });
}

function buildDocxBytes(doc: {
  title?: string;
  sections: Array<{ heading?: string; paragraphs?: string[]; bullets?: string[]; table?: string[][] }>;
}): Uint8Array {
  const blocks: string[] = [];
  const addPara = (text: string, bold = false, sizeHalfPt?: number) => {
    const rPr = [bold ? '<w:b/>' : '', sizeHalfPt ? `<w:sz w:val="${sizeHalfPt}"/>` : ''].join('');
    blocks.push(
      `<w:p><w:r>${rPr ? `<w:rPr>${rPr}</w:rPr>` : ''}<w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r></w:p>`,
    );
  };

  if (doc.title) addPara(doc.title, true, 36);
  for (const sec of doc.sections) {
    if (sec.heading) addPara(sec.heading, true, 28);
    for (const p of sec.paragraphs ?? []) addPara(p, false, 22);
    for (const b of sec.bullets ?? []) addPara(`• ${b}`, false, 22);
    if (sec.table && sec.table.length > 0) {
      const trXml = sec.table
        .map((row, rIdx) => {
          const tcXml = row
            .map(
              (cell) =>
                `<w:tc><w:p><w:r>${rIdx === 0 ? '<w:rPr><w:b/></w:rPr>' : ''}<w:t xml:space="preserve">${escapeXml(cell)}</w:t></w:r></w:p></w:tc>`,
            )
            .join('');
          return `<w:tr>${tcXml}</w:tr>`;
        })
        .join('');
      blocks.push(`<w:tbl>${trXml}</w:tbl>`);
    }
  }

  const entries: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
        `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
        `<Default Extension="xml" ContentType="application/xml"/>` +
        `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
        `</Types>`,
    ),
    '_rels/.rels': strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>` +
        `</Relationships>`,
    ),
    'word/document.xml': strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${blocks.join('')}<w:sectPr/></w:body></w:document>`,
    ),
  };
  return zipSync(entries, { level: 6 });
}

function buildPptxBytes(deck: {
  title?: string;
  slides: Array<{ title: string; bullets?: string[]; notes?: string }>;
}): Uint8Array {
  const entries: Record<string, Uint8Array> = {};
  const overrides: string[] = [];
  const sldIds: string[] = [];
  const presRels: string[] = [];

  deck.slides.forEach((slide, idx) => {
    const n = idx + 1;
    overrides.push(
      `<Override PartName="/ppt/slides/slide${n}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`,
    );
    sldIds.push(`<p:sldId id="${255 + n}" r:id="rId${n}"/>`);
    presRels.push(
      `<Relationship Id="rId${n}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${n}.xml"/>`,
    );

    const bulletParas =
      (slide.bullets ?? [])
        .map((b) => `<a:p><a:r><a:rPr lang="en-US" sz="2000"/><a:t>• ${escapeXml(b)}</a:t></a:r></a:p>`)
        .join('') || '<a:p><a:endParaRPr lang="en-US"/></a:p>';

    entries[`ppt/slides/slide${n}.xml`] = strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">` +
        `<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>` +
        `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>` +
        `<p:spPr><a:xfrm><a:off x="685800" y="457200"/><a:ext cx="7772400" cy="1143000"/></a:xfrm></p:spPr>` +
        `<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" sz="3200" b="1"/><a:t>${escapeXml(slide.title)}</a:t></a:r></a:p></p:txBody></p:sp>` +
        `<p:sp><p:nvSpPr><p:cNvPr id="3" name="Content"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>` +
        `<p:spPr><a:xfrm><a:off x="685800" y="1752600"/><a:ext cx="7772400" cy="4572000"/></a:xfrm></p:spPr>` +
        `<p:txBody><a:bodyPr/><a:lstStyle/>${bulletParas}</p:txBody></p:sp>` +
        `</p:spTree></p:cSld></p:sld>`,
    );
  });

  entries['[Content_Types].xml'] = strToU8(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
      `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
      `<Default Extension="xml" ContentType="application/xml"/>` +
      `<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>` +
      `${overrides.join('')}</Types>`,
  );
  entries['_rels/.rels'] = strToU8(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>` +
      `</Relationships>`,
  );
  entries['ppt/presentation.xml'] = strToU8(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">` +
      `<p:sldIdLst>${sldIds.join('')}</p:sldIdLst><p:sldSz cx="9144000" cy="6858000" type="screen4x3"/></p:presentation>`,
  );
  entries['ppt/_rels/presentation.xml.rels'] = strToU8(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${presRels.join('')}</Relationships>`,
  );
  return zipSync(entries, { level: 6 });
}

export function previewSpreadsheetBuffer(
  buffer: Uint8Array,
  ext: string,
  requestedSheet?: string,
  maxRows = 100,
): { sheets: string[]; activeSheet: string; rows: string[][]; totalRows: number; truncated: boolean } {
  const lower = ext.toLowerCase();
  const limit = Math.max(1, Math.min(MAX_SHEET_ROWS_RETURNED, Math.floor(maxRows)));
  if (lower === '.csv' || lower === '.tsv') {
    const rawText = strFromU8(buffer);
    const allRows = parseCsvRows(redact(rawText), lower === '.tsv' ? '\t' : ',');
    const slice = allRows.slice(0, limit).map((row) => row.slice(0, MAX_SHEET_COLS_RETURNED));
    return {
      sheets: ['Sheet1'],
      activeSheet: 'Sheet1',
      rows: slice,
      totalRows: allRows.length,
      truncated: allRows.length > limit,
    };
  }
  const wb = readXlsxWorkbook(buffer, requestedSheet);
  const slice = wb.rows.slice(0, limit).map((row) => row.slice(0, MAX_SHEET_COLS_RETURNED));
  return {
    sheets: wb.sheets,
    activeSheet: wb.activeSheet,
    rows: slice,
    totalRows: wb.rows.length,
    truncated: wb.rows.length > limit,
  };
}

export function previewDocxBuffer(
  buffer: Uint8Array,
  maxParagraphs = 120,
): { paragraphs: string[]; truncated: boolean } {
  const files = extractOfficeZip(buffer, 'DOCX', (name) => name === 'word/document.xml');
  const docBuf = files['word/document.xml'];
  if (!docBuf) {
    throw new HostError('INVALID_DOCUMENT', { reason: 'DOCX archive is missing word/document.xml.' });
  }
  const xml = strFromU8(docBuf);
  const paragraphs: string[] = [];
  let truncated = false;
  for (const pMatch of xml.matchAll(/<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g)) {
    const chunks: string[] = [];
    for (const tMatch of pMatch[1]!.matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g)) {
      chunks.push(unescapeXml(tMatch[1]!));
    }
    const line = redact(chunks.join('')).trim();
    if (!line) continue;
    if (paragraphs.length >= maxParagraphs) {
      truncated = true;
      break;
    }
    paragraphs.push(line);
  }
  return { paragraphs, truncated };
}

export function previewPptxBuffer(
  buffer: Uint8Array,
  maxSlides = 40,
): { slides: Array<{ index: number; title: string; lines: string[] }>; truncated: boolean } {
  const files = extractOfficeZip(buffer, 'PPTX', (name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name));
  const slideEntries = Object.entries(files)
    .map(([name, bytes]) => {
      const m = /slide(\d+)\.xml$/i.exec(name);
      return { index: m ? Number.parseInt(m[1]!, 10) : 0, bytes };
    })
    .filter((entry) => entry.index > 0)
    .sort((a, b) => a.index - b.index);
  const truncated = slideEntries.length > maxSlides;
  const slides = slideEntries.slice(0, maxSlides).map((entry) => {
    const xml = strFromU8(entry.bytes);
    const paras: string[] = [];
    for (const pMatch of xml.matchAll(/<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g)) {
      const chunks: string[] = [];
      for (const tMatch of pMatch[1]!.matchAll(/<a:t\b[^>]*>([\s\S]*?)<\/a:t>/g)) {
        chunks.push(unescapeXml(tMatch[1]!));
      }
      const line = redact(chunks.join('')).trim();
      if (line) paras.push(line);
    }
    const [title, ...rest] = paras;
    return {
      index: entry.index,
      title: title ?? `Slide ${entry.index}`,
      lines: rest.slice(0, 24),
    };
  });
  return { slides, truncated };
}

// ---------------------------------------------------------------------------
// Zod Schemas & Built-in Tool Specifications
// ---------------------------------------------------------------------------

export const docsInspectPdfSchema = z.strictObject({
  path: z.string().trim().min(1).max(4096).describe('Workspace-relative or authorized absolute path to a .pdf file.'),
  maxChars: z
    .number()
    .int()
    .min(500)
    .max(48_000)
    .optional()
    .describe('Max characters of extracted text to return (default 16000).'),
});

export const docsReadSheetSchema = z.strictObject({
  path: z
    .string()
    .trim()
    .min(1)
    .max(4096)
    .describe('Workspace-relative or authorized absolute path to a .xlsx or .csv file.'),
  sheet: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .optional()
    .describe('Optional worksheet name (for .xlsx; defaults to first sheet).'),
  offsetRow: z.number().int().min(0).max(100_000).optional().describe('0-based starting row index (default 0).'),
  limitRows: z
    .number()
    .int()
    .min(1)
    .max(MAX_SHEET_ROWS_RETURNED)
    .optional()
    .describe('Max rows to return (default 50, max 200).'),
});

const cellValueSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);

export const docsMakeXlsxSchema = z.strictObject({
  path: z.string().trim().min(1).max(4096).describe('Workspace-relative output path ending with .xlsx.'),
  sheets: z
    .array(
      z.strictObject({
        name: z.string().trim().min(1).max(31),
        rows: z.array(z.array(cellValueSchema).max(100)).max(2000),
      }),
    )
    .min(1)
    .max(12)
    .describe('1 to 12 worksheets with row arrays.'),
});

export const docsMakeDocxSchema = z.strictObject({
  path: z.string().trim().min(1).max(4096).describe('Workspace-relative output path ending with .docx.'),
  title: z.string().trim().min(1).max(200).optional(),
  sections: z
    .array(
      z.strictObject({
        heading: z.string().trim().min(1).max(200).optional(),
        paragraphs: z.array(z.string().max(8000)).max(50).optional(),
        bullets: z.array(z.string().max(1000)).max(50).optional(),
        table: z
          .array(z.array(z.string().max(1000)).max(20))
          .max(200)
          .optional(),
      }),
    )
    .min(1)
    .max(40),
});

export const docsMakePptxSchema = z.strictObject({
  path: z.string().trim().min(1).max(4096).describe('Workspace-relative output path ending with .pptx.'),
  title: z.string().trim().min(1).max(200).optional(),
  slides: z
    .array(
      z.strictObject({
        title: z.string().trim().min(1).max(200),
        bullets: z.array(z.string().max(1000)).max(20).optional(),
        notes: z.string().max(2000).optional(),
      }),
    )
    .min(1)
    .max(50),
});

export const MAX_RENDER_PDF_SOURCE_CHARS = 512_000;

export const docsRenderPdfSchema = z
  .strictObject({
    path: z.string().trim().min(1).max(4096).describe('Workspace-relative output path ending with .pdf.'),
    markdown: z.string().min(1).max(MAX_RENDER_PDF_SOURCE_CHARS).optional().describe('Markdown content to render.'),
    html: z.string().min(1).max(MAX_RENDER_PDF_SOURCE_CHARS).optional().describe('Self-contained HTML to render.'),
    htmlPath: z
      .string()
      .trim()
      .min(1)
      .max(4096)
      .optional()
      .describe('Authorized workspace path to a local .html/.htm file.'),
    title: z.string().trim().min(1).max(200).optional().describe('Optional document title.'),
    pageSize: z.enum(['A4', 'Letter', 'Legal']).optional().describe('Page size (default A4).'),
    landscape: z.boolean().optional().describe('Landscape orientation (default false).'),
    printBackground: z.boolean().optional().describe('Include background colors/graphics (default true).'),
    overwrite: z.boolean().optional().describe('Overwrite an existing file at path (default true).'),
  })
  .superRefine((val, ctx) => {
    const count =
      (val.markdown !== undefined ? 1 : 0) + (val.html !== undefined ? 1 : 0) + (val.htmlPath !== undefined ? 1 : 0);
    if (count !== 1) {
      ctx.addIssue({
        code: 'custom',
        message: 'Provide exactly one of markdown, html, or htmlPath.',
      });
    }
  });

export const DOCS_INSPECT_PDF_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'docs_inspect_pdf',
  domain: 'docs',
  description:
    'Inspect a local PDF file (size, extracted text, and metadata) within authorized workspace roots (read-only).',
  searchAlias: 'docs_inspect_pdf pdf read extract 查看pdf 解析pdf',
  schema: docsInspectPdfSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

export const DOCS_READ_SHEET_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'docs_read_sheet',
  domain: 'docs',
  description:
    'Read structured rows and sheet names from a local .xlsx or .csv spreadsheet within authorized workspace roots (read-only).',
  searchAlias: 'docs_read_sheet read excel xlsx csv spreadsheet 读取表格 解析excel',
  schema: docsReadSheetSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
  spillEligible: true,
});

export const DOCS_MAKE_XLSX_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'docs_make_xlsx',
  domain: 'docs',
  description:
    'Generate a standard Excel .xlsx workbook in the workspace or Flow output directory (can then be delivered via attach_file).',
  searchAlias: 'docs_make_xlsx create excel xlsx spreadsheet 生成excel 导出表格',
  schema: docsMakeXlsxSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  approvalTier: 'L1_policy',
  exposure: 'deferred',
  maxInputChars: MAX_LIFECYCLE_INPUT_CHARS,
});

export const DOCS_MAKE_DOCX_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'docs_make_docx',
  domain: 'docs',
  description:
    'Generate a formatted Word .docx document with headings, paragraphs, bullets, and tables in the workspace or Flow output directory.',
  searchAlias: 'docs_make_docx create word docx document 生成word 文档报告',
  schema: docsMakeDocxSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  approvalTier: 'L1_policy',
  exposure: 'deferred',
  maxInputChars: MAX_LIFECYCLE_INPUT_CHARS,
});

export const DOCS_MAKE_PPTX_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'docs_make_pptx',
  domain: 'docs',
  description:
    'Generate a PowerPoint .pptx presentation deck with slides and bullet points in the workspace or Flow output directory.',
  searchAlias: 'docs_make_pptx create pptx slides powerpoint presentation 生成ppt 演示文稿',
  schema: docsMakePptxSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  approvalTier: 'L1_policy',
  exposure: 'deferred',
  maxInputChars: MAX_LIFECYCLE_INPUT_CHARS,
});

export const DOCS_RENDER_PDF_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'docs_render_pdf',
  domain: 'workspace',
  description:
    'Render Markdown, self-contained HTML, or a workspace HTML file to a local .pdf document (can then be delivered via attach_file).',
  searchAlias: 'docs_render_pdf pdf export markdown html print 生成pdf 导出pdf',
  schema: docsRenderPdfSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  approvalTier: 'L2_confirm',
  exposure: 'deferred',
  maxInputChars: MAX_RENDER_PDF_SOURCE_CHARS + 8_192,
});

export const OFFICE_DOCS_TOOL_SPECS: readonly BuiltinToolSpec[] = [
  DOCS_INSPECT_PDF_SPEC,
  DOCS_READ_SHEET_SPEC,
  DOCS_MAKE_XLSX_SPEC,
  DOCS_MAKE_DOCX_SPEC,
  DOCS_MAKE_PPTX_SPEC,
  DOCS_RENDER_PDF_SPEC,
];

export const OFFICE_DOCS_TOOL_NAMES = new Set(OFFICE_DOCS_TOOL_SPECS.map((spec) => spec.name));

async function resolveReadableDocPath(
  store: Store,
  execution: Execution,
  activeGrants: readonly ReadGrantRow[],
  rawPath: string,
  principalPolicy?: PrincipalAclPolicy,
  dataRoot?: string,
): Promise<{ realPath: string; relPath: string; size: number }> {
  const runOutputDir =
    typeof execution.prepared.metadata?.runOutputDir === 'string'
      ? execution.prepared.metadata.runOutputDir
      : undefined;
  const ws = resolveExecutorWorkspace(store, execution.run, principalPolicy, dataRoot, runOutputDir);
  const runDirs = Array.isArray(execution.prepared.metadata?.runDirectoryPaths)
    ? (execution.prepared.metadata.runDirectoryPaths as string[])
    : [];
  const runReadFilePaths = getRunReadFilePaths(execution);
  const roots = await resolveAuthorizedReadRoots(execution.run, ws, activeGrants, runDirs, execution.signal);

  let candidate: string;
  if (isAbsolute(rawPath)) {
    candidate = resolve(rawPath);
  } else {
    const baseRoot = ws.workspacePath ?? roots[0]?.root;
    if (!baseRoot) throw new HostError('RESOURCE_OUT_OF_SCOPE');
    const realBase = await withFsTimeout(() => realpath(baseRoot), {
      targetPath: baseRoot,
      timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
      signal: execution.signal,
    });
    candidate = resolve(realBase, rawPath);
    if (!within(realBase, candidate)) throw new HostError('RESOURCE_OUT_OF_SCOPE');
  }

  let realPath: string;
  try {
    realPath = await withFsTimeout(() => realpath(candidate), {
      targetPath: candidate,
      timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
      signal: execution.signal,
    });
  } catch (err) {
    if (err instanceof HostError && (err.code === 'FS_PERMISSION_TIMEOUT' || err.code === 'EXECUTION_CANCELLED')) {
      throw err;
    }
    throw new HostError('RESOURCE_UNREADABLE');
  }
  let matchedRoot = roots.find((r) => within(r.root, realPath));
  let isAttachmentRead = false;
  if (!matchedRoot && isAbsolute(rawPath)) {
    const attachmentTarget = await resolveRunReadFileTarget(rawPath, runReadFilePaths, execution.signal);
    if (attachmentTarget) {
      matchedRoot = attachmentTarget.matchedRoot;
      isAttachmentRead = true;
    } else {
      const trustedTarget = await resolveTrustedExternalReadTarget(
        rawPath,
        ws,
        execution.run,
        principalPolicy,
        dataRoot,
        runReadFilePaths,
        execution.signal,
      );
      if (trustedTarget) {
        matchedRoot = trustedTarget.matchedRoot;
      }
    }
  }
  if (!matchedRoot) {
    if (!isAbsolute(rawPath)) throw new HostError('RESOURCE_OUT_OF_SCOPE');
    throw new HostError('TOOL_PERMISSION_REQUIRED', {
      reason: 'Reading a document outside the bound workspace requires Trusted mode or an authorized read-only folder.',
      requiredState: { permissionPolicy: 'trusted', alternative: 'authorize folder or place file inside workspace' },
      next: 'Call open_settings_link({ scope: "executor_inspector", section: "permissions" }) to guide the user.',
      suggestedLink: {
        scope: 'executor_inspector',
        section: 'permissions',
        reason: 'Adjust permission policy or authorized folders in the inspector.',
      },
    });
  }
  const relPath = relative(matchedRoot.root, realPath).replace(/\\/g, '/');
  if (!relPath || relPath.startsWith('..') || (!isAttachmentRead && isSensitiveWorkspacePath(relPath))) {
    throw new HostError('SENSITIVE_PATH_BLOCKED');
  }
  const info = await withFsTimeout(() => stat(realPath), {
    targetPath: realPath,
    timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
    signal: execution.signal,
  });
  if (!info.isFile()) throw new HostError('RESOURCE_UNREADABLE');
  if (info.size > MAX_READ_DOC_BYTES) {
    throw new HostError('FILE_TOO_LARGE', { maxBytes: MAX_READ_DOC_BYTES });
  }
  return { realPath, relPath, size: info.size };
}

async function writeScopedDocument(deps: {
  store: Store;
  execution: Execution;
  toolName: string;
  rawPath: string;
  expectedExt: string;
  bytes: Uint8Array | (() => Promise<Uint8Array>);
  overwrite?: boolean;
  intent: () => void;
  approveWrite: (relPath: string) => Promise<void>;
  turnChanges?: TurnChanges;
  principalPolicy?: PrincipalAclPolicy;
  dataRoot?: string;
}): Promise<{ path: string; bytes: number }> {
  const {
    store,
    execution,
    toolName,
    rawPath,
    expectedExt,
    bytes,
    overwrite = true,
    intent,
    approveWrite,
    turnChanges,
    principalPolicy,
    dataRoot,
  } = deps;
  const runOutputDir =
    typeof execution.prepared.metadata?.runOutputDir === 'string'
      ? execution.prepared.metadata.runOutputDir
      : undefined;
  const ws = resolveExecutorWorkspace(store, execution.run, principalPolicy, dataRoot, runOutputDir);
  if (!ws.allowWorkspaceWrite) throw new HostError('TOOL_NOT_AVAILABLE', { toolName });
  if (!ws.workspacePath) {
    throw new HostError('WORKSPACE_NOT_BOUND', {
      currentState: { workspaceBound: false },
      requiredState: { workspaceBound: true },
      reason: 'No workspace directory is bound to write generated documents.',
      next: 'Call open_settings_link({ scope: "executor_inspector", section: "workspace" }) so the user can bind a workspace folder.',
      suggestedLink: {
        scope: 'executor_inspector',
        section: 'workspace',
        reason: 'Bind a workspace directory in the inspector.',
      },
    });
  }

  const finalRawPath = extname(rawPath).toLowerCase() === expectedExt ? rawPath : `${rawPath}${expectedExt}`;
  const realWs = realpathSync(ws.workspacePath);
  const candidate = isAbsolute(finalRawPath) ? resolve(finalRawPath) : resolve(realWs, finalRawPath);
  if (!within(realWs, candidate)) throw new HostError('RESOURCE_OUT_OF_SCOPE');

  let probe = existsSync(candidate) ? candidate : dirname(candidate);
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  if (!within(realWs, realpathSync(probe))) throw new HostError('RESOURCE_OUT_OF_SCOPE');
  const relPath = relative(realWs, candidate).replace(/\\/g, '/');
  if (!relPath || isSensitiveWorkspacePath(relPath)) throw new HostError('SENSITIVE_PATH_BLOCKED');
  if (!overwrite && existsSync(candidate)) {
    throw new HostError('FILE_ALREADY_EXISTS', { path: relPath });
  }

  const isGroupChannel =
    execution.run.request.origin?.kind === 'channel' && execution.run.request.origin?.chatType === 'group';
  if ((ws.policy === 'ask' && !ws.isEphemeralOutput) || isGroupChannel) {
    await approveWrite(relPath);
  }

  const payload = typeof bytes === 'function' ? await bytes() : bytes;
  intent();
  if (!ws.isEphemeralOutput) turnChanges?.capturePreimage(execution.run.id, candidate);
  mkdirSync(dirname(candidate), { recursive: true });
  writeFileSync(candidate, payload);
  return { path: relPath, bytes: payload.byteLength };
}

export async function executeOfficeDocsTool(deps: {
  store: Store;
  execution: Execution;
  activeGrants: readonly ReadGrantRow[];
  name: string;
  input: Data;
  intent: () => void;
  approveWrite: (relPath: string) => Promise<void>;
  turnChanges?: TurnChanges;
  principalPolicy?: PrincipalAclPolicy;
  dataRoot?: string;
  htmlRenderer?: HtmlOffscreenRenderer;
}): Promise<Data> {
  const {
    store,
    execution,
    activeGrants,
    name,
    input,
    intent,
    approveWrite,
    turnChanges,
    principalPolicy,
    dataRoot,
    htmlRenderer,
  } = deps;

  if (name === DOCS_INSPECT_PDF_SPEC.name) {
    const parsed = parseToolArguments(name, docsInspectPdfSchema, input, DOCS_INSPECT_PDF_SPEC.inputSchema);
    const { realPath, relPath, size } = await resolveReadableDocPath(
      store,
      execution,
      activeGrants,
      parsed.path,
      principalPolicy,
      dataRoot,
    );
    if (extname(realPath).toLowerCase() !== '.pdf') {
      throw new HostError('INVALID_FIELD', { field: 'path', reason: 'Expected a .pdf file.' });
    }
    intent();
    const maxChars = parsed.maxChars ?? 16_000;
    const extracted = extractPdfText(realPath, maxChars);
    return {
      path: relPath,
      bytes: size,
      pageCount: extracted.pageCount,
      truncated: extracted.truncated,
      text: redact(extracted.text),
    };
  }

  if (name === DOCS_READ_SHEET_SPEC.name) {
    const parsed = parseToolArguments(name, docsReadSheetSchema, input, DOCS_READ_SHEET_SPEC.inputSchema);
    const { realPath, relPath, size } = await resolveReadableDocPath(
      store,
      execution,
      activeGrants,
      parsed.path,
      principalPolicy,
      dataRoot,
    );
    const ext = extname(realPath).toLowerCase();
    if (ext !== '.xlsx' && ext !== '.csv') {
      throw new HostError('INVALID_FIELD', { field: 'path', reason: 'Expected a .xlsx or .csv file.' });
    }
    intent();
    const offsetRow = parsed.offsetRow ?? 0;
    const limitRows = parsed.limitRows ?? 50;
    if (ext === '.csv') {
      const allRows = parseCsvRows(redact(readFileSync(realPath, 'utf8')));
      const slice = allRows.slice(offsetRow, offsetRow + limitRows);
      return {
        path: relPath,
        bytes: size,
        format: 'csv',
        sheets: ['Sheet1'],
        activeSheet: 'Sheet1',
        totalRows: allRows.length,
        offsetRow,
        rows: slice,
        hasMore: offsetRow + slice.length < allRows.length,
      };
    }
    const wb = readXlsxWorkbook(new Uint8Array(readFileSync(realPath)), parsed.sheet);
    const slice = wb.rows.slice(offsetRow, offsetRow + limitRows);
    return {
      path: relPath,
      bytes: size,
      format: 'xlsx',
      sheets: wb.sheets,
      activeSheet: wb.activeSheet,
      totalRows: wb.rows.length,
      offsetRow,
      rows: slice,
      hasMore: offsetRow + slice.length < wb.rows.length,
    };
  }

  if (name === DOCS_MAKE_XLSX_SPEC.name) {
    const parsed = parseToolArguments(name, docsMakeXlsxSchema, input, DOCS_MAKE_XLSX_SPEC.inputSchema);
    const bytes = buildXlsxBytes(parsed.sheets);
    const saved = await writeScopedDocument({
      store,
      execution,
      toolName: name,
      rawPath: parsed.path,
      expectedExt: '.xlsx',
      bytes,
      intent,
      approveWrite,
      turnChanges,
      principalPolicy,
      dataRoot,
    });
    return { ok: true, format: 'xlsx', path: saved.path, bytes: saved.bytes, sheetCount: parsed.sheets.length };
  }

  if (name === DOCS_MAKE_DOCX_SPEC.name) {
    const parsed = parseToolArguments(name, docsMakeDocxSchema, input, DOCS_MAKE_DOCX_SPEC.inputSchema);
    const bytes = buildDocxBytes({ title: parsed.title, sections: parsed.sections });
    const saved = await writeScopedDocument({
      store,
      execution,
      toolName: name,
      rawPath: parsed.path,
      expectedExt: '.docx',
      bytes,
      intent,
      approveWrite,
      turnChanges,
      principalPolicy,
      dataRoot,
    });
    return { ok: true, format: 'docx', path: saved.path, bytes: saved.bytes, sectionCount: parsed.sections.length };
  }

  if (name === DOCS_RENDER_PDF_SPEC.name) {
    const parsed = parseToolArguments(name, docsRenderPdfSchema, input, DOCS_RENDER_PDF_SPEC.inputSchema);
    if (extname(parsed.path).toLowerCase() !== '.pdf') {
      throw new HostError('INVALID_FIELD', { field: 'path', reason: 'Output path must end with .pdf.' });
    }
    let sourceHtml: string;
    if (parsed.markdown !== undefined) {
      sourceHtml = renderMarkdownToHtml(parsed.markdown, parsed.title);
    } else if (parsed.html !== undefined) {
      sourceHtml = parsed.html;
    } else {
      const resolved = await resolveReadableDocPath(
        store,
        execution,
        activeGrants,
        parsed.htmlPath!,
        principalPolicy,
        dataRoot,
      );
      const htmlExt = extname(resolved.realPath).toLowerCase();
      if (htmlExt !== '.html' && htmlExt !== '.htm') {
        throw new HostError('INVALID_FIELD', { field: 'htmlPath', reason: 'Expected an .html or .htm file.' });
      }
      if (resolved.size > MAX_RENDER_PDF_SOURCE_CHARS) {
        throw new HostError('FILE_TOO_LARGE', { maxBytes: MAX_RENDER_PDF_SOURCE_CHARS });
      }
      sourceHtml = await withFsTimeout(() => readFile(resolved.realPath, 'utf8'), {
        targetPath: resolved.realPath,
        timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
        signal: execution.signal,
      });
      if (sourceHtml.length > MAX_RENDER_PDF_SOURCE_CHARS) {
        throw new HostError('FILE_TOO_LARGE', { maxChars: MAX_RENDER_PDF_SOURCE_CHARS });
      }
    }
    const renderer = htmlRenderer ?? createElectronOffscreenRenderer();
    const saved = await writeScopedDocument({
      store,
      execution,
      toolName: name,
      rawPath: parsed.path,
      expectedExt: '.pdf',
      overwrite: parsed.overwrite ?? true,
      bytes: () =>
        renderer.renderHtmlToPdf({
          html: sourceHtml,
          title: parsed.title,
          pageSize: parsed.pageSize,
          landscape: parsed.landscape,
          printBackground: parsed.printBackground,
          signal: execution.signal,
        }),
      intent,
      approveWrite,
      turnChanges,
      principalPolicy,
      dataRoot,
    });
    return {
      ok: true,
      path: saved.path,
      bytes: saved.bytes,
      ...(saved.bytes < 2048 ? { warning: 'Generated PDF is unusually small; inspect with docs_inspect_pdf.' } : {}),
    };
  }

  // docs_make_pptx
  const parsed = parseToolArguments(name, docsMakePptxSchema, input, DOCS_MAKE_PPTX_SPEC.inputSchema);
  const bytes = buildPptxBytes({ title: parsed.title, slides: parsed.slides });
  const saved = await writeScopedDocument({
    store,
    execution,
    toolName: name,
    rawPath: parsed.path,
    expectedExt: '.pptx',
    bytes,
    intent,
    approveWrite,
    turnChanges,
    principalPolicy,
    dataRoot,
  });
  return { ok: true, format: 'pptx', path: saved.path, bytes: saved.bytes, slideCount: parsed.slides.length };
}
