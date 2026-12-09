import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  clearPreviewEntries,
  handlePreviewRequest,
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
