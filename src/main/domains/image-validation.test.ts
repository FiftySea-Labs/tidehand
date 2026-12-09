import assert from 'node:assert/strict';
import test from 'node:test';
import { deflateSync } from 'node:zlib';
import { registerImageEncoder } from '../platform/image-encoder';
import { classifyAttachment } from './attachments';
import { parseImageDimensions } from './image-dimensions';
import { validateImageBuffer } from './image-validation';

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]!;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const tag = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0);
  return Buffer.concat([len, tag, data, crc]);
}

function makePng(width: number, height: number, colorType: 2 | 6, rawBytes?: Buffer): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = colorType;
  const spp = colorType === 6 ? 4 : 3;
  const scanlines = rawBytes ?? Buffer.alloc(height * (1 + width * spp));
  const idat = deflateSync(scanlines);
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

test('validateImageBuffer accepts intact PNG and rejects truncated pixel streams (not enough pixel data)', () => {
  const valid = makePng(64, 48, 2);
  const okRes = validateImageBuffer(valid, 'image/png');
  assert.equal(okRes.ok, true);
  if (okRes.ok) {
    assert.equal(okRes.format, 'png');
    assert.equal(okRes.width, 64);
    assert.equal(okRes.height, 48);
  }

  // Reproduce a valid-header PNG whose IDAT decompresses to only 1/3 of expected RGB scanline bytes.
  const truncatedScanlines = Buffer.alloc(48 * (1 + 64));
  const corrupt = makePng(64, 48, 2, truncatedScanlines);
  const badRes = validateImageBuffer(corrupt, 'image/png');
  assert.equal(badRes.ok, false);
  if (!badRes.ok) {
    assert.equal(badRes.code, 'CORRUPT_IMAGE_DATA');
    assert.match(badRes.reason, /not enough pixel data/i);
  }
});

test('validateImageBuffer rejects corrupted PNG CRC and missing IEND', () => {
  const valid = makePng(8, 8, 6);
  const badCrc = Buffer.from(valid);
  badCrc[badCrc.length - 1] ^= 0xff;
  const crcRes = validateImageBuffer(badCrc, 'image/png');
  assert.equal(crcRes.ok, false);
  if (!crcRes.ok) assert.equal(crcRes.code, 'CORRUPT_IMAGE_DATA');

  const noIend = valid.subarray(0, valid.length - 12);
  const truncRes = validateImageBuffer(noIend, 'image/png');
  assert.equal(truncRes.ok, false);
  if (!truncRes.ok) assert.equal(truncRes.code, 'CORRUPT_IMAGE_DATA');
});

test('validateImageBuffer and parseImageDimensions support SVG and reject malformed SVG', () => {
  const svgWithViewBox = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 450"><rect width="800" height="450"/></svg>',
  );
  const res = validateImageBuffer(svgWithViewBox, 'image/svg+xml');
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.format, 'svg');
    assert.equal(res.mimeType, 'image/svg+xml');
    assert.equal(res.width, 800);
    assert.equal(res.height, 450);
  }
  assert.deepEqual(parseImageDimensions(svgWithViewBox), { width: 800, height: 450 });
  assert.deepEqual(classifyAttachment('diagram.svg'), {
    kind: 'image',
    mimeType: 'image/svg+xml',
    dangerous: false,
  });

  const unclosedSvg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><circle cx="10" cy="10" r="5"/>');
  const badSvg = validateImageBuffer(unclosedSvg, 'image/svg+xml');
  assert.equal(badSvg.ok, false);
  if (!badSvg.ok) assert.equal(badSvg.code, 'CORRUPT_IMAGE_DATA');

  const binaryAsSvg = Buffer.from([0x3c, 0x73, 0x76, 0x67, 0x00, 0x3e]);
  const badBin = validateImageBuffer(binaryAsSvg, 'image/svg+xml');
  assert.equal(badBin.ok, false);
});

test('validateImageBuffer enforces native decodeCheck for PNG/JPEG without rejecting valid GIF or WebP', () => {
  const validPng = makePng(4, 4, 6);
  // Minimal valid 1x1 GIF89a with trailer 0x3B
  const validGif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
  // Minimal valid 1x1 lossless WebP (VP8L)
  const validWebp = Buffer.from('UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=', 'base64');

  // Simulate Electron nativeImage.createFromBuffer which only supports PNG/JPEG and fails on GIF/WebP.
  registerImageEncoder({
    async resizeAndEncode() {
      return null;
    },
    decodeCheck(raw) {
      const isPng = raw[0] === 0x89 && raw[1] === 0x50;
      return isPng ? { ok: false } : { ok: false };
    },
  });
  try {
    const rejectedPng = validateImageBuffer(validPng, 'image/png');
    assert.equal(rejectedPng.ok, false);
    if (!rejectedPng.ok) assert.equal(rejectedPng.code, 'CORRUPT_IMAGE_DATA');

    const acceptedGif = validateImageBuffer(validGif, 'image/gif');
    assert.equal(acceptedGif.ok, true);
    if (acceptedGif.ok) {
      assert.equal(acceptedGif.format, 'gif');
      assert.equal(acceptedGif.width, 1);
      assert.equal(acceptedGif.height, 1);
    }

    const acceptedWebp = validateImageBuffer(validWebp, 'image/webp');
    assert.equal(acceptedWebp.ok, true);
    if (acceptedWebp.ok) {
      assert.equal(acceptedWebp.format, 'webp');
      assert.equal(acceptedWebp.width, 1);
      assert.equal(acceptedWebp.height, 1);
    }
  } finally {
    registerImageEncoder(null);
  }
});

test('validateImageBuffer rejects PNG with invalid scanline filter byte', () => {
  const badScanlines = Buffer.alloc(4 * (1 + 4 * 3));
  badScanlines[0] = 9; // Valid PNG filter types are 0..4
  const badPng = makePng(4, 4, 2, badScanlines);
  const res = validateImageBuffer(badPng, 'image/png');
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.code, 'CORRUPT_IMAGE_DATA');
    assert.match(res.reason, /invalid filter byte/i);
  }
});
