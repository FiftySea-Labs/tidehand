import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  clearPdfRuntimeCaches,
  inflatePdfCMapBytes,
  inflatePdfRuntimeBytes,
  isSafePdfCMapFilename,
  loadPdfCMapBase64,
  setPdfCMapBundleForTest,
} from './pdfRuntimeAsset';
import {
  buildPdfWebViewHtml,
  escapeInlineScriptContent,
  escapePdfHtmlText,
  isPdfWebViewNavigationAllowed,
  parsePdfWebViewMessage,
  PDF_BASE64_CHUNK_SIZE,
  PDF_WEBVIEW_CSP,
  splitPdfBase64Chunks,
} from './pdfWebViewHtml';

describe('pdfWebViewHtml', () => {
  it('embeds strict zero-egress CSP, polyfills, escaped title, and neutralizes </script> and <!-- case-insensitively', () => {
    const html = buildPdfWebViewHtml({
      runtime: {
        js: 'globalThis.pdfjsLib={};/* </script></SCRIPT><!-- <img src=x> */',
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
    assert.ok(html.includes('loadPdfStart'));
    assert.ok(html.includes('loadPdfChunk'));
    assert.ok(html.includes('loadPdfCommit'));
    assert.ok(html.includes('rawPdfBytes = null;'));
    assert.ok(!html.includes('/* </script>'));
    assert.ok(!/<\/SCRIPT/i.test(html.slice(html.indexOf('<script>') + 8, html.indexOf('</script>'))));
    assert.ok(!html.includes('<!--'));
    assert.ok(!html.includes('https://'));
    assert.ok(!html.includes('http://'));
    assert.ok(!html.includes('alert(1)'));

    assert.equal(escapeInlineScriptContent('a</ScRiPt>b<!--c'), 'a<\\/script>b<\\!--c');
  });

  it('splits large Base64 payloads into 512 KiB chunks cleanly', () => {
    assert.equal(PDF_BASE64_CHUNK_SIZE, 512 * 1024);
    assert.deepEqual(splitPdfBase64Chunks(''), []);
    const payload = 'ABCD'.repeat(300_000); // 1.2M chars
    const chunks = splitPdfBase64Chunks(payload);
    assert.equal(chunks.length, 3);
    assert.equal(chunks[0]!.length, PDF_BASE64_CHUNK_SIZE);
    assert.equal(chunks[1]!.length, PDF_BASE64_CHUNK_SIZE);
    assert.equal(chunks.join(''), payload);
  });

  it('guards double-tap zoom against drag (>12px) and distant second taps (>36px) in the viewer script', () => {
    const html = buildPdfWebViewHtml({
      runtime: { js: '', css: '' },
      title: 'Test.pdf',
      themeVars: { background: '#fff', text: '#111', muted: '#666', accent: '#c94630' },
    });
    // Extract the second inline <script> block (viewerAppScript) and run it against a minimal mock DOM.
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
    assert.equal(scripts.length, 2);
    const viewerJs = scripts[1]!;

    const listeners: Record<string, Array<(e: unknown) => void>> = {};
    const posted: unknown[] = [];
    const mockViewport = {
      clientWidth: 390,
      clientHeight: 800,
      scrollTop: 0,
      addEventListener: (type: string, cb: (e: unknown) => void) => {
        (listeners[type] ??= []).push(cb);
      },
    };
    const mockPages = {
      style: { transform: '' },
      innerHTML: '',
      appendChild: () => {},
    };
    const mockWindow: Record<string, unknown> = {
      innerWidth: 390,
      devicePixelRatio: 2,
      ReactNativeWebView: {
        postMessage: (raw: string) => {
          posted.push(JSON.parse(raw));
        },
      },
    };
    const mockDocument = {
      getElementById: (id: string) => (id === 'viewport' ? mockViewport : mockPages),
    };

    const run = new Function('window', 'document', 'requestAnimationFrame', viewerJs) as (
      w: unknown,
      d: unknown,
      raf: unknown,
    ) => void;
    run(mockWindow, mockDocument, (fn: () => void) => {
      fn();
      return 1;
    });

    const emit = (type: string, event: Record<string, unknown>) => {
      for (const cb of listeners[type] ?? []) cb(event);
    };

    // 1. Dragging >12px during a touch must NOT trigger double-tap zoom.
    const statusCountBeforeDrag = posted.filter((m) => (m as { type?: string }).type === 'status').length;
    emit('touchstart', { touches: [{ clientX: 100, clientY: 100 }] });
    emit('touchend', { touches: [], changedTouches: [{ clientX: 100, clientY: 100 }] });
    emit('touchstart', { touches: [{ clientX: 102, clientY: 102 }] });
    emit('touchmove', { touches: [{ clientX: 102, clientY: 130 }] }); // 28px > 12px drag
    emit('touchend', { touches: [], changedTouches: [{ clientX: 102, clientY: 130 }] });
    assert.equal(posted.filter((m) => (m as { type?: string }).type === 'status').length, statusCountBeforeDrag);

    // 2. Two taps farther than 36px apart must NOT trigger double-tap zoom.
    emit('touchstart', { touches: [{ clientX: 50, clientY: 50 }] });
    emit('touchend', { touches: [], changedTouches: [{ clientX: 50, clientY: 50 }] });
    emit('touchstart', { touches: [{ clientX: 120, clientY: 50 }] }); // 70px > 36px
    emit('touchend', { touches: [], changedTouches: [{ clientX: 120, clientY: 50 }] });
    assert.equal(posted.filter((m) => (m as { type?: string }).type === 'status').length, statusCountBeforeDrag);

    // 3. Two stationary taps within 36px MUST toggle zoom to 2.5x and emit status.
    emit('touchstart', { touches: [{ clientX: 125, clientY: 55 }] });
    emit('touchend', { touches: [], changedTouches: [{ clientX: 125, clientY: 55 }] });
    const statuses = posted.filter((m) => (m as { type?: string }).type === 'status') as Array<{ zoom: number }>;
    assert.equal(statuses.length, statusCountBeforeDrag + 1);
    assert.equal(statuses[statuses.length - 1]!.zoom, 2.5);
  });

  it('reassembles chunked PDF Base64 transfers in order before opening PDF.js', async () => {
    const html = buildPdfWebViewHtml({
      runtime: { js: '', css: '' },
      title: 'Chunked.pdf',
      themeVars: { background: '#fff', text: '#111', muted: '#666', accent: '#c94630' },
    });
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
    const viewerJs = scripts[1]!;

    const receivedBytes: number[][] = [];
    const posted: unknown[] = [];
    const mockViewport = { clientWidth: 390, clientHeight: 800, scrollTop: 0, addEventListener: () => {} };
    const mockPages = { style: { transform: '' }, innerHTML: '', appendChild: () => {} };
    const mockWindow: Record<string, unknown> = {
      innerWidth: 390,
      devicePixelRatio: 1,
      ReactNativeWebView: { postMessage: (raw: string) => posted.push(JSON.parse(raw)) },
      pdfjsLib: {
        GlobalWorkerOptions: { workerSrc: '' },
        getDocument: (opts: { data: Uint8Array }) => {
          receivedBytes.push([...opts.data]);
          return { promise: Promise.resolve({ numPages: 0 }) };
        },
      },
    };
    const mockDocument = {
      getElementById: (id: string) => (id === 'viewport' ? mockViewport : mockPages),
    };

    const run = new Function('window', 'document', 'requestAnimationFrame', viewerJs) as (
      w: unknown,
      d: unknown,
      raf: unknown,
    ) => void;
    run(mockWindow, mockDocument, (fn: () => void) => {
      fn();
      return 1;
    });

    const cmd = mockWindow.__pdfViewerCmd as (payload: Record<string, unknown>) => void;
    const rawText = '%PDF-1.7 test';
    const b64 = Buffer.from(rawText, 'utf8').toString('base64');
    const chunks = splitPdfBase64Chunks(b64, 4);
    assert.ok(chunks.length >= 3);

    cmd({ type: 'loadPdfStart', transferId: 1, totalChunks: chunks.length });
    for (let i = 0; i < chunks.length; i += 1) {
      cmd({ type: 'loadPdfChunk', transferId: 1, index: i, chunk: chunks[i] });
    }
    cmd({ type: 'loadPdfCommit', transferId: 1 });
    await Promise.resolve();

    assert.equal(receivedBytes.length, 1);
    assert.equal(Buffer.from(receivedBytes[0]!).toString('utf8'), rawText);
  });

  it('guards ping against mid-chunk transfer races and disables window.Worker when inline pdfjsWorker is present', async () => {
    const html = buildPdfWebViewHtml({
      runtime: { js: '', css: '' },
      title: 'Ping.pdf',
      themeVars: { background: '#fff', text: '#111', muted: '#666', accent: '#c94630' },
    });
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
    const viewerJs = scripts[1]!;

    const posted: Array<{ type?: string }> = [];
    let workerSeenDuringGetDocument: unknown = 'unset';
    const mockViewport = { clientWidth: 390, clientHeight: 800, scrollTop: 0, addEventListener: () => {} };
    const mockPages = { style: { transform: '' }, innerHTML: '', appendChild: () => {} };
    const mockWindow: Record<string, unknown> = {
      innerWidth: 390,
      devicePixelRatio: 1,
      Worker: Object,
      pdfjsWorker: { WorkerMessageHandler: {} },
      ReactNativeWebView: { postMessage: (raw: string) => posted.push(JSON.parse(raw)) },
      pdfjsLib: {
        GlobalWorkerOptions: { workerSrc: '' },
        getDocument: () => {
          workerSeenDuringGetDocument = mockWindow.Worker;
          return { promise: Promise.resolve({ numPages: 0 }) };
        },
      },
    };
    const mockDocument = {
      getElementById: (id: string) => (id === 'viewport' ? mockViewport : mockPages),
    };

    const run = new Function('window', 'document', 'requestAnimationFrame', viewerJs) as (
      w: unknown,
      d: unknown,
      raf: unknown,
    ) => void;
    run(mockWindow, mockDocument, (fn: () => void) => {
      fn();
      return 1;
    });

    const cmd = mockWindow.__pdfViewerCmd as (payload: Record<string, unknown>) => void;
    const readyCount = () => posted.filter((m) => m.type === 'ready').length;
    assert.equal(readyCount(), 1); // initial boot ready

    // Ping while idle MUST emit ready.
    cmd({ type: 'ping' });
    assert.equal(readyCount(), 2);

    // Ping mid-chunk transfer MUST NOT emit ready (prevents duplicate transfer races).
    const b64 = Buffer.from('%PDF-1.7 ping', 'utf8').toString('base64');
    cmd({ type: 'loadPdfStart', transferId: 9, totalChunks: 1 });
    cmd({ type: 'ping' });
    assert.equal(readyCount(), 2);

    // Committing PDF with inline pdfjsWorker MUST disable window.Worker before pdfjsLib.getDocument.
    cmd({ type: 'loadPdfChunk', transferId: 9, index: 0, chunk: b64 });
    cmd({ type: 'loadPdfCommit', transferId: 9 });
    await Promise.resolve();
    assert.equal(workerSeenDuringGetDocument, undefined);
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
    assert.deepEqual(parsePdfWebViewMessage('{"type":"selection","text":"复利增长","page":2}'), {
      type: 'selection',
      text: '复利增长',
      page: 2,
    });
    // RN trust boundary: clamp oversized selection strings and reject non-finite numbers.
    const oversizedSel = parsePdfWebViewMessage(JSON.stringify({ type: 'selection', text: 'a'.repeat(5000), page: 3 }));
    assert.ok(oversizedSel && oversizedSel.type === 'selection' && oversizedSel.text.length === 1200);
    assert.equal(parsePdfWebViewMessage('{"type":"selection","text":"ok","page":1e309}'), null);
    assert.equal(parsePdfWebViewMessage('{"type":"status","page":1e309,"pages":2,"zoom":1}'), null);
    assert.equal(parsePdfWebViewMessage('not-json'), null);
    assert.equal(parsePdfWebViewMessage('{"type":"unknown"}'), null);
    assert.equal(escapePdfHtmlText("<b>'a'</b>"), '&lt;b&gt;&#39;a&#39;&lt;/b&gt;');
  });

  it('deduplicates concurrent renderPage calls via renderEpochs so each page slot keeps at most one canvas', async () => {
    const html = buildPdfWebViewHtml({
      runtime: { js: '', css: '' },
      title: 'Epoch.pdf',
      themeVars: { background: '#fff', text: '#111', muted: '#666', accent: '#c94630' },
    });
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
    const viewerJs = scripts[1]!;

    type MockEl = {
      tag: string;
      className: string;
      children: MockEl[];
      attrs: Record<string, string>;
      style: Record<string, string> & { setProperty(k: string, v: string): void };
      width?: number;
      height?: number;
      parentNode: MockEl | null;
      get firstChild(): MockEl | null;
      get nextSibling(): MockEl | null;
      setAttribute(k: string, v: string): void;
      getAttribute(k: string): string | null;
      appendChild(c: MockEl): MockEl;
      insertBefore(c: MockEl, ref: MockEl | null): MockEl;
      remove(): void;
      querySelector(sel: string): MockEl | null;
      querySelectorAll(sel: string): MockEl[];
      getContext(): Record<string, unknown>;
    };

    const makeEl = (tag: string): MockEl => {
      const styleObj = {
        setProperty(k: string, v: string) {
          (styleObj as Record<string, unknown>)[k] = v;
        },
      } as MockEl['style'];
      const el: MockEl = {
        tag,
        className: '',
        children: [],
        attrs: {},
        style: styleObj,
        parentNode: null,
        get firstChild() {
          return this.children[0] ?? null;
        },
        get nextSibling() {
          if (!this.parentNode) return null;
          const idx = this.parentNode.children.indexOf(this);
          return idx >= 0 ? (this.parentNode.children[idx + 1] ?? null) : null;
        },
        setAttribute(k, v) {
          this.attrs[k] = v;
        },
        getAttribute(k) {
          return this.attrs[k] ?? null;
        },
        appendChild(c) {
          c.parentNode = this;
          this.children.push(c);
          return c;
        },
        insertBefore(c, ref) {
          c.parentNode = this;
          const idx = ref ? this.children.indexOf(ref) : -1;
          if (idx >= 0) this.children.splice(idx, 0, c);
          else this.children.push(c);
          return c;
        },
        remove() {
          if (!this.parentNode) return;
          const idx = this.parentNode.children.indexOf(this);
          if (idx >= 0) this.parentNode.children.splice(idx, 1);
          this.parentNode = null;
        },
        querySelector(sel) {
          return this.querySelectorAll(sel)[0] ?? null;
        },
        querySelectorAll(sel) {
          if (sel === 'canvas') return this.children.filter((c) => c.tag === 'canvas');
          if (sel === '.pdf-text-layer') return this.children.filter((c) => c.className === 'pdf-text-layer');
          return [];
        },
        getContext() {
          return {};
        },
      };
      return el;
    };

    const mockViewport = { clientWidth: 390, clientHeight: 800, scrollTop: 0, addEventListener: () => {} };
    const mockPages = makeEl('div');
    let ioCallback: ((entries: Array<{ target: MockEl; isIntersecting: boolean }>) => void) | null = null;
    class MockIntersectionObserver {
      constructor(cb: (entries: Array<{ target: MockEl; isIntersecting: boolean }>) => void) {
        ioCallback = cb;
      }
      observe(target: MockEl) {
        // Trigger immediate intersecting callback just like real browsers do on mount.
        ioCallback?.([{ target, isIntersecting: true }]);
      }
      disconnect() {}
    }

    const mockPage = {
      getViewport: ({ scale }: { scale: number }) => ({ width: 600 * scale, height: 800 * scale, scale }),
      render: () => ({ promise: Promise.resolve(), cancel: () => {} }),
      getTextContent: () => Promise.resolve({ items: [] }),
    };
    const mockWindow: Record<string, unknown> = {
      innerWidth: 390,
      devicePixelRatio: 2,
      ReactNativeWebView: { postMessage: () => {} },
      pdfjsLib: {
        GlobalWorkerOptions: { workerSrc: '' },
        getDocument: () => ({
          promise: Promise.resolve({
            numPages: 1,
            getPage: () => Promise.resolve(mockPage),
          }),
        }),
      },
    };
    const mockDocument = {
      getElementById: (id: string) => (id === 'viewport' ? mockViewport : mockPages),
      createDocumentFragment: () => makeEl('frag'),
      createElement: (tag: string) => makeEl(tag),
    };

    // Flatten fragment appendChild for mockPages
    const origAppend = mockPages.appendChild.bind(mockPages);
    mockPages.appendChild = (c: MockEl) => {
      if (c.tag === 'frag') {
        for (const ch of c.children) origAppend(ch);
        return c;
      }
      return origAppend(c);
    };

    const run = new Function('window', 'document', 'requestAnimationFrame', 'IntersectionObserver', viewerJs) as (
      w: unknown,
      d: unknown,
      raf: unknown,
      io: unknown,
    ) => void;
    run(
      mockWindow,
      mockDocument,
      (fn: () => void) => {
        fn();
        return 1;
      },
      MockIntersectionObserver,
    );

    const cmd = mockWindow.__pdfViewerCmd as (payload: Record<string, unknown>) => void;
    cmd({ type: 'loadPdf', base64: Buffer.from('%PDF-1.7 epoch').toString('base64') });
    for (let i = 0; i < 8; i += 1) await Promise.resolve();

    const slot1 = mockPages.children[0]!;
    assert.equal(slot1.querySelectorAll('canvas').length, 1);
  });

  it('embeds PDF.js 6.x TextLayer selection CSS (transparent ::selection) and ResizeObserver reflow', () => {
    const html = buildPdfWebViewHtml({
      runtime: { js: '', css: '' },
      title: 'Selection.pdf',
      themeVars: { background: '#fff', text: '#111', muted: '#666', accent: '#c94630' },
    });
    assert.ok(html.includes('.pdf-text-layer'));
    assert.ok(html.includes('--total-scale-factor:'));
    assert.ok(html.includes('.pdf-text-layer[data-main-rotation="90"]'));
    assert.ok(html.includes('.pdf-text-layer[data-main-rotation="180"]'));
    assert.ok(html.includes('.pdf-text-layer[data-main-rotation="270"]'));
    assert.ok(html.includes('.pdf-text-layer ::selection'));
    assert.ok(html.includes('color:transparent'));
    assert.ok(html.includes('ResizeObserver'));
    assert.ok(html.includes('clearSelection'));
    assert.ok(html.includes('programmaticScrollUntil'));
    assert.ok(html.includes('setVisible'));
  });

  it('re-anchors scrollTop on resize reflow (PoC 1A), recovers from 0x0 viewport collapse (PoC 1B), and clears pendingGoToPage on document reset (PoC 1C)', async () => {
    const html = buildPdfWebViewHtml({
      runtime: { js: '', css: '' },
      title: 'Reflow.pdf',
      themeVars: { background: '#fff', text: '#111', muted: '#666', accent: '#c94630' },
    });
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
    const viewerJs = scripts[1]!;

    type FakeSlot = {
      tag: string;
      className: string;
      children: FakeSlot[];
      attrs: Record<string, string>;
      style: Record<string, string> & { setProperty(k: string, v: string): void };
      width?: number;
      height?: number;
      parentNode: FakeSlot | null;
      readonly offsetHeight: number;
      readonly offsetTop: number;
      readonly firstChild: FakeSlot | null;
      readonly nextSibling: FakeSlot | null;
      setAttribute(k: string, v: string): void;
      getAttribute(k: string): string | null;
      appendChild(c: FakeSlot): FakeSlot;
      insertBefore(c: FakeSlot, ref: FakeSlot | null): FakeSlot;
      remove(): void;
      querySelector(sel: string): FakeSlot | null;
      querySelectorAll(sel: string): FakeSlot[];
      getContext(): Record<string, unknown>;
    };

    const slots: FakeSlot[] = [];
    const makeEl = (tag: string): FakeSlot => {
      const styleObj = {
        height: '0px',
        width: '0px',
        setProperty(k: string, v: string) {
          (styleObj as Record<string, unknown>)[k] = v;
        },
      } as unknown as FakeSlot['style'];
      const el: FakeSlot = {
        tag,
        className: '',
        children: [],
        attrs: {},
        style: styleObj,
        parentNode: null,
        get offsetHeight() {
          return Number.parseFloat(this.style.height || '0') || 0;
        },
        get offsetTop() {
          const idx = slots.indexOf(this);
          if (idx <= 0) return 6;
          let y = 6;
          for (let i = 0; i < idx; i += 1) {
            y += slots[i]!.offsetHeight + 10;
          }
          return y;
        },
        get firstChild() {
          return this.children[0] ?? null;
        },
        get nextSibling() {
          if (!this.parentNode) return null;
          const idx = this.parentNode.children.indexOf(this);
          return idx >= 0 ? (this.parentNode.children[idx + 1] ?? null) : null;
        },
        setAttribute(k, v) {
          this.attrs[k] = v;
        },
        getAttribute(k) {
          return this.attrs[k] ?? null;
        },
        appendChild(c) {
          if (c.tag === 'frag') {
            for (const ch of c.children) this.appendChild(ch);
            return c;
          }
          c.parentNode = this;
          this.children.push(c);
          if (c.className === 'pdf-page') slots.push(c);
          return c;
        },
        insertBefore(c, ref) {
          c.parentNode = this;
          const idx = ref ? this.children.indexOf(ref) : -1;
          if (idx >= 0) this.children.splice(idx, 0, c);
          else this.children.push(c);
          return c;
        },
        remove() {
          if (!this.parentNode) return;
          const idx = this.parentNode.children.indexOf(this);
          if (idx >= 0) this.parentNode.children.splice(idx, 1);
          this.parentNode = null;
        },
        querySelector(sel) {
          return this.querySelectorAll(sel)[0] ?? null;
        },
        querySelectorAll(sel) {
          if (sel === 'canvas') return this.children.filter((c) => c.tag === 'canvas');
          if (sel === '.pdf-text-layer') return this.children.filter((c) => c.className === 'pdf-text-layer');
          return [];
        },
        getContext() {
          return {};
        },
      };
      return el;
    };

    const roRef: { cb: (() => void) | null } = { cb: null };
    class FakeResizeObserver {
      constructor(cb: () => void) {
        roRef.cb = cb;
      }
      observe() {}
      disconnect() {}
    }
    class FakeIntersectionObserver {
      constructor(cb: (entries: Array<{ target: FakeSlot; isIntersecting: boolean }>) => void) {
        this.cb = cb;
      }
      cb: (entries: Array<{ target: FakeSlot; isIntersecting: boolean }>) => void;
      observe(target: FakeSlot) {
        this.cb([{ target, isIntersecting: true }]);
      }
      disconnect() {}
    }

    const posted: Array<{ type?: string; page?: number; pages?: number }> = [];
    const mockViewport = {
      clientWidth: 0,
      clientHeight: 0,
      scrollTop: 0,
      addEventListener: () => {},
    };
    const mockPages = makeEl('div');
    let nextNumPages = 8;
    const mockPage = {
      getViewport: ({ scale }: { scale: number }) => ({ width: 600 * scale, height: 800 * scale, scale }),
      render: () => ({ promise: Promise.resolve(), cancel: () => {} }),
      getTextContent: () => Promise.resolve({ items: [] }),
    };
    const mockWindow: Record<string, unknown> = {
      innerWidth: 390,
      devicePixelRatio: 1,
      ReactNativeWebView: { postMessage: (raw: string) => posted.push(JSON.parse(raw)) },
      pdfjsLib: {
        GlobalWorkerOptions: { workerSrc: '' },
        getDocument: () => {
          slots.length = 0;
          const n = nextNumPages;
          return {
            promise: Promise.resolve({
              numPages: n,
              getPage: () => Promise.resolve(mockPage),
            }),
          };
        },
      },
    };
    const mockDocument = {
      getElementById: (id: string) => (id === 'viewport' ? mockViewport : mockPages),
      createDocumentFragment: () => makeEl('frag'),
      createElement: (tag: string) => makeEl(tag),
    };

    const pendingTimers: Array<() => void> = [];
    const fakeSetTimeout = (fn: () => void) => {
      pendingTimers.push(fn);
      return pendingTimers.length;
    };
    const fakeClearTimeout = () => {};
    const flushTimers = async () => {
      while (pendingTimers.length > 0) {
        const fn = pendingTimers.shift()!;
        fn();
      }
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    };

    const run = new Function(
      'window',
      'document',
      'requestAnimationFrame',
      'IntersectionObserver',
      'ResizeObserver',
      'setTimeout',
      'clearTimeout',
      viewerJs,
    ) as (...args: unknown[]) => void;
    run(
      mockWindow,
      mockDocument,
      (fn: () => void) => {
        fn();
        return 1;
      },
      FakeIntersectionObserver,
      FakeResizeObserver,
      fakeSetTimeout,
      fakeClearTimeout,
    );

    const cmd = mockWindow.__pdfViewerCmd as (payload: Record<string, unknown>) => void;

    // PoC 1B: Open PDF while viewport is 0x0 (with window.innerWidth=390), then expand to 390x700 -> visible pages MUST render!
    cmd({ type: 'loadPdf', base64: Buffer.from('%PDF-1.7 collapsed').toString('base64') });
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
    mockViewport.clientWidth = 390;
    mockViewport.clientHeight = 700;
    roRef.cb?.();
    await flushTimers();
    assert.ok(slots[0]!.querySelectorAll('canvas').length === 1);
    assert.ok(slots[1]!.querySelectorAll('canvas').length === 1);

    // PoC 1A: Jump to page 5 at 980px width, then resize to 630px -> scrollTop MUST re-anchor to page 5 (not drift to page 7)!
    mockViewport.clientWidth = 980;
    mockViewport.clientHeight = 900;
    roRef.cb?.();
    await flushTimers();
    cmd({ type: 'goToPage', page: 5 });
    for (let i = 0; i < 4; i += 1) await Promise.resolve();
    mockViewport.clientWidth = 630;
    roRef.cb?.();
    await flushTimers();
    const page5TopAfterResize = slots[4]!.offsetTop;
    assert.ok(
      Math.abs(mockViewport.scrollTop - (page5TopAfterResize - 6)) <= 2,
      `Expected scrollTop anchored near page 5 (${page5TopAfterResize - 6}), got ${mockViewport.scrollTop}`,
    );

    // PoC 1C: Queue pendingGoToPage while hidden, then load a new PDF B -> resetDocument MUST clear pendingGoToPage!
    cmd({ type: 'setVisible', visible: false });
    cmd({ type: 'goToPage', page: 6 });
    nextNumPages = 8;
    cmd({ type: 'loadPdf', base64: Buffer.from('%PDF-1.7 docB').toString('base64') });
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
    cmd({ type: 'setVisible', visible: true });
    await flushTimers();
    const lastStatus = [...posted].reverse().find((m) => m.type === 'status');
    assert.equal(lastStatus?.page, 1);
  });

  it('inflates the real bundled pdf.cgz and pdf-cmaps.cgz artifacts cleanly', async () => {
    const assetPath = path.resolve(process.cwd(), 'assets/webview-runtimes/pdf.cgz');
    const raw = fs.readFileSync(assetPath);
    const runtime = inflatePdfRuntimeBytes(new Uint8Array(raw));
    assert.ok(runtime.js.includes('pdfjsLib'));
    assert.ok(runtime.js.includes('pdfjsWorker'));
    assert.ok(runtime.css.includes('.pdf-page'));

    const cmapsPath = path.resolve(process.cwd(), 'assets/webview-runtimes/pdf-cmaps.cgz');
    const cmapsRaw = fs.readFileSync(cmapsPath);
    const cmapBundle = inflatePdfCMapBytes(new Uint8Array(cmapsRaw));
    assert.ok(Object.keys(cmapBundle.entries).length >= 160);
    assert.ok(typeof cmapBundle.entries['UniGB-UCS2-H.bcmap'] === 'string');
    assert.ok(typeof cmapBundle.entries['UniCNS-UCS2-H.bcmap'] === 'string');
    assert.ok(typeof cmapBundle.entries['UniJIS-UCS2-H.bcmap'] === 'string');
    assert.ok(typeof cmapBundle.entries['UniKS-UCS2-H.bcmap'] === 'string');
    assert.equal(isSafePdfCMapFilename('UniGB-UCS2-H.bcmap'), true);
    assert.equal(isSafePdfCMapFilename('../secret.bcmap'), false);
    assert.equal(isSafePdfCMapFilename('a..b.bcmap'), false);
    assert.equal(isSafePdfCMapFilename('UniGB-UCS2-H.txt'), false);

    setPdfCMapBundleForTest(cmapBundle);
    try {
      const gb = await loadPdfCMapBase64('UniGB-UCS2-H.bcmap');
      assert.ok(gb && gb.length > 20);
      assert.equal(await loadPdfCMapBase64('../UniGB-UCS2-H.bcmap'), null);
    } finally {
      clearPdfRuntimeCaches();
    }
  });

  it('wires BinaryDataFactory + useSystemFonts and resolves cmapRequest/cmapResponse over the WebView bridge', async () => {
    assert.deepEqual(
      parsePdfWebViewMessage(JSON.stringify({ type: 'cmapRequest', reqId: 7, filename: 'UniGB-UCS2-H.bcmap' })),
      {
        type: 'cmapRequest',
        reqId: 7,
        filename: 'UniGB-UCS2-H.bcmap',
      },
    );
    assert.equal(
      parsePdfWebViewMessage(JSON.stringify({ type: 'cmapRequest', reqId: 7, filename: '../etc/passwd.bcmap' })),
      null,
    );

    const html = buildPdfWebViewHtml({
      runtime: { js: '', css: '' },
      title: 'CJK.pdf',
      themeVars: { background: '#fff', text: '#111', muted: '#666', accent: '#c94630' },
    });
    assert.ok(html.includes('useSystemFonts: true'));
    assert.ok(html.includes('cMapPacked: true'));
    assert.ok(html.includes('BinaryDataFactory: TideHandBinaryDataFactory'));

    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
    const viewerJs = scripts[1]!;
    const posted: Array<Record<string, unknown>> = [];
    type BinaryFactoryCtor = new () => { fetch: (req: { kind: string; filename: string }) => Promise<Uint8Array> };
    const captured: { factoryCtor: BinaryFactoryCtor | null } = { factoryCtor: null };

    const mockViewport = {
      clientWidth: 390,
      clientHeight: 800,
      scrollTop: 0,
      addEventListener: () => {},
    };
    const mockPages = { style: { transform: '' }, innerHTML: '', appendChild: () => {} };
    const mockWindow: Record<string, unknown> = {
      innerWidth: 390,
      devicePixelRatio: 2,
      ReactNativeWebView: { postMessage: (raw: string) => posted.push(JSON.parse(raw) as Record<string, unknown>) },
      addEventListener: () => {},
      pdfjsLib: {
        GlobalWorkerOptions: { workerSrc: '' },
        getDocument: (opts: { BinaryDataFactory?: BinaryFactoryCtor }) => {
          captured.factoryCtor = opts.BinaryDataFactory ?? null;
          return { promise: new Promise(() => {}), destroy: () => {} };
        },
      },
    };
    const mockDocument = {
      getElementById: (id: string) => (id === 'viewport' ? mockViewport : id === 'pages' ? mockPages : null),
      addEventListener: () => {},
    };

    const runViewer = new Function('window', 'document', 'requestAnimationFrame', viewerJs);
    runViewer(mockWindow, mockDocument, (fn: () => void) => {
      fn();
      return 1;
    });

    const cmd = mockWindow.__pdfViewerCmd as (payload: Record<string, unknown>) => void;
    cmd({ type: 'loadPdf', base64: Buffer.from('%PDF-1.7 cjk').toString('base64') });
    assert.ok(captured.factoryCtor, 'getDocument must receive BinaryDataFactory');

    const factory = new captured.factoryCtor();
    await assert.rejects(() => factory.fetch({ kind: 'standardFontDataUrl', filename: 'FoxitSerif.pfb' }));
    await assert.rejects(() => factory.fetch({ kind: 'cMapUrl', filename: '../bad.bcmap' }));

    const cmapPromise = factory.fetch({ kind: 'cMapUrl', filename: 'UniGB-UCS2-H.bcmap' });
    const reqMsg = posted.find((m) => m.type === 'cmapRequest');
    assert.ok(reqMsg);
    assert.equal(reqMsg.filename, 'UniGB-UCS2-H.bcmap');

    const payloadBytes = new Uint8Array([1, 2, 3, 4]);
    cmd({
      type: 'cmapResponse',
      reqId: reqMsg.reqId,
      base64: Buffer.from(payloadBytes).toString('base64'),
    });

    const resolved = await cmapPromise;
    assert.deepEqual([...resolved], [1, 2, 3, 4]);

    // Second fetch hits in-memory cmapCache without posting another bridge request.
    const prevCount = posted.filter((m) => m.type === 'cmapRequest').length;
    const cached = await factory.fetch({ kind: 'cMapUrl', filename: 'UniGB-UCS2-H.bcmap' });
    assert.deepEqual([...cached], [1, 2, 3, 4]);
    assert.equal(posted.filter((m) => m.type === 'cmapRequest').length, prevCount);
  });

  it('decodes a synthetic UniGB-UCS2-H CJK PDF with real pdfjs-dist using bundled pdf-cmaps.cgz via BinaryDataFactory', async () => {
    const cmapsPath = path.resolve(process.cwd(), 'assets/webview-runtimes/pdf-cmaps.cgz');
    const cmapBundle = inflatePdfCMapBytes(new Uint8Array(fs.readFileSync(cmapsPath)));
    const pdfjs = (await import('pdfjs-dist/legacy/build/pdf.mjs')) as unknown as {
      getDocument: (opts: Record<string, unknown>) => {
        promise: Promise<{
          numPages: number;
          getPage: (n: number) => Promise<{
            getTextContent: () => Promise<{ items: Array<{ str?: string }> }>;
          }>;
          destroy?: () => Promise<void>;
        }>;
      };
    };

    // Build a valid minimal PDF with a Type0 CID font using /UniGB-UCS2-H encoding "中文" (<4E2D6587>).
    const streamBody = 'BT /F1 12 Tf 72 720 Td <4E2D6587> Tj ET';
    const objects = [
      '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
      '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
      '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 6 0 R >>\nendobj\n',
      '4 0 obj\n<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UCS2-H /DescendantFonts [5 0 R] >>\nendobj\n',
      '5 0 obj\n<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 4 >> /DW 1000 >>\nendobj\n',
      `6 0 obj\n<< /Length ${Buffer.byteLength(streamBody, 'ascii')} >>\nstream\n${streamBody}\nendstream\nendobj\n`,
    ];
    let pdfText = '%PDF-1.7\n';
    const offsets: number[] = [0];
    for (const obj of objects) {
      offsets.push(Buffer.byteLength(pdfText, 'ascii'));
      pdfText += obj;
    }
    const xrefOffset = Buffer.byteLength(pdfText, 'ascii');
    pdfText += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    for (let i = 1; i <= objects.length; i += 1) {
      pdfText += `${String(offsets[i]!).padStart(10, '0')} 00000 n \n`;
    }
    pdfText += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

    const fetchedCMaps: string[] = [];
    class BundleBinaryDataFactory {
      async fetch({ kind, filename }: { kind: string; filename: string }): Promise<Uint8Array> {
        if (kind !== 'cMapUrl' || !isSafePdfCMapFilename(filename) || !Object.hasOwn(cmapBundle.entries, filename)) {
          throw new Error(`Unsupported binary fetch: ${kind}/${filename}`);
        }
        fetchedCMaps.push(filename);
        return new Uint8Array(Buffer.from(cmapBundle.entries[filename]!, 'base64'));
      }
    }

    const doc = await pdfjs.getDocument({
      data: new Uint8Array(Buffer.from(pdfText, 'ascii')),
      cMapPacked: true,
      useSystemFonts: true,
      useWorkerFetch: false,
      isEvalSupported: false,
      BinaryDataFactory: BundleBinaryDataFactory,
    }).promise;
    try {
      assert.equal(doc.numPages, 1);
      const page = await doc.getPage(1);
      const textContent = await page.getTextContent();
      const extracted = textContent.items.map((item) => item.str ?? '').join('');
      assert.equal(extracted, '中文');
      assert.ok(fetchedCMaps.includes('UniGB-UCS2-H.bcmap'));
    } finally {
      await doc.destroy?.();
    }
  });
});
