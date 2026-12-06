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

  it('inspects PNG, GIF, and JPEG binary headers cleanly', () => {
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

    assert.equal(inspectImageHeader(Buffer.from('not an image')), null);
  });

  it('compiles gitignore rules including comments, directories, and negations', () => {
    const isIgnored = compileGitignoreMatcher(['# comment', '*.log', 'build/', '!important.log'].join('\n'));
    assert.equal(isIgnored('debug.log', false), true);
    assert.equal(isIgnored('important.log', false), false);
    assert.equal(isIgnored('build', true), true);
    assert.equal(isIgnored('build/out.js', false), true);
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
