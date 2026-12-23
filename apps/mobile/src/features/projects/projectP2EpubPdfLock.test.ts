import assert from 'node:assert/strict';
import test from 'node:test';
import { buildPdfWebViewHtml, parsePdfWebViewMessage } from '../media/pdfWebViewHtml';
import {
  deleteRemoteProjectPdfAnnotation,
  hasProjectsV8Capability,
  isProjectOfficeOrHtmlExt,
  listRemoteProjectPdfAnnotations,
  previewRemoteProjectFile,
  upsertRemoteProjectPdfAnnotation,
} from './projectMediaClient';
import { compileRemoteProjectExport } from './projectV6Client';
import { executeMobileProjectEntryDialog } from './projectEntrySubmit';

test('Mobile PDF WebView protocol: parses normalized selection rects & highlightTap, preserves highlights across slot clearing', () => {
  const sel = parsePdfWebViewMessage(
    JSON.stringify({
      type: 'selection',
      text: 'Attention is all you need',
      page: 2,
      rects: [
        { x: 0.1, y: 0.2, w: 0.5, h: 0.03 },
        { x: 2, y: -1, w: 0, h: 0 }, // invalid rect must be dropped
      ],
    }),
  );
  assert.deepEqual(sel, {
    type: 'selection',
    text: 'Attention is all you need',
    page: 2,
    rects: [{ x: 0.1, y: 0.2, w: 0.5, h: 0.03 }],
  });

  const tap = parsePdfWebViewMessage(JSON.stringify({ type: 'highlightTap', id: 'hl_abc123', page: 4 }));
  assert.deepEqual(tap, { type: 'highlightTap', id: 'hl_abc123', page: 4 });

  const html = buildPdfWebViewHtml({
    runtime: { js: '/* pdfjs */', css: '' },
    title: 'Paper.pdf',
    themeVars: { background: '#fff', text: '#111', muted: '#666', accent: '#c23e28' },
  });
  assert.ok(html.includes('cmd.type === "setHighlights"'));
  assert.ok(html.includes('pdf-highlight-layer'));
  assert.ok(html.includes('highlightTap'));
  // P0-2: highlight layer and rects MUST be pointer-events:none so text selection works and slot hit-testing handles taps.
  assert.ok(html.includes('.pdf-hl-rect{position:absolute;border-radius:2px;pointer-events:none;'));
});

