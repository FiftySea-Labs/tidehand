import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { deflateSync } from 'node:zlib';
import type { Store } from '../../shared/host';
import { registerImageEncoder } from '../platform/image-encoder';
import { MAX_REMOTE_WORKSPACE_IMAGE_INLINE_BYTES, readSafeWorkspaceImage } from './workspace-read';

const VALID_1X1_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==';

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

function makeLargeValidPng(): Buffer {
  const width = 512;
  const height = 512;
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const scanlines = Buffer.alloc(height * (1 + width * 3));
  // Fill with pseudo-random non-compressible RGB bytes so compressed IDAT exceeds 450 KiB.
  let seed = 1234567;
  for (let y = 0; y < height; y++) {
    const rowStart = y * (1 + width * 3);
    scanlines[rowStart] = 0;
    for (let x = 1; x < 1 + width * 3; x++) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      scanlines[rowStart + x] = (seed >>> 24) & 0xff;
    }
  }
  const idat = deflateSync(scanlines, { level: 1 });
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

function makeStore(workspacePath: string): Store {
  return {
    get: (_table: string, id: string) => (id === 'bot-1' ? ({ id: 'bot-1', workspacePath } as never) : undefined),
  } as unknown as Store;
}

test('readSafeWorkspaceImage reads valid PNG/SVG/AVIF, enforces 450 KiB frame budget, and rejects traversal/corrupt data', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-ws-img-'));
  try {
    const pngPath = join(dir, 'ok.png');
    writeFileSync(pngPath, Buffer.from(VALID_1X1_PNG_BASE64, 'base64'));
    const svgPath = join(dir, 'icon.svg');
    writeFileSync(
      svgPath,
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>',
    );
    const avifPath = join(dir, 'photo.avif');
    writeFileSync(
      avifPath,
      Buffer.from([0x00, 0x00, 0x00, 0x10, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66, 0x00, 0x00, 0x00, 0x00]),
    );
    const badPngPath = join(dir, 'bad.png');
    writeFileSync(badPngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]));
    const envPath = join(dir, '.env.png');
    writeFileSync(envPath, Buffer.from(VALID_1X1_PNG_BASE64, 'base64'));
    const largePngPath = join(dir, 'large.png');
    const largePng = makeLargeValidPng();
    assert.ok(largePng.byteLength > MAX_REMOTE_WORKSPACE_IMAGE_INLINE_BYTES);
    writeFileSync(largePngPath, largePng);

    const store = makeStore(dir);

    const png = await readSafeWorkspaceImage(store, 'bot-1', 'ok.png');
    assert.equal(png.mimeType, 'image/png');
    assert.equal(png.name, 'ok.png');
    assert.equal(png.base64, VALID_1X1_PNG_BASE64);

    const svg = await readSafeWorkspaceImage(store, 'bot-1', './icon.svg');
    assert.equal(svg.mimeType, 'image/svg+xml');

    const avif = await readSafeWorkspaceImage(store, 'bot-1', 'photo.avif');
    assert.equal(avif.mimeType, 'image/avif');

    await assert.rejects(() => readSafeWorkspaceImage(store, 'bot-1', '../outside.png'), /WORKSPACE_PATH_BLOCKED/);
    await assert.rejects(() => readSafeWorkspaceImage(store, 'bot-1', '.env.png'), /WORKSPACE_PATH_BLOCKED/);
    await assert.rejects(() => readSafeWorkspaceImage(store, 'bot-1', 'bad.png'), /CORRUPT_IMAGE_DATA/);
    // Without an encoder, oversized images must fail cleanly rather than exceeding 1 MiB frame limit.
    await assert.rejects(() => readSafeWorkspaceImage(store, 'bot-1', 'large.png'), /FILE_TOO_LARGE/);

    // With an encoder registered, oversized raster images downsample safely below 450 KiB.
    registerImageEncoder({
      async resizeAndEncode() {
        return { bytes: Buffer.from('small-jpeg-preview'), mimeType: 'image/jpeg' };
      },
    });
    try {
      const previewed = await readSafeWorkspaceImage(store, 'bot-1', 'large.png');
      assert.equal(previewed.mimeType, 'image/jpeg');
      assert.equal(previewed.preview, true);
      assert.ok(previewed.bytes <= MAX_REMOTE_WORKSPACE_IMAGE_INLINE_BYTES);
    } finally {
      registerImageEncoder(null);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
