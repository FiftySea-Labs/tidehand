/**
 * Zero-dependency structured OOXML reader for `.docx` and `.pptx` files.
 *
 * Enforces `bounded-zip.ts` archive limits, linear O(N) XML tag scanning (immune to
 * ReDoS backtracking on malformed/unclosed tags), single-pass safe XML entity decoding,
 * `Object.hasOwn` ZIP entry lookups, and secret token redaction.
 * Strictly avoids property names stripped by the remote projector (never naming fields `headers`).
 */

import { posix } from 'node:path';
import { strFromU8 } from 'fflate';
import { HostError } from '../../shared/host';
import type { LibraryPreviewDocxBlock } from '../../shared/library';
import { BoundedZipError, extractBoundedZip } from '../policy/bounded-zip';
import { redactInlineSecrets } from '../policy/redact';

export const MAX_OFFICE_READ_BYTES = 16 * 1024 * 1024;
const MAX_OFFICE_ZIP_ENTRIES = 2_000;
const MAX_OFFICE_ENTRY_BYTES = 32 * 1024 * 1024;
const MAX_OFFICE_TOTAL_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
const MAX_OFFICE_COMPRESSION_RATIO = 100;
const MAX_XML_ELEMENTS_PER_PART = 25_000;

const NAMED_XML_ENTITIES: Readonly<Record<string, string>> = Object.freeze({
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  amp: '&',
});

function redact(text: string): string {
  return redactInlineSecrets(text);
}

/**
 * Single-pass XML entity decoder that prevents double-unescaping (e.g. `&#38;lt;` -> `&lt;`,
 * never `<`) and safely drops invalid/out-of-range/surrogate Unicode code points without throwing.
 */
export function unescapeXml(value: string): string {
  if (!value.includes('&')) return value;
  return value.replace(/&(?:#x([0-9a-fA-F]{1,8})|#(\d{1,10})|(lt|gt|quot|apos|amp));/g, (full, hex, dec, named) => {
    if (named) return NAMED_XML_ENTITIES[named] ?? full;
    const cp = hex ? Number.parseInt(hex, 16) : Number.parseInt(dec, 10);
    if (!Number.isInteger(cp) || cp < 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
      return '';
    }
    return String.fromCodePoint(cp);
  });
}

function hasOwnZipEntry(files: Record<string, Uint8Array>, key: string, requiredPrefix: string): boolean {
  if (!key.startsWith(requiredPrefix)) return false;
  return Object.prototype.hasOwnProperty.call(files, key) && files[key] instanceof Uint8Array;
}

function isTagNameBoundary(ch: string | undefined): boolean {
  return !ch || ch === '>' || ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '/';
}

/**
 * Linear O(N) non-backtracking XML element extractor supporting optional nested depth tracking.
 * Immune to ReDoS on malformed or unclosed XML tags.
 */
