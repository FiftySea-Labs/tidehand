/**
 * Zero-dependency EPUB 2/3 structured reader for previews, FTS5 indexing, and `docs_read_epub`.
 *
 * Security & performance invariants:
 * - Enforces `extractBoundedZip` archive caps (20 MiB raw, 2,000 entries, 16 MiB/entry,
 *   64 MiB total uncompressed, compression ratio <= 100, `rejectUnsafePaths: true`).
 * - Uses `selectEntry` to extract only OPF/NCX/XHTML/XML metadata & chapter documents,
 *   skipping fonts, images, audio, and video payloads.
 * - Rejects DRM-encrypted EPUBs (`ENCRYPTED_EPUB_UNSUPPORTED`) via `META-INF/encryption.xml`
 *   while allowing standard IDPF/Adobe font obfuscation algorithms.
 * - Linear O(N) non-backtracking XML/XHTML scanning (immune to ReDoS), single-pass safe
 *   XML+HTML named entity decoding (zero double-unescaping), `<script>`/`<style>`/`<svg>`
 *   stripping, and `redactInlineSecrets` on all extracted text.
 */

import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { strFromU8 } from 'fflate';
import { HostError } from '../../shared/host';
import type { LibraryPreviewEpubBlock, LibraryPreviewEpubData, LibraryPreviewEpubTocItem } from '../../shared/library';
import { BoundedZipError, extractBoundedZip } from '../policy/bounded-zip';
import {
  capEpubText,
  decodeXmlHtmlEntities,
  extractPlainTextFromHtml,
  findElementsCI,
  isTagNameBoundary,
  parseXmlAttrs,
  stripTagBlocksCI,
  stripXmlPrologAndComments,
} from './epub-xml';

export { decodeXmlHtmlEntities };

export const MAX_EPUB_READ_BYTES = 20 * 1024 * 1024;
const MAX_EPUB_ZIP_ENTRIES = 2_000;
const MAX_EPUB_ENTRY_BYTES = 16 * 1024 * 1024;
const MAX_EPUB_TOTAL_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
const MAX_EPUB_COMPRESSION_RATIO = 100;
const MAX_EPUB_CHAPTERS = 1_500;
const MAX_EPUB_TOC_ITEMS = 300;
const MAX_EPUB_BLOCKS_PER_CHAPTER = 5_000;
const MAX_EPUB_LRU_BOOKS = 8;
const MAX_NCX_DEPTH = 16;
const MAX_NCX_NODES = 2_000;
const MAX_EPUB_TOC_TITLE_CHARS = 200;
const MAX_EPUB_BOOK_TITLE_CHARS = 300;
const MAX_EPUB_AUTHOR_CHARS = 200;
const MAX_EPUB_LANGUAGE_CHARS = 32;
const MAX_REMOTE_EPUB_TOC_BYTES = 64 * 1024;

const ALLOWED_FONT_OBFUSCATION_ALGORITHMS: ReadonlySet<string> = new Set([
  'http://www.idpf.org/2008/embedding',
  'http://ns.adobe.com/pdf/enc#RC',
]);

const SKIPPED_BINARY_EXTS: ReadonlySet<string> = new Set([
  '.ttf',
  '.otf',
  '.woff',
  '.woff2',
  '.eot',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.avif',
  '.bmp',
  '.ico',
  '.svg',
  '.mp3',
  '.mp4',
  '.m4a',
  '.m4v',
  '.ogg',
  '.ogv',
  '.wav',
  '.flac',
  '.webm',
  '.aac',
  '.mov',
  '.css',
  '.js',
  '.mjs',
  '.map',
  '.smil',
]);

export interface EpubChapter {
  index: number; // 1-based
  href: string;
  title: string;
  blocks: LibraryPreviewEpubBlock[];
}

export interface EpubParsedBook {
  title: string;
  author?: string;
  language?: string;
  toc: LibraryPreviewEpubTocItem[];
  chapters: EpubChapter[];
}

function hasOwnEntry(files: Record<string, Uint8Array>, key: string): boolean {
  return Object.hasOwn(files, key) && files[key] instanceof Uint8Array;
}

function getEntryCI(files: Record<string, Uint8Array>, target: string): Uint8Array | undefined {
  if (hasOwnEntry(files, target)) return files[target];
  const lower = target.toLowerCase();
  for (const key of Object.keys(files)) {
    if (key.toLowerCase() === lower && files[key] instanceof Uint8Array) {
      return files[key];
    }
  }
  return undefined;
}

function normalizeZipPath(baseDir: string, rawHref: string): string {
  const withoutFrag = rawHref.split('#')[0]?.split('?')[0]?.trim() ?? '';
  if (!withoutFrag) return '';
  let decoded = withoutFrag;
  try {
    decoded = decodeURIComponent(withoutFrag);
  } catch {
    decoded = withoutFrag;
  }
  const combined = baseDir ? posix.join(baseDir, decoded) : decoded;
  const normalized = posix.normalize(combined).replace(/^\/+/, '');
  if (!normalized || normalized.startsWith('..')) return '';
  return normalized;
}

