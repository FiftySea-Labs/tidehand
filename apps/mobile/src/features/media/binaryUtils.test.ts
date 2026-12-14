import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { classifyArtifactPreviewKind, isVideoMedia, uint8ArrayToBase64 } from './binaryUtils';

describe('binaryUtils', () => {
  it('classifies video files by MIME type or extension', () => {
    assert.equal(isVideoMedia('clip.mp4'), true);
    assert.equal(isVideoMedia('demo.MOV'), true);
    assert.equal(isVideoMedia('capture.m4v'), true);
    assert.equal(isVideoMedia('stream.webm'), true);
    assert.equal(isVideoMedia('movie.mkv'), true);
    assert.equal(isVideoMedia('mobile.3gp'), true);
    assert.equal(isVideoMedia('unknown.bin', 'video/quicktime'), true);
    assert.equal(isVideoMedia('photo.png', 'image/png'), false);

    assert.equal(classifyArtifactPreviewKind('clip.mp4', 'video/mp4'), 'video');
    assert.equal(classifyArtifactPreviewKind('demo.mov'), 'video');
    assert.equal(classifyArtifactPreviewKind('report.pdf', 'application/pdf'), 'pdf');
    assert.equal(classifyArtifactPreviewKind('diagram.png', 'image/png'), 'image');
    assert.equal(classifyArtifactPreviewKind('notes.md', 'text/markdown'), 'text');
    assert.equal(classifyArtifactPreviewKind('archive.zip', 'application/zip'), 'binary');
  });

  it('encodes Uint8Array to base64 accurately', () => {
    const bytes = new TextEncoder().encode('Hello TideHand!');
    assert.equal(uint8ArrayToBase64(bytes), Buffer.from(bytes).toString('base64'));
    assert.equal(uint8ArrayToBase64(new Uint8Array(0)), '');
  });
});
