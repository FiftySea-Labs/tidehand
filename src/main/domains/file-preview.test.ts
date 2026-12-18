import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyAttachment } from './attachments';
import { buildUnifiedFilePreview } from './file-preview';

test('buildUnifiedFilePreview returns image dataUrl + UTF-8 source for SVG files', () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 60"><rect width="100" height="60"/></svg>';
  const res = buildUnifiedFilePreview({ name: 'diagram.svg', mimeType: 'image/svg+xml' }, Buffer.from(svg, 'utf8'));
  assert.equal(res.previewKind, 'image');
  assert.ok(res.dataUrl?.startsWith('data:image/svg+xml;base64,'));
  assert.equal(res.text, svg);
});

test('buildUnifiedFilePreview parses CSV into sheet rows with activeSheet metadata', () => {
  const csv = 'Region,Revenue\nUS,1200\nEU,980\n';
  const res = buildUnifiedFilePreview({ name: 'metrics.csv', mimeType: 'text/csv' }, Buffer.from(csv, 'utf8'));
  assert.equal(res.previewKind, 'sheet');
  assert.ok(res.sheet);
  assert.deepEqual(res.sheet.rows[0], ['Region', 'Revenue']);
  assert.deepEqual(res.sheet.rows[1], ['US', '1200']);
  assert.equal(res.sheet.totalRows, 3);
});

test('buildUnifiedFilePreview routes Markdown, HTML, JSON, and unsupported binaries accurately', () => {
  const md = buildUnifiedFilePreview(
    { name: 'notes.md', mimeType: 'text/markdown' },
    Buffer.from('# Hello\n\nWorld', 'utf8'),
  );
  assert.equal(md.previewKind, 'markdown');
  assert.equal(md.text, '# Hello\n\nWorld');

  const html = buildUnifiedFilePreview(
    { name: 'card.html', mimeType: 'text/html' },
    Buffer.from('<div>Hi</div>', 'utf8'),
  );
  assert.equal(html.previewKind, 'html');
  assert.equal(html.text, '<div>Hi</div>');

  const json = buildUnifiedFilePreview(
    { name: 'config.json', mimeType: 'application/json' },
    Buffer.from('{"ok":true}', 'utf8'),
  );
  assert.equal(json.previewKind, 'text');
  assert.equal(json.language, 'json');

  const bin = buildUnifiedFilePreview(
    { name: 'archive.bin', mimeType: 'application/octet-stream' },
    Buffer.from([0x00, 0xff, 0x10, 0x20]),
  );
  assert.equal(bin.previewKind, 'unsupported');
});

test('buildUnifiedFilePreview keeps local PDFs up to 30 MiB previewable without base64 IPC overhead', () => {
  const bigPdf = Buffer.alloc(16 * 1024 * 1024, 0x20);
  bigPdf.write('%PDF-1.7\n', 0, 'ascii');
  const local = buildUnifiedFilePreview({ name: 'report.pdf', mimeType: 'application/pdf' }, bigPdf, {
    isRemote: false,
  });
  assert.equal(local.previewKind, 'pdf');
  assert.equal(local.dataUrl, undefined);

  const tooBig = Buffer.alloc(31 * 1024 * 1024, 0x20);
  const rejected = buildUnifiedFilePreview({ name: 'huge.pdf', mimeType: 'application/pdf' }, tooBig, {
    isRemote: false,
  });
  assert.equal(rejected.previewKind, 'unsupported');
});

test('buildUnifiedFilePreview and classifyAttachment handle video files for local and remote previews', () => {
  assert.equal(classifyAttachment('clip.mp4').mimeType, 'video/mp4');
  assert.equal(classifyAttachment('clip.mp4', 'application/octet-stream').mimeType, 'video/mp4');
  assert.equal(classifyAttachment('capture.mov', 'binary/octet-stream').mimeType, 'video/quicktime');
  assert.equal(classifyAttachment('capture.mov').mimeType, 'video/quicktime');
  assert.equal(classifyAttachment('walk.webm').mimeType, 'video/webm');
  assert.equal(classifyAttachment('recording.mkv').mimeType, 'video/x-matroska');

  const sampleVideo = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]);
  const localVideo = buildUnifiedFilePreview({ name: 'clip.mp4', mimeType: 'video/mp4' }, sampleVideo, {
    isRemote: false,
  });
  assert.equal(localVideo.previewKind, 'video');
  assert.equal(localVideo.reason, undefined);

  // Legacy attachment stored with application/octet-stream still previews cleanly as video.
  const legacyLocal = buildUnifiedFilePreview(
    { name: 'legacy.mp4', mimeType: 'application/octet-stream' },
    sampleVideo,
    { isRemote: false },
  );
  assert.equal(legacyLocal.previewKind, 'video');

  // Unsupported container (.avi) degrades cleanly to unsupported rather than failing later in preview-protocol.
  const aviVideo = buildUnifiedFilePreview({ name: 'old.avi', mimeType: 'video/x-msvideo' }, sampleVideo, {
    isRemote: false,
  });
  assert.equal(aviVideo.previewKind, 'unsupported');

  const remoteVideo = buildUnifiedFilePreview({ name: 'clip.mp4', mimeType: 'video/mp4' }, sampleVideo, {
    isRemote: true,
  });
  assert.equal(remoteVideo.previewKind, 'video');
  assert.equal(remoteVideo.reason, 'TRANSFER_REQUIRED');

  const thumbVideo = buildUnifiedFilePreview({ name: 'clip.mp4', mimeType: 'video/mp4' }, sampleVideo, {
    isRemote: true,
    thumbnail: true,
  });
  assert.equal(thumbVideo.previewKind, 'unsupported');
});
