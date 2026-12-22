/**
 * Zero-dependency structured OOXML reader for `.docx` and `.pptx` files.
 *
 * Enforces `bounded-zip.ts` archive limits and secret token redaction, and avoids
 * property names stripped by the remote projector (notably never naming fields `headers`).
 */

import { posix } from 'node:path';
import { strFromU8 } from 'fflate';
import { HostError } from '../../shared/host';
import type { LibraryPreviewDocxBlock } from '../../shared/library';
import { BoundedZipError, extractBoundedZip } from '../policy/bounded-zip';

export const MAX_OFFICE_READ_BYTES = 16 * 1024 * 1024;
const MAX_OFFICE_ZIP_ENTRIES = 2_000;
const MAX_OFFICE_ENTRY_BYTES = 32 * 1024 * 1024;
const MAX_OFFICE_TOTAL_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
const MAX_OFFICE_COMPRESSION_RATIO = 100;

const SECRET_TOKEN_RE =
  /\b(?:sk-[a-zA-Z0-9_-]{16,}|gh[pousr]_[a-zA-Z0-9]{20,}|xox[baprs]-[a-zA-Z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|Bearer\s+[a-zA-Z0-9._-]{16,})\b/g;

function redact(text: string): string {
  return text.replace(SECRET_TOKEN_RE, '[REDACTED]');
}

function unescapeXml(value: string): string {
  return value
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#(\d+);/g, (_m, dec) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : '';
    })
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function extractBoundedOfficeZip(
  buffer: Uint8Array,
  formatLabel: 'DOCX' | 'PPTX',
  selectEntry: (name: string) => boolean,
): Record<string, Uint8Array> {
  if (buffer.byteLength > MAX_OFFICE_READ_BYTES) {
    throw new HostError('DOCUMENT_TOO_LARGE', {
      reason: `${formatLabel} file exceeds ${MAX_OFFICE_READ_BYTES} bytes.`,
    });
  }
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

// ---------------------------------------------------------------------------
// DOCX structured reader
// ---------------------------------------------------------------------------

export type DocxStructuredBlock = LibraryPreviewDocxBlock;

export interface DocxOutlineItem {
  level: 1 | 2 | 3 | 4 | 5 | 6;
  text: string;
  blockIndex: number; // 1-indexed
}

export interface DocxParsedDocument {
  blocks: DocxStructuredBlock[];
  paragraphs: string[];
  outline: DocxOutlineItem[];
  commentCount: number;
  tableCount: number;
}

function parseDocxHeadingStyleMap(stylesXml: string | undefined): Map<string, 1 | 2 | 3 | 4 | 5 | 6> {
  const map = new Map<string, 1 | 2 | 3 | 4 | 5 | 6>();
  if (!stylesXml) return map;
  for (const styleMatch of stylesXml.matchAll(/<w:style\b[^>]*w:styleId="([^"]+)"[^>]*>([\s\S]*?)<\/w:style>/g)) {
    const styleId = styleMatch[1]!;
    const body = styleMatch[2]!;
    const nameMatch = /<w:name\b[^>]*w:val="([^"]+)"/i.exec(body);
    const outlineMatch = /<w:outlineLvl\b[^>]*w:val="(\d+)"/i.exec(body);
    let level: number | undefined;
    if (outlineMatch?.[1]) {
      level = Number.parseInt(outlineMatch[1], 10) + 1;
    } else if (nameMatch?.[1]) {
      const hm = /^(?:heading|\u6807\u9898)\s*(\d)$/i.exec(nameMatch[1].trim());
      if (hm?.[1]) level = Number.parseInt(hm[1], 10);
      else if (/^title$/i.test(nameMatch[1].trim())) level = 1;
    }
    if (level && level >= 1 && level <= 6) {
      map.set(styleId.toLowerCase(), level as 1 | 2 | 3 | 4 | 5 | 6);
    }
  }
  return map;
}

function detectHeadingLevel(
  pXml: string,
  styleMap: ReadonlyMap<string, 1 | 2 | 3 | 4 | 5 | 6>,
): 1 | 2 | 3 | 4 | 5 | 6 | undefined {
  const outlineMatch = /<w:outlineLvl\b[^>]*w:val="(\d+)"/i.exec(pXml);
  if (outlineMatch?.[1]) {
    const lv = Number.parseInt(outlineMatch[1], 10) + 1;
    if (lv >= 1 && lv <= 6) return lv as 1 | 2 | 3 | 4 | 5 | 6;
  }
  const styleMatch = /<w:pStyle\b[^>]*w:val="([^"]+)"/i.exec(pXml);
  if (!styleMatch?.[1]) return undefined;
  const raw = styleMatch[1].trim();
  const mapped = styleMap.get(raw.toLowerCase());
  if (mapped) return mapped;
  const direct = /^(?:heading|h|\u6807\u9898)\s*([1-6])$/i.exec(raw);
  if (direct?.[1]) return Number.parseInt(direct[1], 10) as 1 | 2 | 3 | 4 | 5 | 6;
  if (/^title$/i.test(raw)) return 1;
  return undefined;
}

