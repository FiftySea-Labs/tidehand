import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Execution, type Item, type Store } from '../../shared/host';
import { extractMcpContentItems, formatCodexToolContentItems } from '../models/mcp-result-format';
import {
  createElectronOffscreenRenderer,
  isAllowedOffscreenRequestUrl,
  renderMarkdownToHtml,
  runSerializedOffscreen,
  wrapEditorialPrintHtml,
  type HtmlOffscreenRenderer,
  type HtmlPdfRenderOptions,
  type HtmlPreviewCaptureOptions,
} from './html-offscreen-renderer';
import { DOCS_RENDER_PDF_SPEC, executeOfficeDocsTool, OFFICE_DOCS_TOOL_NAMES } from './office-docs-tools';
import { executeHtmlPreview, HTML_PREVIEW_SPEC, MAX_HTML_PREVIEW_BYTES } from './tools/presentation-tools';

function makeFakeStore(bots: Record<string, Item>): Store {
  const tables = new Map<string, Map<string, Item>>();
  tables.set('bots', new Map(Object.entries(bots)));
  return {
    get: ((table: string, id: string) => tables.get(table)?.get(id)) as Store['get'],
    list: ((table: string) => Array.from(tables.get(table)?.values() ?? [])) as Store['list'],
    put: ((table: string, item: Item) => {
      let bucket = tables.get(table);
      if (!bucket) {
        bucket = new Map();
        tables.set(table, bucket);
      }
      bucket.set(item.id, item);
      return item;
    }) as Store['put'],
    remove(table: string, id: string) {
      tables.get(table)?.delete(id);
    },
    transaction<T>(write: () => T): T {
      return write();
    },
  };
}

function makeFakeExecution(botId: string, runId = 'run-pdf-1'): Execution {
  return {
    run: {
      id: runId,
      status: 'running',
      request: {
        executor: { kind: 'bot', id: botId },
        trigger: 'bot_message',
        input: {},
      },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    },
    prepared: {
      prompt: '',
      metadata: {},
    },
    signal: new AbortController().signal,
  } as unknown as Execution;
}

const SAMPLE_PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

const SAMPLE_LARGE_PDF = Buffer.concat([Buffer.from('%PDF-1.4\n%fake-pdf-body\n', 'latin1'), Buffer.alloc(3000, 0x20)]);
const SAMPLE_TINY_PDF = Buffer.from('%PDF-1.4\n%%EOF\n', 'latin1');

test('renderMarkdownToHtml renders headings, tables, lists, blockquotes, code fences, and escapes XSS / unsafe links', () => {
  const md = [
    '# Quarterly Report',
    '',
    'Hello **bold**, *italic*, ~~old~~, and `const x = 1 < 2`.',
    '',
    'Raw HTML injection: <script>alert("xss")</script> <img src=x onerror=alert(1)>',
    '',
    'Links: [Safe Docs](https://example.com/docs?a=1&b=2), [Mail](mailto:team@example.com), [Bad JS](javascript:alert(1)), [Bad Upper](JAVASCRIPT:void(0)), [Bad Data](data:text/html,<script>alert(1)</script>), [Bad File](file:///etc/passwd).',
    '',
    '> Blockquote line with **emphasis**',
    '',
    '- Alpha',
    '- Beta',
    '',
    '1. First',
    '2. Second',
    '',
    '| Metric | Value | Trend |',
    '| :--- | :---: | ---: |',
    '| Revenue | $120k | +18% |',
    '| Latency | 42ms | -12% |',
    '',
    '```ts',
    'const html = "<div onclick=x>hi</div>";',
    '```',
  ].join('\n');

  const html = renderMarkdownToHtml(md, 'Q4 <Report>');
  assert.match(html, /<title>Q4 &lt;Report&gt;<\/title>/);
  assert.match(html, /<h1>Quarterly Report<\/h1>/);
  assert.match(html, /<strong>bold<\/strong>/);
  assert.match(html, /<em>italic<\/em>/);
  assert.match(html, /<del>old<\/del>/);
  assert.match(html, /<code>const x = 1 &lt; 2<\/code>/);

  // Raw HTML & XSS payloads must be escaped, never emitted as live tags.
  assert.ok(!html.includes('<script>'));
  assert.ok(!html.includes('<img '));
  assert.ok(html.includes('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'));
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));

  // Safe links preserved; unsafe schemes blocked completely.
  assert.ok(html.includes('<a href="https://example.com/docs?a=1&amp;b=2">Safe Docs</a>'));
  assert.ok(html.includes('<a href="mailto:team@example.com">Mail</a>'));
  assert.ok(!html.includes('javascript:'));
  assert.ok(!html.includes('JAVASCRIPT:'));
  assert.ok(!html.includes('data:text/html'));
  assert.ok(!html.includes('file:///etc/passwd'));
  assert.ok(html.includes('Bad JS'));

  // Blockquote, lists, GFM table, and fenced code block.
  assert.match(html, /<blockquote><p>Blockquote line with <strong>emphasis<\/strong><\/p><\/blockquote>/);
  assert.match(html, /<ul><li>Alpha<\/li><li>Beta<\/li><\/ul>/);
  assert.match(html, /<ol><li>First<\/li><li>Second<\/li><\/ol>/);
  assert.match(html, /<table><thead><tr><th style="text-align:left">Metric<\/th>/);
  assert.match(html, /<td style="text-align:right">\+18%<\/td>/);
  assert.match(
    html,
    /<pre><code class="language-ts">const html = &quot;&lt;div onclick=x&gt;hi&lt;\/div&gt;&quot;;<\/code><\/pre>/,
  );
  // Output must NOT include <style>, allowing wrapEditorialPrintHtml to own print styles.
  assert.ok(!/<style\b/i.test(html));
});