function isSelectedEpubEntry(name: string): boolean {
  const lower = name.toLowerCase();
  if (lower === 'mimetype' || lower.startsWith('meta-inf/')) return true;
  const dot = lower.lastIndexOf('.');
  const ext = dot >= 0 ? lower.slice(dot) : '';
  if (SKIPPED_BINARY_EXTS.has(ext)) return false;
  return ext === '.opf' || ext === '.ncx' || ext === '.xhtml' || ext === '.html' || ext === '.htm' || ext === '.xml';
}

function assertNotDrmEncrypted(files: Record<string, Uint8Array>): void {
  const encBytes = getEntryCI(files, 'META-INF/encryption.xml');
  if (!encBytes) return;
  const xml = stripXmlPrologAndComments(strFromU8(encBytes));
  // Scan all <EncryptedData> or <enc:EncryptedData> blocks linearly.
  const lower = xml.toLowerCase();
  let pos = 0;
  while (pos < xml.length) {
    const idx = lower.indexOf('encrypteddata', pos);
    if (idx < 0) break;
    const lt = lower.lastIndexOf('<', idx);
    if (lt < 0 || lower[lt + 1] === '/') {
      pos = idx + 13;
      continue;
    }
    const openEnd = lower.indexOf('>', idx);
    if (openEnd < 0) break;
    const tagToken = lower.slice(lt + 1, openEnd).split(/[\s/>]/)[0] ?? '';
    if (tagToken !== 'encrypteddata' && !tagToken.endsWith(':encrypteddata')) {
      pos = openEnd + 1;
      continue;
    }
    const closeMarker = `</${tagToken}>`;
    const closeIdx = lower.indexOf(closeMarker, openEnd + 1);
    const blockEnd = closeIdx >= 0 ? closeIdx + closeMarker.length : xml.length;
    const block = xml.slice(openEnd + 1, closeIdx >= 0 ? closeIdx : xml.length);
    pos = blockEnd;

    // Inspect EncryptionMethod Algorithm="..."
    let algorithm = '';
    const blockLower = block.toLowerCase();
    const emIdx = blockLower.indexOf('encryptionmethod');
    if (emIdx >= 0) {
      const emLt = blockLower.lastIndexOf('<', emIdx);
      const emGt = blockLower.indexOf('>', emIdx);
      if (emLt >= 0 && emGt > emLt) {
        const attrs = parseXmlAttrs(block.slice(emIdx + 16, emGt));
        algorithm = (attrs.algorithm ?? '').trim();
      }
    }

    if (!ALLOWED_FONT_OBFUSCATION_ALGORITHMS.has(algorithm)) {
      throw new HostError('ENCRYPTED_EPUB_UNSUPPORTED', {
        reason: 'This EPUB file is DRM-encrypted and cannot be read.',
        algorithm: algorithm || 'unknown',
      });
    }
  }
}

function findOpfPath(files: Record<string, Uint8Array>): string {
  const containerBytes = getEntryCI(files, 'META-INF/container.xml');
  if (containerBytes) {
    const xml = stripXmlPrologAndComments(strFromU8(containerBytes));
    const rootfiles = findElementsCI(xml, 'rootfile', { maxItems: 10 });
    for (const rf of rootfiles) {
      const rawFullPath = (rf.attrs['full-path'] ?? '').trim();
      const fullPath = rawFullPath ? normalizeZipPath('', rawFullPath) : '';
      if (fullPath && getEntryCI(files, fullPath)) {
        return fullPath;
      }
    }
  }
  const fallbackOpf = Object.keys(files).find((k) => k.toLowerCase().endsWith('.opf'));
  if (!fallbackOpf) {
    throw new HostError('INVALID_DOCUMENT', { reason: 'EPUB archive is missing package OPF metadata.' });
  }
  return fallbackOpf;
}

function extractFirstMetadataValue(metadataXml: string, localNames: readonly string[]): string | undefined {
  for (const name of localNames) {
    for (const tag of [name, `dc:${name}`]) {
      const els = findElementsCI(metadataXml, tag, { maxItems: 4 });
      for (const el of els) {
        const val = extractPlainTextFromHtml(el.inner);
        if (val) return val;
      }
    }
  }
  return undefined;
}

interface RawTocEntry {
  title: string;
  href: string;
  depth: number;
}