function extractWordParagraphText(pXml: string): string {
  // Preserve tabs and line breaks while extracting all `<w:t>` runs.
  const normalized = pXml.replace(/<w:tab\b[^>]*\/>/g, '\t').replace(/<w:(?:br|cr)\b[^>]*\/>/g, '\n');
  const chunks: string[] = [];
  for (const m of normalized.matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>|\n|\t/g)) {
    if (m[0] === '\n' || m[0] === '\t') chunks.push(m[0]);
    else chunks.push(unescapeXml(m[1]!));
  }
  return redact(chunks.join(''))
    .replace(/[ \t]+\n/g, '\n')
    .trim();
}

function parseDocxTableXml(tblXml: string): string[][] {
  const rows: string[][] = [];
  for (const trMatch of tblXml.matchAll(/<w:tr\b[^>]*>([\s\S]*?)<\/w:tr>/g)) {
    const cells: string[] = [];
    for (const tcMatch of trMatch[1]!.matchAll(/<w:tc\b[^>]*>([\s\S]*?)<\/w:tc>/g)) {
      const cellLines: string[] = [];
      for (const pMatch of tcMatch[1]!.matchAll(/<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g)) {
        const line = extractWordParagraphText(pMatch[1]!);
        if (line) cellLines.push(line);
      }
      cells.push(cellLines.join(' ').replace(/\s+/g, ' ').trim());
    }
    if (cells.length > 0 && cells.some((c) => c.length > 0)) {
      rows.push(cells);
    }
  }
  return rows;
}

function parseDocxComments(xml: string | undefined): Array<{ author?: string; text: string }> {
  if (!xml) return [];
  const out: Array<{ author?: string; text: string }> = [];
  for (const cMatch of xml.matchAll(/<w:comment\b([^>]*)>([\s\S]*?)<\/w:comment>/g)) {
    const attrs = cMatch[1] ?? '';
    const authorMatch = /\bw:author="([^"]+)"/.exec(attrs);
    const lines: string[] = [];
    for (const pMatch of cMatch[2]!.matchAll(/<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g)) {
      const line = extractWordParagraphText(pMatch[1]!);
      if (line) lines.push(line);
    }
    const text = lines.join(' ').trim();
    if (text) {
      out.push({
        ...(authorMatch?.[1] ? { author: unescapeXml(authorMatch[1]) } : {}),
        text,
      });
    }
  }
  return out;
}

function parseDocxFootnotes(xml: string | undefined): string[] {
  if (!xml) return [];
  const out: string[] = [];
  for (const fMatch of xml.matchAll(/<w:footnote\b([^>]*)>([\s\S]*?)<\/w:footnote>/g)) {
    const attrs = fMatch[1] ?? '';
    if (/\bw:type="(?:separator|continuationSeparator)"/i.test(attrs)) continue;
    const lines: string[] = [];
    for (const pMatch of fMatch[2]!.matchAll(/<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g)) {
      const line = extractWordParagraphText(pMatch[1]!);
      if (line) lines.push(line);
    }
    const text = lines.join(' ').trim();
    if (text) out.push(text);
  }
  return out;
}

/**
 * Walks top-level `<w:p>` and `<w:tbl>` children inside `<w:body>` in document order
 * so table cells are never duplicated as loose paragraphs.
 */