test('wrapEditorialPrintHtml auto-applies @page CSS on unstyled HTML and preserves custom styles untouched', () => {
  const fragment = '<h1>Unstyled Fragment</h1><p>Body copy</p>';
  const wrappedFragment = wrapEditorialPrintHtml(fragment, {
    title: 'Memo',
    pageSize: 'Letter',
    landscape: true,
    margins: { top: '15mm', right: '12mm', bottom: '15mm', left: '12mm' },
  });
  assert.equal(wrappedFragment.templateOwnsMargins, true);
  assert.match(wrappedFragment.html, /<title>Memo<\/title>/);
  assert.match(wrappedFragment.html, /@page\s*\{\s*size:\s*Letter landscape;\s*margin:\s*15mm 12mm 15mm 12mm;/);

  const mdHtml = renderMarkdownToHtml('# Heading\n\nParagraph');
  const wrappedDoc = wrapEditorialPrintHtml(mdHtml, { title: 'Doc Title', pageSize: 'A4' });
  assert.equal(wrappedDoc.templateOwnsMargins, true);
  assert.match(wrappedDoc.html, /<title>Doc Title<\/title>/);
  assert.match(wrappedDoc.html, /@page\s*\{\s*size:\s*A4;/);

  const customStyled = '<!doctype html><html><head><style>body { color: navy; }</style></head><body>Hi</body></html>';
  const preservedStyle = wrapEditorialPrintHtml(customStyled, { pageSize: 'A4' });
  assert.equal(preservedStyle.templateOwnsMargins, false);
  assert.equal(preservedStyle.html, customStyled);

  const externalLinked =
    '<!doctype html><html><head><link rel="stylesheet" href="data:text/css,body{color:red}"></head><body>Hi</body></html>';
  const preservedLink = wrapEditorialPrintHtml(externalLinked);
  assert.equal(preservedLink.templateOwnsMargins, false);
  assert.equal(preservedLink.html, externalLinked);
});

test('runSerializedOffscreen serializes concurrent renders and recovers cleanly after failure', async () => {
  let active = 0;
  let maxConcurrent = 0;
  const order: string[] = [];

  const job = (id: string, delayMs: number, shouldFail = false) =>
    runSerializedOffscreen(async () => {
      active++;
      maxConcurrent = Math.max(maxConcurrent, active);
      order.push(`start:${id}`);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      order.push(`end:${id}`);
      active--;
      if (shouldFail) throw new Error(`boom:${id}`);
      return id;
    });

  const p1 = job('one', 25);
  const p2 = job('two', 15, true);
  const p3 = job('three', 10);

  assert.equal(await p1, 'one');
  await assert.rejects(() => p2, /boom:two/);
  assert.equal(await p3, 'three');
  assert.equal(maxConcurrent, 1);
  assert.deepEqual(order, ['start:one', 'end:one', 'start:two', 'end:two', 'start:three', 'end:three']);
});

test('isAllowedOffscreenRequestUrl enforces exact entry file on mainFrame and blocks remote egress', () => {
  const entry = 'file:///tmp/th-offscreen-abc/index.html';
  assert.equal(isAllowedOffscreenRequestUrl(entry, 'mainFrame', entry), true);
  assert.equal(isAllowedOffscreenRequestUrl(entry, 'subFrame', entry), false);
  assert.equal(isAllowedOffscreenRequestUrl('file:///etc/passwd', 'mainFrame', entry), false);
  assert.equal(isAllowedOffscreenRequestUrl('https://example.com/pixel.png', 'image', entry), false);
  assert.equal(isAllowedOffscreenRequestUrl('http://127.0.0.1:8080/api', 'xhr', entry), false);
  assert.equal(isAllowedOffscreenRequestUrl('data:image/png;base64,AAAA', 'image', entry), true);
  assert.equal(isAllowedOffscreenRequestUrl('blob:null/123', 'script', entry), true);
  assert.equal(isAllowedOffscreenRequestUrl('about:blank', 'mainFrame', entry), true);
});

test('docs_render_pdf writes PDF inside workspace, enforces approval, extension, source exclusivity, traversal, overwrite, and small-file warning', async () => {
  assert.equal(DOCS_RENDER_PDF_SPEC.domain, 'workspace');
  assert.equal(DOCS_RENDER_PDF_SPEC.approvalTier, 'L2_confirm');
  assert.equal(DOCS_RENDER_PDF_SPEC.exposure, 'deferred');
  assert.ok(OFFICE_DOCS_TOOL_NAMES.has('docs_render_pdf'));

  const wsDir = mkdtempSync(join(tmpdir(), 'th-docs-pdf-test-'));
  try {
    writeFileSync(join(wsDir, 'source.html'), '<h1>Local File HTML</h1><p>From workspace.</p>', 'utf8');
    writeFileSync(join(wsDir, 'notes.txt'), 'not html', 'utf8');

    const store = makeFakeStore({
      'bot-ask': { id: 'bot-ask', workspacePath: wsDir, permissionPolicy: 'ask' },
      'bot-auto': { id: 'bot-auto', workspacePath: wsDir, permissionPolicy: 'workspace_auto' },
    });

    const capturedOpts: HtmlPdfRenderOptions[] = [];
    let nextPdf = SAMPLE_LARGE_PDF;
    const fakeRenderer: HtmlOffscreenRenderer = {
      async renderHtmlToPdf(opts) {
        capturedOpts.push(opts);
        return nextPdf;
      },
      async captureHtmlPreview() {
        throw new Error('unused');
      },
    };

    // 1. Markdown -> PDF under 'ask' policy triggers write approval and records turnChanges preimage.
    const approvedPaths: string[] = [];
    const capturedPreimages: string[] = [];
    let intentCount = 0;
    const res1 = await executeOfficeDocsTool({
      store,
      execution: makeFakeExecution('bot-ask', 'run-1'),
      activeGrants: [],
      name: 'docs_render_pdf',
      input: {
        path: 'out/q4.pdf',
        markdown: '# Q4 Summary\n\nAll green.',
        title: 'Q4 Summary',
        pageSize: 'Letter',
        landscape: true,
      },
      intent: () => {
        intentCount++;
      },
      approveWrite: async (relPath) => {
        approvedPaths.push(relPath);
      },
      turnChanges: {
        capturePreimage(_runId: string, absPath: string) {
          capturedPreimages.push(absPath);
        },
      } as unknown as Parameters<typeof executeOfficeDocsTool>[0]['turnChanges'],
      htmlRenderer: fakeRenderer,
    });

    assert.deepEqual(approvedPaths, ['out/q4.pdf']);
    assert.equal(intentCount, 1);
    assert.equal(capturedPreimages.length, 1);
    assert.equal(res1.ok, true);
    assert.equal(res1.path, 'out/q4.pdf');
    assert.equal(res1.bytes, SAMPLE_LARGE_PDF.byteLength);
    assert.equal('warning' in res1, false);
    assert.equal(existsSync(join(wsDir, 'out/q4.pdf')), true);
    assert.match(capturedOpts[0]!.html, /<h1>Q4 Summary<\/h1>/);
    assert.equal(capturedOpts[0]!.pageSize, 'Letter');
    assert.equal(capturedOpts[0]!.landscape, true);

    // 2. Denied approval aborts BEFORE invoking renderer.
    const renderCountBeforeDeny = capturedOpts.length;
    await assert.rejects(
      () =>
        executeOfficeDocsTool({
          store,
          execution: makeFakeExecution('bot-ask', 'run-2'),
          activeGrants: [],
          name: 'docs_render_pdf',
          input: { path: 'out/denied.pdf', html: '<p>Denied</p>' },
          intent: () => {},
          approveWrite: async () => {
            throw new HostError('APPROVAL_DENIED');
          },
          htmlRenderer: fakeRenderer,
        }),
      (err: unknown) => err instanceof HostError && err.code === 'APPROVAL_DENIED',
    );
    assert.equal(capturedOpts.length, renderCountBeforeDeny);
    assert.equal(existsSync(join(wsDir, 'out/denied.pdf')), false);

    // 3. htmlPath source + small PDF (< 2048 bytes) emits warning.
    nextPdf = SAMPLE_TINY_PDF;
    const resTiny = await executeOfficeDocsTool({
      store,
      execution: makeFakeExecution('bot-auto', 'run-3'),
      activeGrants: [],
      name: 'docs_render_pdf',
      input: { path: 'out/tiny.pdf', htmlPath: 'source.html' },
      intent: () => {},
      approveWrite: async () => {
        throw new Error('should not prompt under workspace_auto');
      },
      htmlRenderer: fakeRenderer,
    });
    assert.equal(resTiny.ok, true);
    assert.equal(resTiny.bytes, SAMPLE_TINY_PDF.byteLength);
    assert.equal(resTiny.warning, 'Generated PDF is unusually small; inspect with docs_inspect_pdf.');
    assert.ok(capturedOpts.at(-1)!.html.includes('Local File HTML'));
    assert.equal(readFileSync(join(wsDir, 'out/tiny.pdf')).byteLength, SAMPLE_TINY_PDF.byteLength);

    // 4. overwrite: false rejects existing file cleanly.
    await assert.rejects(
      () =>
        executeOfficeDocsTool({
          store,
          execution: makeFakeExecution('bot-auto', 'run-4'),
          activeGrants: [],
          name: 'docs_render_pdf',
          input: { path: 'out/tiny.pdf', html: '<p>Overwrite attempt</p>', overwrite: false },
          intent: () => {},
          approveWrite: async () => {},
          htmlRenderer: fakeRenderer,
        }),
      (err: unknown) => err instanceof HostError && err.code === 'FILE_ALREADY_EXISTS',
    );

    // 5. Rejects non-.pdf extension.
    await assert.rejects(
      () =>
        executeOfficeDocsTool({
          store,
          execution: makeFakeExecution('bot-auto', 'run-5'),
          activeGrants: [],
          name: 'docs_render_pdf',
          input: { path: 'out/report.html', html: '<p>Wrong ext</p>' },
          intent: () => {},
          approveWrite: async () => {},
          htmlRenderer: fakeRenderer,
        }),
      (err: unknown) => err instanceof HostError && err.code === 'INVALID_FIELD',
    );

    // 6. Rejects path traversal outside workspace.
    await assert.rejects(
      () =>
        executeOfficeDocsTool({
          store,
          execution: makeFakeExecution('bot-auto', 'run-6'),
          activeGrants: [],
          name: 'docs_render_pdf',
          input: { path: '../escape.pdf', html: '<p>Escape</p>' },
          intent: () => {},
          approveWrite: async () => {},
          htmlRenderer: fakeRenderer,
        }),
      (err: unknown) => err instanceof HostError && err.code === 'RESOURCE_OUT_OF_SCOPE',
    );

    // 7. Rejects 0 sources or >1 sources.
    await assert.rejects(
      () =>
        executeOfficeDocsTool({
          store,
          execution: makeFakeExecution('bot-auto', 'run-7'),
          activeGrants: [],
          name: 'docs_render_pdf',
          input: { path: 'out/none.pdf' },
          intent: () => {},
          approveWrite: async () => {},
          htmlRenderer: fakeRenderer,
        }),
      (err: unknown) => err instanceof HostError,
    );

    await assert.rejects(
      () =>
        executeOfficeDocsTool({
          store,
          execution: makeFakeExecution('bot-auto', 'run-8'),
          activeGrants: [],
          name: 'docs_render_pdf',
          input: { path: 'out/both.pdf', markdown: '# A', html: '<p>B</p>' },
          intent: () => {},
          approveWrite: async () => {},
          htmlRenderer: fakeRenderer,
        }),
      (err: unknown) => err instanceof HostError,
    );

    // 8. Rejects non-.html htmlPath.
    await assert.rejects(
      () =>
        executeOfficeDocsTool({
          store,
          execution: makeFakeExecution('bot-auto', 'run-9'),
          activeGrants: [],
          name: 'docs_render_pdf',
          input: { path: 'out/bad-src.pdf', htmlPath: 'notes.txt' },
          intent: () => {},
          approveWrite: async () => {},
          htmlRenderer: fakeRenderer,
        }),
      (err: unknown) => err instanceof HostError && err.code === 'INVALID_FIELD',
    );
  } finally {
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('html_preview returns MCP multimodal [text, image] compatible with extractMcpContentItems and redacts console secrets', async () => {
  assert.equal(HTML_PREVIEW_SPEC.name, 'html_preview');
  assert.equal(HTML_PREVIEW_SPEC.domain, 'presentation');
  assert.equal(HTML_PREVIEW_SPEC.approvalTier, 'L0_auto');
  assert.equal(HTML_PREVIEW_SPEC.exposure, 'deferred');
  assert.equal(HTML_PREVIEW_SPEC.annotations.readOnlyHint, true);

  let receivedOpts: HtmlPreviewCaptureOptions | undefined;
  const fakeRenderer: HtmlOffscreenRenderer = {
    async renderHtmlToPdf() {
      throw new Error('unused');
    },
    async captureHtmlPreview(opts) {
      receivedOpts = opts;
      return {
        pngBuffer: SAMPLE_PNG_1X1,
        width: opts.width ?? 728,
        contentHeight: 940,
        clipped: false,
        consoleErrors: [
          'Uncaught Error: bad key sk-secret1234567890abcdef and token Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
        ],
        consoleWarnings: ['Deprecated API with ghp_1234567890abcdefghij1234567890'],
        consoleLogs: ['mounted'],
      };
    },
  };

  const result = await executeHtmlPreview(
    {
      html: '<div><h1>Preview Card</h1></div>',
      width: 640,
      appearance: 'dark',
    },
    fakeRenderer,
  );

  assert.equal(receivedOpts?.width, 640);
  assert.equal(receivedOpts?.appearance, 'dark');

  const mcpItems = extractMcpContentItems(result);
  assert.ok(mcpItems, 'extractMcpContentItems must recognize html_preview multimodal result');
  assert.equal(mcpItems.length, 2);
  assert.equal(mcpItems[0]!.type, 'text');
  assert.equal(mcpItems[1]!.type, 'image');
  if (mcpItems[1]!.type === 'image') {
    assert.equal(mcpItems[1]!.mimeType, 'image/png');
    assert.equal(mcpItems[1]!.data, SAMPLE_PNG_1X1.toString('base64'));
  }

  const meta = JSON.parse((mcpItems[0] as { type: 'text'; text: string }).text) as {
    ok: boolean;
    width: number;
    contentHeight: number;
    clipped: boolean;
    consoleErrors: string[];
    consoleWarnings: string[];
  };
  assert.equal(meta.ok, true);
  assert.equal(meta.width, 640);
  assert.equal(meta.contentHeight, 940);
  assert.equal(meta.clipped, false);
  assert.equal(meta.consoleErrors.length, 1);
  assert.ok(!meta.consoleErrors[0]!.includes('sk-secret1234567890abcdef'));
  assert.ok(!meta.consoleErrors[0]!.includes('eyJhbGciOiJIUzI1NiJ9'));
  assert.ok(meta.consoleErrors[0]!.includes('[REDACTED]'));
  assert.equal(meta.consoleWarnings.length, 1);
  assert.ok(!meta.consoleWarnings[0]!.includes('ghp_1234567890abcdefghij1234567890'));

  const codexItems = formatCodexToolContentItems(result);
  assert.equal(codexItems.length, 2);
  assert.equal(codexItems[1]!.type, 'inputImage');

  // Rejects oversized HTML payload (> 512 KB).
  await assert.rejects(
    () => executeHtmlPreview({ html: 'a'.repeat(MAX_HTML_PREVIEW_BYTES + 1) }, fakeRenderer),
    (err: unknown) => err instanceof HostError,
  );

  // Rejects whitespace-only HTML.
  await assert.rejects(
    () => executeHtmlPreview({ html: '   \n\t  ' }, fakeRenderer),
    (err: unknown) => err instanceof HostError && err.code === 'INVALID_FIELD',
  );
});

test('headless default renderer throws TOOL_NOT_AVAILABLE when process.versions.electron is absent', async () => {
  assert.equal(process.versions.electron, undefined);
  const renderer = createElectronOffscreenRenderer();

  await assert.rejects(
    () => renderer.renderHtmlToPdf({ html: '<p>Hello</p>' }),
    (err: unknown) =>
      err instanceof HostError &&
      err.code === 'TOOL_NOT_AVAILABLE' &&
      String(err.details?.message).includes('Desktop runtime'),
  );

  await assert.rejects(
    () => renderer.captureHtmlPreview({ html: '<p>Hello</p>' }),
    (err: unknown) =>
      err instanceof HostError &&
      err.code === 'TOOL_NOT_AVAILABLE' &&
      String(err.details?.message).includes('Desktop runtime'),
  );

  await assert.rejects(
    () => executeHtmlPreview({ html: '<p>Hello</p>' }),
    (err: unknown) => err instanceof HostError && err.code === 'TOOL_NOT_AVAILABLE',
  );
});
