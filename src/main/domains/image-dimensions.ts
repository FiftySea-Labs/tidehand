export interface ImageDimensions {
  width: number;
  height: number;
}

function readUInt16BE(buf: Uint8Array, offset: number): number {
  return ((buf[offset]! << 8) | buf[offset + 1]!) >>> 0;
}

function readUInt16LE(buf: Uint8Array, offset: number): number {
  return (buf[offset]! | (buf[offset + 1]! << 8)) >>> 0;
}

function readUInt32BE(buf: Uint8Array, offset: number): number {
  return (
    ((buf[offset]! << 24) >>> 0) + ((buf[offset + 1]! << 16) >>> 0) + ((buf[offset + 2]! << 8) >>> 0) + buf[offset + 3]!
  );
}

function readUInt32LE(buf: Uint8Array, offset: number): number {
  return (
    buf[offset]! + ((buf[offset + 1]! << 8) >>> 0) + ((buf[offset + 2]! << 16) >>> 0) + ((buf[offset + 3]! << 24) >>> 0)
  );
}

function parsePng(buf: Uint8Array): ImageDimensions | undefined {
  if (buf.byteLength < 24) return undefined;
  if (
    buf[0] !== 0x89 ||
    buf[1] !== 0x50 ||
    buf[2] !== 0x4e ||
    buf[3] !== 0x47 ||
    buf[4] !== 0x0d ||
    buf[5] !== 0x0a ||
    buf[6] !== 0x1a ||
    buf[7] !== 0x0a
  )
    return undefined;
  const width = readUInt32BE(buf, 16);
  const height = readUInt32BE(buf, 20);
  return width > 0 && height > 0 ? { width, height } : undefined;
}

function parseGif(buf: Uint8Array): ImageDimensions | undefined {
  if (buf.byteLength < 10) return undefined;
  if (buf[0] !== 0x47 || buf[1] !== 0x49 || buf[2] !== 0x46 || buf[3] !== 0x38) return undefined;
  const width = readUInt16LE(buf, 6);
  const height = readUInt16LE(buf, 8);
  return width > 0 && height > 0 ? { width, height } : undefined;
}

function parseWebp(buf: Uint8Array): ImageDimensions | undefined {
  if (buf.byteLength < 30) return undefined;
  // RIFF....WEBP
  if (
    buf[0] !== 0x52 ||
    buf[1] !== 0x49 ||
    buf[2] !== 0x46 ||
    buf[3] !== 0x46 ||
    buf[8] !== 0x57 ||
    buf[9] !== 0x45 ||
    buf[10] !== 0x42 ||
    buf[11] !== 0x50
  )
    return undefined;

  const chunk = String.fromCharCode(buf[12]!, buf[13]!, buf[14]!, buf[15]!);
  if (chunk === 'VP8X' && buf.byteLength >= 30) {
    const width = 1 + (buf[24]! | (buf[25]! << 8) | (buf[26]! << 16));
    const height = 1 + (buf[27]! | (buf[28]! << 8) | (buf[29]! << 16));
    return width > 0 && height > 0 ? { width, height } : undefined;
  }
  if (chunk === 'VP8 ' && buf.byteLength >= 30) {
    const width = readUInt16LE(buf, 26) & 0x3fff;
    const height = readUInt16LE(buf, 28) & 0x3fff;
    return width > 0 && height > 0 ? { width, height } : undefined;
  }
  if (chunk === 'VP8L' && buf.byteLength >= 25 && buf[20] === 0x2f) {
    const bits = readUInt32LE(buf, 21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >>> 14) & 0x3fff) + 1;
    return width > 0 && height > 0 ? { width, height } : undefined;
  }
  return undefined;
}

function parseExifOrientation(buf: Uint8Array, start: number, end: number): number | undefined {
  // Expect "Exif\0\0" followed by TIFF header ("II" or "MM").
  if (end - start < 14) return undefined;
  if (
    buf[start] !== 0x45 ||
    buf[start + 1] !== 0x78 ||
    buf[start + 2] !== 0x69 ||
    buf[start + 3] !== 0x66 ||
    buf[start + 4] !== 0x00 ||
    buf[start + 5] !== 0x00
  )
    return undefined;
  const tiff = start + 6;
  const little = buf[tiff] === 0x49 && buf[tiff + 1] === 0x49;
  const big = buf[tiff] === 0x4d && buf[tiff + 1] === 0x4d;
  if (!little && !big) return undefined;
  const u16 = (off: number) => (little ? readUInt16LE(buf, off) : readUInt16BE(buf, off));
  const u32 = (off: number) => (little ? readUInt32LE(buf, off) : readUInt32BE(buf, off));
  if (u16(tiff + 2) !== 42) return undefined;
  const ifdOffset = u32(tiff + 4);
  const ifd = tiff + ifdOffset;
  if (ifd + 2 > end) return undefined;
  const entries = u16(ifd);
  for (let i = 0; i < entries; i++) {
    const entry = ifd + 2 + i * 12;
    if (entry + 12 > end) break;
    if (u16(entry) === 0x0112) {
      return u16(entry + 8);
    }
  }
  return undefined;
}

