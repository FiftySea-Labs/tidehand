import { equal, ok } from 'node:assert/strict';
import { test } from 'node:test';
import { matchesIfRange, parseSingleByteRange, resolveBinaryArtifactKey } from './binary-mirror';
import { routeRequest, type UpdateBucket, type UpdateObject, type UpdateObjectHead, type UpdateRange } from './index';

function createMemoryBucket(
  entries: Record<string, { body: Uint8Array; contentType?: string; etag?: string }>,
): UpdateBucket {
  const map = new Map(Object.entries(entries));
  return {
    async head(key: string): Promise<UpdateObjectHead | null> {
      const hit = map.get(key);
      if (!hit) return null;
      return {
        size: hit.body.byteLength,
        httpEtag: hit.etag ?? `"etag-${key}"`,
        ...(hit.contentType ? { httpMetadata: { contentType: hit.contentType } } : {}),
      };
    },
    async get(key: string, options?: { range?: UpdateRange }): Promise<UpdateObject | null> {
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
        async text() {
          return new TextDecoder().decode(slice);
        },
      };
    },
  };
}

test('resolveBinaryArtifactKey enforces strict prefix isolation and desktop/android allowlists', () => {
  const manifest = resolveBinaryArtifactKey('/desktop/latest-mac.yml');
  ok(manifest);
  equal(manifest.key, 'desktop/latest-mac.yml');
  equal(manifest.immutable, false);
  equal(manifest.contentType, 'text/yaml; charset=utf-8');

  const notes = resolveBinaryArtifactKey('/desktop/releases-notes.json');
  ok(notes);
  equal(notes.key, 'desktop/releases-notes.json');
  equal(notes.immutable, false);

  const zip = resolveBinaryArtifactKey('/desktop/TideHand-0.1.39-mac-arm64.zip');
  ok(zip);
  equal(zip.key, 'desktop/TideHand-0.1.39-mac-arm64.zip');
  equal(zip.immutable, true);
  equal(zip.contentType, 'application/zip');

  const blockmap = resolveBinaryArtifactKey('/desktop/TideHand-0.1.39-mac-arm64.zip.blockmap');
  ok(blockmap);
  equal(blockmap.key, 'desktop/TideHand-0.1.39-mac-arm64.zip.blockmap');
  equal(blockmap.immutable, true);

  const linuxX86 = resolveBinaryArtifactKey('/desktop/TideHand-0.1.40-linux-x86_64.AppImage');
  ok(linuxX86);
  equal(linuxX86.key, 'desktop/TideHand-0.1.40-linux-x86_64.AppImage');
  equal(linuxX86.immutable, true);
  equal(linuxX86.contentType, 'application/octet-stream');

  const linuxArm = resolveBinaryArtifactKey('/desktop/TideHand-0.1.40-linux-arm64.AppImage');
  ok(linuxArm);
  equal(linuxArm.key, 'desktop/TideHand-0.1.40-linux-arm64.AppImage');
  equal(linuxArm.immutable, true);

  const apk = resolveBinaryArtifactKey('/android/tidehand-mobile-0.1.25-android-production-apk.apk');
  ok(apk);
  equal(apk.key, 'android/tidehand-mobile-0.1.25-android-production-apk.apk');
  equal(apk.immutable, true);
  equal(apk.contentType, 'application/vnd.android.package-archive');

  const apkSha = resolveBinaryArtifactKey('/android/tidehand-mobile-0.1.25-android-production-apk.apk.sha256');
  ok(apkSha);
  equal(apkSha.key, 'android/tidehand-mobile-0.1.25-android-production-apk.apk.sha256');
  equal(apkSha.immutable, true);
  equal(apkSha.contentType, 'text/plain; charset=utf-8');

  // Reject traversal, nested paths, debug/unsigned APKs, and desktop policy collisions.
  equal(resolveBinaryArtifactKey('/desktop/../policy.json'), null);
  equal(resolveBinaryArtifactKey('/desktop/policy.json'), null);
  equal(resolveBinaryArtifactKey('/desktop/sub/latest-mac.yml'), null);
  equal(resolveBinaryArtifactKey('/desktop/%2e%2e/latest-mac.yml'), null);
  equal(resolveBinaryArtifactKey('/desktop/arbitrary.exe'), null);
  equal(resolveBinaryArtifactKey('/android/tidehand-debug.apk'), null);
  equal(resolveBinaryArtifactKey('/android/tidehand-unsigned.apk'), null);
  equal(resolveBinaryArtifactKey('/android/../policy.json'), null);
  equal(resolveBinaryArtifactKey('/android/nested/app.apk'), null);
  equal(resolveBinaryArtifactKey('/secrets.env'), null);
});