function parseEpub3NavToc(navXml: string, navDir: string): RawTocEntry[] {
  const cleaned = stripTagBlocksCI(stripTagBlocksCI(stripXmlPrologAndComments(navXml), 'script'), 'style');
  const navs = findElementsCI(cleaned, 'nav', { allowNested: true, maxItems: 20 });
  const tocNav =
    navs.find((n) => {
      const epubType = (n.attrs['epub:type'] ?? n.attrs.type ?? '').toLowerCase().split(/\s+/);
      return epubType.includes('toc') || n.attrs.role?.toLowerCase() === 'doc-toc';
    }) ?? navs[0];
  if (!tocNav) return [];

  const entries: RawTocEntry[] = [];
  const lower = tocNav.inner.toLowerCase();
  const raw = tocNav.inner;
  let pos = 0;
  let depth = 0;

  while (pos < raw.length && entries.length < MAX_EPUB_TOC_ITEMS) {
    const lt = raw.indexOf('<', pos);
    if (lt < 0) break;
    const gt = raw.indexOf('>', lt + 1);
    if (gt < 0) break;
    const tagStr = lower.slice(lt + 1, gt).trim();
    if (tagStr.startsWith('ol') && isTagNameBoundary(tagStr[2])) {
      depth += 1;
      pos = gt + 1;
      continue;
    }
    if (tagStr.startsWith('/ol') && isTagNameBoundary(tagStr[3])) {
      depth = Math.max(0, depth - 1);
      pos = gt + 1;
      continue;
    }
    if (tagStr.startsWith('a') && isTagNameBoundary(tagStr[1]) && !tagStr.endsWith('/')) {
      const closeA = lower.indexOf('</a>', gt + 1);
      if (closeA < 0) {
        pos = gt + 1;
        continue;
      }
      const attrs = parseXmlAttrs(raw.slice(lt + 2, gt));
      const href = attrs.href ? normalizeZipPath(navDir, attrs.href) : '';
      const title = capEpubText(extractPlainTextFromHtml(raw.slice(gt + 1, closeA)), MAX_EPUB_TOC_TITLE_CHARS);
      if (href && title) {
        entries.push({ title, href, depth: Math.max(0, depth - 1) });
      }
      pos = closeA + 4;
      continue;
    }
    pos = gt + 1;
  }
  return entries;
}

function parseEpub2NcxToc(ncxXml: string, ncxDir: string): RawTocEntry[] {
  const cleaned = stripXmlPrologAndComments(ncxXml);
  const navMap = findElementsCI(cleaned, 'navMap', { maxItems: 1 })[0];
  if (!navMap) return [];

  const raw = navMap.inner;
  const lower = raw.toLowerCase();
  const len = raw.length;
  const entries: RawTocEntry[] = [];
  const stack: Array<{ depth: number; title: string; href: string; emitted: boolean }> = [];
  let pos = 0;
  let openDepth = 0;
  let nodeCount = 0;

  const tryEmitTop = () => {
    const cur = stack[stack.length - 1];
    if (cur && !cur.emitted && cur.title && cur.href && entries.length < MAX_EPUB_TOC_ITEMS) {
      entries.push({ title: cur.title, href: cur.href, depth: cur.depth });
      cur.emitted = true;
    }
  };

  while (pos < len && entries.length < MAX_EPUB_TOC_ITEMS) {
    const lt = raw.indexOf('<', pos);
    if (lt < 0) break;
    const gt = raw.indexOf('>', lt + 1);
    if (gt < 0) break;
    const tagRaw = lower.slice(lt + 1, gt).trim();
    if (!tagRaw || tagRaw.startsWith('!')) {
      pos = gt + 1;
      continue;
    }
    const isClose = tagRaw.startsWith('/');
    const selfClosing = !isClose && tagRaw.endsWith('/');
    const fullName = (isClose ? tagRaw.slice(1) : tagRaw).split(/[\s/]/)[0] ?? '';
    const colon = fullName.lastIndexOf(':');
    const localName = colon >= 0 ? fullName.slice(colon + 1) : fullName;

    if (localName === 'navpoint') {
      if (isClose) {
        if (openDepth > 0) {
          if (openDepth <= MAX_NCX_DEPTH && stack.length === openDepth) {
            tryEmitTop();
            stack.pop();
          }
          openDepth -= 1;
        }
      } else {
        nodeCount += 1;
        if (nodeCount > MAX_NCX_NODES) break;
        if (!selfClosing) {
          if (openDepth < MAX_NCX_DEPTH) {
            tryEmitTop();
            stack.push({ depth: openDepth, title: '', href: '', emitted: false });
          }
          openDepth += 1;
        }
      }
      pos = gt + 1;
      continue;
    }

    if (!isClose && openDepth > 0 && openDepth <= MAX_NCX_DEPTH && stack.length === openDepth) {
      const cur = stack[stack.length - 1]!;
      if (localName === 'text' && !selfClosing && !cur.title) {
        const closeTag = `</${fullName}>`;
        const closeIdx = lower.indexOf(closeTag, gt + 1);
        if (closeIdx >= 0) {
          const title = capEpubText(extractPlainTextFromHtml(raw.slice(gt + 1, closeIdx)), MAX_EPUB_TOC_TITLE_CHARS);
          if (title) {
            cur.title = title;
            tryEmitTop();
          }
          pos = closeIdx + closeTag.length;
          continue;
        }
      } else if (localName === 'content' && !cur.href) {
        const attrsRaw = raw.slice(lt + 1 + fullName.length, selfClosing ? gt - 1 : gt);
        const attrs = parseXmlAttrs(attrsRaw);
        const href = attrs.src ? normalizeZipPath(ncxDir, attrs.src) : '';
        if (href) {
          cur.href = href;
          tryEmitTop();
        }
      }
    }
    pos = gt + 1;
  }

  return entries;
}

