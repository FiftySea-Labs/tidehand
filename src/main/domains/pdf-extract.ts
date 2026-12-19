import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inflateSync } from 'node:zlib';
import { HostError } from '../../shared/host';

const MAX_PDF_BYTES = 16 * 1024 * 1024;
const MAX_PDF_INFLATED_STREAM_BYTES = 8 * 1024 * 1024;
const MAX_PDF_TOTAL_INFLATED_BYTES = 32 * 1024 * 1024;
const MAX_EXTRACTED_CHARS = 512_000;

export const MAX_PDF_DEEP_READ_BYTES = 30 * 1024 * 1024; // 30 MiB
export const MAX_PDF_DEEP_READ_PAGES = 500;
export const MAX_PDF_DEEP_READ_CHARS = 1_000_000;
export const PDF_DEEP_READ_TIMEOUT_MS = 20_000;

export interface PdfExtractResult {
  text: string;
  pageCount: number;
  engine: 'pdftotext' | 'builtin';
  truncated: boolean;
}

export interface PdfPageEntry {
  page: number;
  charCount: number;
  text: string;
}

export interface PdfOutlineItem {
  title: string;
  page: number;
  children?: PdfOutlineItem[];
}

export interface PdfPagesExtractResult {
  sha256: string;
  pageCount: number;
  outline: PdfOutlineItem[];
  pages: PdfPageEntry[];
  engine: 'pdftotext' | 'pdfjs' | 'builtin';
  truncated: boolean;
}

export interface ExtractPdfPagesOptions {
  maxPages?: number;
  maxChars?: number;
  timeoutMs?: number;
  includeOutline?: boolean;
  /** Force skipping `pdftotext` (useful for testing `pdfjs-dist` fallback). */
  disablePdftotext?: boolean;
}

function decodePdfLiteralString(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    const next = raw[i + 1];
    if (next === undefined) break;
    if (next === 'n') {
      out += '\n';
      i += 1;
      continue;
    }
    if (next === 'r') {
      out += '\r';
      i += 1;
      continue;
    }
    if (next === 't') {
      out += '\t';
      i += 1;
      continue;
    }
    if (next === 'b') {
      out += '\b';
      i += 1;
      continue;
    }
    if (next === 'f') {
      out += '\f';
      i += 1;
      continue;
    }
    if (next === '(' || next === ')' || next === '\\') {
      out += next;
      i += 1;
      continue;
    }
    if (next === '\r' || next === '\n') {
      i += next === '\r' && raw[i + 2] === '\n' ? 2 : 1;
      continue;
    }
    if (/[0-7]/.test(next)) {
      let oct = next;
      let step = 1;
      while (step < 3 && /[0-7]/.test(raw[i + 1 + step] ?? '')) {
        oct += raw[i + 1 + step]!;
        step += 1;
      }
      out += String.fromCharCode(parseInt(oct, 8));
      i += step;
      continue;
    }
    out += next;
    i += 1;
  }
  return out;
}

function decodePdfHexString(hex: string): string {
  const clean = hex.replace(/\s+/g, '');
  if (!clean) return '';
  const padded = clean.length % 2 === 1 ? `${clean}0` : clean;
  const bytes = new Uint8Array(padded.length / 2);
  for (let i = 0; i < padded.length; i += 2) {
    bytes[i / 2] = parseInt(padded.slice(i, i + 2), 16);
  }
  // UTF-16BE BOM (FE FF)
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    let out = '';
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      out += String.fromCharCode((bytes[i]! << 8) | bytes[i + 1]!);
    }
    return out;
  }
  return Buffer.from(bytes).toString('latin1');
}