test('Mobile PDF WebView P0-2 & P2-8: slot click hit-tests highlights beneath text layer, ignores active selection, validates colors/coords, resets on new PDF', async () => {
  const html = buildPdfWebViewHtml({
    runtime: { js: '', css: '' },
    title: 'HitTest.pdf',
    themeVars: { background: '#fff', text: '#111', muted: '#666', accent: '#c23e28' },
  });
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
  const viewerJs = scripts[1]!;

  type MockEl = {
    tag: string;
    className: string;
    children: MockEl[];
    attrs: Record<string, string>;
    listeners: Record<string, Array<(e: unknown) => void>>;
    style: Record<string, string> & { setProperty(k: string, v: string): void };
    parentNode: MockEl | null;
    get firstChild(): MockEl | null;
    get nextSibling(): MockEl | null;
    setAttribute(k: string, v: string): void;
    getAttribute(k: string): string | null;
    addEventListener(type: string, cb: (e: unknown) => void): void;
    getBoundingClientRect(): { left: number; top: number; width: number; height: number };
    appendChild(c: MockEl): MockEl;
    insertBefore(c: MockEl, ref: MockEl | null): MockEl;
    remove(): void;
    querySelector(sel: string): MockEl | null;
    querySelectorAll(sel: string): MockEl[];
    getContext(): Record<string, unknown>;
  };

  const slots: MockEl[] = [];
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
      listeners: {},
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
      addEventListener(type, cb) {
        (this.listeners[type] ??= []).push(cb);
      },
      getBoundingClientRect() {
        return { left: 100, top: 200, width: 400, height: 600 };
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
        if (sel === '.pdf-highlight-layer') return this.children.filter((c) => c.className === 'pdf-highlight-layer');
        return [];
      },
      getContext() {
        return {};
      },
    };
    return el;
  };

  let selectionCollapsed = true;
  const posted: Array<Record<string, unknown>> = [];
  const mockViewport = { clientWidth: 400, clientHeight: 800, scrollTop: 0, addEventListener: () => {} };
  const mockPages = makeEl('div');
  const mockPage = {
    getViewport: ({ scale }: { scale: number }) => ({ width: 400 * scale, height: 600 * scale, scale }),
    render: () => ({ promise: Promise.resolve(), cancel: () => {} }),
    getTextContent: () => Promise.resolve({ items: [] }),
  };
  const mockWindow: Record<string, unknown> = {
    innerWidth: 400,
    devicePixelRatio: 1,
    getSelection: () => ({ isCollapsed: selectionCollapsed }),
    ReactNativeWebView: { postMessage: (raw: string) => posted.push(JSON.parse(raw)) },
    pdfjsLib: {
      GlobalWorkerOptions: { workerSrc: '' },
      getDocument: () => {
        slots.length = 0;
        return { promise: Promise.resolve({ numPages: 1, getPage: () => Promise.resolve(mockPage) }) };
      },
    },
  };
  const mockDocument = {
    getElementById: (id: string) => (id === 'viewport' ? mockViewport : mockPages),
    createDocumentFragment: () => makeEl('frag'),
    createElement: (tag: string) => makeEl(tag),
  };
  class MockIO {
    observe() {}
    disconnect() {}
  }

  const run = new Function('window', 'document', 'requestAnimationFrame', 'IntersectionObserver', viewerJs) as (
    ...args: unknown[]
  ) => void;
  run(
    mockWindow,
    mockDocument,
    (fn: () => void) => {
      fn();
      return 1;
    },
    MockIO,
  );

  const cmd = mockWindow.__pdfViewerCmd as (payload: Record<string, unknown>) => void;
  cmd({ type: 'loadPdf', base64: Buffer.from('%PDF-1.7 hit').toString('base64') });
  for (let i = 0; i < 6; i += 1) await Promise.resolve();

  // Set highlights including an unknown color (must fallback to amber) and non-finite coords (must be skipped).
  cmd({
    type: 'setHighlights',
    highlights: [
      {
        id: 'hl_badcolor',
        page: 1,
        color: 'evil-injection',
        rects: [
          { x: Number.NaN, y: 0.1, w: 0.2, h: 0.1 },
          { x: 0.1, y: 0.2, w: 0.5, h: 0.1 },
        ],
      },
    ],
  });

  const slot1 = slots[0]!;
  const hlLayer = slot1.querySelector('.pdf-highlight-layer');
  assert.ok(hlLayer);
  assert.equal(hlLayer.children.length, 1);
  assert.equal(hlLayer.children[0]?.className, 'pdf-hl-rect is-color-amber');

  // Click inside normalized rect [0.1..0.6, 0.2..0.3] on box (left:100, top:200, w:400, h:600) => (220, 350)
  for (const cb of slot1.listeners.click ?? []) cb({ clientX: 220, clientY: 350 });
  const taps = posted.filter((m) => m.type === 'highlightTap');
  assert.deepEqual(taps, [{ type: 'highlightTap', id: 'hl_badcolor', page: 1 }]);

  // Active non-collapsed text selection MUST suppress highlightTap
  selectionCollapsed = false;
  for (const cb of slot1.listeners.click ?? []) cb({ clientX: 220, clientY: 350 });
  assert.equal(posted.filter((m) => m.type === 'highlightTap').length, 1);

  // Loading a new PDF MUST clear pageHighlights in resetDocument()
  selectionCollapsed = true;
  cmd({ type: 'loadPdf', base64: Buffer.from('%PDF-1.7 second').toString('base64') });
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  assert.equal(slots[0]!.querySelector('.pdf-highlight-layer'), null);
});

