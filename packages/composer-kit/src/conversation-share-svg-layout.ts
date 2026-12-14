import {
  type BuildConversationShareHtmlOptions,
  buildShareMessageRows,
  computeShareExportMetrics,
  type ShareCardAttachment,
  type ShareCardMessage,
  type ShareCardThemeColors,
} from './conversation-share';
import { renderMentionDisplayText } from './wire';

export interface ShareSvgRect {
  x: number;
  y: number;
  width: number;
  height: number;
  rx?: number;
  fill?: string;
  stroke?: string;
  strokeWidth?: number;
  opacity?: number;
}

export interface ShareSvgLine {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  stroke: string;
  strokeWidth?: number;
  opacity?: number;
}

export interface ShareSvgCircle {
  cx: number;
  cy: number;
  r: number;
  fill: string;
  opacity?: number;
}

export interface ShareSvgText {
  x: number;
  y: number;
  text: string;
  fontSize: number;
  fontWeight?: '400' | '500' | '600' | '700';
  fontFamily?: 'sans' | 'mono';
  fill: string;
  textAnchor?: 'start' | 'middle' | 'end';
  opacity?: number;
}

export interface ShareSvgImage {
  x: number;
  y: number;
  width: number;
  height: number;
  rx: number;
  href: string;
  borderColor: string;
}

export interface ShareSvgBrandMark {
  x: number;
  y: number;
  size: number;
  accentColor: string;
  neutralColor: string;
}

export interface ConversationShareSvgLayout {
  width: number;
  height: number;
  renderWidth: number;
  renderHeight: number;
  scale: number;
  sourceTooLarge: boolean;
  background: string;
  rects: ShareSvgRect[];
  lines: ShareSvgLine[];
  circles: ShareSvgCircle[];
  texts: ShareSvgText[];
  images: ShareSvgImage[];
  brandMark: ShareSvgBrandMark;
}

export interface BuildConversationShareSvgLayoutOptions extends BuildConversationShareHtmlOptions {
  /** Requested output pixel density (defaults to 2 for crisp HiDPI exports). */
  scale?: number;
}

const PAD_X = 22;
const PAD_TOP = 24;
const PAD_BOTTOM = 20;
const MSG_GAP = 18;
const BLOCK_GAP = 10;

// Strip XML 1.0 illegal control chars so SVG text nodes stay well-formed.
const CONTROL_CHAR_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g;

function cleanText(raw: string): string {
  return raw.replace(CONTROL_CHAR_RE, '');
}

/**
 * Estimates visual glyph advance width in `em` units across CJK, fullwidth punctuation,
 * emoji surrogate pairs, and Latin glyphs so wrapped SVG text stays inside bounds.
 */
function charEmWidth(cp: number, isMono: boolean): number {
  if (cp === 0x09) return isMono ? 1.2 : 1.5;
  // CJK Unified Ideographs, Hiragana, Katakana, Hangul, CJK punctuation, Fullwidth forms
  if (
    (cp >= 0x2e80 && cp <= 0x9fff) ||
    (cp >= 0xac00 && cp <= 0xd7af) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    cp >= 0x1f000
  ) {
    return 1.02;
  }
  if (isMono) return 0.62;
  if (cp === 0x20) return 0.28;
  // Narrow Latin chars
  if (
    cp === 0x69 ||
    cp === 0x6c ||
    cp === 0x49 ||
    cp === 0x6a ||
    cp === 0x74 ||
    cp === 0x66 ||
    cp === 0x72 ||
    cp === 0x2e ||
    cp === 0x2c ||
    cp === 0x3a ||
    cp === 0x3b ||
    cp === 0x21 ||
    cp === 0x7c ||
    cp === 0x27
  ) {
    return 0.34;
  }
  // Wide Latin chars
  if (cp === 0x6d || cp === 0x77 || cp === 0x4d || cp === 0x57 || cp === 0x40 || cp === 0x25) {
    return 0.86;
  }
  // Uppercase Latin
  if (cp >= 0x41 && cp <= 0x5a) return 0.72;
  return 0.56;
}

export function measureSvgTextWidth(text: string, fontSize: number, isMono = false): number {
  let em = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0x20;
    em += charEmWidth(cp, isMono);
  }
  return em * fontSize;
}