function extractTextFromContentStream(streamText: string): string {
  const parts: string[] = [];
  let inTextObject = false;
  let i = 0;
  const len = streamText.length;

  const readLiteral = (): string => {
    // Assumes streamText[i] === '('
    i += 1;
    let depth = 1;
    let buf = '';
    while (i < len && depth > 0) {
      const ch = streamText[i]!;
      if (ch === '\\' && i + 1 < len) {
        buf += ch + streamText[i + 1]!;
        i += 2;
        continue;
      }
      if (ch === '(') depth += 1;
      else if (ch === ')') {
        depth -= 1;
        if (depth === 0) {
          i += 1;
          break;
        }
      }
      buf += ch;
      i += 1;
    }
    return decodePdfLiteralString(buf);
  };

  const readHex = (): string => {
    // Assumes streamText[i] === '<' and not '<<'
    i += 1;
    let buf = '';
    while (i < len && streamText[i] !== '>') {
      buf += streamText[i]!;
      i += 1;
    }
    if (i < len && streamText[i] === '>') i += 1;
    return decodePdfHexString(buf);
  };

  const pendingStrings: string[] = [];

  while (i < len) {
    const ch = streamText[i]!;
    if (ch === '%') {
      const nl = streamText.indexOf('\n', i);
      if (nl < 0) break;
      i = nl + 1;
      continue;
    }
    if (ch === '(') {
      const str = readLiteral();
      if (inTextObject) pendingStrings.push(str);
      continue;
    }
    if (ch === '<') {
      if (streamText[i + 1] === '<') {
        i += 2;
        continue;
      }
      const str = readHex();
      if (inTextObject) pendingStrings.push(str);
      continue;
    }
    if (ch === '[' && inTextObject) {
      i += 1;
      let combined = '';
      while (i < len && streamText[i] !== ']') {
        const inner = streamText[i]!;
        if (inner === '(') {
          combined += readLiteral();
        } else if (inner === '<' && streamText[i + 1] !== '<') {
          combined += readHex();
        } else if (inner === '-' || (inner >= '0' && inner <= '9')) {
          let num = '';
          while (i < len && /[-0-9.]/.test(streamText[i]!)) {
            num += streamText[i]!;
            i += 1;
          }
          // Large negative kerning values represent word spaces in PDF TJ arrays.
          if (Number(num) < -180 && combined.length > 0 && !combined.endsWith(' ')) {
            combined += ' ';
          }
        } else {
          i += 1;
        }
      }
      if (i < len && streamText[i] === ']') i += 1;
      if (combined) pendingStrings.push(combined);
      continue;
    }
    if (/[A-Za-z*'"]/.test(ch)) {
      let token = '';
      while (i < len && /[A-Za-z0-9*'"]/.test(streamText[i]!)) {
        token += streamText[i]!;
        i += 1;
      }
      if (token === 'BT') {
        inTextObject = true;
        pendingStrings.length = 0;
      } else if (token === 'ET') {
        inTextObject = false;
        pendingStrings.length = 0;
        if (parts.length > 0 && !parts[parts.length - 1]!.endsWith('\n')) {
          parts.push('\n');
        }
      } else if (inTextObject && (token === 'Tj' || token === 'TJ' || token === "'" || token === '"')) {
        if (pendingStrings.length > 0) {
          const text = pendingStrings.join('');
          if (token === "'" || token === '"') parts.push('\n');
          parts.push(text);
          pendingStrings.length = 0;
        }
      } else if (inTextObject && (token === 'T*' || token === 'Td' || token === 'TD')) {
        if (parts.length > 0 && !parts[parts.length - 1]!.endsWith('\n')) {
          parts.push('\n');
        }
      }
      continue;
    }
    i += 1;
  }

  return parts
    .join('')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function tryPdftotext(filePath: string): string | null {
  if (process.env.TIDEHAND_DISABLE_PDFTOTEXT === '1') return null;
  for (const bin of ['pdftotext', '/opt/homebrew/bin/pdftotext', '/usr/local/bin/pdftotext']) {
    try {
      const output = execFileSync(bin, ['-enc', 'UTF-8', '-layout', filePath, '-'], {
        encoding: 'utf8',
        maxBuffer: 2 * 1024 * 1024,
        timeout: 8_000,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      if (typeof output === 'string') return output;
    } catch {
      // Fall through to next binary or built-in extractor.
    }
  }
  return null;
}

function estimatePageCount(rawLatin1: string): number {
  const matches = rawLatin1.match(/\/Type\s*\/Page\b/g);
  return matches && matches.length > 0 ? matches.length : 1;
}

/**
 * Extracts UTF-8 text from a PDF file. Uses `pdftotext` when installed on the
 * host for complex CIDFont/CJK layouts, and falls back to a zero-native-dependency
 * built-in parser powered by bounded `node:zlib` inflation for uncompressed and FlateDecode PDF streams.
 */
export function extractPdfText(filePath: string, maxChars: number = MAX_EXTRACTED_CHARS): PdfExtractResult {
  let buf: Buffer;
  try {
    buf = readFileSync(filePath);
  } catch {
    throw new HostError('RESOURCE_UNREADABLE');
  }
  if (buf.length > MAX_PDF_BYTES) {
    throw new HostError('FILE_TOO_LARGE', { maxBytes: MAX_PDF_BYTES });
  }
  const header = buf.subarray(0, 8).toString('latin1');
  if (!header.startsWith('%PDF-')) {
    throw new HostError('INVALID_PDF_FILE');
  }

  const latin1 = buf.toString('latin1');
  const pageCount = estimatePageCount(latin1);

  const external = tryPdftotext(filePath);
  if (external !== null) {
    const cleaned = external.replace(/\f/g, '\n\n').trim();
    const truncated = cleaned.length > maxChars;
    return {
      text: truncated ? cleaned.slice(0, maxChars) : cleaned,
      pageCount,
      engine: 'pdftotext',
      truncated,
    };
  }

  const extractedChunks: string[] = [];
  let totalChars = 0;
  let totalInflatedBytes = 0;
  let truncated = false;

  const streamMarker = Buffer.from('stream');
  const endStreamMarker = Buffer.from('endstream');
  let cursor = 0;

  while (cursor < buf.length && totalChars < maxChars) {
    const startIdx = buf.indexOf(streamMarker, cursor);
    if (startIdx < 0) break;
    // Ensure it is a standalone `stream` keyword preceded by whitespace or `>>`.
    const prevByte = startIdx > 0 ? buf[startIdx - 1] : 0x20;
    const afterKeyword = startIdx + streamMarker.length;
    const nextByte = buf[afterKeyword];
    if (
      (prevByte !== 0x0a && prevByte !== 0x0d && prevByte !== 0x20 && prevByte !== 0x3e) ||
      (nextByte !== 0x0a && nextByte !== 0x0d)
    ) {
      cursor = afterKeyword;
      continue;
    }

    let dataStart = afterKeyword;
    if (buf[dataStart] === 0x0d && buf[dataStart + 1] === 0x0a) dataStart += 2;
    else if (buf[dataStart] === 0x0a || buf[dataStart] === 0x0d) dataStart += 1;

    const endIdx = buf.indexOf(endStreamMarker, dataStart);
    if (endIdx < 0) break;
    cursor = endIdx + endStreamMarker.length;

    const dictSlice = latin1.slice(Math.max(0, startIdx - 512), startIdx);
    const isFlate = /\/FlateDecode\b/.test(dictSlice);
    const isImage = /\/Subtype\s*\/Image\b/.test(dictSlice);
    if (isImage) continue;

    let rawStream = buf.subarray(dataStart, endIdx);
    // Trim trailing CRLF/LF before `endstream`.
    while (
      rawStream.length > 0 &&
      (rawStream[rawStream.length - 1] === 0x0a || rawStream[rawStream.length - 1] === 0x0d)
    ) {
      rawStream = rawStream.subarray(0, rawStream.length - 1);
    }

    let decodedText: string | undefined;
    if (isFlate) {
      const remainingBudget = MAX_PDF_TOTAL_INFLATED_BYTES - totalInflatedBytes;
      if (remainingBudget <= 0) {
        throw new HostError('FILE_TOO_LARGE', {
          reason: 'pdf_decompression_limit_exceeded',
          maxBytes: MAX_PDF_TOTAL_INFLATED_BYTES,
        });
      }
      const maxOutputLength = Math.min(MAX_PDF_INFLATED_STREAM_BYTES, remainingBudget);
      try {
        const inflated = inflateSync(rawStream, { maxOutputLength });
        totalInflatedBytes += inflated.byteLength;
        decodedText = inflated.toString('latin1');
      } catch (err) {
        if (typeof err === 'object' && err !== null && 'code' in err && err.code === 'ERR_BUFFER_TOO_LARGE') {
          throw new HostError('FILE_TOO_LARGE', {
            reason: 'pdf_decompression_limit_exceeded',
            maxBytes: maxOutputLength,
          });
        }
        continue;
      }
    } else {
      decodedText = rawStream.toString('latin1');
    }

    if (!decodedText || (!decodedText.includes('BT') && !decodedText.includes('Tj') && !decodedText.includes('TJ'))) {
      continue;
    }
    const text = extractTextFromContentStream(decodedText);
    if (!text) continue;
    if (totalChars + text.length > maxChars) {
      extractedChunks.push(text.slice(0, maxChars - totalChars));
      totalChars = maxChars;
      truncated = true;
      break;
    }
    extractedChunks.push(text);
    totalChars += text.length;
  }

  return {
    text: extractedChunks.join('\n\n').trim(),
    pageCount,
    engine: 'builtin',
    truncated,
  };
}

/**
 * Splits `pdftotext` UTF-8 output on `\f` form-feed page breaks into exact 1-indexed
 * page entries while respecting page count and total character guardrails.
 */
export function splitPdftotextPages(
  rawOutput: string,
  maxPages: number = MAX_PDF_DEEP_READ_PAGES,
  maxChars: number = MAX_PDF_DEEP_READ_CHARS,
): { pages: PdfPageEntry[]; totalPages: number; truncated: boolean } {
  const normalized = rawOutput.replace(/\r\n?/g, '\n');
  const rawSegments = normalized.split('\f');
  // `pdftotext` appends a trailing `\f` after the final page; drop only that single trailing empty segment.
  if (rawSegments.length > 1 && rawSegments[rawSegments.length - 1] === '') {
    rawSegments.pop();
  }
  const totalPages = Math.max(1, rawSegments.length);
  const pages: PdfPageEntry[] = [];
  let usedChars = 0;
  let charTruncated = false;
  const pageTruncated = rawSegments.length > maxPages;

  const limit = Math.min(rawSegments.length, maxPages);
  for (let i = 0; i < limit; i += 1) {
    let text = rawSegments[i]!.replace(/[ \t]+\n/g, '\n').trim();
    const remaining = maxChars - usedChars;
    if (remaining <= 0) {
      charTruncated = true;
      break;
    }
    if (text.length > remaining) {
      text = text.slice(0, remaining);
      charTruncated = true;
    }
    pages.push({ page: i + 1, charCount: text.length, text });
    usedChars += text.length;
    if (charTruncated) break;
  }

  return { pages, totalPages, truncated: pageTruncated || charTruncated };
}

function tryPdftotextAsync(filePath: string, timeoutMs: number): Promise<string | null> {
  if (process.env.TIDEHAND_DISABLE_PDFTOTEXT === '1') return Promise.resolve(null);
  const bins = ['pdftotext', '/opt/homebrew/bin/pdftotext', '/usr/local/bin/pdftotext'];

  const attempt = (idx: number): Promise<string | null> => {
    if (idx >= bins.length) return Promise.resolve(null);
    return new Promise((resolveAttempt) => {
      execFile(
        bins[idx]!,
        ['-enc', 'UTF-8', '-layout', filePath, '-'],
        {
          encoding: 'utf8',
          maxBuffer: 16 * 1024 * 1024,
          timeout: timeoutMs,
        },
        (err, stdout) => {
          if (!err && typeof stdout === 'string') {
            resolveAttempt(stdout);
            return;
          }
          void attempt(idx + 1).then(resolveAttempt);
        },
      );
    });
  };
  return attempt(0);
}

interface PdfjsLegacyTextItem {
  str?: string;
  hasEOL?: boolean;
}

interface PdfjsLegacyOutlineNode {
  title?: string;
  dest?: string | unknown[] | null;
  items?: PdfjsLegacyOutlineNode[];
}

interface PdfjsLegacyDocument {
  numPages: number;
  getPage(pageNumber: number): Promise<{
    getTextContent(): Promise<{ items: PdfjsLegacyTextItem[] }>;
    cleanup?(): void;
  }>;
  getOutline(): Promise<PdfjsLegacyOutlineNode[] | null>;
  getDestination(id: string): Promise<unknown[] | null>;
  getPageIndex(ref: unknown): Promise<number>;
  cleanup?(): Promise<void> | void;
}

interface PdfjsLegacyModule {
  GlobalWorkerOptions?: { workerSrc?: string };
  getDocument(params: Record<string, unknown>): {
    promise: Promise<PdfjsLegacyDocument>;
    destroy?(): Promise<void> | void;
  };
}

let cachedPdfjsRuntime: {
  mod: PdfjsLegacyModule;
  cMapUrl?: string;
  standardFontDataUrl?: string;
} | null = null;

function resolvePdfjsAssets(): { workerUrl?: string; cMapUrl?: string; standardFontDataUrl?: string } {
  try {
    const anchor =
      typeof __filename === 'string' && __filename
        ? __filename
        : pathToFileURL(process.argv[1] || `${process.cwd()}/index.js`).href;
    const req = createRequire(anchor);
    const workerPath = req.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs');
    const pkgDir = dirname(dirname(dirname(workerPath)));
    const cmapsDir = join(pkgDir, 'cmaps');
    const fontsDir = join(pkgDir, 'standard_fonts');
    const toDirUrl = (dir: string) => {
      const href = pathToFileURL(dir).href;
      return href.endsWith('/') ? href : `${href}/`;
    };
    return {
      workerUrl: pathToFileURL(workerPath).href,
      ...(existsSync(cmapsDir) ? { cMapUrl: toDirUrl(cmapsDir) } : {}),
      ...(existsSync(fontsDir) ? { standardFontDataUrl: toDirUrl(fontsDir) } : {}),
    };
  } catch {
    return {};
  }
}

async function loadPdfjsLegacy(): Promise<{
  mod: PdfjsLegacyModule;
  cMapUrl?: string;
  standardFontDataUrl?: string;
}> {
  if (cachedPdfjsRuntime) return cachedPdfjsRuntime;
  const mod = (await import('pdfjs-dist/legacy/build/pdf.mjs')) as unknown as PdfjsLegacyModule;
  const assets = resolvePdfjsAssets();
  if (assets.workerUrl && mod.GlobalWorkerOptions) {
    mod.GlobalWorkerOptions.workerSrc = assets.workerUrl;
  }
  cachedPdfjsRuntime = {
    mod,
    cMapUrl: assets.cMapUrl,
    standardFontDataUrl: assets.standardFontDataUrl,
  };
  return cachedPdfjsRuntime;
}

async function resolveOutlineDestPage(
  doc: PdfjsLegacyDocument,
  dest: string | unknown[] | null | undefined,
): Promise<number | null> {
  if (!dest) return null;
  try {
    const explicit = typeof dest === 'string' ? await doc.getDestination(dest) : dest;
    if (!Array.isArray(explicit) || explicit.length === 0) return null;
    const ref = explicit[0];
    if (typeof ref === 'number' && Number.isInteger(ref) && ref >= 0) {
      return ref + 1;
    }
    if (ref && typeof ref === 'object') {
      const idx = await doc.getPageIndex(ref);
      if (Number.isInteger(idx) && idx >= 0) return idx + 1;
    }
  } catch {
    return null;
  }
  return null;
}

async function convertPdfjsOutline(
  doc: PdfjsLegacyDocument,
  nodes: readonly PdfjsLegacyOutlineNode[] | null | undefined,
  depth = 0,
): Promise<PdfOutlineItem[]> {
  if (!nodes || nodes.length === 0 || depth > 6) return [];
  const out: PdfOutlineItem[] = [];
  for (const node of nodes.slice(0, 200)) {
    const title = typeof node.title === 'string' ? node.title.replace(/\s+/g, ' ').trim() : '';
    const page = (await resolveOutlineDestPage(doc, node.dest)) ?? 1;
    const children =
      Array.isArray(node.items) && node.items.length > 0 ? await convertPdfjsOutline(doc, node.items, depth + 1) : [];
    if (title || children.length > 0) {
      out.push({
        title: title || `Page ${page}`,
        page,
        ...(children.length > 0 ? { children } : {}),
      });
    }
  }
  return out;
}

function joinPdfjsTextItems(items: readonly PdfjsLegacyTextItem[]): string {
  const parts: string[] = [];
  for (const item of items) {
    const str = typeof item.str === 'string' ? item.str : '';
    if (str) parts.push(str);
    if (item.hasEOL) parts.push('\n');
    else if (str && !str.endsWith(' ')) parts.push(' ');
  }
  return parts
    .join('')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

async function runWithTimeout<T>(timeoutMs: number, task: (checkExpired: () => void) => Promise<T>): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  const checkExpired = () => {
    if (Date.now() > deadline) {
      throw new HostError('TOOL_TIMEOUT', { message: `PDF extraction timed out after ${timeoutMs}ms.` });
    }
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      task(checkExpired),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new HostError('TOOL_TIMEOUT', { message: `PDF extraction timed out after ${timeoutMs}ms.` }));
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function extractWithPdfjs(
  buf: Buffer,
  options: {
    maxPages: number;
    maxChars: number;
    timeoutMs: number;
    includeOutline: boolean;
    outlineOnly?: boolean;
  },
): Promise<{ pageCount: number; outline: PdfOutlineItem[]; pages: PdfPageEntry[]; truncated: boolean }> {
  return runWithTimeout(options.timeoutMs, async (checkExpired) => {
    const { mod, cMapUrl, standardFontDataUrl } = await loadPdfjsLegacy();
    const loadingTask = mod.getDocument({
      data: new Uint8Array(buf),
      useSystemFonts: true,
      disableFontFace: true,
      isEvalSupported: false,
      verbosity: 0,
      ...(cMapUrl ? { cMapUrl, cMapPacked: true } : {}),
      ...(standardFontDataUrl ? { standardFontDataUrl } : {}),
    });
    let doc: PdfjsLegacyDocument | undefined;
    try {
      doc = await loadingTask.promise;
      checkExpired();
      const pageCount = Math.max(1, doc.numPages);
      let outline: PdfOutlineItem[] = [];
      if (options.includeOutline) {
        try {
          const rawOutline = await doc.getOutline();
          outline = await convertPdfjsOutline(doc, rawOutline);
        } catch {
          outline = [];
        }
      }
      if (options.outlineOnly) {
        return { pageCount, outline, pages: [], truncated: false };
      }

      const pages: PdfPageEntry[] = [];
      let usedChars = 0;
      let charTruncated = false;
      const pageTruncated = pageCount > options.maxPages;
      const limit = Math.min(pageCount, options.maxPages);
      for (let pageNum = 1; pageNum <= limit; pageNum += 1) {
        checkExpired();
        const page = await doc.getPage(pageNum);
        const content = await page.getTextContent();
        page.cleanup?.();
        let text = joinPdfjsTextItems(content.items ?? []);
        const remaining = options.maxChars - usedChars;
        if (remaining <= 0) {
          charTruncated = true;
          break;
        }
        if (text.length > remaining) {
          text = text.slice(0, remaining);
          charTruncated = true;
        }
        pages.push({ page: pageNum, charCount: text.length, text });
        usedChars += text.length;
        if (charTruncated) break;
      }
      return { pageCount, outline, pages, truncated: pageTruncated || charTruncated };
    } finally {
      try {
        await doc?.cleanup?.();
      } catch {
        // Ignore cleanup errors.
      }
      try {
        await loadingTask.destroy?.();
      } catch {
        // Ignore destroy errors.
      }
    }
  });
}

/**
 * Extracts per-page UTF-8 text and optional document outline (TOC) from a PDF file.
 *
 * - Path A (fast primary): `pdftotext -enc UTF-8 -layout <file> -`, splitting on `\f`
 *   form-feed page breaks into exact 1-indexed pages;
 * - Path B (zero-binary fallback + outline extraction): `pdfjs-dist/legacy/build/pdf.mjs`
 *   using locally bundled `cmaps` and `standard_fonts` (zero CDN egress);
 * - Guardrails: max 30 MiB file, max 500 pages, max 1,000,000 chars, 20s timeout.
 */
export async function extractPdfPages(
  filePath: string,
  options: ExtractPdfPagesOptions = {},
): Promise<PdfPagesExtractResult> {
  let info: ReturnType<typeof statSync>;
  try {
    info = statSync(filePath);
  } catch {
    throw new HostError('RESOURCE_UNREADABLE');
  }
  if (!info.isFile()) {
    throw new HostError('RESOURCE_UNREADABLE');
  }
  if (info.size > MAX_PDF_DEEP_READ_BYTES) {
    throw new HostError('FILE_TOO_LARGE', { maxBytes: MAX_PDF_DEEP_READ_BYTES });
  }

  let buf: Buffer;
  try {
    buf = readFileSync(filePath);
  } catch {
    throw new HostError('RESOURCE_UNREADABLE');
  }
  if (buf.length > MAX_PDF_DEEP_READ_BYTES) {
    throw new HostError('FILE_TOO_LARGE', { maxBytes: MAX_PDF_DEEP_READ_BYTES });
  }
  const header = buf.subarray(0, 8).toString('latin1');
  if (!header.startsWith('%PDF-')) {
    throw new HostError('INVALID_PDF_FILE');
  }

  const sha256 = createHash('sha256').update(buf).digest('hex');
  const maxPages = Math.max(1, Math.min(options.maxPages ?? MAX_PDF_DEEP_READ_PAGES, MAX_PDF_DEEP_READ_PAGES));
  const maxChars = Math.max(1_000, Math.min(options.maxChars ?? MAX_PDF_DEEP_READ_CHARS, MAX_PDF_DEEP_READ_CHARS));
  const timeoutMs = Math.max(1_000, Math.min(options.timeoutMs ?? PDF_DEEP_READ_TIMEOUT_MS, 60_000));
  const includeOutline = options.includeOutline === true;

  // Path A: fast `pdftotext` primary preserving `\f` page breaks.
  if (!options.disablePdftotext) {
    const raw = await tryPdftotextAsync(filePath, timeoutMs);
    if (raw !== null) {
      const split = splitPdftotextPages(raw, maxPages, maxChars);
      let outline: PdfOutlineItem[] = [];
      let pageCount = split.totalPages;
      if (includeOutline) {
        try {
          const meta = await extractWithPdfjs(buf, {
            maxPages,
            maxChars,
            timeoutMs: Math.min(timeoutMs, 8_000),
            includeOutline: true,
            outlineOnly: true,
          });
          outline = meta.outline;
          if (meta.pageCount > 0) pageCount = meta.pageCount;
        } catch {
          // Outline extraction is best-effort when pdftotext succeeded.
        }
      }
      return {
        sha256,
        pageCount,
        outline,
        pages: split.pages,
        engine: 'pdftotext',
        truncated: split.truncated,
      };
    }
  }

  // Path B: zero-binary `pdfjs-dist/legacy/build/pdf.mjs` fallback (with full CJK/CIDFont + outline).
  try {
    const parsed = await extractWithPdfjs(buf, {
      maxPages,
      maxChars,
      timeoutMs,
      includeOutline,
    });
    return {
      sha256,
      pageCount: parsed.pageCount,
      outline: parsed.outline,
      pages: parsed.pages,
      engine: 'pdfjs',
      truncated: parsed.truncated,
    };
  } catch (err) {
    if (err instanceof HostError && err.code === 'TOOL_TIMEOUT') throw err;
    // Last-resort fallback to built-in FlateDecode stream parser for malformed PDFs.
    const builtin = extractPdfText(filePath, Math.min(maxChars, MAX_EXTRACTED_CHARS));
    return {
      sha256,
      pageCount: builtin.pageCount,
      outline: [],
      pages: [{ page: 1, charCount: builtin.text.length, text: builtin.text }],
      engine: 'builtin',
      truncated: builtin.truncated,
    };
  }
}
