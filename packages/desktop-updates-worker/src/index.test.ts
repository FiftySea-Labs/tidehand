import { equal, ok } from 'node:assert/strict';
import { test } from 'node:test';
import {
  type DesktopUpdateBucket,
  type DesktopUpdateObject,
  type DesktopUpdateObjectHead,
  type DesktopUpdateRange,
  handleDesktopUpdatesRequest,
  parseSingleByteRange,
  resolveDesktopArtifactKey,
} from './index';

function createMemoryBucket(
  entries: Record<string, { body: Uint8Array; contentType?: string; etag?: string }>,
): DesktopUpdateBucket {
  const map = new Map(Object.entries(entries));
  return {
    async head(key: string): Promise<DesktopUpdateObjectHead | null> {
      const hit = map.get(key);
      if (!hit) return null;
      return {
        size: hit.body.byteLength,
        httpEtag: hit.etag ?? `"etag-${key}"`,
        ...(hit.contentType ? { httpMetadata: { contentType: hit.contentType } } : {}),
      };
    },
    async get(key: string, options?: { range?: DesktopUpdateRange }): Promise<DesktopUpdateObject | null> {
      const hit = map.get(key);
      if (!hit) return null;
      const offset = options?.range?.offset ?? 0;
      const length = options?.range?.length ?? hit.body.byteLength - offset;
      const slice = hit.body.subarray(offset, offset + length);
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(slice);
          controller.close();
        },
      });
      return {
        body,
        size: hit.body.byteLength,
        httpEtag: hit.etag ?? `"etag-${key}"`,
        ...(hit.contentType ? { httpMetadata: { contentType: hit.contentType } } : {}),
        range: { offset, length: slice.byteLength },
      };
    },
  };
}

test('resolveDesktopArtifactKey enforces strict flat allowlist and classifies mutability', () => {
  const manifest = resolveDesktopArtifactKey('/latest-mac.yml');
  ok(manifest);
  equal(manifest.immutable, false);
  equal(manifest.contentType, 'text/yaml; charset=utf-8');

  const notes = resolveDesktopArtifactKey('/releases-notes.json');
  ok(notes);
  equal(notes.immutable, false);
  equal(notes.contentType, 'application/json; charset=utf-8');

  const zip = resolveDesktopArtifactKey('/TideHand-0.1.39-mac-arm64.zip');
  ok(zip);
  equal(zip.immutable, true);
  equal(zip.contentType, 'application/zip');

  const blockmap = resolveDesktopArtifactKey('/TideHand-0.1.39-mac-arm64.zip.blockmap');
  ok(blockmap);
  equal(blockmap.immutable, true);

  const betaWin = resolveDesktopArtifactKey('/TideHand-0.2.0-beta.1-win-x64.exe.blockmap');
  ok(betaWin);
  equal(betaWin.immutable, true);

  // Reject path traversal, nested paths, and arbitrary files.
  equal(resolveDesktopArtifactKey('/../secret.txt'), null);
  equal(resolveDesktopArtifactKey('/sub/latest-mac.yml'), null);
  equal(resolveDesktopArtifactKey('/%2e%2e/latest-mac.yml'), null);
  equal(resolveDesktopArtifactKey('/arbitrary.exe'), null);
  equal(resolveDesktopArtifactKey('/'), null);
});

test('parseSingleByteRange handles open, bounded, suffix, and invalid ranges', () => {
  const bounded = parseSingleByteRange('bytes=0-9', 100);
  ok(bounded && bounded !== 'unsatisfiable');
  equal(bounded.start, 0);
  equal(bounded.end, 9);

  const open = parseSingleByteRange('bytes=90-', 100);
  ok(open && open !== 'unsatisfiable');
  equal(open.start, 90);
  equal(open.end, 99);

  const suffix = parseSingleByteRange('bytes=-10', 100);
  ok(suffix && suffix !== 'unsatisfiable');
  equal(suffix.start, 90);
  equal(suffix.end, 99);

  equal(parseSingleByteRange('bytes=100-120', 100), 'unsatisfiable');
  equal(parseSingleByteRange('bytes=50-10', 100), 'unsatisfiable');
  equal(parseSingleByteRange('bytes=0-1, 4-5', 100), null);
  equal(parseSingleByteRange('bytes=0abc-9xyz', 100), null);
  equal(parseSingleByteRange('bytes=-10foo', 100), null);
});

