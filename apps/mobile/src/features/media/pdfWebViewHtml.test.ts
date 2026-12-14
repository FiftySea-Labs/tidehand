import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { inflatePdfRuntimeBytes } from './pdfRuntimeAsset';
import {
  buildPdfWebViewHtml,
  escapePdfHtmlText,
  isPdfWebViewNavigationAllowed,
  parsePdfWebViewMessage,
  PDF_WEBVIEW_CSP,
} from './pdfWebViewHtml';

describe('pdfWebViewHtml', () => {
  it('embeds strict zero-egress CSP, polyfills, escaped title, and neutralizes </script>', () => {
    const html = buildPdfWebViewHtml({
      runtime: {
        js: 'globalThis.pdfjsLib={};/* </script><img src=x> */',
        css: '.pdf-page{background:var(--bg);}',
      },
      title: 'Report <2026> & "Q4".pdf',
      themeVars: {
        background: '#FAF9F6',
        text: '#1C1B1A',
        muted: '#7A7874',
        accent: '#E35A42;}</style><script>alert(1)</script>',
      },
    });

    assert.ok(html.includes(PDF_WEBVIEW_CSP));
    assert.ok(html.includes('<title>Report &lt;2026&gt; &amp; &quot;Q4&quot;.pdf</title>'));
    assert.ok(html.includes('Promise.withResolvers'));
    assert.ok(html.includes('URL.parse'));
    assert.ok(html.includes('useWorkerFetch: false'));
    assert.ok(html.includes('isEvalSupported: false'));
    assert.ok(html.includes('canvasMaxAreaInBytes: 16000000'));
    assert.ok(!html.includes('/* </script>'));
    assert.ok(!html.includes('https://'));
    assert.ok(!html.includes('http://'));
    assert.ok(!html.includes('alert(1)'));
  });

  it('allows only sandbox-local navigation schemes', () => {
    assert.equal(isPdfWebViewNavigationAllowed('about:blank'), true);
    assert.equal(isPdfWebViewNavigationAllowed('data:text/html;base64,abc'), true);
    assert.equal(isPdfWebViewNavigationAllowed('blob:null/123'), true);
    assert.equal(isPdfWebViewNavigationAllowed('https://example.com'), false);
    assert.equal(isPdfWebViewNavigationAllowed('file:///etc/passwd'), false);
  });

  it('parses structured inbound bridge messages safely', () => {
    assert.deepEqual(parsePdfWebViewMessage('{"type":"ready"}'), { type: 'ready' });
    assert.deepEqual(parsePdfWebViewMessage('{"type":"status","page":3,"pages":12,"zoom":1.5}'), {
      type: 'status',
      page: 3,
      pages: 12,
      zoom: 1.5,
    });
    assert.deepEqual(parsePdfWebViewMessage('{"type":"password","reason":"incorrect"}'), {
      type: 'password',
      reason: 'incorrect',
    });
    assert.deepEqual(
      parsePdfWebViewMessage('{"type":"searchResult","query":"budget","matches":4,"activeMatchIndex":1}'),
      { type: 'searchResult', query: 'budget', matches: 4, activeMatchIndex: 1 },
    );
    assert.equal(parsePdfWebViewMessage('not-json'), null);
    assert.equal(parsePdfWebViewMessage('{"type":"unknown"}'), null);
    assert.equal(escapePdfHtmlText("<b>'a'</b>"), '&lt;b&gt;&#39;a&#39;&lt;/b&gt;');
  });

  it('inflates the real bundled pdf.cgz artifact cleanly', () => {
    const assetPath = path.resolve(process.cwd(), 'assets/webview-runtimes/pdf.cgz');
    const raw = fs.readFileSync(assetPath);
    const runtime = inflatePdfRuntimeBytes(new Uint8Array(raw));
    assert.ok(runtime.js.includes('pdfjsLib'));
    assert.ok(runtime.js.includes('pdfjsWorker'));
    assert.ok(runtime.css.includes('.pdf-page'));
  });
});