function extractTopLevelDocxBodyElements(bodyXml: string): Array<{ tag: 'p' | 'tbl'; xml: string }> {
  const out: Array<{ tag: 'p' | 'tbl'; xml: string }> = [];
  let pos = 0;
  const len = bodyXml.length;

  while (pos < len) {
    const nextP = bodyXml.indexOf('<w:p', pos);
    const nextTbl = bodyXml.indexOf('<w:tbl', pos);
    let start = -1;
    let tag: 'p' | 'tbl' = 'p';
    if (nextP >= 0 && (nextTbl < 0 || nextP < nextTbl)) {
      start = nextP;
      tag = 'p';
    } else if (nextTbl >= 0) {
      start = nextTbl;
      tag = 'tbl';
    } else {
      break;
    }

    const openPrefix = tag === 'p' ? '<w:p' : '<w:tbl';
    const nextChar = bodyXml[start + openPrefix.length];
    if (
      nextChar &&
      nextChar !== '>' &&
      nextChar !== ' ' &&
      nextChar !== '\t' &&
      nextChar !== '\r' &&
      nextChar !== '\n' &&
      nextChar !== '/'
    ) {
      pos = start + openPrefix.length;
      continue;
    }

    const openEnd = bodyXml.indexOf('>', start);
    if (openEnd < 0) break;
    if (bodyXml[openEnd - 1] === '/') {
      pos = openEnd + 1;
      continue;
    }

    // Find matching closing tag accounting for nested tables/paragraphs.
    const closeTag = tag === 'p' ? '</w:p>' : '</w:tbl>';
    let depth = 1;
    let cursor = openEnd + 1;
    while (depth > 0 && cursor < len) {
      const nextOpen = bodyXml.indexOf(openPrefix, cursor);
      const nextClose = bodyXml.indexOf(closeTag, cursor);
      if (nextClose < 0) {
        cursor = len;
        break;
      }
      if (nextOpen >= 0 && nextOpen < nextClose) {
        const ch = bodyXml[nextOpen + openPrefix.length];
        if (!ch || ch === '>' || ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '/') {
          const nestedEnd = bodyXml.indexOf('>', nextOpen);
          if (nestedEnd >= 0 && bodyXml[nestedEnd - 1] !== '/') {
            depth += 1;
          }
          cursor = nestedEnd >= 0 ? nestedEnd + 1 : nextOpen + openPrefix.length;
        } else {
          cursor = nextOpen + openPrefix.length;
        }
      } else {
        depth -= 1;
        cursor = nextClose + closeTag.length;
      }
    }
    out.push({ tag, xml: bodyXml.slice(start, cursor) });
    pos = cursor;
  }

  return out;
}

export function parseDocxDocument(
  buffer: Uint8Array,
  options: { includeComments?: boolean; includeTables?: boolean } = {},
): DocxParsedDocument {
  const includeComments = options.includeComments !== false;
  const includeTables = options.includeTables !== false;
  const files = extractBoundedOfficeZip(
    buffer,
    'DOCX',
    (name) =>
      name === 'word/document.xml' ||
      name === 'word/styles.xml' ||
      name === 'word/comments.xml' ||
      name === 'word/footnotes.xml',
  );
  const docBuf = files['word/document.xml'];
  if (!docBuf) {
    throw new HostError('INVALID_DOCUMENT', { reason: 'DOCX archive is missing word/document.xml.' });
  }
  const docXml = strFromU8(docBuf);
  const stylesXml = files['word/styles.xml'] ? strFromU8(files['word/styles.xml']) : undefined;
  const styleMap = parseDocxHeadingStyleMap(stylesXml);

  const bodyMatch = /<w:body\b[^>]*>([\s\S]*?)<\/w:body>/i.exec(docXml);
  const bodyXml = bodyMatch?.[1] ?? docXml;
  const elements = extractTopLevelDocxBodyElements(bodyXml);

  const blocks: DocxStructuredBlock[] = [];
  const paragraphs: string[] = [];
  const outline: DocxOutlineItem[] = [];
  let tableCount = 0;

  for (const el of elements) {
    if (el.tag === 'p') {
      const text = extractWordParagraphText(el.xml);
      if (!text) continue;
      const headingLevel = detectHeadingLevel(el.xml, styleMap);
      if (headingLevel) {
        blocks.push({ kind: 'heading', level: headingLevel, text });
        outline.push({ level: headingLevel, text, blockIndex: blocks.length });
        paragraphs.push(text);
      } else {
        const listMatch = /<w:ilvl\b[^>]*w:val="(\d+)"/i.exec(el.xml);
        const listLevel = listMatch?.[1] ? Math.min(6, Number.parseInt(listMatch[1], 10)) : undefined;
        blocks.push({
          kind: 'paragraph',
          text,
          ...(listLevel !== undefined ? { listLevel } : {}),
        });
        paragraphs.push(listLevel !== undefined ? `${'  '.repeat(listLevel)}- ${text}` : text);
      }
    } else if (includeTables) {
      const rows = parseDocxTableXml(el.xml);
      if (rows.length > 0) {
        tableCount += 1;
        blocks.push({ kind: 'table', rows, hasHeaderRow: rows.length >= 2 });
        for (const row of rows) {
          paragraphs.push(row.join(' | '));
        }
      }
    }
  }

  let commentCount = 0;
  if (includeComments && files['word/comments.xml']) {
    const comments = parseDocxComments(strFromU8(files['word/comments.xml']));
    commentCount = comments.length;
    for (const c of comments) {
      blocks.push({ kind: 'comment', ...(c.author ? { author: c.author } : {}), text: c.text });
      paragraphs.push(c.author ? `[Comment · ${c.author}] ${c.text}` : `[Comment] ${c.text}`);
    }
  }

  if (files['word/footnotes.xml']) {
    const footnotes = parseDocxFootnotes(strFromU8(files['word/footnotes.xml']));
    for (let i = 0; i < footnotes.length; i++) {
      const text = footnotes[i]!;
      blocks.push({ kind: 'paragraph', text: `[Footnote ${i + 1}] ${text}` });
      paragraphs.push(`[Footnote ${i + 1}] ${text}`);
    }
  }

  return { blocks, paragraphs, outline, commentCount, tableCount };
}

