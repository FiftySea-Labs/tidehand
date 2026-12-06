import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { inspectImageHeader, sliceBoundedText } from './read-ops';
import { compileGitignoreMatcher } from './search-ops';
import { buildWorkspaceDiffPreview } from './write-ops';

describe('workspace helper utilities', () => {
  it('slices bounded text by line range and caps full-file byte length', () => {
    const sample = ['line1', 'line2', 'line3', 'line4'].join('\n');
    assert.deepEqual(sliceBoundedText(sample, 2, 3), {
      text: 'line2\nline3',
      startLine: 2,
      endLine: 3,
      totalLines: 4,
      truncated: true,
    });
    assert.deepEqual(sliceBoundedText(sample, undefined, undefined), {
      text: sample,
      truncated: false,
    });
  });

  it('inspects PNG, GIF, JPEG, and WebP binary headers cleanly', () => {
    const png = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
    png.writeUInt32BE(640, 16);
    png.writeUInt32BE(480, 20);
    assert.deepEqual(inspectImageHeader(png), { mimeType: 'image/png', width: 640, height: 480 });

    const gif = Buffer.alloc(10);
    gif.write('GIF89a', 0, 'ascii');
    gif.writeUInt16LE(120, 6);
    gif.writeUInt16LE(80, 8);
    assert.deepEqual(inspectImageHeader(gif), { mimeType: 'image/gif', width: 120, height: 80 });

    const jpeg = Buffer.alloc(19);
    jpeg[0] = 0xff;
    jpeg[1] = 0xd8;
    jpeg[2] = 0xff;
    jpeg[3] = 0xc0; // SOF0
    jpeg.writeUInt16BE(11, 4); // segment length
    jpeg[6] = 8; // precision
    jpeg.writeUInt16BE(300, 7); // height
    jpeg.writeUInt16BE(500, 9); // width
    assert.deepEqual(inspectImageHeader(jpeg), { mimeType: 'image/jpeg', width: 500, height: 300 });

    const webpVp8x = Buffer.alloc(30);
    webpVp8x.write('RIFF', 0, 'ascii');
    webpVp8x.write('WEBP', 8, 'ascii');
    webpVp8x.write('VP8X', 12, 'ascii');
    // width - 1 = 799 (0x00031F), height - 1 = 599 (0x000257)
    webpVp8x[24] = 0x1f;
    webpVp8x[25] = 0x03;
    webpVp8x[26] = 0x00;
    webpVp8x[27] = 0x57;
    webpVp8x[28] = 0x02;
    webpVp8x[29] = 0x00;
    assert.deepEqual(inspectImageHeader(webpVp8x), { mimeType: 'image/webp', width: 800, height: 600 });

    const webpVp8 = Buffer.alloc(30);
    webpVp8.write('RIFF', 0, 'ascii');
    webpVp8.write('WEBP', 8, 'ascii');
    webpVp8.write('VP8 ', 12, 'ascii');
    webpVp8.writeUInt16LE(320, 26);
    webpVp8.writeUInt16LE(240, 28);
    assert.deepEqual(inspectImageHeader(webpVp8), { mimeType: 'image/webp', width: 320, height: 240 });

    const webpVp8l = Buffer.alloc(30);
    webpVp8l.write('RIFF', 0, 'ascii');
    webpVp8l.write('WEBP', 8, 'ascii');
    webpVp8l.write('VP8L', 12, 'ascii');
    webpVp8l.writeUInt32LE((159 & 0x3fff) | ((89 & 0x3fff) << 14), 21);
    assert.deepEqual(inspectImageHeader(webpVp8l), { mimeType: 'image/webp', width: 160, height: 90 });

    assert.equal(inspectImageHeader(Buffer.from('not an image')), null);
  });

  it('compiles gitignore rules including comments, directories, and negations', () => {
    const isIgnored = compileGitignoreMatcher(['# comment', '*.log', 'build/', '/dist/', '!important.log'].join('\n'));
    assert.equal(isIgnored('debug.log', false), true);
    assert.equal(isIgnored('important.log', false), false);
    assert.equal(isIgnored('build', true), true);
    assert.equal(isIgnored('build', false), false);
    assert.equal(isIgnored('sub/build', false), false);
    assert.equal(isIgnored('build/out.js', false), true);
    assert.equal(isIgnored('sub/build/out.js', false), true);
    assert.equal(isIgnored('dist', true), true);
    assert.equal(isIgnored('dist', false), false);
    assert.equal(isIgnored('dist/bundle.js', false), true);
    assert.equal(isIgnored('sub/dist/bundle.js', false), false);
    assert.equal(isIgnored('src/app.ts', false), false);
  });

  it('builds compact workspace diff previews with added/removed line counts', () => {
    const diff = buildWorkspaceDiffPreview('notes.md', 'a\nb\nc\n', 'a\nb2\nc\nd\n');
    assert.equal(diff.addedLines, 2);
    assert.equal(diff.removedLines, 1);
    assert.ok(diff.hunks.includes('-b'));
    assert.ok(diff.hunks.includes('+b2'));
  });
});