function parseJpeg(buf: Uint8Array): ImageDimensions | undefined {
  if (buf.byteLength < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return undefined;
  let offset = 2;
  let orientation = 1;
  while (offset + 4 <= buf.byteLength) {
    if (buf[offset] !== 0xff) break;
    while (offset < buf.byteLength && buf[offset] === 0xff) offset++;
    if (offset >= buf.byteLength) break;
    const marker = buf[offset++]!;
    if (marker === 0xd9 || marker === 0xda) break; // EOI or SOS
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > buf.byteLength) break;
    const len = readUInt16BE(buf, offset);
    if (len < 2 || offset + len > buf.byteLength) break;
    const segStart = offset + 2;
    const segEnd = offset + len;

    if (marker === 0xe1) {
      const exif = parseExifOrientation(buf, segStart, segEnd);
      if (exif !== undefined) orientation = exif;
    } else if (
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    ) {
      if (segEnd - segStart >= 5) {
        const height = readUInt16BE(buf, segStart + 1);
        const width = readUInt16BE(buf, segStart + 3);
        if (width > 0 && height > 0) {
          // EXIF orientations 5..8 rotate the image 90/270 degrees.
          return orientation >= 5 && orientation <= 8 ? { width: height, height: width } : { width, height };
        }
      }
      return undefined;
    }
    offset = segEnd;
  }
  return undefined;
}

function parseSvgLengthAttr(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  // Accept plain numbers or px units; ignore relative percentage/em lengths.
  const match = /^([0-9]+(?:\.[0-9]+)?)(?:px)?$/i.exec(trimmed);
  if (!match) return undefined;
  const val = Math.round(Number(match[1]));
  return Number.isFinite(val) && val > 0 && val <= 16_384 ? val : undefined;
}

/**
 * Extracts intrinsic width/height from an SVG root tag (`width`/`height` attributes or `viewBox`).
 */
export function parseSvgDimensions(svgText: string): ImageDimensions | undefined {
  const openTagMatch = /<svg\b([^>]*)>/i.exec(svgText);
  if (!openTagMatch) return undefined;
  const attrs = openTagMatch[1] ?? '';
  const widthAttr = /\bwidth\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(attrs);
  const heightAttr = /\bheight\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(attrs);
  const w = parseSvgLengthAttr(widthAttr?.[1] ?? widthAttr?.[2]);
  const h = parseSvgLengthAttr(heightAttr?.[1] ?? heightAttr?.[2]);
  if (w && h) return { width: w, height: h };

  const viewBoxMatch = /\bviewBox\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(attrs);
  const rawViewBox = viewBoxMatch?.[1] ?? viewBoxMatch?.[2];
  if (rawViewBox) {
    const parts = rawViewBox
      .trim()
      .split(/[\s,]+/)
      .map(Number);
    if (parts.length === 4 && parts.every((n) => Number.isFinite(n))) {
      const vbW = Math.round(parts[2]!);
      const vbH = Math.round(parts[3]!);
      if (vbW > 0 && vbH > 0 && vbW <= 16_384 && vbH <= 16_384) {
        return { width: w ?? vbW, height: h ?? vbH };
      }
    }
  }
  return undefined;
}

function parseSvg(buf: Uint8Array): ImageDimensions | undefined {
  if (buf.byteLength === 0 || buf.byteLength > 5 * 1024 * 1024) return undefined;
  const probeLen = Math.min(buf.byteLength, 4096);
  for (let i = 0; i < probeLen; i++) {
    if (buf[i] === 0x00) return undefined;
  }
  const head = new TextDecoder('utf-8', { fatal: false }).decode(buf.subarray(0, probeLen));
  if (!/<svg[\s>]/i.test(head)) return undefined;
  return parseSvgDimensions(head);
}

/**
 * Pure zero-dependency image header parser supporting PNG, GIF, WebP,
 * EXIF-orientation-aware JPEG, and SVG so clients can reserve exact aspect ratios
 * before downloading full images (eliminating chat layout shift).
 */
export function parseImageDimensions(bytes: Uint8Array): ImageDimensions | undefined {
  return parsePng(bytes) ?? parseGif(bytes) ?? parseWebp(bytes) ?? parseJpeg(bytes) ?? parseSvg(bytes);
}
