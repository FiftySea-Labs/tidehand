import { deepEqual, equal } from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { registerBrowserServiceWorkerPreload, resolveBrowserServiceWorkerPreloadPath } from './tab-guards';

test('registerBrowserServiceWorkerPreload registers once and deduplicates via getPreloadScripts()', () => {
  const registered: Array<{ type: string; filePath: string }> = [];
  const fakeSession = {
    getPreloadScripts: () => registered,
    registerPreloadScript: (script: { type: 'service-worker'; filePath: string }) => {
      registered.push(script);
    },
  };

  equal(registerBrowserServiceWorkerPreload(fakeSession, '/app/out/main/browser-sw-preload.cjs'), true);
  equal(registerBrowserServiceWorkerPreload(fakeSession, '/app/out/main/browser-sw-preload.cjs'), false);
  deepEqual(registered, [{ type: 'service-worker', filePath: '/app/out/main/browser-sw-preload.cjs' }]);
});

test('resolveBrowserServiceWorkerPreloadPath resolves co-located browser-sw-preload.cjs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-sw-preload-'));
  try {
    const expected = join(dir, 'browser-sw-preload.cjs');
    writeFileSync(expected, '// stub', 'utf8');
    equal(resolveBrowserServiceWorkerPreloadPath(dir), expected);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