function escapeMdTableCell(cell: string): string {
  return cell.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

export function renderDocxBlocksToMarkdown(blocks: readonly DocxStructuredBlock[]): string {
  const parts: string[] = [];
  for (const block of blocks) {
    if (block.kind === 'heading') {
      parts.push(`${'#'.repeat(block.level)} ${block.text}`);
    } else if (block.kind === 'paragraph') {
      if (block.listLevel !== undefined) {
        parts.push(`${'  '.repeat(block.listLevel)}- ${block.text}`);
      } else {
        parts.push(block.text);
      }
    } else if (block.kind === 'table' && block.rows.length > 0) {
      const colCount = Math.max(...block.rows.map((r) => r.length));
      if (colCount > 0) {
        const header = Array.from({ length: colCount }, (_, i) => escapeMdTableCell(block.rows[0]?.[i] ?? ''));
        const sep = Array.from({ length: colCount }, () => '---');
        const bodyRows = block.rows
          .slice(1)
          .map((r) => Array.from({ length: colCount }, (_, i) => escapeMdTableCell(r[i] ?? '')));
        const lines = [
          `| ${header.join(' | ')} |`,
          `| ${sep.join(' | ')} |`,
          ...bodyRows.map((r) => `| ${r.join(' | ')} |`),
        ];
        parts.push(lines.join('\n'));
      }
    } else if (block.kind === 'comment') {
      parts.push(block.author ? `> [Comment — ${block.author}] ${block.text}` : `> [Comment] ${block.text}`);
    }
  }
  return parts.join('\n\n');
}

// ---------------------------------------------------------------------------
// PPTX structured reader
// ---------------------------------------------------------------------------

export interface PptxSlideStructured {
  index: number;
  title: string;
  lines: string[];
  tables?: string[][][];
  notes?: string;
  imageCount?: number;
}

export interface PptxParsedPresentation {
  slides: PptxSlideStructured[];
  totalSlides: number;
}

function parseRelsMap(relsXml: string | undefined): Map<string, { target: string; type: string }> {
  const map = new Map<string, { target: string; type: string }>();
  if (!relsXml) return map;
  for (const relMatch of relsXml.matchAll(/<Relationship\b([^>]+)\/?>/gi)) {
    const attrs = relMatch[1] ?? '';
    const id = /\bId="([^"]+)"/.exec(attrs)?.[1];
    const target = /\bTarget="([^"]+)"/.exec(attrs)?.[1];
    const type = /\bType="([^"]+)"/.exec(attrs)?.[1] ?? '';
    if (id && target) {
      map.set(id, { target, type });
    }
  }
  return map;
}

function resolveZipRelTarget(baseDir: string, target: string): string {
  const cleaned = target.replace(/\\/g, '/').replace(/^\/+/, '');
  if (target.startsWith('/')) return posix.normalize(cleaned);
  return posix.normalize(posix.join(baseDir, cleaned));
}

function extractDrawingParagraphText(pXml: string): string {
  const normalized = pXml.replace(/<a:br\b[^>]*\/>/g, '\n');
  const chunks: string[] = [];
  for (const m of normalized.matchAll(/<a:t\b[^>]*>([\s\S]*?)<\/a:t>|\n/g)) {
    if (m[0] === '\n') chunks.push('\n');
    else chunks.push(unescapeXml(m[1]!));
  }
  return redact(chunks.join('')).trim();
}

