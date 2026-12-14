import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeSvgMountedDimensions,
  exportConversationSharePngWithFallback,
  normalizeShareExportErrorCode,
} from './nativeShareSnapshot';

test('exportConversationSharePngWithFallback uses native engine when available and succeeds', async () => {
  let svgCalled = false;
  const out = await exportConversationSharePngWithFallback({
    html: '<html></html>',
    width: 390,
    scale: 2,
    nativeRenderer: async () => ({ base64: 'QUFBQQ==', width: 780, height: 1200 }),
    svgFallback: async () => {
      svgCalled = true;
      return { base64: 'QkJCQg==', width: 780, height: 1200 };
    },
  });

  assert.equal(out.engine, 'native');
  assert.equal(out.result.base64, 'QUFBQQ==');
  assert.equal(svgCalled, false);
});

test('exportConversationSharePngWithFallback falls back to SVG when native module is absent (OTA on older binaries)', async () => {
  const out = await exportConversationSharePngWithFallback({
    html: '<html></html>',
    width: 390,
    scale: 2,
    nativeRenderer: null,
    svgFallback: async () => ({ base64: 'U1ZH', width: 780, height: 960 }),
  });

  assert.equal(out.engine, 'svg');
  assert.equal(out.result.base64, 'U1ZH');
  assert.equal(out.result.height, 960);
});

test('exportConversationSharePngWithFallback falls back to SVG when native capture fails transiently', async () => {
  const fallbackReasons: string[] = [];
  const out = await exportConversationSharePngWithFallback({
    html: '<html></html>',
    width: 390,
    scale: 2,
    nativeRenderer: async () => {
      const err = new Error('Snapshot appeared blank.') as Error & { code?: string };
      err.code = 'ERR_SHARE_BLANK_CAPTURE';
      throw err;
    },
    svgFallback: async () => ({ base64: 'RkFMTEJBQ0s=', width: 780, height: 800 }),
    onFallback: (reason) => fallbackReasons.push(reason),
  });

  assert.equal(out.engine, 'svg');
  assert.equal(out.result.base64, 'RkFMTEJBQ0s=');
  assert.deepEqual(fallbackReasons, ['ERR_SHARE_BLANK_CAPTURE']);
});

test('exportConversationSharePngWithFallback does NOT fall back on SHARE_CONTENT_TOO_LARGE or cancellation', async () => {
  let svgCalled = false;
  await assert.rejects(
    () =>
      exportConversationSharePngWithFallback({
        html: '<html></html>',
        width: 390,
        nativeRenderer: async () => {
          const err = new Error('Too big') as Error & { code?: string };
          err.code = 'SHARE_CONTENT_TOO_LARGE';
          throw err;
        },
        svgFallback: async () => {
          svgCalled = true;
          return { base64: 'X', width: 1, height: 1 };
        },
      }),
    /SHARE_CONTENT_TOO_LARGE/,
  );
  assert.equal(svgCalled, false);
});

test('normalizeShareExportErrorCode extracts semantic codes from native errors', () => {
  assert.equal(
    normalizeShareExportErrorCode({ code: 'SHARE_CONTENT_TOO_LARGE', message: 'too big' }),
    'SHARE_CONTENT_TOO_LARGE',
  );
  assert.equal(normalizeShareExportErrorCode(new Error('Wrapped: SHARE_EXPORT_TIMEOUT')), 'SHARE_EXPORT_TIMEOUT');
  assert.equal(normalizeShareExportErrorCode({ code: 'ERR_SHARE_BLANK_CAPTURE' }), 'ERR_SHARE_BLANK_CAPTURE');
});

test('computeSvgMountedDimensions converts physical pixels to logical pt/dp across 1x/2x/3x DPR without OOM overshoot', () => {
  // Target 780x8256 physical pixels (6.44M px) on 3x iPhone Pro -> 260x2752 pt
  // so UIGraphicsImageRenderer / Android SvgView at 3x produces exact 780x8256 px (never 2340x24768!)
  const dpr3 = computeSvgMountedDimensions(780, 8256, 3);
  assert.deepEqual(dpr3, { width: 260, height: 2752 });
  assert.equal(dpr3.width * 3, 780);
  assert.equal(dpr3.height * 3, 8256);

  const dpr2 = computeSvgMountedDimensions(780, 1600, 2);
  assert.deepEqual(dpr2, { width: 390, height: 800 });

  const dpr1 = computeSvgMountedDimensions(780, 1600, 1);
  assert.deepEqual(dpr1, { width: 780, height: 1600 });
});