function parseXhtmlTable(tableInner: string): string[][] {
  const rows: string[][] = [];
  const trs = findElementsCI(tableInner, 'tr', { allowNested: true, maxItems: 500 });
  for (const tr of trs) {
    const cells: string[] = [];
    const lower = tr.inner.toLowerCase();
    let pos = 0;
    while (pos < tr.inner.length && cells.length < 40) {
      const nextTd = lower.indexOf('<td', pos);
      const nextTh = lower.indexOf('<th', pos);
      let start = -1;
      let tag = 'td';
      if (nextTd >= 0 && (nextTh < 0 || nextTd < nextTh)) {
        start = nextTd;
        tag = 'td';
      } else if (nextTh >= 0) {
        start = nextTh;
        tag = 'th';
      } else {
        break;
      }
      if (!isTagNameBoundary(lower[start + 3])) {
        pos = start + 3;
        continue;
      }
      const openEnd = lower.indexOf('>', start + 3);
      if (openEnd < 0) break;
      if (lower[openEnd - 1] === '/') {
        cells.push('');
        pos = openEnd + 1;
        continue;
      }
      const closeTag = `</${tag}>`;
      const closeIdx = lower.indexOf(closeTag, openEnd + 1);
      if (closeIdx < 0) break;
      cells.push(extractPlainTextFromHtml(tr.inner.slice(openEnd + 1, closeIdx)));
      pos = closeIdx + closeTag.length;
    }
    if (cells.length > 0 && cells.some((c) => c.length > 0)) {
      rows.push(cells);
    }
  }
  return rows;
}

const BLOCK_TAGS: ReadonlySet<string> = new Set([
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'p',
  'blockquote',
  'li',
  'pre',
  'table',
]);

/**
 * Linear O(N) XHTML chapter block parser extracting headings, paragraphs, blockquotes,
 * list items, tables, and preformatted code blocks in document order.
 */
