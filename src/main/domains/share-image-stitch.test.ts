import assert from 'node:assert/strict';
import test from 'node:test';
import { isLocalAlwaysHostAction } from '../../shared/local-host-actions';
import { createElectronOffscreenRenderer } from './html-offscreen-renderer';
import {
  hasVisibleBgraVariation,
  planShareCaptureTiles,
  SHARE_OFFLINE_CSP,
  stitchBgraTiles,
} from './share-image-stitch';

test('planShareCaptureTiles splits tall heights into contiguous non-overlapping bands', () => {
  assert.deepEqual(planShareCaptureTiles(800, 1200), [{ y: 0, height: 800 }]);
  assert.deepEqual(planShareCaptureTiles(2500, 1200), [
    { y: 0, height: 1200 },
    { y: 1200, height: 1200 },
    { y: 2400, height: 100 },
  ]);
});

test('stitchBgraTiles vertically composes BGRA slices in exact row order', () => {
  const top = Buffer.from([
    // row 0 (2px)
    10, 20, 30, 255, 40, 50, 60, 255,
    // row 1 (2px)
    70, 80, 90, 255, 100, 110, 120, 255,
  ]);
  const bottom = Buffer.from([
    // row 2 (2px)
    130, 140, 150, 255, 160, 170, 180, 255,
  ]);
  const stitched = stitchBgraTiles([
    { bitmap: top, width: 2, height: 2 },
    { bitmap: bottom, width: 2, height: 1 },
  ]);
  assert.equal(stitched.width, 2);
  assert.equal(stitched.height, 3);
  assert.deepEqual(stitched.bitmap, Buffer.concat([top, bottom]));
});

test('hasVisibleBgraVariation detects blank solid buffers and passes rendered content', () => {
  const solid = Buffer.alloc(40 * 40 * 4);
  for (let i = 0; i < solid.length; i += 4) {
    solid[i] = 255;
    solid[i + 1] = 255;
    solid[i + 2] = 255;
    solid[i + 3] = 255;
  }
  assert.equal(hasVisibleBgraVariation(solid, 40, 40), false);

  // Paint a dark stripe across the middle
  for (let x = 0; x < 40; x += 1) {
    const idx = (20 * 40 + x) * 4;
    solid[idx] = 20;
    solid[idx + 1] = 20;
    solid[idx + 2] = 20;
  }
  assert.equal(hasVisibleBgraVariation(solid, 40, 40), true);
});

test('SHARE_OFFLINE_CSP forbids scripts and external network egress, and shareImage.renderPng routes locally', () => {
  assert.equal(SHARE_OFFLINE_CSP.includes("default-src 'none'"), true);
  assert.equal(SHARE_OFFLINE_CSP.includes('script-src'), false);
  assert.equal(isLocalAlwaysHostAction('shareImage.renderPng'), true);
  assert.equal(isLocalAlwaysHostAction('shareImage.cancel'), true);
});

test('stitchBgraTiles rejects wide tile mismatches and edge-fills 1px rounding deltas without transparent black bars', () => {
  const rowW4 = Buffer.from([10, 20, 30, 255, 11, 21, 31, 255, 12, 22, 32, 255, 13, 23, 33, 255]);
  const rowW3 = Buffer.from([50, 60, 70, 255, 51, 61, 71, 255, 52, 62, 72, 255]);
  const stitched = stitchBgraTiles([
    { bitmap: rowW4, width: 4, height: 1 },
    { bitmap: rowW3, width: 3, height: 1 },
  ]);
  assert.equal(stitched.width, 4);
  assert.equal(stitched.height, 2);
  // Last pixel of row 1 must edge-repeat pixel (52,62,72,255), never alpha=0
  assert.deepEqual([...stitched.bitmap.subarray(28, 32)], [52, 62, 72, 255]);

  const rowW1 = Buffer.from([1, 2, 3, 255]);
  assert.throws(
    () =>
      stitchBgraTiles([
        { bitmap: rowW4, width: 4, height: 1 },
        { bitmap: rowW1, width: 1, height: 1 },
      ]),
    /SHARE_TILE_WIDTH_MISMATCH/,
  );
});

