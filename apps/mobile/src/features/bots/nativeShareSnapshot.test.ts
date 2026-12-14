import assert from 'node:assert/strict';
import test from 'node:test';
import { exportConversationSharePngWithFallback, normalizeShareExportErrorCode } from './nativeShareSnapshot';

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
