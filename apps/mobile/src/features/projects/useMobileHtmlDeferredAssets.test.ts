import assert from 'node:assert/strict';
import test from 'node:test';
import type { DeferredHtmlAssetDescriptor } from '@tidehand/remote-protocol';
import { buildSandboxedArtifactHtml } from '../attention/attentionStore';
import {
  buildDeferredHydrationChunkScripts,
  hydrateDeferredAssetsPool,
  type MobileHtmlHydrationProgress,
} from './mobileHtmlDeferredAssetsCore';

test('buildDeferredHydrationChunkScripts splits >512KiB payloads into ordered bridge scripts and rejects unsafe IDs', () => {
  assert.deepEqual(
    buildDeferredHydrationChunkScripts({
      id: '../bad',
      base64: 'AAAA',
      mimeType: 'image/png',
      kind: 'image',
    }),
    [],
  );

  const payload = 'A'.repeat(12_000);
  const scripts = buildDeferredHydrationChunkScripts({
    id: 'a0',
    base64: payload,
    mimeType: 'image/png',
    kind: 'image',
    chunkSize: 5000,
  });
  assert.equal(scripts.length, 3);
  assert.ok(scripts[0]!.includes('window.__thHydrateChunk("a0",0,3,'));
  assert.ok(scripts[1]!.includes('window.__thHydrateChunk("a0",1,3,'));
  assert.ok(scripts[2]!.includes('window.__thHydrateChunk("a0",2,3,'));
  assert.ok(scripts[2]!.endsWith(';true;'));
});

test('hydrateDeferredAssetsPool hydrates assets with caching, budget enforcement, partial failures, and AbortSignal', async () => {
  const assets: DeferredHtmlAssetDescriptor[] = [
    { id: 'a0', relPath: 'img/a.png', kind: 'image', mimeType: 'image/png', bytes: 1024, sha256: 'sha-a' },
    { id: 'a1', relPath: 'img/b.png', kind: 'image', mimeType: 'image/png', bytes: 2048, sha256: 'sha-b' },
    {
      id: 'a2',
      relPath: 'img/huge.png',
      kind: 'image',
      mimeType: 'image/png',
      bytes: 20 * 1024 * 1024,
      sha256: 'sha-c',
    },
  ];
  const injected: string[] = [];
  const progressEvents: MobileHtmlHydrationProgress[] = [];
  let fetchCount = 0;
  const cache = new Map<string, string>();
  const controller = new AbortController();

  const res = await hydrateDeferredAssetsPool({
    assets,
    signal: controller.signal,
    cache,
    maxTotalBytes: 1024 * 1024,
    fetchBase64: async (asset) => {
      fetchCount += 1;
      if (asset.id === 'a1') throw new Error('NETWORK_DROP');
      return Buffer.from('PNGDATA').toString('base64');
    },
    injectScript: (s) => injected.push(s),
    onProgress: (p) => progressEvents.push(p),
  });

  // a2 exceeded 1 MiB budget and was excluded; a0 succeeded; a1 failed cleanly.
  assert.equal(res.totalCount, 2);
  assert.equal(res.loadedCount, 1);
  assert.equal(res.failedCount, 1);
  assert.equal(res.hydrating, false);
  assert.equal(injected.length, 1);
  assert.ok(progressEvents.length >= 2);

  // Repeat hydration hits cache for a0 without re-fetching.
  const prevFetches = fetchCount;
  const retryRes = await hydrateDeferredAssetsPool({
    assets: [assets[0]!],
    signal: controller.signal,
    cache,
    fetchBase64: async () => {
      fetchCount += 1;
      return 'SHOULD_NOT_BE_CALLED';
    },
    injectScript: (s) => injected.push(s),
  });
  assert.equal(retryRes.loadedCount, 1);
  assert.equal(fetchCount, prevFetches);

  // Aborted controller stops immediately before injecting.
  const aborted = new AbortController();
  aborted.abort();
  const countBeforeAbort = injected.length;
  await hydrateDeferredAssetsPool({
    assets: [assets[0]!],
    signal: aborted.signal,
    cache,
    fetchBase64: async () => 'AAAA',
    injectScript: (s) => injected.push(s),
  });
  assert.equal(injected.length, countBeforeAbort);
});

test('buildSandboxedArtifactHtml enables blob: and hydration bridge only when requested while keeping connect-src none', () => {
  const plain = buildSandboxedArtifactHtml('<p>plain</p>');
  assert.ok(!plain.includes('__thHydrateChunk'));
  assert.ok(!plain.includes('blob:'));

  const hydrated = buildSandboxedArtifactHtml('<img data-th-deferred="a0">', {
    allowBlobAssets: true,
    includeDeferredHydrationBridge: true,
  });
  assert.ok(hydrated.includes('__thHydrateChunk'));
  assert.ok(hydrated.includes('data-th-deferred-poster'));
  assert.ok(hydrated.includes('parentElement.load'));
  assert.ok(hydrated.includes('img-src data: blob:'));
  assert.ok(hydrated.includes("connect-src 'none'"));
  assert.ok(hydrated.includes("webrtc 'block'"));
});
