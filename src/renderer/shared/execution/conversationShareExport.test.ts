import assert from 'node:assert/strict';
import test from 'node:test';
import {
  renderShareHtmlToPngBlob,
  resolveDesktopShareThemeColors,
  toggleDesktopShareId,
  toggleDesktopShareSelectAll,
} from './conversationShareExport';

test('desktop share selection helpers toggle single ids and select-all / clear', () => {
  assert.deepEqual(toggleDesktopShareId(['m1'], 'm2'), ['m1', 'm2']);
  assert.deepEqual(toggleDesktopShareId(['m1', 'm2'], 'm1'), ['m2']);

  const all = ['m1', 'm2', 'm3'];
  assert.deepEqual(toggleDesktopShareSelectAll(['m1'], all), ['m1', 'm2', 'm3']);
  assert.deepEqual(toggleDesktopShareSelectAll(['m1', 'm2', 'm3'], all), []);
  assert.deepEqual(toggleDesktopShareSelectAll([], all), ['m1', 'm2', 'm3']);
});

test('resolveDesktopShareThemeColors derives distinct light and dark token palettes', () => {
  const light = resolveDesktopShareThemeColors('light');
  const dark = resolveDesktopShareThemeColors('dark');

  assert.equal(light.isDark, false);
  assert.equal(dark.isDark, true);
  assert.ok(light.background.length > 0);
  assert.ok(dark.background.length > 0);
  assert.notEqual(light.background, dark.background);
  assert.notEqual(light.text, dark.text);
  assert.ok(light.surfaceL2.length > 0);
  assert.ok(dark.codeBg.length > 0);
});

test('renderShareHtmlToPngBlob invokes local shareImage.renderPng IPC and decodes PNG Blob cleanly', async () => {
  const prevWindow = (globalThis as { window?: unknown }).window;
  const calls: Array<{ action: string; input: unknown }> = [];
  const samplePngBase64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

  (globalThis as { window?: unknown }).window = {
    tidehand: {
      invoke: async (action: string, input?: unknown) => {
        calls.push({ action, input });
        return {
          ok: true,
          value: { base64: samplePngBase64, width: 1120, height: 2400 },
        };
      },
      subscribe: () => () => {},
    },
  };

  try {
    const res = await renderShareHtmlToPngBlob('<html></html>', 560, 2, undefined, 'dark');
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.action, 'shareImage.renderPng');
    assert.deepEqual(calls[0]?.input, {
      html: '<html></html>',
      width: 560,
      scale: 2,
      appearance: 'dark',
    });
    assert.equal(res.width, 1120);
    assert.equal(res.height, 2400);
    assert.equal(res.blob.type, 'image/png');
    assert.ok(res.blob.size > 0);
    assert.equal(res.dataUrl, `data:image/png;base64,${samplePngBase64}`);
  } finally {
    if (prevWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  }
});

test('renderShareHtmlToPngBlob propagates SHARE_CONTENT_TOO_LARGE and honors AbortSignal', async () => {
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(() => renderShareHtmlToPngBlob('<html></html>', 560, 2, ac.signal), /SHARE_EXPORT_ABORTED/);

  const prevWindow = (globalThis as { window?: unknown }).window;
  const actions: string[] = [];
  (globalThis as { window?: unknown }).window = {
    tidehand: {
      invoke: async (action: string) => {
        actions.push(action);
        if (action === 'shareImage.cancel') return { ok: true, value: { cancelled: true } };
        return { ok: false, error: { code: 'SHARE_CONTENT_TOO_LARGE' } };
      },
      subscribe: () => () => {},
    },
  };
  try {
    await assert.rejects(() => renderShareHtmlToPngBlob('<html></html>', 560, 2), /SHARE_CONTENT_TOO_LARGE/);

    // Aborting an in-flight render propagates shareImage.cancel to main process
    const inFlightAbort = new AbortController();
    (globalThis as { window?: unknown }).window = {
      tidehand: {
        invoke: (action: string) => {
          actions.push(action);
          if (action === 'shareImage.cancel') return Promise.resolve({ ok: true, value: { cancelled: true } });
          return new Promise(() => {});
        },
        subscribe: () => () => {},
      },
    };
    const p = renderShareHtmlToPngBlob('<html></html>', 560, 2, inFlightAbort.signal);
    inFlightAbort.abort();
    await assert.rejects(() => p, /SHARE_EXPORT_ABORTED/);
    assert.ok(actions.includes('shareImage.cancel'));
  } finally {
    if (prevWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  }
});