function extractPptxTables(slideXml: string): string[][][] {
  const tables: string[][][] = [];
  for (const tblMatch of slideXml.matchAll(/<a:tbl\b[^>]*>([\s\S]*?)<\/a:tbl>/g)) {
    const rows: string[][] = [];
    for (const trMatch of tblMatch[1]!.matchAll(/<a:tr\b[^>]*>([\s\S]*?)<\/a:tr>/g)) {
      const cells: string[] = [];
      for (const tcMatch of trMatch[1]!.matchAll(/<a:tc\b[^>]*>([\s\S]*?)<\/a:tc>/g)) {
        const cellLines: string[] = [];
        for (const pMatch of tcMatch[1]!.matchAll(/<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g)) {
          const line = extractDrawingParagraphText(pMatch[1]!);
          if (line) cellLines.push(line);
        }
        cells.push(cellLines.join(' ').replace(/\s+/g, ' ').trim());
      }
      if (cells.length > 0 && cells.some((c) => c.length > 0)) rows.push(cells);
    }
    if (rows.length > 0) tables.push(rows);
  }
  return tables;
}

function extractPptxSlideContent(slideXml: string, notesXml: string | undefined): Omit<PptxSlideStructured, 'index'> {
  const tables = extractPptxTables(slideXml);
  const imageCount = (slideXml.match(/<p:pic\b/gi) ?? []).length;

  // Detect explicit title placeholder `<p:ph type="title"|"ctrTitle"/>` inside `<p:sp>`.
  let explicitTitle: string | undefined;
  for (const spMatch of slideXml.matchAll(/<p:sp\b[^>]*>([\s\S]*?)<\/p:sp>/g)) {
    const spXml = spMatch[1]!;
    if (/<p:ph\b[^>]*type="(?:title|ctrTitle)"/i.test(spXml)) {
      const tLines: string[] = [];
      for (const pMatch of spXml.matchAll(/<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g)) {
        const line = extractDrawingParagraphText(pMatch[1]!);
        if (line) tLines.push(line);
      }
      const joined = tLines.join(' ').trim();
      if (joined) {
        explicitTitle = joined;
        break;
      }
    }
  }

  // Strip `<a:tbl>` blocks before collecting loose lines so table cells are not duplicated.
  const withoutTables = slideXml.replace(/<a:tbl\b[^>]*>[\s\S]*?<\/a:tbl>/g, '');
  const paras: string[] = [];
  for (const pMatch of withoutTables.matchAll(/<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g)) {
    const line = extractDrawingParagraphText(pMatch[1]!);
    if (line) paras.push(line);
  }

  let title = explicitTitle;
  const lines: string[] = [];
  let consumedTitle = false;
  for (const para of paras) {
    if (!title) {
      title = para;
      consumedTitle = true;
      continue;
    }
    if (!consumedTitle && para === title) {
      consumedTitle = true;
      continue;
    }
    lines.push(para);
  }

  // Extract speaker notes if present, ignoring slide-number placeholders.
  let notes: string | undefined;
  if (notesXml) {
    const noteLines: string[] = [];
    for (const spMatch of notesXml.matchAll(/<p:sp\b[^>]*>([\s\S]*?)<\/p:sp>/g)) {
      const spXml = spMatch[1]!;
      if (/<p:ph\b[^>]*type="sldNum"/i.test(spXml)) continue;
      for (const pMatch of spXml.matchAll(/<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g)) {
        const line = extractDrawingParagraphText(pMatch[1]!);
        if (line) noteLines.push(line);
      }
    }
    const joinedNotes = noteLines.join('\n').trim();
    if (joinedNotes) notes = joinedNotes;
  }

  return {
    title: title ?? '',
    lines,
    ...(tables.length > 0 ? { tables } : {}),
    ...(notes ? { notes } : {}),
    ...(imageCount > 0 ? { imageCount } : {}),
  };
}