function extractXmlElements(
  xml: string,
  tagName: string,
  options: { allowNested?: boolean; maxItems?: number } = {},
): Array<{ attrs: string; inner: string; raw: string }> {
  const openPrefix = `<${tagName}`;
  const closeTag = `</${tagName}>`;
  const maxItems = options.maxItems ?? MAX_XML_ELEMENTS_PER_PART;
  const allowNested = options.allowNested === true;
  const out: Array<{ attrs: string; inner: string; raw: string }> = [];
  const len = xml.length;
  let pos = 0;

  while (pos < len && out.length < maxItems) {
    const start = xml.indexOf(openPrefix, pos);
    if (start < 0) break;
    if (!isTagNameBoundary(xml[start + openPrefix.length])) {
      pos = start + openPrefix.length;
      continue;
    }
    const openEnd = xml.indexOf('>', start + openPrefix.length);
    if (openEnd < 0) break;
    const attrs = xml.slice(start + openPrefix.length, openEnd);
    if (xml[openEnd - 1] === '/') {
      out.push({ attrs: attrs.slice(0, -1), inner: '', raw: xml.slice(start, openEnd + 1) });
      pos = openEnd + 1;
      continue;
    }

    if (!allowNested) {
      const closeIdx = xml.indexOf(closeTag, openEnd + 1);
      if (closeIdx < 0) break;
      const end = closeIdx + closeTag.length;
      out.push({ attrs, inner: xml.slice(openEnd + 1, closeIdx), raw: xml.slice(start, end) });
      pos = end;
      continue;
    }

    let depth = 1;
    let cursor = openEnd + 1;
    let matchedClose = -1;
    while (depth > 0 && cursor < len) {
      const nextOpen = xml.indexOf(openPrefix, cursor);
      const nextClose = xml.indexOf(closeTag, cursor);
      if (nextClose < 0) {
        cursor = len;
        break;
      }
      if (nextOpen >= 0 && nextOpen < nextClose) {
        if (isTagNameBoundary(xml[nextOpen + openPrefix.length])) {
          const nestedEnd = xml.indexOf('>', nextOpen + openPrefix.length);
          if (nestedEnd < 0) {
            cursor = len;
            break;
          }
          if (xml[nestedEnd - 1] !== '/') depth += 1;
          cursor = nestedEnd + 1;
        } else {
          cursor = nextOpen + openPrefix.length;
        }
      } else {
        depth -= 1;
        if (depth === 0) matchedClose = nextClose;
        cursor = nextClose + closeTag.length;
      }
    }
    if (matchedClose < 0) break;
    out.push({ attrs, inner: xml.slice(openEnd + 1, matchedClose), raw: xml.slice(start, cursor) });
    pos = cursor;
  }

  return out;
}

/**
 * Removes all occurrences of `<tagName>...</tagName>` linearly in O(N) time without regex backtracking.
 */
function stripXmlElements(xml: string, tagName: string): string {
  const openPrefix = `<${tagName}`;
  const closeTag = `</${tagName}>`;
  const parts: string[] = [];
  const len = xml.length;
  let pos = 0;
  let copyFrom = 0;

  while (pos < len) {
    const start = xml.indexOf(openPrefix, pos);
    if (start < 0) break;
    if (!isTagNameBoundary(xml[start + openPrefix.length])) {
      pos = start + openPrefix.length;
      continue;
    }
    const openEnd = xml.indexOf('>', start + openPrefix.length);
    if (openEnd < 0) break;
    if (xml[openEnd - 1] === '/') {
      parts.push(xml.slice(copyFrom, start));
      pos = openEnd + 1;
      copyFrom = pos;
      continue;
    }
    let depth = 1;
    let cursor = openEnd + 1;
    while (depth > 0 && cursor < len) {
      const nextOpen = xml.indexOf(openPrefix, cursor);
      const nextClose = xml.indexOf(closeTag, cursor);
      if (nextClose < 0) {
        cursor = len;
        break;
      }
      if (nextOpen >= 0 && nextOpen < nextClose) {
        if (isTagNameBoundary(xml[nextOpen + openPrefix.length])) {
          const nestedEnd = xml.indexOf('>', nextOpen + openPrefix.length);
          if (nestedEnd < 0) {
            cursor = len;
            break;
          }
          if (xml[nestedEnd - 1] !== '/') depth += 1;
          cursor = nestedEnd + 1;
        } else {
          cursor = nextOpen + openPrefix.length;
        }
      } else {
        depth -= 1;
        cursor = nextClose + closeTag.length;
      }
    }
    parts.push(xml.slice(copyFrom, start));
    pos = cursor;
    copyFrom = cursor;
  }
  if (copyFrom < len) parts.push(xml.slice(copyFrom));
  return parts.join('');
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
  for (const styleEl of extractXmlElements(stylesXml, 'w:style', { maxItems: 2_000 })) {
    const idMatch = /\bw:styleId="([^"]+)"/.exec(styleEl.attrs);
    if (!idMatch?.[1]) continue;
    const styleId = idMatch[1];
    const nameMatch = /<w:name\b[^>]*w:val="([^"]+)"/i.exec(styleEl.inner);
    const outlineMatch = /<w:outlineLvl\b[^>]*w:val="(\d+)"/i.exec(styleEl.inner);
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
  const chunks: string[] = [];
  const len = pXml.length;
  let pos = 0;
  while (pos < len) {
    const nextLt = pXml.indexOf('<w:', pos);
    if (nextLt < 0) break;
    if (pXml.startsWith('<w:t', nextLt) && isTagNameBoundary(pXml[nextLt + 4])) {
      const openEnd = pXml.indexOf('>', nextLt + 4);
      if (openEnd < 0) break;
      if (pXml[openEnd - 1] === '/') {
        pos = openEnd + 1;
        continue;
      }
      const closeIdx = pXml.indexOf('</w:t>', openEnd + 1);
      if (closeIdx < 0) break;
      chunks.push(unescapeXml(pXml.slice(openEnd + 1, closeIdx)));
      pos = closeIdx + 6;
      continue;
    }
    if (pXml.startsWith('<w:tab', nextLt) && isTagNameBoundary(pXml[nextLt + 6])) {
      const openEnd = pXml.indexOf('>', nextLt + 6);
      if (openEnd < 0) break;
      chunks.push('\t');
      pos = openEnd + 1;
      continue;
    }
    if (
      (pXml.startsWith('<w:br', nextLt) && isTagNameBoundary(pXml[nextLt + 5])) ||
      (pXml.startsWith('<w:cr', nextLt) && isTagNameBoundary(pXml[nextLt + 5]))
    ) {
      const openEnd = pXml.indexOf('>', nextLt + 5);
      if (openEnd < 0) break;
      chunks.push('\n');
      pos = openEnd + 1;
      continue;
    }
    pos = nextLt + 3;
  }
  return redact(chunks.join(''))
    .replace(/[ \t]+\n/g, '\n')
    .trim();
}

