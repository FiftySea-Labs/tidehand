import { inflateSync } from 'node:zlib';
import { getActiveImageEncoder } from '../platform/image-encoder';
import { parseImageDimensions, parseSvgDimensions } from './image-dimensions';

export type ValidatedImageFormat = 'png' | 'jpeg' | 'webp' | 'gif' | 'svg';

export type ImageValidationResult =
  | {
      ok: true;
      format: ValidatedImageFormat;
      mimeType: string;
      width?: number;
      height?: number;
    }
  | {
      ok: false;
      code: 'UNSUPPORTED_IMAGE_FORMAT' | 'CORRUPT_IMAGE_DATA';
      reason: string;
    };

const MAX_IMAGE_DIMENSION = 16_384;
const MAX_PNG_DECOMPRESSED_BYTES = 128 * 1024 * 1024;
const MAX_SVG_BYTES = 5 * 1024 * 1024;

// Standard IEEE 802.3 CRC32 lookup table used by PNG chunk integrity verification.
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array, start: number, end: number): number {
  let crc = 0xffffffff;
  for (let i = start; i < end; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngSamplesPerPixel(colorType: number): number | null {
  switch (colorType) {
    case 0: // Grayscale
      return 1;
    case 2: // RGB
      return 3;
    case 3: // Indexed palette
      return 1;
    case 4: // Grayscale + Alpha
      return 2;
    case 6: // RGBA
      return 4;
    default:
      return null;
  }
}

function isValidPngBitDepth(colorType: number, bitDepth: number): boolean {
  switch (colorType) {
    case 0:
      return bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8 || bitDepth === 16;
    case 2:
    case 4:
    case 6:
      return bitDepth === 8 || bitDepth === 16;
    case 3:
      return bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8;
    default:
      return false;
  }
}

function expectedPngRawBytes(
  width: number,
  height: number,
  bitDepth: number,
  colorType: number,
  interlace: number,
): number | null {
  const spp = pngSamplesPerPixel(colorType);
  if (spp === null || !isValidPngBitDepth(colorType, bitDepth)) return null;
  const bitsPerPixel = spp * bitDepth;
  if (interlace === 0) {
    const rowBytes = Math.ceil((width * bitsPerPixel) / 8);
    return height * (1 + rowBytes);
  }
  if (interlace === 1) {
    // Adam7 interlacing uses 7 passes with deterministic starting offsets and strides.
    const startX = [0, 4, 0, 2, 0, 1, 0];
    const startY = [0, 0, 4, 0, 2, 0, 1];
    const stepX = [8, 8, 4, 4, 2, 2, 1];
    const stepY = [8, 8, 8, 4, 4, 2, 2];
    let total = 0;
    for (let pass = 0; pass < 7; pass++) {
      const pw = Math.ceil((width - startX[pass]!) / stepX[pass]!);
      const ph = Math.ceil((height - startY[pass]!) / stepY[pass]!);
      if (pw > 0 && ph > 0) {
        const rowBytes = Math.ceil((pw * bitsPerPixel) / 8);
        total += ph * (1 + rowBytes);
      }
    }
    return total;
  }
  return null;
}

function validatePng(buf: Buffer): ImageValidationResult {
  if (buf.length < 33) {
    return { ok: false, code: 'CORRUPT_IMAGE_DATA', reason: 'PNG file is truncated before IHDR completion.' };
  }
  const idatChunks: Buffer[] = [];
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let sawIhdr = false;
  let sawIend = false;
  let offset = 8;

  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const typeStart = offset + 4;
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    const crcEnd = dataEnd + 4;
    if (length > 0x7fffffff || crcEnd > buf.length) {
      return { ok: false, code: 'CORRUPT_IMAGE_DATA', reason: 'PNG chunk length exceeds file bounds.' };
    }
    const chunkType = buf.subarray(typeStart, dataStart).toString('ascii');
    const expectedCrc = buf.readUInt32BE(dataEnd);
    const actualCrc = crc32(buf, typeStart, dataEnd);
    if (expectedCrc !== actualCrc) {
      return { ok: false, code: 'CORRUPT_IMAGE_DATA', reason: `PNG ${chunkType} chunk CRC mismatch.` };
    }

    if (!sawIhdr) {
      if (chunkType !== 'IHDR' || length !== 13) {
        return { ok: false, code: 'CORRUPT_IMAGE_DATA', reason: 'PNG missing valid leading IHDR chunk.' };
      }
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      bitDepth = buf[dataStart + 8]!;
      colorType = buf[dataStart + 9]!;
      const compression = buf[dataStart + 10]!;
      const filter = buf[dataStart + 11]!;
      interlace = buf[dataStart + 12]!;
      if (width <= 0 || height <= 0 || width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION) {
        return { ok: false, code: 'CORRUPT_IMAGE_DATA', reason: `PNG dimensions out of bounds (${width}x${height}).` };
      }
      if (compression !== 0 || filter !== 0 || (interlace !== 0 && interlace !== 1)) {
        return { ok: false, code: 'CORRUPT_IMAGE_DATA', reason: 'PNG IHDR has invalid compression/filter/interlace.' };
      }
      if (!isValidPngBitDepth(colorType, bitDepth)) {
        return {
          ok: false,
          code: 'CORRUPT_IMAGE_DATA',
          reason: `PNG IHDR has invalid bitDepth=${bitDepth} for colorType=${colorType}.`,
        };
      }
      sawIhdr = true;
    } else if (chunkType === 'IDAT') {
      idatChunks.push(buf.subarray(dataStart, dataEnd));
    } else if (chunkType === 'IEND') {
      if (length !== 0) {
        return { ok: false, code: 'CORRUPT_IMAGE_DATA', reason: 'PNG IEND chunk must be empty.' };
      }
      sawIend = true;
      break;
    }

    offset = crcEnd;
  }

  if (!sawIhdr || !sawIend || idatChunks.length === 0) {
    return {
      ok: false,
      code: 'CORRUPT_IMAGE_DATA',
      reason: 'PNG is incomplete (missing IHDR, IDAT pixel data, or IEND trailer).',
    };
  }

  const expectedRaw = expectedPngRawBytes(width, height, bitDepth, colorType, interlace);
  if (expectedRaw === null) {
    return { ok: false, code: 'CORRUPT_IMAGE_DATA', reason: 'PNG header parameters cannot compute scanline size.' };
  }
  if (expectedRaw > MAX_PNG_DECOMPRESSED_BYTES) {
    return { ok: false, code: 'CORRUPT_IMAGE_DATA', reason: 'PNG decoded image size exceeds safety limit.' };
  }

  const compressed = idatChunks.length === 1 ? idatChunks[0]! : Buffer.concat(idatChunks);
  let raw: Buffer;
  try {
    raw = inflateSync(compressed, { maxOutputLength: expectedRaw + 1024 });
  } catch (err) {
    const detail = err instanceof Error ? err.message : 'zlib inflate failed';
    return { ok: false, code: 'CORRUPT_IMAGE_DATA', reason: `PNG IDAT zlib decompression failed: ${detail}` };
  }

  if (raw.length < expectedRaw) {
    return {
      ok: false,
      code: 'CORRUPT_IMAGE_DATA',
      reason: `PNG not enough pixel data: decompressed ${raw.length} bytes, expected ${expectedRaw} bytes for ${width}x${height}.`,
    };
  }

  // For non-interlaced PNGs, every scanline must start with a valid PNG filter byte (0..4).
  if (interlace === 0) {
    const spp = pngSamplesPerPixel(colorType)!;
    const stride = 1 + Math.ceil((width * spp * bitDepth) / 8);
    for (let row = 0; row < height; row++) {
      const filterByte = raw[row * stride]!;
      if (filterByte > 4) {
        return {
          ok: false,
          code: 'CORRUPT_IMAGE_DATA',
          reason: `PNG scanline ${row} has invalid filter byte (${filterByte}).`,
        };
      }
    }
  }

  return { ok: true, format: 'png', mimeType: 'image/png', width, height };
}

function validateJpeg(buf: Buffer): ImageValidationResult {
  const dims = parseImageDimensions(buf);
  if (
    !dims ||
    dims.width <= 0 ||
    dims.height <= 0 ||
    dims.width > MAX_IMAGE_DIMENSION ||
    dims.height > MAX_IMAGE_DIMENSION
  ) {
    return { ok: false, code: 'CORRUPT_IMAGE_DATA', reason: 'JPEG missing valid SOF frame dimensions.' };
  }
  // Scan JPEG markers to confirm Start-Of-Scan (0xFFDA) and trailing EOI (0xFFD9).
  let offset = 2;
  let sawSos = false;
  while (offset + 4 <= buf.length) {
    if (buf[offset] !== 0xff) break;
    while (offset < buf.length && buf[offset] === 0xff) offset++;
    if (offset >= buf.length) break;
    const marker = buf[offset++]!;
    if (marker === 0xda) {
      sawSos = true;
      break;
    }
    if (marker === 0xd9) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > buf.length) {
      return { ok: false, code: 'CORRUPT_IMAGE_DATA', reason: 'JPEG segment truncated before scan data.' };
    }
    const segLen = buf.readUInt16BE(offset);
    if (segLen < 2 || offset + segLen > buf.length) {
      return { ok: false, code: 'CORRUPT_IMAGE_DATA', reason: 'JPEG segment length exceeds file bounds.' };
    }
    offset += segLen;
  }
  if (!sawSos) {
    return { ok: false, code: 'CORRUPT_IMAGE_DATA', reason: 'JPEG missing Start-Of-Scan (SOS) image stream.' };
  }
  // Allow trailing zero/whitespace padding after EOI.
  let tail = buf.length - 1;
  while (tail > 1 && (buf[tail] === 0x00 || buf[tail] === 0x0a || buf[tail] === 0x0d || buf[tail] === 0x20)) {
    tail--;
  }
  if (tail < 3 || buf[tail - 1] !== 0xff || buf[tail] !== 0xd9) {
    return { ok: false, code: 'CORRUPT_IMAGE_DATA', reason: 'JPEG truncated before End-Of-Image (EOI) marker.' };
  }
  return { ok: true, format: 'jpeg', mimeType: 'image/jpeg', width: dims.width, height: dims.height };
}

