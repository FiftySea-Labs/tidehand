import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import vm from 'node:vm';
import { MERMAID_LITE_MAX_NODES, parseMermaidLite } from '../bots/mermaidLite';
import { inflateMermaidRuntimeBytes } from './mermaidRuntimeAsset';
import {
  buildMermaidDispatchScript,
  buildMermaidOffscreenHostHtml,
  computeMermaidRasterDimensions,
  isMermaidWebViewNavigationAllowed,
  MERMAID_RASTER_MAX_EDGE,
  MERMAID_RASTER_MAX_PIXELS,
  MERMAID_WEBVIEW_CSP,
  parseMermaidHostMessage,
} from './mermaidWebViewHtml';

const VALID_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

describe('mermaidWebViewHtml & tightened mermaidLite fast path', () => {
  it('inflates the real bundled mermaid.cgz artifact cleanly with escaped inline-script markers', () => {
    const assetPath = path.resolve(process.cwd(), 'assets/webview-runtimes/mermaid.cgz');
    const raw = fs.readFileSync(assetPath);
    const runtime = inflateMermaidRuntimeBytes(new Uint8Array(raw));
    assert.ok(runtime.js.length > 1_000_000, 'Expected full mermaid.min.js bundle');
    assert.ok(runtime.version.startsWith('12.'), `Expected Mermaid v12, got ${runtime.version}`);
    assert.ok(!/<\/script/i.test(runtime.js), 'Bundle must not contain unescaped </script');
    assert.ok(!runtime.js.includes('<!--'), 'Bundle must not contain unescaped <!--');
  });

  it('builds strict zero-egress offscreen host HTML with securityLevel strict and htmlLabels false', () => {
    const html = buildMermaidOffscreenHostHtml({
      js: 'window.mermaid={initialize:function(){},parse:async function(){},render:async function(){return {svg:"<svg/>"}}};/* </SCRIPT><!-- */',
      version: '12.4.0',
    });

    assert.ok(html.includes(MERMAID_WEBVIEW_CSP));
    assert.ok(html.includes('securityLevel: "strict"'));
    assert.ok(html.includes('htmlLabels: false'));
    assert.ok(html.includes('suppressErrorRendering: true'));
    assert.ok(html.includes('startOnLoad: false'));
    assert.ok(!html.includes('<!--'));
    assert.ok(!/https?:\/\//i.test(html.replace(/http:\/\/www\.w3\.org\/2000\/svg/g, '')));
  });

  it('executes the offscreen worker script in Node vm, retries once with repairedSource, and rasterizes to PNG', async () => {
    const html = buildMermaidOffscreenHostHtml({
      js: '',
      version: '12.4.0',
    });
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
    assert.equal(scripts.length, 2);
    const workerScript = scripts[1]!;

    const posted: Array<Record<string, unknown>> = [];
    const initConfigs: Array<Record<string, unknown>> = [];
    const fillStyles: string[] = [];
    const parsedSources: string[] = [];

    const mockSvg = {
      viewBox: { baseVal: { width: 420, height: 240 } },
      attributes: new Map<string, string>(),
      getAttribute(k: string) {
        return this.attributes.get(k) ?? null;
      },
      setAttribute(k: string, v: string) {
        this.attributes.set(k, v);
      },
      cloneNode() {
        return this;
      },
    };
    const mockStage = {
      _html: '',
      get innerHTML() {
        return this._html;
      },
      set innerHTML(v: string) {
        this._html = v;
      },
      querySelector(sel: string) {
        return sel === 'svg' && this._html.includes('<svg') ? mockSvg : null;
      },
    };

    class MockImage {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_val: string) {
        queueMicrotask(() => this.onload?.());
      }
    }

    const mockWindow: Record<string, unknown> = {
      ReactNativeWebView: {
        postMessage: (raw: string) => {
          posted.push(JSON.parse(raw) as Record<string, unknown>);
        },
      },
      mermaid: {
        initialize: (cfg: Record<string, unknown>) => {
          initConfigs.push(cfg);
        },
        parse: async (src: string) => {
          parsedSources.push(src);
          if (src.includes('→')) {
            throw new Error('Syntax error: unexpected unicode arrow');
          }
          if (src.includes('BROKEN_SYNTAX')) {
            throw new Error('Unrecoverable syntax error');
          }
        },
        render: async (_id: string, _src: string) => ({
          svg: '<svg viewBox="0 0 420 240"><text>OK</text></svg>',
        }),
      },
    };

    const mockDocument = {
      getElementById: (id: string) => (id === 'stage' ? mockStage : null),
      createElement: (tag: string) => {
        if (tag === 'canvas') {
          return {
            width: 0,
            height: 0,
            getContext: () => ({
              set fillStyle(val: string) {
                fillStyles.push(val);
              },
              fillRect: () => {},
              drawImage: () => {},
            }),
            toDataURL: () => VALID_PNG_DATA_URL,
          };
        }
        return {};
      },
    };

    const context = {
      window: mockWindow,
      document: mockDocument,
      Image: MockImage,
      XMLSerializer: class {
        serializeToString() {
          return '<svg xmlns="http://www.w3.org/2000/svg" width="420" height="240"></svg>';
        }
      },
      Promise,
      Math,
      Number,
      String,
      JSON,
      Error,
      encodeURIComponent,
      isFinite,
      parseFloat,
    };

    vm.runInNewContext(workerScript, context);
    assert.deepEqual(posted[0], { type: 'mermaid-ready' });

    const renderFn = mockWindow.__tidehandRenderMermaid as (job: Record<string, unknown>) => Promise<void>;
    assert.equal(typeof renderFn, 'function');

    // 1. Source with Unicode arrow fails parse -> retries automatically with repairedSource -> succeeds!
    await renderFn({
      jobId: 'job-repair',
      source: 'flowchart TD\nA → B',
      repairedSource: 'flowchart TD\nA --> B',
      themeMode: 'dark',
      backgroundColor: '#1E1D1C',
    });

    const repairResult = posted.find((m) => m.jobId === 'job-repair');
    assert.ok(repairResult);
    assert.equal(repairResult.ok, true);
    assert.equal(repairResult.usedRepair, true);
    assert.equal(repairResult.width, 840);
    assert.equal(repairResult.height, 480);
    assert.equal(repairResult.dataUrl, VALID_PNG_DATA_URL);
    assert.equal(initConfigs[0]?.securityLevel, 'strict');
    assert.equal(initConfigs[0]?.htmlLabels, false);
    assert.equal(initConfigs[0]?.markdownAutoWrap, false);
    assert.deepEqual(
      { ...(initConfigs[0]?.state as Record<string, unknown>) },
      { useMaxWidth: false, htmlLabels: false },
    );
    assert.deepEqual({ ...(initConfigs[0]?.er as Record<string, unknown>) }, { useMaxWidth: false, htmlLabels: false });
    assert.equal(initConfigs[0]?.theme, 'dark');
    assert.equal(fillStyles[0], '#1E1D1C');
    assert.deepEqual(parsedSources, ['flowchart TD\nA → B', 'flowchart TD\nA --> B']);

    // 2. Unrecoverable syntax error returns ok:false cleanly.
    await renderFn({
      jobId: 'job-bad',
      source: 'BROKEN_SYNTAX',
      repairedSource: '',
      themeMode: 'light',
      backgroundColor: '#F5F3F0',
    });
    const badResult = posted.find((m) => m.jobId === 'job-bad');
    assert.ok(badResult);
    assert.equal(badResult.ok, false);
  });

  it('replaces foreignObject nodes before SVG serialization and maps canvas SecurityError cleanly', async () => {
    const html = buildMermaidOffscreenHostHtml({ js: '', version: '12.4.0' });
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
    const workerScript = scripts[1]!;

    const posted: Array<Record<string, unknown>> = [];
    let replacedWithTag = '';
    let replacedText = '';
    let shouldThrowSecurityError = false;

    const fakeParent = {
      replaceChild(newNode: { tag: string; textContent: string }, _oldNode: unknown) {
        replacedWithTag = newNode.tag;
        replacedText = newNode.textContent;
      },
      removeChild() {},
    };
    const fakeForeignObject = {
      parentNode: fakeParent,
      textContent: '  State  Label  ',
      getAttribute(k: string) {
        return k === 'width' ? '100' : k === 'height' ? '40' : '10';
      },
    };
    const mockSvg = {
      viewBox: { baseVal: { width: 320, height: 180 } },
      attributes: new Map<string, string>(),
      getAttribute(k: string) {
        return this.attributes.get(k) ?? null;
      },
      setAttribute(k: string, v: string) {
        this.attributes.set(k, v);
      },
      querySelectorAll(sel: string) {
        return sel === 'foreignObject' ? [fakeForeignObject] : [];
      },
      cloneNode() {
        return this;
      },
    };
    const mockStage = {
      _html: '',
      get innerHTML() {
        return this._html;
      },
      set innerHTML(v: string) {
        this._html = v;
      },
      querySelector(sel: string) {
        return sel === 'svg' && this._html.includes('<svg') ? mockSvg : null;
      },
    };
    class MockImage {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_val: string) {
        queueMicrotask(() => this.onload?.());
      }
    }
    const mockWindow: Record<string, unknown> = {
      ReactNativeWebView: {
        postMessage: (raw: string) => {
          posted.push(JSON.parse(raw) as Record<string, unknown>);
        },
      },
      mermaid: {
        initialize: () => {},
        parse: async () => {},
        render: async () => ({ svg: '<svg><foreignObject>State Label</foreignObject></svg>' }),
      },
    };
    const mockDocument = {
      getElementById: (id: string) => (id === 'stage' ? mockStage : null),
      createElementNS: (_ns: string, tag: string) => ({
        tag,
        textContent: '',
        setAttribute: () => {},
      }),
      createElement: (tag: string) => {
        if (tag === 'canvas') {
          return {
            width: 0,
            height: 0,
            getContext: () => ({
              fillStyle: '',
              fillRect: () => {},
              drawImage: () => {},
            }),
            toDataURL: () => {
              if (shouldThrowSecurityError) {
                const err = new Error('The operation is insecure.');
                err.name = 'SecurityError';
                throw err;
              }
              return VALID_PNG_DATA_URL;
            },
          };
        }
        return {};
      },
    };

    vm.runInNewContext(workerScript, {
      window: mockWindow,
      document: mockDocument,
      Image: MockImage,
      XMLSerializer: class {
        serializeToString() {
          return '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"></svg>';
        }
      },
      Promise,
      Math,
      Number,
      String,
      Boolean,
      JSON,
      Error,
      encodeURIComponent,
      isFinite,
      parseFloat,
    });

    const renderFn = mockWindow.__tidehandRenderMermaid as (job: Record<string, unknown>) => Promise<void>;
    await renderFn({
      jobId: 'job-fo',
      source: 'stateDiagram-v2\n[*] --> Idle',
      repairedSource: '',
      themeMode: 'light',
      backgroundColor: '#F5F3F0',
    });
    assert.equal(replacedWithTag, 'text');
    assert.equal(replacedText, 'State Label');
    assert.equal(posted.find((m) => m.jobId === 'job-fo')?.ok, true);

    shouldThrowSecurityError = true;
    await renderFn({
      jobId: 'job-tainted',
      source: 'stateDiagram-v2\n[*] --> Active',
      repairedSource: '',
      themeMode: 'light',
      backgroundColor: '#F5F3F0',
    });
    const tainted = posted.find((m) => m.jobId === 'job-tainted');
    assert.equal(tainted?.ok, false);
    assert.equal(tainted?.error, 'SVG_CANVAS_TAINTED');
  });

  it('strips <style> and <script> descendants inside foreignObject before extracting fallback <text> labels', async () => {
    const html = buildMermaidOffscreenHostHtml({ js: '', version: '12.4.0' });
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
    const workerScript = scripts[1]!;

    const posted: Array<Record<string, unknown>> = [];
    let replacedText = '';

    const children: Array<{ tag: string; text: string; parentNode?: unknown }> = [
      { tag: 'style', text: '.label { color: red; font-size: 12px; }' },
      { tag: 'script', text: 'alert(1)' },
      { tag: 'span', text: '  Clean   Node  Label ' },
    ];
    const fakeParent = {
      replaceChild(newNode: { textContent: string }) {
        replacedText = newNode.textContent;
      },
      removeChild() {},
    };
    const fakeForeignObject = {
      parentNode: fakeParent,
      get textContent() {
        return children.map((c) => c.text).join(' ');
      },
      querySelectorAll(sel: string) {
        if (sel === 'style,script') {
          return children.filter((c) => c.tag === 'style' || c.tag === 'script');
        }
        return [];
      },
      removeChild(node: { tag: string; text: string }) {
        const idx = children.indexOf(node);
        if (idx >= 0) children.splice(idx, 1);
      },
      getAttribute(k: string) {
        return k === 'width' ? '120' : k === 'height' ? '40' : '0';
      },
    };
    for (const child of children) {
      child.parentNode = fakeForeignObject;
    }

    const mockSvg = {
      viewBox: { baseVal: { width: 320, height: 180 } },
      attributes: new Map<string, string>(),
      getAttribute(k: string) {
        return this.attributes.get(k) ?? null;
      },
      setAttribute(k: string, v: string) {
        this.attributes.set(k, v);
      },
      querySelectorAll(sel: string) {
        return sel === 'foreignObject' ? [fakeForeignObject] : [];
      },
      cloneNode() {
        return this;
      },
    };
    const mockStage = {
      _html: '',
      get innerHTML() {
        return this._html;
      },
      set innerHTML(v: string) {
        this._html = v;
      },
      querySelector(sel: string) {
        return sel === 'svg' && this._html.includes('<svg') ? mockSvg : null;
      },
    };
    class MockImage {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_val: string) {
        queueMicrotask(() => this.onload?.());
      }
    }
    const mockWindow: Record<string, unknown> = {
      ReactNativeWebView: {
        postMessage: (raw: string) => {
          posted.push(JSON.parse(raw) as Record<string, unknown>);
        },
      },
      mermaid: {
        initialize: () => {},
        parse: async () => {},
        render: async () => ({
          svg: '<svg><foreignObject><style>.label{}</style><span>Clean</span></foreignObject></svg>',
        }),
      },
    };
    const mockDocument = {
      getElementById: (id: string) => (id === 'stage' ? mockStage : null),
      createElementNS: (_ns: string, tag: string) => ({
        tag,
        textContent: '',
        setAttribute: () => {},
      }),
      createElement: (tag: string) => {
        if (tag === 'canvas') {
          return {
            width: 0,
            height: 0,
            getContext: () => ({
              fillStyle: '',
              fillRect: () => {},
              drawImage: () => {},
            }),
            toDataURL: () => VALID_PNG_DATA_URL,
          };
        }
        return {};
      },
    };

    vm.runInNewContext(workerScript, {
      window: mockWindow,
      document: mockDocument,
      Image: MockImage,
      XMLSerializer: class {
        serializeToString() {
          return '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"></svg>';
        }
      },
      Promise,
      Math,
      Number,
      String,
      Boolean,
      JSON,
      Error,
      encodeURIComponent,
      isFinite,
      parseFloat,
    });

    const renderFn = mockWindow.__tidehandRenderMermaid as (job: Record<string, unknown>) => Promise<void>;
    await renderFn({
      jobId: 'job-fo-style',
      source: 'stateDiagram-v2\n[*] --> Styled',
      repairedSource: '',
      themeMode: 'light',
      backgroundColor: '#F5F3F0',
    });
    assert.equal(posted.find((m) => m.jobId === 'job-fo-style')?.ok, true);
    assert.equal(replacedText, 'Clean Node Label');
  });

  it('enforces raster pixel budget (4M px) and max edge (4096px) caps', () => {
    const normal = computeMermaidRasterDimensions(600, 400, 2);
    assert.equal(normal.width, 1200);
    assert.equal(normal.height, 800);

    const ultraWide = computeMermaidRasterDimensions(4000, 200, 2);
    assert.ok(ultraWide.width <= MERMAID_RASTER_MAX_EDGE);
    assert.ok(ultraWide.width * ultraWide.height <= MERMAID_RASTER_MAX_PIXELS);

    const hugeSquare = computeMermaidRasterDimensions(2500, 2500, 2);
    assert.ok(hugeSquare.width * hugeSquare.height <= MERMAID_RASTER_MAX_PIXELS + 4096);
    assert.ok(hugeSquare.width <= MERMAID_RASTER_MAX_EDGE);
  });

  it('validates bridge messages, dispatch script escaping, and zero-egress navigation', () => {
    assert.deepEqual(parseMermaidHostMessage('{"type":"mermaid-ready"}'), { type: 'mermaid-ready' });
    assert.deepEqual(
      parseMermaidHostMessage(
        JSON.stringify({
          type: 'mermaid-result',
          jobId: 'j1',
          ok: true,
          dataUrl: VALID_PNG_DATA_URL,
          width: 400,
          height: 300,
          usedRepair: false,
        }),
      ),
      {
        type: 'mermaid-result',
        jobId: 'j1',
        ok: true,
        dataUrl: VALID_PNG_DATA_URL,
        width: 400,
        height: 300,
        usedRepair: false,
      },
    );
    // Reject non-PNG data URLs as failure.
    const forged = parseMermaidHostMessage(
      JSON.stringify({
        type: 'mermaid-result',
        jobId: 'j2',
        ok: true,
        dataUrl: 'data:text/html,<script>alert(1)</script>',
        width: 100,
        height: 100,
      }),
    );
    assert.deepEqual(forged, { type: 'mermaid-result', jobId: 'j2', ok: false, error: 'MERMAID_RENDER_FAILED' });

    const script = buildMermaidDispatchScript({
      jobId: 'j3',
      source: 'flowchart TD\nA["</script>"] --> B',
      repairedSource: '',
      themeMode: 'light',
      backgroundColor: '#F5F3F0',
    });
    assert.ok(!script.includes('</script>'));

    assert.equal(isMermaidWebViewNavigationAllowed('about:blank'), true);
    assert.equal(isMermaidWebViewNavigationAllowed('data:image/svg+xml;charset=utf-8,abc'), true);
    assert.equal(isMermaidWebViewNavigationAllowed('https://mermaid.js.org'), false);
  });

  it('tightens parseMermaidLite bailouts for complex directives and >25 nodes while keeping simple fast paths', () => {
    // Simple fast-path diagrams still return native layouts.
    assert.equal(parseMermaidLite('flowchart TD\nA[Start] --> B[End]')?.kind, 'flowchart');
    assert.equal(parseMermaidLite('sequenceDiagram\nClient->>API: GET\nAPI-->>Client: 200')?.kind, 'sequence');
    assert.equal(parseMermaidLite('pie title Split\n"A" : 60\n"B" : 40')?.kind, 'pie');

    // Complex features must bail out cleanly (return null) to escalate to Tier 2 offscreen renderer.
    const mustEscalate = [
      'flowchart TD\nsubgraph Cluster\nA --> B\nend',
      'flowchart TD\nA --> B\nclassDef hot fill:#f00',
      'flowchart TD\nA --> B\nstyle A fill:#f00',
      'flowchart TD\nA --> B\nlinkStyle 0 stroke:#f00',
      'flowchart TD\naccTitle: Pipeline\nA --> B',
      'sequenceDiagram\nparticipant C as Client App\nC->>S: Hello',
      'sequenceDiagram\nA->>B: Req\nalt OK\nB-->>A: 200\nend',
      'sequenceDiagram\nA->>B: Req\nopt Cache\nB-->>A: Hit\nend',
      'sequenceDiagram\nloop Retry\nA->>B: Ping\nend',
      'sequenceDiagram\npar Task1\nA->>B: Go\nend',
      'sequenceDiagram\nrect rgb(200,200,200)\nA->>B: Go\nend',
      'sequenceDiagram\nNote right of A: Important\nA->>B: Go',
      'erDiagram\nUSER ||--o{ ORDER : places',
      'classDiagram\nAnimal <|-- Duck',
      'gantt\ntitle Plan\nsection A\nTask 1 :a1, 2026-01-01, 3d',
      'mindmap\n  root((TideHand))\n    Mobile\n    Desktop',
      'xychart-beta\n  x-axis [a, b]\n  bar [10, 20]',
      '%%{init: {"theme": "forest"}}%%\nflowchart TD\nA --> B',
    ];
    for (const diagram of mustEscalate) {
      assert.equal(parseMermaidLite(diagram), null, `Expected Tier 2 bailout for:\n${diagram}`);
    }

    // >25 nodes must bail out; <=25 nodes stay fast-path.
    const edges25 = Array.from({ length: MERMAID_LITE_MAX_NODES - 1 }, (_, i) => `N${i} --> N${i + 1}`).join('\n');
    assert.equal(parseMermaidLite(`flowchart TD\n${edges25}`)?.kind, 'flowchart');

    const edges26 = Array.from({ length: MERMAID_LITE_MAX_NODES }, (_, i) => `N${i} --> N${i + 1}`).join('\n');
    assert.equal(parseMermaidLite(`flowchart TD\n${edges26}`), null);
  });
});