test('Mobile EPUB preview, projects-v8 PDF annotations client & EPUB compile format', async () => {
  assert.equal(isProjectOfficeOrHtmlExt('.epub'), true);
  assert.equal(hasProjectsV8Capability(new Set(['projects-v1', 'projects-v8'])), true);
  assert.equal(hasProjectsV8Capability(new Set(['projects-v1', 'projects-v7'])), false);

  const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
  const fakeRpc = {
    invoke: async (action: string, input: Record<string, unknown>) => {
      calls.push({ action, input });
      if (action === 'projects.files.preview') {
        return {
          relPath: 'book.epub',
          name: 'book.epub',
          ext: '.epub',
          mimeType: 'application/epub+zip',
          bytes: 1024,
          previewKind: 'epub',
          epub: {
            title: 'Book',
            totalChapters: 3,
            activeChapter: 2,
            chapterTitle: 'Ch 2',
            toc: [],
            blocks: [{ kind: 'paragraph', text: 'Hello' }],
            truncated: false,
          },
        };
      }
      if (action === 'projects.files.compileExport') {
        return {
          format: 'epub',
          fileName: 'Novel.epub',
          mimeType: 'application/epub+zip',
          bytes: 512,
          chapterCount: 2,
          contentBase64: 'UEs=',
        };
      }
      return { relPath: 'paper.pdf', sha256: 'abc', deleted: true, annotation: { id: 'hl_1' }, annotations: [] };
    },
  };

  const v8Caps = new Set(['projects-v1', 'projects-v2', 'projects-v6', 'projects-v8']);
  const preview = await previewRemoteProjectFile(fakeRpc as never, v8Caps, {
    projectId: 'prj_1',
    relPath: 'book.epub',
    chapter: 2,
  });
  assert.equal(preview.previewKind, 'epub');
  assert.equal(calls[0]?.input.chapter, 2);

  const compiled = await compileRemoteProjectExport(fakeRpc as never, v8Caps, {
    projectId: 'prj_1',
    relDir: '04-Chapters',
    format: 'epub',
  });
  assert.equal(compiled.format, 'epub');

  await listRemoteProjectPdfAnnotations(fakeRpc as never, v8Caps, 'prj_1', 'paper.pdf');
  await upsertRemoteProjectPdfAnnotation(fakeRpc as never, v8Caps, {
    projectId: 'prj_1',
    relPath: 'paper.pdf',
    annotation: { page: 1, color: 'amber', rects: [{ x: 0.1, y: 0.1, w: 0.3, h: 0.04 }], quote: 'Hi' },
    syncToCompanionNotes: true,
  });
  await deleteRemoteProjectPdfAnnotation(fakeRpc as never, v8Caps, {
    projectId: 'prj_1',
    relPath: 'paper.pdf',
    annotationId: 'hl_1',
  });
  assert.deepEqual(
    calls.slice(2).map((c) => c.action),
    [
      'projects.files.pdfAnnotations.list',
      'projects.files.pdfAnnotations.upsert',
      'projects.files.pdfAnnotations.delete',
    ],
  );
});

test('Mobile dynamic documentTemplates: allows empty filename when templateId is set and returns createdRelPath', async () => {
  const received: Array<Record<string, unknown>> = [];
  const createStub = async (input: Record<string, unknown>) => {
    received.push(input);
    return { relPath: '01-Daily/2026/2026-12/2026-12-22.md', kind: 'file' as const };
  };

  // Without templateId, empty filename is ignored (returns null)
  const rejected = await executeMobileProjectEntryDialog({
    projectId: 'prj_1',
    relDir: '01-Daily',
    dialog: { mode: 'create', kind: 'md', value: '   ' },
    createProjectEntry: createStub,
    renameProjectEntry: async () => {},
    moveProjectEntry: async () => {},
  });
  assert.equal(rejected, null);
  assert.equal(received.length, 0);

  // With templateId, empty filename succeeds and passes templateId + defaultDir + onExists
  const created = await executeMobileProjectEntryDialog({
    projectId: 'prj_1',
    relDir: '',
    dialog: {
      mode: 'create',
      kind: 'md',
      value: '',
      templateId: 'daily-journal',
      templateDir: '01-Daily',
      templateOnExists: 'open_or_append',
    },
    createProjectEntry: createStub,
    renameProjectEntry: async () => {},
    moveProjectEntry: async () => {},
  });
  assert.deepEqual(created, {
    createdRelPath: '01-Daily/2026/2026-12/2026-12-22.md',
    createdKind: 'file',
  });
  assert.equal(received[0]?.templateId, 'daily-journal');
  assert.equal(received[0]?.parentRelDir, '01-Daily');
  assert.equal(received[0]?.onExists, 'open_or_append');
  assert.equal(received[0]?.name, '');
});