export function wrapSvgTextLines(text: string, maxWidth: number, fontSize: number, isMono = false): string[] {
  const safeMax = Math.max(fontSize * 2, maxWidth);
  const paragraphs = cleanText(text).replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];

  for (const para of paragraphs) {
    if (!para) {
      out.push('');
      continue;
    }
    let current = '';
    let currentWidth = 0;
    let lastBreakIdx = -1;
    let widthAtBreak = 0;

    for (const ch of para) {
      const cp = ch.codePointAt(0) ?? 0x20;
      const w = charEmWidth(cp, isMono) * fontSize;
      if (currentWidth + w > safeMax && current.length > 0) {
        if (!isMono && lastBreakIdx > 0 && currentWidth - widthAtBreak < safeMax * 0.45) {
          const head = current.slice(0, lastBreakIdx).trimEnd();
          const tail = current.slice(lastBreakIdx).trimStart();
          out.push(head);
          current = tail + ch;
          currentWidth = measureSvgTextWidth(current, fontSize, isMono);
        } else {
          out.push(current);
          current = ch === ' ' ? '' : ch;
          currentWidth = current ? w : 0;
        }
        lastBreakIdx = -1;
        widthAtBreak = 0;
      } else {
        current += ch;
        currentWidth += w;
        if (ch === ' ' || ch === '/' || ch === '-' || ch === '、' || ch === '，' || ch === '。') {
          lastBreakIdx = current.length;
          widthAtBreak = currentWidth;
        }
      }
    }
    if (current.length > 0) {
      out.push(current);
    }
  }

  return out.length > 0 ? out : [''];
}

function truncateSingleLine(text: string, maxWidth: number, fontSize: number): string {
  const single = cleanText(text).replace(/\s+/g, ' ').trim();
  if (measureSvgTextWidth(single, fontSize, false) <= maxWidth) return single;
  const ellipsisW = measureSvgTextWidth('…', fontSize, false);
  let out = '';
  let w = 0;
  for (const ch of single) {
    const cw = charEmWidth(ch.codePointAt(0) ?? 0x20, false) * fontSize;
    if (w + cw + ellipsisW > maxWidth) break;
    out += ch;
    w += cw;
  }
  return `${out}…`;
}

function normalizeInlineMarkdownPlain(raw: string): string {
  let s = cleanText(renderMentionDisplayText(raw));
  s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_m, alt: string) => (alt ? `[${alt}]` : ''));
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, '$1');
  s = s.replace(/\*\*\*([^*]+)\*\*\*/g, '$1');
  s = s.replace(/\*\*([^*]+)\*\*/g, '$1');
  s = s.replace(/~~([^~]+)~~/g, '$1');
  s = s.replace(/`([^`]+)`/g, '$1');
  s = s.replace(/(^|[\s(（])\*([^*\n]+)\*(?=[\s.,!?;:）)]|$)/g, '$1$2');
  return s;
}

function isTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|')) return false;
  const cells = trimmed
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());
  return cells.length >= 2 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

function splitTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());
}

interface LayoutCursor {
  y: number;
  rects: ShareSvgRect[];
  lines: ShareSvgLine[];
  circles: ShareSvgCircle[];
  texts: ShareSvgText[];
  images: ShareSvgImage[];
}

function decodeBase64PrefixBytes(base64: string, maxBytes: number): Uint8Array | null {
  const clean = base64.replace(/\s+/g, '');
  if (!clean) return null;
  const charsNeeded = Math.min(clean.length, Math.ceil(maxBytes / 3) * 4);
  const slice = clean.slice(0, charsNeeded - (charsNeeded % 4));
  if (!slice) return null;
  try {
    if (typeof atob === 'function') {
      const bin = atob(slice);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
      return out;
    }
    const buf = Buffer.from(slice, 'base64');
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  } catch {
    return null;
  }
}

/**
 * Parses intrinsic pixel dimensions from embedded PNG (IHDR) or JPEG (SOF0/1/2)
 * `data:image/*` URIs so SVG fallback cards preserve natural image aspect ratios.
 */