test('hasVisibleBgraVariation detects footer band content on sparse tall cards', () => {
  const width = 400;
  const height = 1000;
  const buf = Buffer.alloc(width * height * 4);
  for (let i = 0; i < buf.length; i += 4) {
    buf[i] = 255;
    buf[i + 1] = 255;
    buf[i + 2] = 255;
    buf[i + 3] = 255;
  }
  assert.equal(hasVisibleBgraVariation(buf, width, height), false);
  // Paint a small brand mark strictly in the bottom 4% footer band
  for (let y = 965; y < 985; y += 1) {
    for (let x = 20; x < 60; x += 1) {
      const idx = (y * width + x) * 4;
      buf[idx] = 66;
      buf[idx + 1] = 90;
      buf[idx + 2] = 227;
      buf[idx + 3] = 255;
    }
  }
  assert.equal(hasVisibleBgraVariation(buf, width, height), true);
});

function createMockElectronForShare(options: {
  measuredWidth: number;
  measuredHeight: number;
  cdpAvailable: boolean;
  captureDpr?: number;
  onTileCapture?: (index: number) => void;
}) {
  const cdpCommands: Array<{ method: string; params: Record<string, unknown> }> = [];
  const capturePageCalls: Array<{ x: number; y: number; width: number; height: number }> = [];
  const resizeCalls: Array<{ width: number; height: number }> = [];
  const setContentSizeCalls: Array<[number, number]> = [];
  let tileIdx = 0;

  const makeNonBlankBitmap = (w: number, h: number) => {
    const bmp = Buffer.alloc(w * h * 4, 255);
    // Paint the lower half of each tile with dark content so the stitched frame has realistic contrast
    const halfOffset = Math.floor(h / 2) * w * 4;
    for (let i = halfOffset; i < bmp.length; i += 4) {
      bmp[i] = 40;
      bmp[i + 1] = 40;
      bmp[i + 2] = 40;
      bmp[i + 3] = 255;
    }
    return bmp;
  };

  const makeMockImage = (w: number, h: number) => {
    const pngTag = Buffer.from(JSON.stringify({ w, h }));
    return {
      getSize: () => ({ width: w, height: h }),
      toBitmap: () => makeNonBlankBitmap(w, h),
      toPNG: () => pngTag,
      resize: (opts: { width: number; height: number }) => {
        resizeCalls.push({ width: opts.width, height: opts.height });
        return makeMockImage(opts.width, opts.height);
      },
    };
  };

  const mockElectron = {
    session: {
      fromPartition: () => ({
        setPermissionRequestHandler: () => {},
        setPermissionCheckHandler: () => {},
        on: () => {},
        removeListener: () => {},
        webRequest: {
          onBeforeRequest: () => {},
          onHeadersReceived: () => {},
        },
      }),
    },
    nativeImage: {
      createFromBuffer: (buf: Buffer) => {
        const parsed = JSON.parse(buf.toString('utf8')) as { w: number; h: number };
        return makeMockImage(parsed.w, parsed.h);
      },
      createFromBitmap: (_bmp: Buffer, opts: { width: number; height: number }) =>
        makeMockImage(opts.width, opts.height),
    },
    BrowserWindow: class MockBrowserWindow {
      destroyed = false;
      webContents = {
        setWebRTCIPHandlingPolicy: () => {},
        setWindowOpenHandler: () => {},
        on: () => {},
        removeListener: () => {},
        debugger: {
          attached: false,
          attach: () => {
            if (!options.cdpAvailable) throw new Error('cdp-unavailable');
            this.webContents.debugger.attached = true;
          },
          isAttached: () => this.webContents.debugger.attached,
          detach: () => {
            this.webContents.debugger.attached = false;
          },
          sendCommand: async (method: string, params: Record<string, unknown>) => {
            cdpCommands.push({ method, params });
            if (method === 'Page.captureScreenshot') {
              options.onTileCapture?.(tileIdx);
              tileIdx += 1;
              const clip = params.clip as { width: number; height: number };
              const dpr = (cdpCommands.find((c) => c.method === 'Emulation.setDeviceMetricsOverride')?.params
                .deviceScaleFactor ?? 2) as number;
              const w = Math.ceil(clip.width * dpr);
              const h = Math.ceil(clip.height * dpr);
              return { data: Buffer.from(JSON.stringify({ w, h })).toString('base64') };
            }
            return {};
          },
        },
        executeJavaScriptInIsolatedWorld: async (_worldId: number, scripts: Array<{ code: string }>) => {
          const code = scripts[0]?.code ?? '';
          if (code.includes('th-share-stage')) {
            return {
              width: options.measuredWidth,
              height: options.measuredHeight,
              background: '#ffffff',
            };
          }
          return true;
        },
        capturePage: async (rect: { x: number; y: number; width: number; height: number }) => {
          options.onTileCapture?.(tileIdx);
          tileIdx += 1;
          capturePageCalls.push(rect);
          const dpr = options.captureDpr ?? 2;
          return makeMockImage(Math.ceil(rect.width * dpr), Math.ceil(rect.height * dpr));
        },
      };
      loadURL = async () => {};
      setContentSize = (w: number, h: number) => {
        setContentSizeCalls.push([w, h]);
      };
      isDestroyed = () => this.destroyed;
      destroy = () => {
        this.destroyed = true;
      };
    },
  };

  return { mockElectron, cdpCommands, capturePageCalls, resizeCalls, setContentSizeCalls };
}