function parseDocxTableXml(tblXml: string): string[][] {
  const rows: string[][] = [];
  for (const tr of extractXmlElements(tblXml, 'w:tr', { allowNested: true, maxItems: 2_000 })) {
    const cells: string[] = [];
    for (const tc of extractXmlElements(tr.inner, 'w:tc', { allowNested: true, maxItems: 200 })) {
      const cellLines: string[] = [];
      for (const p of extractXmlElements(tc.inner, 'w:p', { allowNested: true, maxItems: 500 })) {
        const line = extractWordParagraphText(p.inner);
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
  for (const c of extractXmlElements(xml, 'w:comment', { maxItems: 1_000 })) {
    const authorMatch = /\bw:author="([^"]+)"/.exec(c.attrs);
    const lines: string[] = [];
    for (const p of extractXmlElements(c.inner, 'w:p', { maxItems: 200 })) {
      const line = extractWordParagraphText(p.inner);
      if (line) lines.push(line);
    }
    const text = lines.join(' ').trim();
    if (text) {
      out.push({
        ...(authorMatch?.[1] ? { author: redact(unescapeXml(authorMatch[1])) } : {}),
        text,
      });
    }
  }
  return out;
}

function parseDocxFootnotes(xml: string | undefined): string[] {
  if (!xml) return [];
  const out: string[] = [];
  for (const f of extractXmlElements(xml, 'w:footnote', { maxItems: 1_000 })) {
    if (/\bw:type="(?:separator|continuationSeparator)"/i.test(f.attrs)) continue;
    const lines: string[] = [];
    for (const p of extractXmlElements(f.inner, 'w:p', { maxItems: 200 })) {
      const line = extractWordParagraphText(p.inner);
      if (line) lines.push(line);
    }
    const text = lines.join(' ').trim();
    if (text) out.push(text);
  }
  return out;
}

function extractTopLevelDocxBodyElements(bodyXml: string): Array<{ tag: 'p' | 'tbl'; xml: string }> {
  const out: Array<{ tag: 'p' | 'tbl'; xml: string }> = [];
  let pos = 0;
  const len = bodyXml.length;

  while (pos < len && out.length < MAX_XML_ELEMENTS_PER_PART) {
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
    if (!isTagNameBoundary(bodyXml[start + openPrefix.length])) {
      pos = start + openPrefix.length;
      continue;
    }
    const openEnd = bodyXml.indexOf('>', start + openPrefix.length);
    if (openEnd < 0) break;
    if (bodyXml[openEnd - 1] === '/') {
      pos = openEnd + 1;
      continue;
    }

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
        if (isTagNameBoundary(bodyXml[nextOpen + openPrefix.length])) {
          const nestedEnd = bodyXml.indexOf('>', nextOpen + openPrefix.length);
          if (nestedEnd < 0) {
            cursor = len;
            break;
          }
          if (bodyXml[nestedEnd - 1] !== '/') depth += 1;
          cursor = nestedEnd + 1;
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
  if (!hasOwnZipEntry(files, 'word/document.xml', 'word/')) {
    throw new HostError('INVALID_DOCUMENT', { reason: 'DOCX archive is missing word/document.xml.' });
  }
  const docXml = strFromU8(files['word/document.xml']!);
  const stylesXml = hasOwnZipEntry(files, 'word/styles.xml', 'word/')
    ? strFromU8(files['word/styles.xml']!)
    : undefined;
  const styleMap = parseDocxHeadingStyleMap(stylesXml);

  const bodyEl = extractXmlElements(docXml, 'w:body', { maxItems: 1 })[0];
  const bodyXml = bodyEl?.inner ?? docXml;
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
  if (includeComments && hasOwnZipEntry(files, 'word/comments.xml', 'word/')) {
    const comments = parseDocxComments(strFromU8(files['word/comments.xml']!));
    commentCount = comments.length;
    for (const c of comments) {
      blocks.push({ kind: 'comment', ...(c.author ? { author: c.author } : {}), text: c.text });
      paragraphs.push(c.author ? `[Comment · ${c.author}] ${c.text}` : `[Comment] ${c.text}`);
    }
  }

  if (hasOwnZipEntry(files, 'word/footnotes.xml', 'word/')) {
    const footnotes = parseDocxFootnotes(strFromU8(files['word/footnotes.xml']!));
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
  for (const rel of extractXmlElements(relsXml, 'Relationship', { maxItems: 4_000 })) {
    const id = /\bId="([^"]+)"/.exec(rel.attrs)?.[1];
    const target = /\bTarget="([^"]+)"/.exec(rel.attrs)?.[1];
    const type = /\bType="([^"]+)"/.exec(rel.attrs)?.[1] ?? '';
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
  const chunks: string[] = [];
  const len = pXml.length;
  let pos = 0;
  while (pos < len) {
    const nextLt = pXml.indexOf('<a:', pos);
    if (nextLt < 0) break;
    if (pXml.startsWith('<a:t', nextLt) && isTagNameBoundary(pXml[nextLt + 4])) {
      const openEnd = pXml.indexOf('>', nextLt + 4);
      if (openEnd < 0) break;
      if (pXml[openEnd - 1] === '/') {
        pos = openEnd + 1;
        continue;
      }
      const closeIdx = pXml.indexOf('</a:t>', openEnd + 1);
      if (closeIdx < 0) break;
      chunks.push(unescapeXml(pXml.slice(openEnd + 1, closeIdx)));
      pos = closeIdx + 6;
      continue;
    }
    if (pXml.startsWith('<a:br', nextLt) && isTagNameBoundary(pXml[nextLt + 5])) {
      const openEnd = pXml.indexOf('>', nextLt + 5);
      if (openEnd < 0) break;
      chunks.push('\n');
      pos = openEnd + 1;
      continue;
    }
    pos = nextLt + 3;
  }
  return redact(chunks.join('')).trim();
}