function validateGif(buf: Buffer): ImageValidationResult {
  const dims = parseImageDimensions(buf);
  if (
    !dims ||
    dims.width <= 0 ||
    dims.height <= 0 ||
    dims.width > MAX_IMAGE_DIMENSION ||
    dims.height > MAX_IMAGE_DIMENSION
  ) {
    return { ok: false, code: 'CORRUPT_IMAGE_DATA', reason: 'GIF header has invalid dimensions.' };
  }
  let tail = buf.length - 1;
  while (tail > 10 && buf[tail] === 0x00) tail--;
  if (buf[tail] !== 0x3b) {
    return { ok: false, code: 'CORRUPT_IMAGE_DATA', reason: 'GIF truncated before trailer byte (0x3B).' };
  }
  return { ok: true, format: 'gif', mimeType: 'image/gif', width: dims.width, height: dims.height };
}

function validateWebp(buf: Buffer): ImageValidationResult {
  if (buf.length < 30) {
    return { ok: false, code: 'CORRUPT_IMAGE_DATA', reason: 'WebP file is truncated.' };
  }
  const declaredSize = buf.readUInt32LE(4) + 8;
  if (declaredSize > buf.length + 1) {
    return {
      ok: false,
      code: 'CORRUPT_IMAGE_DATA',
      reason: `WebP RIFF size mismatch: header declares ${declaredSize} bytes, file has ${buf.length} bytes.`,
    };
  }
  const dims = parseImageDimensions(buf);
  if (
    !dims ||
    dims.width <= 0 ||
    dims.height <= 0 ||
    dims.width > MAX_IMAGE_DIMENSION ||
    dims.height > MAX_IMAGE_DIMENSION
  ) {
    return { ok: false, code: 'CORRUPT_IMAGE_DATA', reason: 'WebP missing valid VP8/VP8L/VP8X dimensions.' };
  }
  return { ok: true, format: 'webp', mimeType: 'image/webp', width: dims.width, height: dims.height };
}