test('renderShareHtmlToPng uses CDP scrollbar hiding and tiled capture, and rejects oversized stages', async () => {
  const { mockElectron, cdpCommands } = createMockElectronForShare({
    measuredWidth: 560,
    measuredHeight: 2500,
    cdpAvailable: true,
  });
  const renderer = createElectronOffscreenRenderer(() => mockElectron as unknown as typeof import('electron'));
  const res = await renderer.renderShareHtmlToPng({ html: '<main id="th-share-stage"></main>', width: 560, scale: 2 });

  assert.equal(res.width, 1120);
  assert.equal(res.height, 5000);
  assert.ok(cdpCommands.some((c) => c.method === 'Emulation.setScrollbarsHidden'));
  const shots = cdpCommands.filter((c) => c.method === 'Page.captureScreenshot');
  assert.equal(shots.length, 3);

  // Oversized source (> 12M pixels) must fail fast with SHARE_CONTENT_TOO_LARGE
  const huge = createMockElectronForShare({
    measuredWidth: 560,
    measuredHeight: 25_000,
    cdpAvailable: true,
  });
  const hugeRenderer = createElectronOffscreenRenderer(() => huge.mockElectron as unknown as typeof import('electron'));
  await assert.rejects(
    () => hugeRenderer.renderShareHtmlToPng({ html: '<main id="th-share-stage"></main>', width: 560, scale: 2 }),
    /SHARE_CONTENT_TOO_LARGE/,
  );
});

test('renderShareHtmlToPng capturePage fallback keeps fixed viewport, crops short tail tile, clamps Retina scale, and honors abort', async () => {
  // 560 * 12000 = 6.72M source -> effectiveScale ~= 1.336 (< 2x Retina DPR)
  const { mockElectron, capturePageCalls, resizeCalls, setContentSizeCalls } = createMockElectronForShare({
    measuredWidth: 560,
    measuredHeight: 2500,
    cdpAvailable: false,
    captureDpr: 2,
  });
  const renderer = createElectronOffscreenRenderer(() => mockElectron as unknown as typeof import('electron'));
  const res = await renderer.renderShareHtmlToPng({
    html: '<main id="th-share-stage"></main>',
    width: 560,
    scale: 1.5,
  });

  // Fixed 1200px viewport set once (never shrunk to 100px tail)
  assert.deepEqual(setContentSizeCalls, [[560, 1200]]);
  assert.equal(capturePageCalls.length, 3);
  // Last 100px tile is cropped from y=1100 inside the 1200px viewport
  assert.deepEqual(capturePageCalls[2], { x: 0, y: 1100, width: 560, height: 100 });
  // 2x Retina tiles were clamped down to requested 1.5x scale (840px wide)
  assert.equal(resizeCalls.length, 3);
  assert.equal(res.width, 840);
  assert.equal(res.height, 3750);

  // Mid-tiling abort exits early with EXECUTION_CANCELLED
  const ac = new AbortController();
  const abortMock = createMockElectronForShare({
    measuredWidth: 560,
    measuredHeight: 2500,
    cdpAvailable: true,
    onTileCapture: (idx) => {
      if (idx === 0) ac.abort();
    },
  });
  const abortRenderer = createElectronOffscreenRenderer(
    () => abortMock.mockElectron as unknown as typeof import('electron'),
  );
  await assert.rejects(
    () =>
      abortRenderer.renderShareHtmlToPng({
        html: '<main id="th-share-stage"></main>',
        width: 560,
        scale: 2,
        signal: ac.signal,
      }),
    /EXECUTION_CANCELLED/,
  );
});