export function parseEmbeddedImageDimensions(dataUri: string): { width: number; height: number } | null {
  const commaIdx = dataUri.indexOf(',');
  if (commaIdx < 0) return null;
  const header = dataUri.slice(0, commaIdx).toLowerCase();
  const payload = dataUri.slice(commaIdx + 1);
  if (!header.includes(';base64')) return null;

  if (header.includes('image/png')) {
    const bytes = decodeBase64PrefixBytes(payload, 32);
    if (!bytes || bytes.length < 24) return null;
    if (bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) return null;
    const width = ((bytes[16]! << 24) | (bytes[17]! << 16) | (bytes[18]! << 8) | bytes[19]!) >>> 0;
    const height = ((bytes[20]! << 24) | (bytes[21]! << 16) | (bytes[22]! << 8) | bytes[23]!) >>> 0;
    return width > 0 && height > 0 ? { width, height } : null;
  }

  if (header.includes('image/jpeg') || header.includes('image/jpg')) {
    const bytes = decodeBase64PrefixBytes(payload, 4096);
    if (!bytes || bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
    let offset = 2;
    while (offset + 8 < bytes.length) {
      if (bytes[offset] !== 0xff) break;
      const marker = bytes[offset + 1]!;
      if (marker === 0xd9 || marker === 0xda) break;
      const len = (bytes[offset + 2]! << 8) | bytes[offset + 3]!;
      if (len < 2 || offset + 2 + len > bytes.length) break;
      if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
        const height = (bytes[offset + 5]! << 8) | bytes[offset + 6]!;
        const width = (bytes[offset + 7]! << 8) | bytes[offset + 8]!;
        return width > 0 && height > 0 ? { width, height } : null;
      }
      offset += 2 + len;
    }
  }

  return null;
}

function layoutAttachments(
  cursor: LayoutCursor,
  attachments: readonly ShareCardAttachment[],
  x: number,
  maxWidth: number,
  colors: ShareCardThemeColors,
): void {
  if (attachments.length === 0) return;

  const imageAtts = attachments.filter((att) => att.kind === 'image' && att.dataUri?.startsWith('data:image/'));
  const chipAtts = attachments.filter((att) => !(att.kind === 'image' && att.dataUri?.startsWith('data:image/')));

  for (const img of imageAtts) {
    const maxImgW = Math.min(maxWidth, 280);
    const maxImgH = 320;
    const parsed = parseEmbeddedImageDimensions(img.dataUri!);
    let imgW = Math.min(maxImgW, 260);
    let imgH = 180;
    if (parsed) {
      const ratio = parsed.width / parsed.height;
      if (ratio >= maxImgW / maxImgH) {
        imgW = Math.min(maxImgW, Math.max(80, parsed.width));
        imgH = Math.max(48, Math.min(maxImgH, Math.round(imgW / ratio)));
      } else {
        imgH = Math.min(maxImgH, Math.max(80, parsed.height));
        imgW = Math.max(48, Math.min(maxImgW, Math.round(imgH * ratio)));
      }
    }
    cursor.images.push({
      x,
      y: cursor.y,
      width: imgW,
      height: imgH,
      rx: 12,
      href: img.dataUri!,
      borderColor: colors.border,
    });
    cursor.y += imgH + 8;
  }

  if (chipAtts.length > 0) {
    let chipX = x;
    const chipH = 24;
    const chipPadX = 10;
    const chipGap = 6;
    for (const chip of chipAtts) {
      const label = truncateSingleLine(chip.name, maxWidth - chipPadX * 2, 12);
      const chipW = Math.min(maxWidth, Math.ceil(measureSvgTextWidth(label, 12) + chipPadX * 2));
      if (chipX > x && chipX + chipW > x + maxWidth) {
        chipX = x;
        cursor.y += chipH + chipGap;
      }
      cursor.rects.push({
        x: chipX,
        y: cursor.y,
        width: chipW,
        height: chipH,
        rx: 12,
        fill: colors.surfaceL2,
        stroke: colors.border,
        strokeWidth: 1,
      });
      cursor.texts.push({
        x: chipX + chipPadX,
        y: cursor.y + 16,
        text: label,
        fontSize: 12,
        fontWeight: '500',
        fill: colors.textSecondary,
      });
      chipX += chipW + chipGap;
    }
    cursor.y += chipH + 6;
  }
}