test('parseSingleByteRange handles bounded, open, suffix, and invalid ranges strictly', () => {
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

test('routeRequest serves /desktop/*, /android/*, and /healthz with Range 206/416 and weak ETag 304', async () => {
  const zipPayload = new TextEncoder().encode('0123456789abcdefghijklmnopqrstuvwxyz');
  const apkPayload = new TextEncoder().encode('PK-MOCK-ANDROID-APK-PAYLOAD');
  const bucket = createMemoryBucket({
    'desktop/latest-mac.yml': { body: new TextEncoder().encode('version: 0.1.39\n') },
    'desktop/TideHand-0.1.39-mac-arm64.zip': { body: zipPayload },
    'desktop/releases-notes.json': { body: new TextEncoder().encode('{"schemaVersion":1,"releases":[]}') },
    'android/tidehand-mobile-0.1.25-android-production-apk.apk': { body: apkPayload },
  });
  const env = { UPDATES: bucket };

  const health = await routeRequest(new Request('https://ota.tidehand.app/healthz'), env);
  equal(health.status, 200);
  equal((await health.text()).trim(), 'ok');

  const post = await routeRequest(
    new Request('https://ota.tidehand.app/desktop/latest-mac.yml', { method: 'POST' }),
    env,
  );
  equal(post.status, 405);

  const manifest = await routeRequest(new Request('https://ota.tidehand.app/desktop/latest-mac.yml'), env);
  equal(manifest.status, 200);
  equal(manifest.headers.get('cache-control'), 'public, max-age=60, stale-while-revalidate=60');
  equal(await manifest.text(), 'version: 0.1.39\n');

  const head = await routeRequest(
    new Request('https://ota.tidehand.app/desktop/TideHand-0.1.39-mac-arm64.zip', { method: 'HEAD' }),
    env,
  );
  equal(head.status, 200);
  equal(head.headers.get('content-length'), String(zipPayload.byteLength));
  equal(head.headers.get('accept-ranges'), 'bytes');
  equal(head.headers.get('cache-control'), 'public, max-age=31536000, immutable');

  const weakNotModified = await routeRequest(
    new Request('https://ota.tidehand.app/desktop/latest-mac.yml', {
      headers: { 'if-none-match': 'W/"other", W/"etag-desktop/latest-mac.yml"' },
    }),
    env,
  );
  equal(weakNotModified.status, 304);

  const rangeRes = await routeRequest(
    new Request('https://ota.tidehand.app/desktop/TideHand-0.1.39-mac-arm64.zip', {
      headers: { range: 'bytes=10-15' },
    }),
    env,
  );
  equal(rangeRes.status, 206);
  equal(rangeRes.headers.get('content-range'), `bytes 10-15/${zipPayload.byteLength}`);
  equal(rangeRes.headers.get('content-length'), '6');
  equal(await rangeRes.text(), 'abcdef');

  const badRange = await routeRequest(
    new Request('https://ota.tidehand.app/desktop/TideHand-0.1.39-mac-arm64.zip', {
      headers: { range: 'bytes=999-1020' },
    }),
    env,
  );
  equal(badRange.status, 416);
  equal(badRange.headers.get('content-range'), `bytes */${zipPayload.byteLength}`);

  const apkRes = await routeRequest(
    new Request('https://ota.tidehand.app/android/tidehand-mobile-0.1.25-android-production-apk.apk', {
      headers: { range: 'bytes=0-6' },
    }),
    env,
  );
  equal(apkRes.status, 206);
  equal(apkRes.headers.get('content-type'), 'application/vnd.android.package-archive');
  equal(apkRes.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  equal(await apkRes.text(), 'PK-MOCK');

  const disallowed = await routeRequest(new Request('https://ota.tidehand.app/desktop/secrets.env'), env);
  equal(disallowed.status, 404);
});

test('routeRequest enforces RFC 9110 strong-ETag If-Range preconditions on Range requests', async () => {
  const apkPayload = new TextEncoder().encode('PK-RESUMABLE-ANDROID-APK-DATA-1234567890');
  const etag = '"strong-etag-v1"';
  const bucket = createMemoryBucket({
    'android/tidehand-mobile-0.1.35-android-production-apk.apk': { body: apkPayload, etag },
  });
  const env = { UPDATES: bucket };

  equal(matchesIfRange(null, etag), true);
  equal(matchesIfRange(etag, etag), true);
  equal(matchesIfRange('"different"', etag), false);
  equal(matchesIfRange(`W/${etag}`, etag), false);
  equal(matchesIfRange(etag, `W/${etag}`), false);

  // Matching strong ETag serves 206 Partial Content.
  const matched = await routeRequest(
    new Request('https://ota.tidehand.app/android/tidehand-mobile-0.1.35-android-production-apk.apk', {
      headers: { range: 'bytes=13-19', 'if-range': etag },
    }),
    env,
  );
  equal(matched.status, 206);
  equal(matched.headers.get('content-range'), `bytes 13-19/${apkPayload.byteLength}`);
  equal(await matched.text(), 'ANDROID');

  // Mismatched strong ETag ignores Range (even out-of-bounds) and returns full 200 OK.
  const mismatched = await routeRequest(
    new Request('https://ota.tidehand.app/android/tidehand-mobile-0.1.35-android-production-apk.apk', {
      headers: { range: 'bytes=9999-', 'if-range': '"stale-etag"' },
    }),
    env,
  );
  equal(mismatched.status, 200);
  equal(mismatched.headers.get('content-length'), String(apkPayload.byteLength));
  equal(mismatched.headers.get('etag'), etag);
  equal(await mismatched.text(), 'PK-RESUMABLE-ANDROID-APK-DATA-1234567890');

  // Weak ETag in If-Range never qualifies for strong comparison -> falls back to full 200 OK.
  const weakIfRange = await routeRequest(
    new Request('https://ota.tidehand.app/android/tidehand-mobile-0.1.35-android-production-apk.apk', {
      headers: { range: 'bytes=0-4', 'if-range': `W/${etag}` },
    }),
    env,
  );
  equal(weakIfRange.status, 200);
  equal(await weakIfRange.text(), 'PK-RESUMABLE-ANDROID-APK-DATA-1234567890');
});