function looksLikeSvgText(text: string): boolean {
  const trimmed = text.replace(/^\uFEFF/, '').trimStart();
  if (!trimmed) return false;
  // Strip optional leading XML prolog, DOCTYPE, and comments before checking the root tag.
  const withoutProlog = trimmed
    .replace(/^(?:<\?xml[\s\S]*?\?>|<!DOCTYPE[\s\S]*?>|<!--[\s\S]*?-->|\s)+/i, '')
    .trimStart();
  return /^<svg(?:\s|>|\/)/i.test(withoutProlog);
}

function validateSvg(buf: Buffer): ImageValidationResult {
  if (buf.length === 0) {
    return { ok: false, code: 'CORRUPT_IMAGE_DATA', reason: 'SVG file is empty.' };
  }
  if (buf.length > MAX_SVG_BYTES) {
    return { ok: false, code: 'CORRUPT_IMAGE_DATA', reason: 'SVG file exceeds 5 MB safety limit.' };
  }
  // Reject binary payloads containing NUL bytes masquerading as SVG.
  if (buf.includes(0x00)) {
    return { ok: false, code: 'CORRUPT_IMAGE_DATA', reason: 'SVG contains binary NUL bytes.' };
  }
  const text = buf.toString('utf8');
  if (!looksLikeSvgText(text)) {
    return { ok: false, code: 'CORRUPT_IMAGE_DATA', reason: 'SVG is missing a valid <svg> root element.' };
  }
  const hasClosingTag = /<\/svg\s*>/i.test(text);
  const isSelfClosingRoot = /<svg\b[^>]*\/\s*>/i.test(text);
  if (!hasClosingTag && !isSelfClosingRoot) {
    return { ok: false, code: 'CORRUPT_IMAGE_DATA', reason: 'SVG root element is not closed (missing </svg>).' };
  }
  const dims = parseSvgDimensions(text);
  return {
    ok: true,
    format: 'svg',
    mimeType: 'image/svg+xml',
    ...(dims ? { width: dims.width, height: dims.height } : {}),
  };
}