function extractPptxTables(slideXml: string): string[][][] {
  const tables: string[][][] = [];
  for (const tbl of extractXmlElements(slideXml, 'a:tbl', { allowNested: true, maxItems: 100 })) {
    const rows: string[][] = [];
    for (const tr of extractXmlElements(tbl.inner, 'a:tr', { allowNested: true, maxItems: 500 })) {
      const cells: string[] = [];
      for (const tc of extractXmlElements(tr.inner, 'a:tc', { allowNested: true, maxItems: 100 })) {
        const cellLines: string[] = [];
        for (const p of extractXmlElements(tc.inner, 'a:p', { maxItems: 200 })) {
          const line = extractDrawingParagraphText(p.inner);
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

  let explicitTitle: string | undefined;
  for (const sp of extractXmlElements(slideXml, 'p:sp', { allowNested: true, maxItems: 1_000 })) {
    if (/<p:ph\b[^>]*type="(?:title|ctrTitle)"/i.test(sp.inner)) {
      const tLines: string[] = [];
      for (const p of extractXmlElements(sp.inner, 'a:p', { maxItems: 100 })) {
        const line = extractDrawingParagraphText(p.inner);
        if (line) tLines.push(line);
      }
      const joined = tLines.join(' ').trim();
      if (joined) {
        explicitTitle = joined;
        break;
      }
    }
  }

  const withoutTables = stripXmlElements(slideXml, 'a:tbl');
  const paras: string[] = [];
  for (const p of extractXmlElements(withoutTables, 'a:p', { maxItems: 2_000 })) {
    const line = extractDrawingParagraphText(p.inner);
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

  let notes: string | undefined;
  if (notesXml) {
    const noteLines: string[] = [];
    for (const sp of extractXmlElements(notesXml, 'p:sp', { allowNested: true, maxItems: 500 })) {
      if (/<p:ph\b[^>]*type="sldNum"/i.test(sp.inner)) continue;
      for (const p of extractXmlElements(sp.inner, 'a:p', { maxItems: 500 })) {
        const line = extractDrawingParagraphText(p.inner);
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

  const orderedSlidePaths: string[] = [];
  const seenPaths = new Set<string>();
  const presXml = hasOwnZipEntry(files, 'ppt/presentation.xml', 'ppt/')
    ? strFromU8(files['ppt/presentation.xml']!)
    : undefined;
  const presRels = parseRelsMap(
    hasOwnZipEntry(files, 'ppt/_rels/presentation.xml.rels', 'ppt/')
      ? strFromU8(files['ppt/_rels/presentation.xml.rels']!)
      : undefined,
  );
  if (presXml && presRels.size > 0) {
    for (const sld of extractXmlElements(presXml, 'p:sldId', { maxItems: 2_000 })) {
      const rId = /\br:id="([^"]+)"/.exec(sld.attrs)?.[1];
      if (!rId) continue;
      const rel = presRels.get(rId);
      if (!rel) continue;
      const resolved = resolveZipRelTarget('ppt', rel.target);
      if (hasOwnZipEntry(files, resolved, 'ppt/slides/') && !seenPaths.has(resolved)) {
        seenPaths.add(resolved);
        orderedSlidePaths.push(resolved);
      }
    }
  }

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
      const slideRels = parseRelsMap(
        hasOwnZipEntry(files, relsPath, 'ppt/slides/_rels/') ? strFromU8(files[relsPath]!) : undefined,
      );
      for (const rel of slideRels.values()) {
        if (rel.type.toLowerCase().includes('notesslide') || /notesslide\d+\.xml$/i.test(rel.target)) {
          const targetPath = resolveZipRelTarget('ppt/slides', rel.target);
          if (hasOwnZipEntry(files, targetPath, 'ppt/notesSlides/')) {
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
