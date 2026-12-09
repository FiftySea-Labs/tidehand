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

test('validateImageBuffer enforces native decodeCheck when registered', () => {
  const valid = makePng(4, 4, 6);
  registerImageEncoder({
    async resizeAndEncode() {
      return null;
    },
    decodeCheck() {
      return { ok: false };
    },
  });
  try {
    const rejected = validateImageBuffer(valid, 'image/png');
    assert.equal(rejected.ok, false);
    if (!rejected.ok) assert.equal(rejected.code, 'CORRUPT_IMAGE_DATA');
  } finally {
    registerImageEncoder(null);
  }
});