test('handleDesktopUpdatesRequest serves healthz, manifests, HEAD, ETag 304, and Range 206/416', async () => {
  const payload = new TextEncoder().encode('0123456789abcdefghijklmnopqrstuvwxyz');
  const bucket = createMemoryBucket({
    'latest-mac.yml': { body: new TextEncoder().encode('version: 0.1.39\n') },
    'TideHand-0.1.39-mac-arm64.zip': { body: payload },
    'releases-notes.json': { body: new TextEncoder().encode('{"schemaVersion":1,"releases":[]}') },
  });
  const env = { DESKTOP_UPDATES: bucket };

  const health = await handleDesktopUpdatesRequest(new Request('https://updates.tidehand.app/healthz'), env);
  equal(health.status, 200);
  equal((await health.text()).trim(), 'ok');

  const post = await handleDesktopUpdatesRequest(
    new Request('https://updates.tidehand.app/latest-mac.yml', { method: 'POST' }),
    env,
  );
  equal(post.status, 405);

  const manifest = await handleDesktopUpdatesRequest(new Request('https://updates.tidehand.app/latest-mac.yml'), env);
  equal(manifest.status, 200);
  equal(manifest.headers.get('cache-control'), 'public, max-age=60, stale-while-revalidate=60');
  equal(await manifest.text(), 'version: 0.1.39\n');

  const head = await handleDesktopUpdatesRequest(
    new Request('https://updates.tidehand.app/TideHand-0.1.39-mac-arm64.zip', { method: 'HEAD' }),
    env,
  );
  equal(head.status, 200);
  equal(head.headers.get('content-length'), String(payload.byteLength));
  equal(head.headers.get('accept-ranges'), 'bytes');
  equal(head.headers.get('cache-control'), 'public, max-age=31536000, immutable');

  const notModified = await handleDesktopUpdatesRequest(
    new Request('https://updates.tidehand.app/latest-mac.yml', {
      headers: { 'if-none-match': '"etag-latest-mac.yml"' },
    }),
    env,
  );
  equal(notModified.status, 304);

  const weakNotModified = await handleDesktopUpdatesRequest(
    new Request('https://updates.tidehand.app/latest-mac.yml', {
      headers: { 'if-none-match': 'W/"other", W/"etag-latest-mac.yml"' },
    }),
    env,
  );
  equal(weakNotModified.status, 304);

  const rangeRes = await handleDesktopUpdatesRequest(
    new Request('https://updates.tidehand.app/TideHand-0.1.39-mac-arm64.zip', {
      headers: { range: 'bytes=10-15' },
    }),
    env,
  );
  equal(rangeRes.status, 206);
  equal(rangeRes.headers.get('content-range'), `bytes 10-15/${payload.byteLength}`);
  equal(rangeRes.headers.get('content-length'), '6');
  equal(await rangeRes.text(), 'abcdef');

  const badRange = await handleDesktopUpdatesRequest(
    new Request('https://updates.tidehand.app/TideHand-0.1.39-mac-arm64.zip', {
      headers: { range: 'bytes=999-1020' },
    }),
    env,
  );
  equal(badRange.status, 416);
  equal(badRange.headers.get('content-range'), `bytes */${payload.byteLength}`);

  const disallowed = await handleDesktopUpdatesRequest(new Request('https://updates.tidehand.app/secrets.env'), env);
  equal(disallowed.status, 404);
});