export function parseEpubChapterHtml(html: string): { title?: string; blocks: LibraryPreviewEpubBlock[] } {
  let cleaned = stripXmlPrologAndComments(html);
  const titleEl = findElementsCI(cleaned, 'title', { maxItems: 1 })[0];
  const docTitle = titleEl ? extractPlainTextFromHtml(titleEl.inner) : undefined;

  cleaned = stripTagBlocksCI(cleaned, 'head');
  cleaned = stripTagBlocksCI(cleaned, 'script');
  cleaned = stripTagBlocksCI(cleaned, 'style');
  cleaned = stripTagBlocksCI(cleaned, 'svg');

  const bodyEl = findElementsCI(cleaned, 'body', { maxItems: 1 })[0];
  const body = bodyEl ? bodyEl.inner : cleaned;
  const lower = body.toLowerCase();
  const blocks: LibraryPreviewEpubBlock[] = [];
  const len = body.length;
  let pos = 0;
  let listDepth = 0;

  while (pos < len && blocks.length < MAX_EPUB_BLOCKS_PER_CHAPTER) {
    const lt = body.indexOf('<', pos);
    if (lt < 0) break;
    const gt = body.indexOf('>', lt + 1);
    if (gt < 0) break;
    const rawTag = lower.slice(lt + 1, gt).trim();
    if (!rawTag || rawTag.startsWith('!')) {
      pos = gt + 1;
      continue;
    }

    if (rawTag === 'ul' || rawTag.startsWith('ul ') || rawTag === 'ol' || rawTag.startsWith('ol ')) {
      if (!rawTag.endsWith('/')) listDepth += 1;
      pos = gt + 1;
      continue;
    }
    if (rawTag === '/ul' || rawTag === '/ol') {
      listDepth = Math.max(0, listDepth - 1);
      pos = gt + 1;
      continue;
    }

    if (rawTag.startsWith('/')) {
      pos = gt + 1;
      continue;
    }

    const spaceIdx = rawTag.search(/[\s/]/);
    const tagName = spaceIdx >= 0 ? rawTag.slice(0, spaceIdx) : rawTag;
    if (!BLOCK_TAGS.has(tagName) || rawTag.endsWith('/')) {
      pos = gt + 1;
      continue;
    }

    // Find matching closing tag (accounting for same-tag nesting for blockquote/table/li).
    const openPrefix = `<${tagName}`;
    const closeTag = `</${tagName}>`;
    let depth = 1;
    let cursor = gt + 1;
    let matchedClose = -1;
    while (depth > 0 && cursor < len) {
      const nextOpen = lower.indexOf(openPrefix, cursor);
      const nextClose = lower.indexOf(closeTag, cursor);
      if (nextClose < 0) {
        cursor = len;
        break;
      }
      if (nextOpen >= 0 && nextOpen < nextClose) {
        if (isTagNameBoundary(lower[nextOpen + openPrefix.length])) {
          const nestedEnd = lower.indexOf('>', nextOpen + openPrefix.length);
          if (nestedEnd < 0) {
            cursor = len;
            break;
          }
          if (lower[nestedEnd - 1] !== '/') depth += 1;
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

    const inner = matchedClose >= 0 ? body.slice(gt + 1, matchedClose) : body.slice(gt + 1);
    pos = matchedClose >= 0 ? matchedClose + closeTag.length : len;

    if (tagName === 'table') {
      const rows = parseXhtmlTable(inner);
      if (rows.length > 0) {
        const hasHeaderRow = inner.toLowerCase().includes('<th') || rows.length >= 2;
        blocks.push({ kind: 'table', rows, hasHeaderRow });
      }
    } else if (tagName === 'pre') {
      const text = extractPlainTextFromHtml(inner, true);
      if (text) blocks.push({ kind: 'code', text });
    } else if (tagName === 'blockquote') {
      const text = extractPlainTextFromHtml(inner);
      if (text) blocks.push({ kind: 'blockquote', text });
    } else if (tagName === 'li') {
      const text = extractPlainTextFromHtml(inner);
      if (text)
        blocks.push({ kind: 'list_item', text, ...(listDepth > 1 ? { depth: Math.min(6, listDepth - 1) } : {}) });
    } else if (tagName.length === 2 && tagName[0] === 'h') {
      const level = Number.parseInt(tagName[1]!, 10);
      const text = extractPlainTextFromHtml(inner);
      if (text && level >= 1 && level <= 6) {
        blocks.push({ kind: 'heading', level: level as 1 | 2 | 3 | 4 | 5 | 6, text });
      }
    } else {
      const text = extractPlainTextFromHtml(inner);
      if (text) blocks.push({ kind: 'paragraph', text });
    }
  }

  // Fallback for EPUBs using bare `<div>` prose without `<p>` tags.
  if (blocks.length === 0) {
    const fallback = extractPlainTextFromHtml(body);
    if (fallback) {
      for (const para of fallback.split(/\n{2,}/)) {
        const trimmed = para.trim();
        if (trimmed) blocks.push({ kind: 'paragraph', text: trimmed });
      }
    }
  }

  const firstHeading = blocks.find(
    (b): b is Extract<LibraryPreviewEpubBlock, { kind: 'heading' }> => b.kind === 'heading',
  );
  return {
    title: firstHeading?.text || docTitle,
    blocks,
  };
}

export function parseEpubDocument(buffer: Uint8Array): EpubParsedBook {
  if (buffer.byteLength > MAX_EPUB_READ_BYTES) {
    throw new HostError('DOCUMENT_TOO_LARGE', {
      reason: `EPUB file exceeds ${MAX_EPUB_READ_BYTES} bytes.`,
    });
  }

  let files: Record<string, Uint8Array>;
  try {
    files = extractBoundedZip(buffer, {
      maxEntries: MAX_EPUB_ZIP_ENTRIES,
      maxTotalCdEntries: MAX_EPUB_ZIP_ENTRIES,
      maxEntryBytes: MAX_EPUB_ENTRY_BYTES,
      maxTotalBytes: MAX_EPUB_TOTAL_UNCOMPRESSED_BYTES,
      maxCompressionRatio: MAX_EPUB_COMPRESSION_RATIO,
      selectEntry: isSelectedEpubEntry,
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
          reason: `EPUB archive rejected: ${err.message}`,
          zipReason: err.reason,
        });
      }
      throw new HostError('INVALID_DOCUMENT', {
        reason: `EPUB archive is invalid: ${err.message}`,
        zipReason: err.reason,
      });
    }
    throw new HostError('INVALID_DOCUMENT', { reason: 'Failed to read EPUB archive.' });
  }

  assertNotDrmEncrypted(files);

  const opfPath = findOpfPath(files);
  const opfBytes = getEntryCI(files, opfPath);
  if (!opfBytes) {
    throw new HostError('INVALID_DOCUMENT', { reason: 'EPUB package OPF file is unreadable.' });
  }
  const opfDir = posix.dirname(opfPath) === '.' ? '' : posix.dirname(opfPath);
  const opfXml = stripXmlPrologAndComments(strFromU8(opfBytes));

  const metadataEl = findElementsCI(opfXml, 'metadata', { maxItems: 1 })[0];
  const metadataXml = metadataEl?.inner ?? opfXml;
  const bookTitle = capEpubText(
    extractFirstMetadataValue(metadataXml, ['title']) || 'Untitled EPUB',
    MAX_EPUB_BOOK_TITLE_CHARS,
  );
  const rawAuthor = extractFirstMetadataValue(metadataXml, ['creator']);
  const author = rawAuthor ? capEpubText(rawAuthor, MAX_EPUB_AUTHOR_CHARS) : undefined;
  const rawLanguage = extractFirstMetadataValue(metadataXml, ['language']);
  const language = rawLanguage ? capEpubText(rawLanguage, MAX_EPUB_LANGUAGE_CHARS) : undefined;

  const manifestEl = findElementsCI(opfXml, 'manifest', { maxItems: 1 })[0];
  const manifestById = new Map<string, { href: string; mediaType: string; properties: string }>();
  let navPath: string | undefined;
  let ncxPath: string | undefined;

  if (manifestEl) {
    for (const item of findElementsCI(manifestEl.inner, 'item', { maxItems: 5_000 })) {
      const id = (item.attrs.id ?? '').trim();
      const rawHref = (item.attrs.href ?? '').trim();
      const mediaType = (item.attrs['media-type'] ?? '').trim().toLowerCase();
      const properties = (item.attrs.properties ?? '').trim().toLowerCase();
      if (!id || !rawHref) continue;
      const resolvedHref = normalizeZipPath(opfDir, rawHref);
      if (!resolvedHref) continue;
      manifestById.set(id, { href: resolvedHref, mediaType, properties });
      if (!navPath && properties.split(/\s+/).includes('nav')) {
        navPath = resolvedHref;
      }
      if (!ncxPath && mediaType === 'application/x-dtbncx+xml') {
        ncxPath = resolvedHref;
      }
    }
  }

  const spineEl = findElementsCI(opfXml, 'spine', { maxItems: 1 })[0];
  if (spineEl?.attrs.toc) {
    const tocManifestItem = manifestById.get(spineEl.attrs.toc);
    if (tocManifestItem) ncxPath = tocManifestItem.href;
  }

  const spineHrefs: string[] = [];
  const seenSpineHrefs = new Set<string>();
  if (spineEl) {
    for (const itemref of findElementsCI(spineEl.inner, 'itemref', { maxItems: MAX_EPUB_CHAPTERS })) {
      const idref = (itemref.attrs.idref ?? '').trim();
      if (!idref) continue;
      const manifestItem = manifestById.get(idref);
      if (manifestItem && !seenSpineHrefs.has(manifestItem.href) && Boolean(getEntryCI(files, manifestItem.href))) {
        seenSpineHrefs.add(manifestItem.href);
        spineHrefs.push(manifestItem.href);
      }
    }
  }

  if (spineHrefs.length === 0) {
    for (const key of Object.keys(files).sort()) {
      const lower = key.toLowerCase();
      if ((lower.endsWith('.xhtml') || lower.endsWith('.html') || lower.endsWith('.htm')) && key !== navPath) {
        spineHrefs.push(key);
        if (spineHrefs.length >= MAX_EPUB_CHAPTERS) break;
      }
    }
  }

  if (spineHrefs.length === 0) {
    throw new HostError('INVALID_DOCUMENT', { reason: 'EPUB spine contains no readable chapters.' });
  }

  // Parse TOC (prefer EPUB 3 nav.xhtml, fallback to EPUB 2 toc.ncx).
  let rawToc: RawTocEntry[] = [];
  if (navPath) {
    const navBytes = getEntryCI(files, navPath);
    if (navBytes) {
      const navDir = posix.dirname(navPath) === '.' ? '' : posix.dirname(navPath);
      rawToc = parseEpub3NavToc(strFromU8(navBytes), navDir);
    }
  }
  if (rawToc.length === 0 && ncxPath) {
    const ncxBytes = getEntryCI(files, ncxPath);
    if (ncxBytes) {
      const ncxDir = posix.dirname(ncxPath) === '.' ? '' : posix.dirname(ncxPath);
      rawToc = parseEpub2NcxToc(strFromU8(ncxBytes), ncxDir);
    }
  }

  const chapterIndexByHref = new Map<string, number>();
  const tocTitleByChapter = new Map<number, string>();
  spineHrefs.forEach((href, idx) => {
    chapterIndexByHref.set(href.toLowerCase(), idx + 1);
  });

  const toc: LibraryPreviewEpubTocItem[] = [];
  for (const entry of rawToc) {
    const chapterIdx = chapterIndexByHref.get(entry.href.toLowerCase());
    if (!chapterIdx) continue;
    const cappedTitle = capEpubText(entry.title, MAX_EPUB_TOC_TITLE_CHARS);
    if (!tocTitleByChapter.has(chapterIdx)) {
      tocTitleByChapter.set(chapterIdx, cappedTitle);
    }
    toc.push({
      title: cappedTitle,
      chapterIndex: chapterIdx,
      depth: Math.min(4, Math.max(0, entry.depth)),
    });
    if (toc.length >= MAX_EPUB_TOC_ITEMS) break;
  }

  const chapters: EpubChapter[] = [];
  for (let i = 0; i < spineHrefs.length; i++) {
    const href = spineHrefs[i]!;
    const idx = i + 1;
    const bytes = getEntryCI(files, href);
    if (!bytes) continue;
    const parsed = parseEpubChapterHtml(strFromU8(bytes));
    const title = capEpubText(
      tocTitleByChapter.get(idx) || parsed.title || `Chapter ${idx}`,
      MAX_EPUB_BOOK_TITLE_CHARS,
    );
    chapters.push({
      index: idx,
      href,
      title,
      blocks: parsed.blocks,
    });
  }

  if (chapters.length === 0) {
    throw new HostError('INVALID_DOCUMENT', { reason: 'EPUB chapters could not be extracted.' });
  }

  const finalToc: LibraryPreviewEpubTocItem[] =
    toc.length > 0
      ? toc
      : chapters.slice(0, MAX_EPUB_TOC_ITEMS).map((ch) => ({
          title: capEpubText(ch.title, MAX_EPUB_TOC_TITLE_CHARS),
          chapterIndex: ch.index,
          depth: 0,
        }));

  return {
    title: bookTitle,
    ...(author ? { author } : {}),
    ...(language ? { language } : {}),
    toc: finalToc,
    chapters,
  };
}

function escapeMdTableCell(cell: string): string {
  return cell.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

export function renderEpubBlocksToMarkdown(blocks: readonly LibraryPreviewEpubBlock[]): string {
  const parts: string[] = [];
  for (const block of blocks) {
    if (block.kind === 'heading') {
      parts.push(`${'#'.repeat(block.level)} ${block.text}`);
    } else if (block.kind === 'paragraph') {
      parts.push(block.text);
    } else if (block.kind === 'blockquote') {
      parts.push(
        block.text
          .split('\n')
          .map((line) => `> ${line}`)
          .join('\n'),
      );
    } else if (block.kind === 'list_item') {
      parts.push(`${'  '.repeat(block.depth ?? 0)}- ${block.text}`);
    } else if (block.kind === 'code') {
      parts.push(`\`\`\`\n${block.text}\n\`\`\``);
    } else if (block.kind === 'table' && block.rows.length > 0) {
      const colCount = Math.max(...block.rows.map((r) => r.length));
      if (colCount > 0) {
        const header = Array.from({ length: colCount }, (_, i) => escapeMdTableCell(block.rows[0]?.[i] ?? ''));
        const sep = Array.from({ length: colCount }, () => '---');
        const bodyRows = block.rows
          .slice(1)
          .map((r) => Array.from({ length: colCount }, (_, i) => escapeMdTableCell(r[i] ?? '')));
        parts.push(
          [`| ${header.join(' | ')} |`, `| ${sep.join(' | ')} |`, ...bodyRows.map((r) => `| ${r.join(' | ')} |`)].join(
            '\n',
          ),
        );
      }
    }
  }
  return parts.join('\n\n');
}

export function renderEpubBookToIndexText(book: EpubParsedBook): string {
  const sections: string[] = [];
  const metaHeader = [book.title, book.author ? `Author: ${book.author}` : ''].filter(Boolean).join('\n');
  if (metaHeader) sections.push(metaHeader);
  for (const chapter of book.chapters) {
    const md = renderEpubBlocksToMarkdown(chapter.blocks);
    if (!md) continue;
    sections.push(`--- [ch.${chapter.index}] ${chapter.title} ---\n${md}`);
  }
  return sections.join('\n\n');
}

// Bounded in-memory LRU cache keyed by SHA-256 for fast chapter switching in previews.
const parsedEpubLru = new Map<string, EpubParsedBook>();

export function parseEpubDocumentCached(buffer: Uint8Array, precomputedSha256?: string): EpubParsedBook {
  const key = precomputedSha256 || createHash('sha256').update(buffer).digest('hex');
  const existing = parsedEpubLru.get(key);
  if (existing) {
    parsedEpubLru.delete(key);
    parsedEpubLru.set(key, existing);
    return existing;
  }
  const parsed = parseEpubDocument(buffer);
  parsedEpubLru.set(key, parsed);
  while (parsedEpubLru.size > MAX_EPUB_LRU_BOOKS) {
    const oldest = parsedEpubLru.keys().next().value;
    if (oldest !== undefined) parsedEpubLru.delete(oldest);
    else break;
  }
  return parsed;
}

export function previewEpubBuffer(
  buffer: Uint8Array,
  options: {
    chapter?: number;
    maxBlocks?: number;
    remoteUtf8BudgetBytes?: number;
    thumbnail?: boolean;
  } = {},
): LibraryPreviewEpubData {
  const book = parseEpubDocumentCached(buffer);
  const totalChapters = book.chapters.length;
  const requestedChapter =
    typeof options.chapter === 'number' && Number.isFinite(options.chapter) ? Math.floor(options.chapter) : 1;
  const activeChapter = Math.max(1, Math.min(totalChapters, requestedChapter));
  const chapter = book.chapters[activeChapter - 1] ?? book.chapters[0]!;
  let toc = book.toc.slice(0, MAX_EPUB_TOC_ITEMS);
  const maxBlocks = options.thumbnail ? 8 : Math.max(1, options.maxBlocks ?? 400);

  let truncated = chapter.blocks.length > maxBlocks;
  let blocks: LibraryPreviewEpubBlock[] = chapter.blocks.slice(0, maxBlocks);

  if (options.thumbnail) {
    blocks = blocks.map((b) => {
      if (b.kind === 'table') {
        return {
          ...b,
          rows: b.rows.slice(0, 4).map((r) => r.slice(0, 4).map((c) => (c.length > 80 ? `${c.slice(0, 80)}…` : c))),
        };
      }
      return { ...b, text: b.text.length > 200 ? `${b.text.slice(0, 200)}…` : b.text };
    });
  } else if (options.remoteUtf8BudgetBytes && options.remoteUtf8BudgetBytes > 0) {
    const budget = options.remoteUtf8BudgetBytes;
    const baseEnvelope: LibraryPreviewEpubData = {
      title: book.title,
      ...(book.author ? { author: book.author } : {}),
      ...(book.language ? { language: book.language } : {}),
      totalChapters,
      activeChapter: chapter.index,
      chapterTitle: chapter.title,
      toc: [],
      blocks: [],
      truncated: false,
    };
    let usedBytes = Buffer.byteLength(JSON.stringify(baseEnvelope), 'utf8');
    const remoteToc: LibraryPreviewEpubTocItem[] = [];
    let tocBytes = 2; // `[]`
    for (const item of toc) {
      const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8') + (remoteToc.length > 0 ? 1 : 0);
      if (tocBytes + itemBytes > MAX_REMOTE_EPUB_TOC_BYTES || usedBytes + itemBytes > budget) {
        truncated = true;
        break;
      }
      remoteToc.push(item);
      tocBytes += itemBytes;
      usedBytes += itemBytes;
    }
    toc = remoteToc;

    const trimmed: LibraryPreviewEpubBlock[] = [];
    for (const block of blocks) {
      let nextBlock: LibraryPreviewEpubBlock;
      if (block.kind === 'table') {
        const rows = block.rows
          .slice(0, 40)
          .map((r) => r.slice(0, 20).map((c) => (c.length > 400 ? `${c.slice(0, 400)}…` : c)));
        nextBlock = { ...block, rows };
      } else {
        const text = block.text.length > 2_500 ? `${block.text.slice(0, 2_500)}…` : block.text;
        nextBlock = { ...block, text };
      }
      const sep = trimmed.length > 0 ? 1 : 0;
      const delta = Buffer.byteLength(JSON.stringify(nextBlock), 'utf8') + sep;
      if (usedBytes + delta > budget) {
        if (trimmed.length === 0 && nextBlock.kind !== 'table') {
          const remaining = budget - usedBytes - 64;
          if (remaining > 16) {
            const shrunk = { ...nextBlock, text: capEpubText(nextBlock.text, Math.max(8, Math.floor(remaining / 4))) };
            const shrunkBytes = Buffer.byteLength(JSON.stringify(shrunk), 'utf8');
            if (usedBytes + shrunkBytes <= budget) {
              trimmed.push(shrunk);
              usedBytes += shrunkBytes;
            }
          }
        }
        truncated = true;
        break;
      }
      trimmed.push(nextBlock);
      usedBytes += delta;
    }
    blocks = trimmed;
  }

  const result: LibraryPreviewEpubData = {
    title: book.title,
    ...(book.author ? { author: book.author } : {}),
    ...(book.language ? { language: book.language } : {}),
    totalChapters,
    activeChapter: chapter.index,
    chapterTitle: chapter.title,
    toc,
    blocks,
    truncated,
  };
  if (options.remoteUtf8BudgetBytes && options.remoteUtf8BudgetBytes > 0) {
    const budget = options.remoteUtf8BudgetBytes;
    while (result.blocks.length > 0 && Buffer.byteLength(JSON.stringify(result), 'utf8') > budget) {
      result.blocks.pop();
      result.truncated = true;
    }
    while (result.toc.length > 0 && Buffer.byteLength(JSON.stringify(result), 'utf8') > budget) {
      result.toc.pop();
      result.truncated = true;
    }
  }
  return result;
}
