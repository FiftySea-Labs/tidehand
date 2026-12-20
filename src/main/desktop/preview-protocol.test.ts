import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  clearPreviewEntries,
  getPreviewBufferByteTotal,
  handlePreviewRequest,
  MAX_TOTAL_PREVIEW_BUFFER_BYTES,
  PREVIEW_SCHEME,
  registerPreviewBuffer,
  registerPreviewFile,
  registerPreviewFromDataUrl,
} from './preview-protocol';

test('preview-protocol serves PDF inline and enforces sandbox CSP on SVG documents', async () => {
  clearPreviewEntries();
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-preview-proto-'));
  try {
    const pdfPath = join(dir, 'report.pdf');
    writeFileSync(pdfPath, Buffer.from('%PDF-1.4\n%%EOF\n', 'latin1'));

    const pdfReg = registerPreviewFile({ filePath: pdfPath, name: 'report.pdf', mimeType: 'application/pdf' });
    assert.ok(pdfReg.url.startsWith(`${PREVIEW_SCHEME}://asset/`));

    const pdfRes = await handlePreviewRequest(new Request(pdfReg.url));
    assert.equal(pdfRes.status, 200);
    assert.equal(pdfRes.headers.get('content-type'), 'application/pdf');
    assert.equal(pdfRes.headers.get('content-disposition'), 'inline');
    assert.equal(pdfRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(pdfRes.headers.get('cache-control'), 'no-store');

    const svgBytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>');
    const svgReg = registerPreviewBuffer({ bytes: svgBytes, name: 'chart.svg', mimeType: 'image/svg+xml' });
    const svgRes = await handlePreviewRequest(new Request(svgReg.url));
    assert.equal(svgRes.status, 200);
    assert.equal(svgRes.headers.get('content-type'), 'image/svg+xml');
    assert.match(svgRes.headers.get('content-security-policy') ?? '', /sandbox/);
    assert.equal(svgRes.headers.get('x-content-type-options'), 'nosniff');

    const fromData = registerPreviewFromDataUrl({
      dataUrl: `data:application/pdf;base64,${Buffer.from('%PDF-1.4').toString('base64')}`,
      name: 'remote.pdf',
    });
    const remoteRes = await handlePreviewRequest(new Request(fromData.url));
    assert.equal(remoteRes.status, 200);

    assert.throws(
      () =>
        registerPreviewBuffer({
          bytes: Buffer.from('<script>alert(1)</script>'),
          name: 'bad.html',
          mimeType: 'text/html',
        }),
      /PREVIEW_UNSUPPORTED_MIME/,
    );

    const missing = await handlePreviewRequest(
      new Request(`${PREVIEW_SCHEME}://asset/00000000-0000-0000-0000-000000000000/x.pdf`),
    );
    assert.equal(missing.status, 404);
    const wrongHost = await handlePreviewRequest(new Request(`${PREVIEW_SCHEME}://other/${pdfReg.id}/report.pdf`));
    assert.equal(wrongHost.status, 404);
  } finally {
    clearPreviewEntries();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('preview-protocol streams video files and buffers with HTTP HEAD and Range 206 support', async () => {
  clearPreviewEntries();
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-preview-video-'));
  try {
    const payload = Buffer.from('0123456789ABCDEF', 'ascii');
    const mp4Path = join(dir, 'clip.mp4');
    writeFileSync(mp4Path, payload);

    const fileReg = registerPreviewFile({ filePath: mp4Path, name: 'clip.mp4', mimeType: 'video/mp4' });
    const headRes = await handlePreviewRequest(new Request(fileReg.url, { method: 'HEAD' }));
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get('content-type'), 'video/mp4');
    assert.equal(headRes.headers.get('accept-ranges'), 'bytes');
    assert.equal(headRes.headers.get('content-length'), '16');

    const partialRes = await handlePreviewRequest(new Request(fileReg.url, { headers: { Range: 'bytes=4-9' } }));
    assert.equal(partialRes.status, 206);
    assert.equal(partialRes.headers.get('content-range'), 'bytes 4-9/16');
    assert.equal(partialRes.headers.get('content-length'), '6');
    assert.equal(await partialRes.text(), '456789');

    const suffixRes = await handlePreviewRequest(new Request(fileReg.url, { headers: { Range: 'bytes=-4' } }));
    assert.equal(suffixRes.status, 206);
    assert.equal(suffixRes.headers.get('content-range'), 'bytes 12-15/16');
    assert.equal(await suffixRes.text(), 'CDEF');

    const invalidRange = await handlePreviewRequest(new Request(fileReg.url, { headers: { Range: 'bytes=100-200' } }));
    assert.equal(invalidRange.status, 416);
    assert.equal(invalidRange.headers.get('content-range'), 'bytes */16');

    // Remote video buffer also supports Range streaming.
    const bufReg = registerPreviewBuffer({ bytes: payload, name: 'remote.webm', mimeType: 'video/webm' });
    const openRange = await handlePreviewRequest(new Request(bufReg.url, { headers: { Range: 'bytes=10-' } }));
    assert.equal(openRange.status, 206);
    assert.equal(openRange.headers.get('content-type'), 'video/webm');
    assert.equal(openRange.headers.get('content-range'), 'bytes 10-15/16');
    assert.equal(await openRange.text(), 'ABCDEF');

    // Non-GET/HEAD/OPTIONS HTTP methods return 405 Method Not Allowed.
    const postRes = await handlePreviewRequest(new Request(fileReg.url, { method: 'POST' }));
    assert.equal(postRes.status, 405);
    assert.equal(postRes.headers.get('allow'), 'GET, HEAD, OPTIONS');

    // RFC 9110 strict decimal Range validation rejects scientific/hex/signed syntax.
    for (const badRange of ['bytes=1e1-15', 'bytes=0x0-5', 'bytes=+0-5', 'bytes=-1e1']) {
      const badRes = await handlePreviewRequest(new Request(fileReg.url, { headers: { Range: badRange } }));
      assert.equal(badRes.status, 416, `expected 416 for ${badRange}`);
    }

    // Repeated registration of identical bytes deduplicates instead of inflating RAM.
    const dedupReg = registerPreviewBuffer({
      bytes: Buffer.from(payload),
      name: 'remote-copy.webm',
      mimeType: 'video/webm',
    });
    assert.equal(dedupReg.id, bufReg.id);
  } finally {
    clearPreviewEntries();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('preview-protocol enforces aggregate in-memory buffer byte cap via FIFO eviction', async () => {
  clearPreviewEntries();
  try {
    const chunkBytes = 45 * 1024 * 1024;
    const regs: Array<{ id: string; url: string }> = [];
    for (let i = 0; i < 4; i++) {
      const buf = Buffer.alloc(chunkBytes, i + 1);
      regs.push(registerPreviewBuffer({ bytes: buf, name: `vid-${i}.mp4`, mimeType: 'video/mp4' }));
    }
    assert.ok(getPreviewBufferByteTotal() <= MAX_TOTAL_PREVIEW_BUFFER_BYTES);
    const evictedRes = await handlePreviewRequest(new Request(regs[0]!.url, { method: 'HEAD' }));
    assert.equal(evictedRes.status, 404);
    const newestRes = await handlePreviewRequest(new Request(regs[3]!.url, { method: 'HEAD' }));
    assert.equal(newestRes.status, 200);
  } finally {
    clearPreviewEntries();
  }
});

test('preview-protocol enforces trusted-origin CORS for OPTIONS, 200/206, and 404/413 responses', async () => {
  clearPreviewEntries();
  try {
    const reg = registerPreviewBuffer({
      bytes: Buffer.from('%PDF-1.4\nhello world\n%%EOF'),
      name: 'sample.pdf',
      mimeType: 'application/pdf',
    });

    // Packaged file:// renderer sends Origin: null
    const optNull = await handlePreviewRequest(
      new Request(reg.url, { method: 'OPTIONS', headers: { Origin: 'null' } }),
    );
    assert.equal(optNull.status, 204);
    assert.equal(optNull.headers.get('access-control-allow-origin'), '*');
    assert.equal(optNull.headers.get('access-control-allow-headers'), 'Range');

    // Local dev server origin is reflected cleanly
    const optLocal = await handlePreviewRequest(
      new Request(reg.url, { method: 'OPTIONS', headers: { Origin: 'http://localhost:5173' } }),
    );
    assert.equal(optLocal.status, 204);
    assert.equal(optLocal.headers.get('access-control-allow-origin'), 'http://localhost:5173');

    // Untrusted external origin is rejected on preflight and receives no ACAO header on GET
    const optEvil = await handlePreviewRequest(
      new Request(reg.url, { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } }),
    );
    assert.equal(optEvil.status, 403);
    assert.equal(optEvil.headers.get('access-control-allow-origin'), null);

    const getEvil = await handlePreviewRequest(new Request(reg.url, { headers: { Origin: 'https://evil.example' } }));
    assert.equal(getEvil.status, 200);
    assert.equal(getEvil.headers.get('access-control-allow-origin'), null);

    // Trusted GET and Range 206 expose Content-Range & Accept-Ranges for pdfjs-dist
    const rangeOk = await handlePreviewRequest(
      new Request(reg.url, { headers: { Origin: 'null', Range: 'bytes=0-7' } }),
    );
    assert.equal(rangeOk.status, 206);
    assert.equal(rangeOk.headers.get('access-control-allow-origin'), '*');
    assert.ok(rangeOk.headers.get('access-control-expose-headers')?.includes('Content-Range'));
    assert.ok(rangeOk.headers.get('access-control-expose-headers')?.includes('Accept-Ranges'));

    // Expired/missing 404 still includes trusted-origin CORS headers so renderer sees 404 rather than status 0
    const missing = await handlePreviewRequest(
      new Request('tidehand-preview://asset/00000000-0000-0000-0000-000000000000/missing.pdf', {
        headers: { Origin: 'null' },
      }),
    );
    assert.equal(missing.status, 404);
    assert.equal(missing.headers.get('access-control-allow-origin'), '*');
  } finally {
    clearPreviewEntries();
  }
});
