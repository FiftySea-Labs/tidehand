import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import {
  ensureKatexFontsLoaded,
  getKatexFontsLoaded,
  resetKatexFontsForTest,
  subscribeKatexFontsLoaded,
} from './katexFonts';
import { buildPdfThemeUpdateScript, schedulePdfChunkTransfer } from './pdfChunkPump';
import { buildPdfWebViewHtml } from './pdfWebViewHtml';

describe('PDF chunked streaming, live theme updates, and lazy KaTeX font loading', () => {
  afterEach(() => {
    resetKatexFontsForTest(null);
  });

  it('exposes window.__thSetTheme inside PDF WebView HTML and updates CSS variables in place without reloading PDF.js', async () => {
    const html = buildPdfWebViewHtml({
      runtime: { js: '', css: '' },
      title: 'LiveTheme.pdf',
      themeVars: { background: '#ffffff', text: '#181818', muted: '#6a6a6a', accent: '#e35a42' },
    });
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
    assert.equal(scripts.length, 2);
    const viewerJs = scripts[1]!;

    const cssProps: Record<string, string> = {};
    let getDocumentCalls = 0;
    const mockViewport = { clientWidth: 390, clientHeight: 800, scrollTop: 0, addEventListener: () => {} };
    const mockPages = { style: { transform: '' }, innerHTML: '', appendChild: () => {} };
    const mockWindow: Record<string, unknown> = {
      innerWidth: 390,
      devicePixelRatio: 1,
      ReactNativeWebView: { postMessage: () => {} },
      pdfjsLib: {
        GlobalWorkerOptions: { workerSrc: '' },
        getDocument: () => {
          getDocumentCalls += 1;
          return { promise: Promise.resolve({ numPages: 0 }) };
        },
      },
    };
    const mockDocument = {
      documentElement: {
        style: {
          setProperty(name: string, value: string) {
            cssProps[name] = value;
          },
        },
      },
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

    assert.equal(typeof mockWindow.__thSetTheme, 'function');

    const cmd = mockWindow.__pdfViewerCmd as (payload: Record<string, unknown>) => void;
    cmd({ type: 'loadPdf', base64: Buffer.from('%PDF-1.7 live-theme').toString('base64') });
    await Promise.resolve();
    assert.equal(getDocumentCalls, 1);

    // Inject generated theme update script and verify variables update in place without re-opening PDF.js.
    const updateScript = buildPdfThemeUpdateScript({
      background: '#161615',
      text: '#f5f3f0',
      muted: '#9b9792',
      accent: '#e35a42;}</style><script>alert(1)</script>',
    });
    assert.ok(updateScript.includes('window.__thSetTheme'));
    assert.equal(updateScript.includes('alert(1)'), false);

    const runUpdate = new Function('window', updateScript) as (w: unknown) => void;
    runUpdate(mockWindow);

    assert.deepEqual(cssProps, {
      '--bg': '#161615',
      '--fg': '#f5f3f0',
      '--muted': '#9b9792',
      '--accent': '#e35a42',
    });
    assert.equal(getDocumentCalls, 1);
  });

  it('streams PDF chunks incrementally across ticks and aborts cleanly on cancellation', () => {
    const scheduled: Array<{ fn: () => void; cancelled: boolean }> = [];
    const scheduleTick = (fn: () => void) => {
      const entry = { fn, cancelled: false };
      scheduled.push(entry);
      return () => {
        entry.cancelled = true;
      };
    };

    const commands: Array<Record<string, unknown>> = [];
    let completed = 0;
    const chunks = ['c0', 'c1', 'c2', 'c3', 'c4', 'c5', 'c6'];

    schedulePdfChunkTransfer({
      transferId: 42,
      chunks,
      chunksPerTick: 3,
      sendCommand: (cmd) => commands.push(cmd),
      onComplete: () => {
        completed += 1;
      },
      scheduleTick,
    });

    // Only loadPdfStart is sent synchronously; chunk delivery is paced across frames.
    assert.deepEqual(commands, [{ type: 'loadPdfStart', transferId: 42, totalChunks: 7 }]);
    assert.equal(completed, 0);
    assert.equal(scheduled.length, 1);

    // Tick 1 delivers chunks 0..2.
    scheduled[0]!.fn();
    assert.equal(commands.length, 4);
    assert.equal(completed, 0);
    assert.equal(scheduled.length, 2);

    // Tick 2 delivers chunks 3..5.
    scheduled[1]!.fn();
    assert.equal(commands.length, 7);
    assert.equal(completed, 0);
    assert.equal(scheduled.length, 3);

    // Tick 3 delivers chunk 6, commits, and invokes onComplete.
    scheduled[2]!.fn();
    assert.equal(commands.length, 9);
    assert.deepEqual(commands[commands.length - 1], { type: 'loadPdfCommit', transferId: 42 });
    assert.equal(completed, 1);

    // Now test mid-flight cancellation: must stop pumping and never emit loadPdfCommit or onComplete.
    const abortedCommands: Array<Record<string, unknown>> = [];
    const abortedTicks: Array<{ fn: () => void; cancelled: boolean }> = [];
    let abortedComplete = 0;

    const handle = schedulePdfChunkTransfer({
      transferId: 99,
      chunks,
      chunksPerTick: 2,
      sendCommand: (cmd) => abortedCommands.push(cmd),
      onComplete: () => {
        abortedComplete += 1;
      },
      scheduleTick: (fn) => {
        const entry = { fn, cancelled: false };
        abortedTicks.push(entry);
        return () => {
          entry.cancelled = true;
        };
      },
    });

    abortedTicks[0]!.fn();
    assert.equal(abortedCommands.length, 3); // start + 2 chunks
    handle.cancel();
    assert.equal(abortedTicks[1]!.cancelled, true);

    // Even if a stale callback fires, cancelled guard prevents further injection or commit.
    abortedTicks[1]!.fn();
    assert.equal(abortedCommands.length, 3);
    assert.equal(abortedComplete, 0);
  });

  it('loads KaTeX fonts lazily with idempotency, concurrent deduplication, and retry after transient error', async () => {
    let attempts = 0;
    let shouldFail = true;
    let resolveLoad: (() => void) | null = null;
    let notifications = 0;

    resetKatexFontsForTest(async () => {
      attempts += 1;
      if (shouldFail) {
        throw new Error('TRANSIENT_FONT_ERROR');
      }
      await new Promise<void>((resolve) => {
        resolveLoad = resolve;
      });
    });

    const unsub = subscribeKatexFontsLoaded(() => {
      notifications += 1;
    });

    try {
      assert.equal(getKatexFontsLoaded(), false);

      // First attempt fails transiently; must return false and allow subsequent retry.
      const firstResult = await ensureKatexFontsLoaded();
      assert.equal(firstResult, false);
      assert.equal(attempts, 1);
      assert.equal(getKatexFontsLoaded(), false);
      assert.equal(notifications, 0);

      // Retry with two concurrent callers: must share one in-flight load.
      shouldFail = false;
      const p1 = ensureKatexFontsLoaded();
      const p2 = ensureKatexFontsLoaded();
      assert.equal(p1, p2);
      await Promise.resolve();
      assert.equal(attempts, 2);

      const finish = resolveLoad as (() => void) | null;
      assert.ok(finish);
      finish();

      const [r1, r2] = await Promise.all([p1, p2]);
      assert.equal(r1, true);
      assert.equal(r2, true);
      assert.equal(getKatexFontsLoaded(), true);
      assert.equal(notifications, 1);

      // Subsequent calls are instant no-ops without invoking the loader again.
      const r3 = await ensureKatexFontsLoaded();
      assert.equal(r3, true);
      assert.equal(attempts, 2);
      assert.equal(notifications, 1);
    } finally {
      unsub();
    }
  });
});