function layoutAssistantMarkdown(
  cursor: LayoutCursor,
  markdown: string,
  x: number,
  contentWidth: number,
  colors: ShareCardThemeColors,
): void {
  const lines = cleanText(markdown).replace(/\r\n?/g, '\n').split('\n');
  let i = 0;
  let blockCount = 0;

  const startBlock = () => {
    if (blockCount > 0) cursor.y += BLOCK_GAP;
    blockCount += 1;
  };

  while (i < lines.length) {
    const line = lines[i] ?? '';
    const trimmed = line.trim();
    if (!trimmed) {
      i += 1;
      continue;
    }

    // Fenced code block
    const fenceMatch = /^(`{3,}|~{3,})([^\n]*)$/.exec(trimmed);
    if (fenceMatch) {
      startBlock();
      const fence = fenceMatch[1]!;
      const fenceChar = fence[0]!;
      const closeRe = new RegExp(`^\\${fenceChar}{${fence.length},}\\s*$`);
      const lang = (fenceMatch[2] ?? '').trim().split(/\s+/)[0] ?? '';
      const rawCodeLines: string[] = [];
      i += 1;
      while (i < lines.length) {
        const cur = lines[i] ?? '';
        if (closeRe.test(cur.trim())) {
          i += 1;
          break;
        }
        rawCodeLines.push(cur);
        i += 1;
      }
      const wrappedCode: string[] = [];
      for (const cl of rawCodeLines.length > 0 ? rawCodeLines : ['']) {
        wrappedCode.push(...wrapSvgTextLines(cl, contentWidth - 24, 12, true));
      }
      const headH = lang ? 26 : 0;
      const codeLineH = 18.5;
      const bodyH = Math.max(1, wrappedCode.length) * codeLineH + 20;
      const cardH = headH + bodyH;
      cursor.rects.push({
        x,
        y: cursor.y,
        width: contentWidth,
        height: cardH,
        rx: 12,
        fill: colors.codeBg,
        stroke: colors.border,
        strokeWidth: 1,
      });
      if (lang) {
        cursor.texts.push({
          x: x + 12,
          y: cursor.y + 17,
          text: truncateSingleLine(lang.toLowerCase(), contentWidth - 24, 11),
          fontSize: 11,
          fontWeight: '600',
          fill: colors.muted,
        });
        cursor.lines.push({
          x1: x,
          y1: cursor.y + headH,
          x2: x + contentWidth,
          y2: cursor.y + headH,
          stroke: colors.border,
          strokeWidth: 1,
        });
      }
      let cy = cursor.y + headH + 10 + 12.5;
      for (const wl of wrappedCode) {
        if (wl) {
          cursor.texts.push({
            x: x + 12,
            y: cy,
            text: wl,
            fontSize: 12,
            fontFamily: 'mono',
            fill: colors.codeText,
          });
        }
        cy += codeLineH;
      }
      cursor.y += cardH;
      continue;
    }

    // Display math fence $$ ... $$ or \[ ... \] (both multi-line and single-line)
    const singleLineMath = /^\$\$(.+)\$\$$/.exec(trimmed) ?? /^\\\[(.+)\\\]$/.exec(trimmed);
    if (trimmed === '$$' || trimmed === '\\[' || singleLineMath) {
      startBlock();
      let expr = '';
      if (singleLineMath) {
        expr = (singleLineMath[1] ?? '').trim();
        i += 1;
      } else {
        const endTok = trimmed === '$$' ? '$$' : '\\]';
        const mathLines: string[] = [];
        i += 1;
        while (i < lines.length && (lines[i] ?? '').trim() !== endTok) {
          mathLines.push(lines[i] ?? '');
          i += 1;
        }
        if (i < lines.length) i += 1;
        expr = mathLines.join('\n').trim();
      }
      const wrapped = wrapSvgTextLines(expr, contentWidth - 24, 13, true);
      const lineH = 19;
      const boxH = Math.max(1, wrapped.length) * lineH + 20;
      cursor.rects.push({
        x,
        y: cursor.y,
        width: contentWidth,
        height: boxH,
        rx: 12,
        fill: colors.surfaceL2,
        stroke: colors.border,
        strokeWidth: 1,
      });
      let my = cursor.y + 10 + 13;
      for (const wl of wrapped) {
        cursor.texts.push({
          x: x + contentWidth / 2,
          y: my,
          text: wl,
          fontSize: 13,
          fontFamily: 'mono',
          fill: colors.text,
          textAnchor: 'middle',
        });
        my += lineH;
      }
      cursor.y += boxH;
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      startBlock();
      cursor.lines.push({
        x1: x,
        y1: cursor.y + 4,
        x2: x + contentWidth,
        y2: cursor.y + 4,
        stroke: colors.border,
        strokeWidth: 1,
      });
      cursor.y += 9;
      i += 1;
      continue;
    }

    // Heading
    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      startBlock();
      const level = headingMatch[1]!.length;
      const fontSize = level === 1 ? 18.5 : level === 2 ? 16.5 : level === 3 ? 15.5 : 14.5;
      const lineH = Math.round(fontSize * 1.4);
      const wrapped = wrapSvgTextLines(normalizeInlineMarkdownPlain(headingMatch[2]!), contentWidth, fontSize);
      for (const wl of wrapped) {
        cursor.texts.push({
          x,
          y: cursor.y + fontSize,
          text: wl,
          fontSize,
          fontWeight: level <= 3 ? '700' : '600',
          fill: colors.text,
        });
        cursor.y += lineH;
      }
      i += 1;
      continue;
    }

    // GFM table
    if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1] ?? '')) {
      startBlock();
      const headers = splitTableRow(line);
      i += 2;
      const bodyRows: string[][] = [];
      while (i < lines.length) {
        const rowLine = (lines[i] ?? '').trim();
        if (!rowLine.includes('|')) break;
        bodyRows.push(splitTableRow(rowLine));
        i += 1;
      }
      const colCount = Math.max(1, headers.length);
      const colW = contentWidth / colCount;
      const cellPadX = 8;
      const cellPadY = 7;
      const cellFontSize = 12;
      const cellLineH = 17;

      // Wide tables with narrow columns (< 56px) degrade cleanly into stacked key-value row blocks
      // so cell copy never overlaps neighboring columns in static vector exports.
      if (colW < 56) {
        const innerW = contentWidth - cellPadX * 2;
        const cleanHeaders = headers.map((h) => normalizeInlineMarkdownPlain(h));
        const stackedBlocks = (bodyRows.length > 0 ? bodyRows : [cleanHeaders]).map((row) => {
          const entryLines: Array<{ text: string; bold: boolean }> = [];
          for (let colIdx = 0; colIdx < colCount; colIdx += 1) {
            const label = cleanHeaders[colIdx] ?? `Col ${colIdx + 1}`;
            const val = normalizeInlineMarkdownPlain(row[colIdx] ?? '');
            const combined = bodyRows.length > 0 ? `${label}: ${val}` : label;
            for (const wl of wrapSvgTextLines(combined, innerW, cellFontSize)) {
              entryLines.push({ text: wl, bold: bodyRows.length === 0 });
            }
          }
          return {
            lines: entryLines,
            height: Math.max(1, entryLines.length) * cellLineH + cellPadY * 2,
          };
        });
        const totalH = stackedBlocks.reduce((acc, b) => acc + b.height, 0);
        const cardY = cursor.y;
        cursor.rects.push({
          x,
          y: cardY,
          width: contentWidth,
          height: totalH,
          rx: 12,
          fill: colors.surfaceL2,
          stroke: colors.border,
          strokeWidth: 1,
        });
        let ry = cardY;
        stackedBlocks.forEach((blk, blkIdx) => {
          if (blkIdx > 0) {
            cursor.lines.push({
              x1: x,
              y1: ry,
              x2: x + contentWidth,
              y2: ry,
              stroke: colors.border,
              strokeWidth: 1,
            });
          }
          let ty = ry + cellPadY + cellFontSize;
          for (const lineItem of blk.lines) {
            if (lineItem.text) {
              cursor.texts.push({
                x: x + cellPadX,
                y: ty,
                text: lineItem.text,
                fontSize: cellFontSize,
                fontWeight: lineItem.bold ? '600' : '400',
                fill: lineItem.bold ? colors.text : colors.textSecondary,
              });
            }
            ty += cellLineH;
          }
          ry += blk.height;
        });
        cursor.y = cardY + totalH;
        continue;
      }

      const allRows = [headers, ...bodyRows];
      const measuredRows = allRows.map((row) => {
        const cells = Array.from({ length: colCount }, (_, idx) =>
          wrapSvgTextLines(normalizeInlineMarkdownPlain(row[idx] ?? ''), colW - cellPadX * 2, cellFontSize),
        );
        const maxLines = Math.max(1, ...cells.map((c) => c.length));
        return { cells, height: maxLines * cellLineH + cellPadY * 2 };
      });
      const totalH = measuredRows.reduce((acc, r) => acc + r.height, 0);
      const cardY = cursor.y;
      cursor.rects.push({
        x,
        y: cardY,
        width: contentWidth,
        height: totalH,
        rx: 12,
        fill: colors.surfaceL2,
        stroke: colors.border,
        strokeWidth: 1,
      });
      // Header background band
      if (measuredRows[0]) {
        cursor.rects.push({
          x: x + 0.5,
          y: cardY + 0.5,
          width: contentWidth - 1,
          height: measuredRows[0].height - 0.5,
          rx: 11,
          fill: colors.codeBg,
        });
      }

      let ry = cardY;
      measuredRows.forEach((row, rowIdx) => {
        const isHeader = rowIdx === 0;
        if (rowIdx > 0) {
          cursor.lines.push({
            x1: x,
            y1: ry,
            x2: x + contentWidth,
            y2: ry,
            stroke: colors.border,
            strokeWidth: 1,
          });
        }
        row.cells.forEach((cellLines, colIdx) => {
          const cx = x + colIdx * colW + cellPadX;
          let ty = ry + cellPadY + cellFontSize;
          for (const cl of cellLines) {
            if (cl) {
              cursor.texts.push({
                x: cx,
                y: ty,
                text: cl,
                fontSize: cellFontSize,
                fontWeight: isHeader ? '600' : '400',
                fill: isHeader ? colors.text : colors.textSecondary,
              });
            }
            ty += cellLineH;
          }
        });
        ry += row.height;
      });
      cursor.y = cardY + totalH;
      continue;
    }

    // Blockquote
    if (trimmed.startsWith('>')) {
      startBlock();
      const quoteLines: string[] = [];
      while (i < lines.length && (lines[i] ?? '').trim().startsWith('>')) {
        quoteLines.push(normalizeInlineMarkdownPlain((lines[i] ?? '').trim().replace(/^>\s?/, '')));
        i += 1;
      }
      const wrapped: string[] = [];
      for (const ql of quoteLines) {
        wrapped.push(...wrapSvgTextLines(ql, contentWidth - 24, 14));
      }
      const lineH = 21.5;
      const boxH = Math.max(1, wrapped.length) * lineH + 16;
      cursor.rects.push({
        x,
        y: cursor.y,
        width: contentWidth,
        height: boxH,
        rx: 8,
        fill: colors.surfaceL2,
      });
      cursor.rects.push({
        x,
        y: cursor.y,
        width: 2.5,
        height: boxH,
        rx: 1,
        fill: colors.border,
      });
      let qy = cursor.y + 8 + 14;
      for (const wl of wrapped) {
        if (wl) {
          cursor.texts.push({
            x: x + 12,
            y: qy,
            text: wl,
            fontSize: 14,
            fill: colors.textSecondary,
          });
        }
        qy += lineH;
      }
      cursor.y += boxH;
      continue;
    }

    // Lists
    const listMatch = /^(\s*)([-*+]|\d+\.)\s+(.*)$/.exec(line);
    if (listMatch) {
      startBlock();
      const ordered = /^\d+\.$/.test(listMatch[2]!);
      let firstItem = true;
      while (i < lines.length) {
        const curLine = lines[i] ?? '';
        const m = /^(\s*)([-*+]|\d+\.)\s+(.*)$/.exec(curLine);
        if (!m) break;
        const itemOrdered = /^\d+\.$/.test(m[2]!);
        if (itemOrdered !== ordered) break;
        if (!firstItem) cursor.y += 6;
        firstItem = false;
        const indentPx = Math.min(3, Math.floor((m[1]?.length ?? 0) / 2)) * 14;
        const body = m[3] ?? '';
        const taskMatch = /^\[( |x|X)\]\s+(.*)$/.exec(body);
        const itemX = x + indentPx;
        const marker = ordered ? m[2]! : '•';
        const markerW = taskMatch ? 20 : Math.max(20, Math.ceil(measureSvgTextWidth(marker, 14.5) + 6));
        const textX = itemX + markerW;
        const textMaxW = Math.max(60, contentWidth - indentPx - markerW);
        const lineH = 22.5;

        if (taskMatch) {
          const checked = taskMatch[1]!.toLowerCase() === 'x';
          cursor.rects.push({
            x: itemX,
            y: cursor.y + 4,
            width: 13,
            height: 13,
            rx: 3.5,
            fill: checked ? colors.accent : colors.background,
            stroke: checked ? colors.accent : colors.border,
            strokeWidth: 1,
          });
          if (checked) {
            cursor.texts.push({
              x: itemX + 6.5,
              y: cursor.y + 14,
              text: '✓',
              fontSize: 10,
              fontWeight: '700',
              fill: colors.background,
              textAnchor: 'middle',
            });
          }
          const wrapped = wrapSvgTextLines(normalizeInlineMarkdownPlain(taskMatch[2] ?? ''), textMaxW, 14.5);
          for (const wl of wrapped) {
            cursor.texts.push({
              x: textX,
              y: cursor.y + 15,
              text: wl,
              fontSize: 14.5,
              fill: checked ? colors.muted : colors.text,
            });
            cursor.y += lineH;
          }
        } else {
          cursor.texts.push({
            x: itemX,
            y: cursor.y + 15,
            text: marker,
            fontSize: 14.5,
            fill: colors.muted,
          });
          const wrapped = wrapSvgTextLines(normalizeInlineMarkdownPlain(body), textMaxW, 14.5);
          for (const wl of wrapped) {
            cursor.texts.push({
              x: textX,
              y: cursor.y + 15,
              text: wl,
              fontSize: 14.5,
              fill: colors.text,
            });
            cursor.y += lineH;
          }
        }
        i += 1;
      }
      continue;
    }

    // Paragraph
    startBlock();
    const paraLines: string[] = [];
    while (i < lines.length) {
      const cur = lines[i] ?? '';
      const curTrim = cur.trim();
      if (
        !curTrim ||
        /^(`{3,}|~{3,})/.test(curTrim) ||
        curTrim === '$$' ||
        curTrim === '\\[' ||
        /^\$\$(.+)\$\$$/.test(curTrim) ||
        /^\\\[(.+)\\\]$/.test(curTrim) ||
        /^#{1,6}\s+/.test(curTrim) ||
        curTrim.startsWith('>') ||
        /^(\s*)([-*+]|\d+\.)\s+/.test(cur) ||
        /^(-{3,}|\*{3,}|_{3,})$/.test(curTrim) ||
        (curTrim.includes('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1] ?? ''))
      ) {
        break;
      }
      paraLines.push(normalizeInlineMarkdownPlain(cur));
      i += 1;
    }
    const lineH = 23.5;
    for (const pl of paraLines) {
      const wrapped = wrapSvgTextLines(pl, contentWidth, 14.5);
      for (const wl of wrapped) {
        if (wl) {
          cursor.texts.push({
            x,
            y: cursor.y + 15,
            text: wl,
            fontSize: 14.5,
            fill: colors.text,
          });
        }
        cursor.y += lineH;
      }
    }
    if (paraLines.length === 0) i += 1;
  }
}

