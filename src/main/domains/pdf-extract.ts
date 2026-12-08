import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { HostError } from '../../shared/host';

const MAX_PDF_BYTES = 16 * 1024 * 1024;
const MAX_PDF_INFLATED_STREAM_BYTES = 8 * 1024 * 1024;
const MAX_PDF_TOTAL_INFLATED_BYTES = 32 * 1024 * 1024;
const MAX_EXTRACTED_CHARS = 512_000;

export interface PdfExtractResult {
  text: string;
  pageCount: number;
  engine: 'pdftotext' | 'builtin';
  truncated: boolean;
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