export function parsePptxPresentation(
  buffer: Uint8Array,
  options: { includeNotes?: boolean } = {},
): PptxParsedPresentation {
  const includeNotes = options.includeNotes !== false;
  const files = extractBoundedOfficeZip(
    buffer,
    'PPTX',
    (name) =>
      name === 'ppt/presentation.xml' ||
      name === 'ppt/_rels/presentation.xml.rels' ||
      /^ppt\/slides\/slide\d+\.xml$/i.test(name) ||
      /^ppt\/slides\/_rels\/slide\d+\.xml\.rels$/i.test(name) ||
      /^ppt\/notesSlides\/notesSlide\d+\.xml$/i.test(name),
  );

  // Determine canonical slide order from `ppt/presentation.xml` + rels when available.
  const orderedSlidePaths: string[] = [];
  const seenPaths = new Set<string>();
  const presXml = files['ppt/presentation.xml'] ? strFromU8(files['ppt/presentation.xml']) : undefined;
  const presRels = parseRelsMap(
    files['ppt/_rels/presentation.xml.rels'] ? strFromU8(files['ppt/_rels/presentation.xml.rels']) : undefined,
  );
  if (presXml && presRels.size > 0) {
    for (const sldMatch of presXml.matchAll(/<p:sldId\b[^>]*r:id="([^"]+)"[^>]*\/?>/gi)) {
      const rel = presRels.get(sldMatch[1]!);
      if (!rel) continue;
      const resolved = resolveZipRelTarget('ppt', rel.target);
      if (files[resolved] && !seenPaths.has(resolved)) {
        seenPaths.add(resolved);
        orderedSlidePaths.push(resolved);
      }
    }
  }

  // Append any unreferenced slideN.xml in numeric order as fallback.
  const fallbackSlides = Object.keys(files)
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name) && !seenPaths.has(name))
    .sort((a, b) => {
      const na = Number.parseInt(/slide(\d+)\.xml$/i.exec(a)?.[1] ?? '0', 10);
      const nb = Number.parseInt(/slide(\d+)\.xml$/i.exec(b)?.[1] ?? '0', 10);
      return na - nb;
    });
  orderedSlidePaths.push(...fallbackSlides);

  const slides: PptxSlideStructured[] = orderedSlidePaths.map((slidePath, idx) => {
    const slideXml = strFromU8(files[slidePath]!);
    let notesXml: string | undefined;
    if (includeNotes) {
      const slideFile = posix.basename(slidePath);
      const relsPath = `ppt/slides/_rels/${slideFile}.rels`;
      const slideRels = parseRelsMap(files[relsPath] ? strFromU8(files[relsPath]!) : undefined);
      for (const rel of slideRels.values()) {
        if (rel.type.toLowerCase().includes('notesslide') || /notesslide\d+\.xml$/i.test(rel.target)) {
          const targetPath = resolveZipRelTarget('ppt/slides', rel.target);
          if (files[targetPath]) {
            notesXml = strFromU8(files[targetPath]!);
            break;
          }
        }
      }
    }
    const content = extractPptxSlideContent(slideXml, notesXml);
    return {
      index: idx + 1,
      title: content.title || `Slide ${idx + 1}`,
      lines: content.lines,
      ...(content.tables ? { tables: content.tables } : {}),
      ...(content.notes ? { notes: content.notes } : {}),
      ...(content.imageCount ? { imageCount: content.imageCount } : {}),
    };
  });

  return { slides, totalSlides: slides.length };
}

export function renderPptxSlideToMarkdown(slide: PptxSlideStructured): string {
  const parts: string[] = [`## Slide ${slide.index}: ${slide.title}`];
  if (slide.lines.length > 0) {
    parts.push(slide.lines.map((line) => `- ${line}`).join('\n'));
  }
  if (slide.tables) {
    for (const rows of slide.tables) {
      const colCount = Math.max(...rows.map((r) => r.length));
      if (colCount <= 0) continue;
      const header = Array.from({ length: colCount }, (_, i) => escapeMdTableCell(rows[0]?.[i] ?? ''));
      const sep = Array.from({ length: colCount }, () => '---');
      const body = rows.slice(1).map((r) => Array.from({ length: colCount }, (_, i) => escapeMdTableCell(r[i] ?? '')));
      parts.push(
        [`| ${header.join(' | ')} |`, `| ${sep.join(' | ')} |`, ...body.map((r) => `| ${r.join(' | ')} |`)].join('\n'),
      );
    }
  }
  if (slide.imageCount && slide.imageCount > 0) {
    parts.push(`_[${slide.imageCount} embedded image${slide.imageCount > 1 ? 's' : ''}]_`);
  }
  if (slide.notes) {
    parts.push(`> Speaker notes: ${slide.notes.replace(/\r?\n/g, '\n> ')}`);
  }
  return parts.join('\n\n');
}

export function renderPptxSlidesToIndexText(slides: readonly PptxSlideStructured[]): string {
  return slides.map((s) => `--- [slide ${s.index}] ---\n${renderPptxSlideToMarkdown(s)}`).join('\n\n');
}