function layoutUserMessage(
  cursor: LayoutCursor,
  message: ShareCardMessage,
  cardWidth: number,
  colors: ShareCardThemeColors,
): void {
  const contentWidth = cardWidth - PAD_X * 2;
  const maxBubbleW = Math.floor(contentWidth * 0.84);
  const bubblePadX = 15;
  const bubblePadY = 10;
  const innerMaxW = maxBubbleW - bubblePadX * 2;
  const cleanMsg = cleanText(renderMentionDisplayText(message.text)).trim();
  const wrapped = cleanMsg ? wrapSvgTextLines(cleanMsg, innerMaxW, 14.5) : [];
  const lineH = 22.5;

  const attachments = message.attachments ?? [];
  const hasAtts = attachments.length > 0;
  const maxTextLineW = wrapped.reduce((m, l) => Math.max(m, measureSvgTextWidth(l, 14.5)), 0);
  const bubbleW = hasAtts
    ? maxBubbleW
    : Math.max(48, Math.min(maxBubbleW, Math.ceil(maxTextLineW + bubblePadX * 2 + 4)));
  const bubbleX = cardWidth - PAD_X - bubbleW;
  const bubbleY = cursor.y;

  // Measure attachments inside a scratch cursor anchored at bubble interior
  const scratch: LayoutCursor = {
    y: bubbleY + bubblePadY,
    rects: [],
    lines: [],
    circles: [],
    texts: [],
    images: [],
  };
  if (hasAtts) {
    layoutAttachments(scratch, attachments, bubbleX + bubblePadX, bubbleW - bubblePadX * 2, colors);
  }
  const textStartY = scratch.y;
  const textBlockH = wrapped.length * lineH;
  const bubbleH = Math.max(40, textStartY - bubbleY + textBlockH + bubblePadY);

  cursor.rects.push({
    x: bubbleX,
    y: bubbleY,
    width: bubbleW,
    height: bubbleH,
    rx: 18,
    fill: colors.userBubbleBg,
    stroke: colors.userBubbleBorder,
    strokeWidth: 1,
  });
  cursor.rects.push(...scratch.rects);
  cursor.lines.push(...scratch.lines);
  cursor.circles.push(...scratch.circles);
  cursor.texts.push(...scratch.texts);
  cursor.images.push(...scratch.images);

  let ty = textStartY + 15;
  for (const wl of wrapped) {
    if (wl) {
      cursor.texts.push({
        x: bubbleX + bubblePadX,
        y: ty,
        text: wl,
        fontSize: 14.5,
        fill: colors.text,
      });
    }
    ty += lineH;
  }

  cursor.y = bubbleY + bubbleH;
}