function detectFormat(buf: Buffer, hintedMime?: string): ValidatedImageFormat | null {
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'png';
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'jpeg';
  }
  if (buf.length >= 6 && buf.subarray(0, 3).toString('ascii') === 'GIF') {
    const ver = buf.subarray(3, 6).toString('ascii');
    if (ver === '87a' || ver === '89a') return 'gif';
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'webp';
  }
  const normalizedHint = hintedMime?.toLowerCase().split(';')[0]?.trim();
  if (normalizedHint === 'image/svg+xml') {
    return 'svg';
  }
  if (!buf.includes(0x00) && buf.length <= MAX_SVG_BYTES && looksLikeSvgText(buf.subarray(0, 2048).toString('utf8'))) {
    return 'svg';
  }
  return null;
}

/**
 * Validates that an image buffer is both structurally intact and pixel-decodable
 * (including PNG chunk CRC + zlib scanline verification, SVG root/closure verification,
 * and Electron `nativeImage` decode verification when running in the Desktop host).
 */
export function validateImageBuffer(bytes: Buffer, hintedMime?: string): ImageValidationResult {
  if (!bytes || bytes.length === 0) {
    return { ok: false, code: 'CORRUPT_IMAGE_DATA', reason: 'Image buffer is empty.' };
  }
  const format = detectFormat(bytes, hintedMime);
  if (!format) {
    return { ok: false, code: 'UNSUPPORTED_IMAGE_FORMAT', reason: 'Unrecognized or unsupported image format.' };
  }

  let structural: ImageValidationResult;
  switch (format) {
    case 'png':
      structural = validatePng(bytes);
      break;
    case 'jpeg':
      structural = validateJpeg(bytes);
      break;
    case 'gif':
      structural = validateGif(bytes);
      break;
    case 'webp':
      structural = validateWebp(bytes);
      break;
    case 'svg':
      structural = validateSvg(bytes);
      break;
  }
  if (!structural.ok) return structural;

  // Electron's nativeImage.createFromBuffer only decodes PNG and JPEG; GIF and WebP rely on structural validation above.
  if (format === 'png' || format === 'jpeg') {
    const decodeCheck = getActiveImageEncoder().decodeCheck;
    if (decodeCheck) {
      const decoded = decodeCheck(bytes);
      if (!decoded.ok) {
        return {
          ok: false,
          code: 'CORRUPT_IMAGE_DATA',
          reason: `Native image decoder rejected ${format.toUpperCase()} payload.`,
        };
      }
      if (decoded.width && decoded.height && (!structural.width || !structural.height)) {
        return { ...structural, width: decoded.width, height: decoded.height };
      }
    }
  }

  return structural;
}