/**
 * Pure vector layout engine for conversation long-image cards.
 *
 * Used by Mobile's `react-native-svg` (`svg.toDataURL()`) fallback path so exports
 * remain reliable on every binary without external dependencies or WebView canvas tainting.
 */
export function buildConversationShareSvgLayout(
  options: BuildConversationShareSvgLayoutOptions,
): ConversationShareSvgLayout {
  const width = Math.max(320, Math.min(720, Math.round(options.width ?? 390)));
  const contentWidth = width - PAD_X * 2;
  const colors = options.colors;
  const brandName = options.brandName?.trim() || 'TideHand';
  const rows = buildShareMessageRows(options.selectedMessages, options.allShareableIds);

  const cursor: LayoutCursor = {
    y: PAD_TOP,
    rects: [],
    lines: [],
    circles: [],
    texts: [],
    images: [],
  };

  // Optional header
  const title = options.conversationTitle?.trim();
  if (title) {
    cursor.texts.push({
      x: PAD_X,
      y: cursor.y + 13,
      text: truncateSingleLine(title, contentWidth, 13),
      fontSize: 13,
      fontWeight: '600',
      fill: colors.textSecondary,
    });
    cursor.y += 26;
    cursor.lines.push({
      x1: PAD_X,
      y1: cursor.y,
      x2: width - PAD_X,
      y2: cursor.y,
      stroke: colors.border,
      strokeWidth: 1,
    });
    cursor.y += 16;
  }

  rows.forEach((row, idx) => {
    if (idx > 0) cursor.y += MSG_GAP;
    if (row.hasGapBefore) {
      const midX = width / 2;
      const dotY = cursor.y + 4;
      for (const dx of [-9, 0, 9]) {
        cursor.circles.push({ cx: midX + dx, cy: dotY, r: 2, fill: colors.muted, opacity: 0.45 });
      }
      cursor.y += 16;
    }

    if (row.message.role === 'user') {
      layoutUserMessage(cursor, row.message, width, colors);
    } else {
      const sender = row.message.senderName.trim();
      if (sender) {
        cursor.texts.push({
          x: PAD_X,
          y: cursor.y + 12,
          text: truncateSingleLine(sender, contentWidth, 12.5),
          fontSize: 12.5,
          fontWeight: '600',
          fill: colors.textSecondary,
        });
        cursor.y += 20;
      }
      if (row.message.text.trim()) {
        layoutAssistantMarkdown(cursor, row.message.text, PAD_X, contentWidth, colors);
      }
      if (row.message.attachments?.length) {
        cursor.y += 8;
        layoutAttachments(cursor, row.message.attachments, PAD_X, contentWidth, colors);
      }
    }
  });

  // Footer
  cursor.y += 22;
  cursor.lines.push({
    x1: PAD_X,
    y1: cursor.y,
    x2: width - PAD_X,
    y2: cursor.y,
    stroke: colors.border,
    strokeWidth: 1,
  });
  cursor.y += 14;

  const brandMark: ShareSvgBrandMark = {
    x: PAD_X,
    y: cursor.y,
    size: 18,
    accentColor: colors.accent,
    neutralColor: colors.text,
  };
  cursor.texts.push({
    x: PAD_X + 25,
    y: cursor.y + 13.5,
    text: brandName,
    fontSize: 13,
    fontWeight: '600',
    fill: colors.text,
  });
  const meta = options.generatedAtLabel?.trim();
  if (meta) {
    cursor.texts.push({
      x: width - PAD_X,
      y: cursor.y + 13.5,
      text: truncateSingleLine(meta, contentWidth * 0.45, 11.5),
      fontSize: 11.5,
      fill: colors.muted,
      textAnchor: 'end',
    });
  }
  cursor.y += 18 + PAD_BOTTOM;

  const totalHeight = Math.max(120, Math.ceil(cursor.y));
  const metrics = computeShareExportMetrics(width, totalHeight, options.scale ?? 2);

  return {
    width,
    height: totalHeight,
    renderWidth: metrics.outWidth,
    renderHeight: metrics.outHeight,
    scale: metrics.effectiveScale,
    sourceTooLarge: metrics.sourceTooLarge,
    background: colors.background,
    rects: cursor.rects,
    lines: cursor.lines,
    circles: cursor.circles,
    texts: cursor.texts,
    images: cursor.images,
    brandMark,
  };
}
