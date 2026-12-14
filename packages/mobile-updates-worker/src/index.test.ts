import { deepEqual, equal, ok, rejects, throws } from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  buildR2SigV4Headers,
  createR2OtaStore,
  generateOtaSigningKeypair,
  loadExpoClientConfig,
  loadExpoExportBundleAndAssets,
  publishSignedOtaUpdate,
  rollbackOtaToEmbedded,
  setOtaRolloutPercentage,
  verifyExpoPartSignature,
  type OtaObjectStore,
} from '../../../scripts/mobile-ota-lib';
import { parseAapt2Badging, parseApksignerCertDigests } from '../../../scripts/android-apk-release';
import { routeRequest, type CacheLike, type UpdateBucket, type UpdateObject } from './index';
import { POLICY_OBJECT_KEY, rolloutBucket } from './protocol';

function createMemoryR2AndStore(): {
  bucket: UpdateBucket;
  store: OtaObjectStore;
  raw: Map<string, { bytes: Buffer; contentType: string }>;
} {
  const raw = new Map<string, { bytes: Buffer; contentType: string }>();
  const store: OtaObjectStore = {
    async getText(key) {
      const item = raw.get(key);
      return item ? item.bytes.toString('utf8') : null;
    },
    async put(key, body, contentType) {
      raw.set(key, {
        bytes: Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8'),
        contentType,
      });
    },
  };
  const bucket: UpdateBucket = {
    async get(key) {
      const item = raw.get(key);
      if (!item) return null;
      const obj: UpdateObject = {
        size: item.bytes.length,
        httpEtag: `"etag-${key}"`,
        httpMetadata: { contentType: item.contentType },
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(item.bytes));
            controller.close();
          },
        }),
        async text() {
          return item.bytes.toString('utf8');
        },
      };
      return obj;
    },
  };
  return { bucket, store, raw };
}

function createMemoryCache(): CacheLike {
  const entries = new Map<string, Response>();
  return {
    async match(req) {
      const hit = entries.get(req.url);
      return hit ? hit.clone() : undefined;
    },
    async put(req, res) {
      entries.set(req.url, res.clone());
    },
  };
}

function extractMultipartPart(body: string, name: string): { signature?: string; content: string } | null {
  const parts = body.split(/--tidehand-[0-9a-f-]+(?:--)?\r\n/);
  for (const part of parts) {
    if (!part.includes(`name="${name}"`)) continue;
    const [rawHeaders, ...rest] = part.split('\r\n\r\n');
    const content = rest.join('\r\n\r\n').replace(/\r\n$/, '');
    const sigMatch = /^expo-signature:\s*(.+)$/im.exec(rawHeaders ?? '');
    return { signature: sigMatch?.[1]?.trim(), content };
  }
  return null;
}

test('AC-UPD-4 & AC-UPD-5: offline RSA-signed OTA publish, Worker manifest verification, rollout, failed-ID skip, and 30s rollback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-ota-e2e-'));
  try {
    const { privateKeyPem, publicKeyPem } = generateOtaSigningKeypair();
    const { bucket, store, raw } = createMemoryR2AndStore();
    const bundlePath = join(dir, 'index.ios.bundle');
    writeFileSync(bundlePath, 'console.log("tidehand-ota-v1");');

    const published = await publishSignedOtaUpdate({
      store,
      channel: 'production',
      platform: 'ios',
      runtimeVersion: 'fp-123456',
      assetsBaseUrl: 'https://updates.tidehand.app',
      launchAsset: {
        filePath: bundlePath,
        key: 'bundle',
        contentType: 'application/javascript',
        fileExtension: '.bundle',
      },
      privateKeyPem,
      commit: 'abc1234',
      message: 'Fix chat scroll',
      rollout: 100,
    });

    // Request with mismatched runtimeVersion gets 204 (strict fingerprint isolation).
    const mismatchRes = await routeRequest(
      new Request('https://updates.tidehand.app/manifest', {
        headers: {
          'expo-protocol-version': '1',
          'expo-platform': 'ios',
          'expo-runtime-version': 'fp-older-binary',
          'expo-channel-name': 'production',
          'expo-expect-signature': 'sig, keyid, alg',
        },
      }),
      { UPDATES: bucket },
    );
    equal(mismatchRes.status, 204);

    // Request omitting `expo-channel-name` (e.g. local Xcode archive) defaults to `production`.
    const omittedChannelRes = await routeRequest(
      new Request('https://ota.tidehand.app/manifest', {
        headers: {
          'expo-protocol-version': '1',
          'expo-platform': 'ios',
          'expo-runtime-version': 'fp-123456',
          'expo-expect-signature': 'sig, keyid, alg',
        },
      }),
      { UPDATES: bucket },
    );
    equal(omittedChannelRes.status, 200);

    // Explicit invalid `expo-channel-name` header is still rejected with 400.
    const invalidChannelRes = await routeRequest(
      new Request('https://ota.tidehand.app/manifest', {
        headers: {
          'expo-protocol-version': '1',
          'expo-platform': 'ios',
          'expo-runtime-version': 'fp-123456',
          'expo-channel-name': 'BAD CHANNEL!',
        },
      }),
      { UPDATES: bucket },
    );
    equal(invalidChannelRes.status, 400);

    // Matching runtimeVersion receives signed multipart/mixed manifest.
    const cache = createMemoryCache();
    const pending: Promise<void>[] = [];
    const manifestRes = await routeRequest(
      new Request('https://updates.tidehand.app/manifest', {
        headers: {
          'expo-protocol-version': '1',
          'expo-platform': 'ios',
          'expo-runtime-version': 'fp-123456',
          'expo-channel-name': 'production',
          'expo-expect-signature': 'sig, keyid, alg',
          'eas-client-id': 'client-alpha',
        },
      }),
      { UPDATES: bucket },
      { cache, schedule: (p) => pending.push(p) },
    );
    await Promise.all(pending);
    equal(manifestRes.status, 200);
    const bodyText = await manifestRes.text();
    const part = extractMultipartPart(bodyText, 'manifest');
    ok(part?.signature);
    equal(verifyExpoPartSignature(part!.content, part!.signature!, publicKeyPem), true);
    // Tampering with 1 byte invalidates RSA signature.
    equal(verifyExpoPartSignature(`${part!.content} `, part!.signature!, publicKeyPem), false);

    // Fetch immutable asset with 1-year cache header.
    const assetHash = published.assetHashes[0]!;
    const assetRes = await routeRequest(new Request(`https://updates.tidehand.app/assets/${assetHash}`), {
      UPDATES: bucket,
    });
    equal(assetRes.status, 200);
    equal(assetRes.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    equal(await assetRes.text(), 'console.log("tidehand-ota-v1");');

    // Device already running this update gets 204.
    const sameIdRes = await routeRequest(
      new Request('https://updates.tidehand.app/manifest', {
        headers: {
          'expo-protocol-version': '1',
          'expo-platform': 'ios',
          'expo-runtime-version': 'fp-123456',
          'expo-channel-name': 'production',
          'expo-current-update-id': published.updateId,
        },
      }),
      { UPDATES: bucket },
    );
    equal(sameIdRes.status, 204);

    // Device reporting updateId in Expo-Recent-Failed-Update-IDs gets 204 (avoids known-bad patch).
    const failedSkipRes = await routeRequest(
      new Request('https://updates.tidehand.app/manifest', {
        headers: {
          'expo-protocol-version': '1',
          'expo-platform': 'ios',
          'expo-runtime-version': 'fp-123456',
          'expo-channel-name': 'production',
          'expo-recent-failed-update-ids': `"${published.updateId}"`,
        },
      }),
      { UPDATES: bucket },
    );
    equal(failedSkipRes.status, 204);

    // Deterministic staged rollout respects bucket threshold.
    await setOtaRolloutPercentage({
      store,
      channel: 'production',
      platform: 'ios',
      runtimeVersion: 'fp-123456',
      rollout: 50,
    });
    const bAlpha = await rolloutBucket('client-alpha', published.updateId);
    const rolloutRes = await routeRequest(
      new Request('https://updates.tidehand.app/manifest', {
        headers: {
          'expo-protocol-version': '1',
          'expo-platform': 'ios',
          'expo-runtime-version': 'fp-123456',
          'expo-channel-name': 'production',
          'eas-client-id': 'client-alpha',
        },
      }),
      { UPDATES: bucket },
    );
    equal(rolloutRes.status, bAlpha < 50 ? 200 : 204);

    // Rollback to embedded emits a signed `directive` part.
    await rollbackOtaToEmbedded({
      store,
      channel: 'production',
      platform: 'ios',
      runtimeVersion: 'fp-123456',
      privateKeyPem,
    });
    const rollbackRes = await routeRequest(
      new Request('https://updates.tidehand.app/manifest', {
        headers: {
          'expo-protocol-version': '1',
          'expo-platform': 'ios',
          'expo-runtime-version': 'fp-123456',
          'expo-channel-name': 'production',
          'expo-expect-signature': 'sig, keyid, alg',
          'expo-embedded-update-id': '00000000-0000-4000-8000-000000000001',
          'expo-current-update-id': published.updateId,
        },
      }),
      { UPDATES: bucket },
    );
    equal(rollbackRes.status, 200);
    const dirPart = extractMultipartPart(await rollbackRes.text(), 'directive');
    ok(dirPart?.signature);
    equal(verifyExpoPartSignature(dirPart!.content, dirPart!.signature!, publicKeyPem), true);
    equal(JSON.parse(dirPart!.content).type, 'rollBackToEmbedded');

    // Static policy.json (300s edge cache, AC-CF-GOV-4) & read-only enforcement (POST -> 405).
    raw.set(POLICY_OBJECT_KEY, {
      bytes: Buffer.from(JSON.stringify({ schemaVersion: 1, updatedAt: '2026-11-28T00:00:00Z', surfaces: {} })),
      contentType: 'application/json',
    });
    const policyRes = await routeRequest(new Request('https://updates.tidehand.app/policy.json'), { UPDATES: bucket });
    equal(policyRes.status, 200);
    equal(policyRes.headers.get('cache-control'), 'public, max-age=300');
    const postRes = await routeRequest(new Request('https://updates.tidehand.app/manifest', { method: 'POST' }), {
      UPDATES: bucket,
    });
    equal(postRes.status, 405);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AC-UPD-7: Android APK release parsers extract package identity and signing certificate SHA-256', () => {
  const identity = parseAapt2Badging(
    "package: name='com.fiftysea.tidehand.mobile' versionCode='12' versionName='0.2.0' platformBuildVersionName='15'",
  );
  deepEqual(identity, {
    packageName: 'com.fiftysea.tidehand.mobile',
    versionCode: '12',
    versionName: '0.2.0',
  });

  const digest = 'a'.repeat(64);
  const certs = parseApksignerCertDigests(
    [
      'Signer #1 certificate DN: CN=TideHand',
      `Signer #1 certificate SHA-256 digest: ${digest}`,
      `Source Stamp Signer certificate SHA-256 digest: ${'b'.repeat(64)}`,
    ].join('\n'),
  );
  deepEqual(certs, [digest]);
});

test('P0-1: createR2OtaStore signs S3/R2 SigV4 GET/PUT requests and handles 404 cleanly', async () => {
  const seen: Array<{ method: string; url: string; headers: Record<string, string>; bodyLen: number }> = [];
  const store = createR2OtaStore({
    accountId: 'acc123',
    bucket: 'tidehand-mobile-updates',
    accessKeyId: 'AKIA_TEST',
    secretAccessKey: 'SECRET_TEST',
    now: () => new Date('2026-11-28T12:00:00.000Z'),
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const bodyLen = init?.body ? (init.body as Uint8Array).byteLength : 0;
      seen.push({ method: init?.method ?? 'GET', url: String(input), headers, bodyLen });
      if (init?.method === 'GET' && String(input).includes('missing.json')) {
        return new Response('Not Found', { status: 404 });
      }
      if (init?.method === 'GET') {
        return new Response('{"version":1}', { status: 200 });
      }
      return new Response('', { status: 200 });
    }) as typeof fetch,
  });

  equal(await store.getText('pointers/missing.json'), null);
  await store.put('pointers/production/ios/fp1.json', '{"ok":true}', 'application/json');
  equal(await store.getText('pointers/production/ios/fp1.json'), '{"version":1}');

  equal(seen.length, 3);
  equal(seen[1]!.method, 'PUT');
  ok(seen[1]!.url.startsWith('https://acc123.r2.cloudflarestorage.com/tidehand-mobile-updates/pointers/'));
  ok(seen[1]!.headers.authorization?.startsWith('AWS4-HMAC-SHA256 Credential=AKIA_TEST/20261128/auto/s3/aws4_request'));
  equal(seen[1]!.headers['x-amz-date'], '20261128T120000Z');
  equal(seen[1]!.headers['content-type'], 'application/json');
  ok(seen[1]!.bodyLen > 0);

  const sigHeaders = buildR2SigV4Headers({
    method: 'GET',
    url: new URL('https://acc123.r2.cloudflarestorage.com/tidehand-mobile-updates/a/b'),
    payload: '',
    accessKeyId: 'AKIA_TEST',
    secretAccessKey: 'SECRET_TEST',
    now: new Date('2026-11-28T12:00:00.000Z'),
  });
  ok(sigHeaders.authorization.includes('SignedHeaders=host;x-amz-content-sha256;x-amz-date'));
});

test('AC-M07-7: OTA publish embeds extra.expoClient and loads expo export metadata assets', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-ota-export-'));
  try {
    mkdirSync(join(dir, '_expo', 'static', 'js', 'ios'), { recursive: true });
    mkdirSync(join(dir, 'assets'), { recursive: true });
    writeFileSync(join(dir, '_expo', 'static', 'js', 'ios', 'index-abc.hbc'), Buffer.from('hermes-bytes'));
    writeFileSync(join(dir, 'assets', 'deadbeef01'), Buffer.from('png-bytes'));
    writeFileSync(
      join(dir, 'metadata.json'),
      JSON.stringify({
        fileMetadata: {
          ios: {
            bundle: '_expo/static/js/ios/index-abc.hbc',
            assets: [{ path: 'assets/deadbeef01', ext: 'png' }],
          },
        },
      }),
    );

    const validConfigPath = join(dir, 'expo-client.json');
    writeFileSync(
      validConfigPath,
      JSON.stringify({
        name: 'TideHand',
        slug: 'tidehand-mobile',
        version: '0.1.0',
        scheme: 'tidehand',
        extra: { appEnv: 'production', otaPolicyBaseUrl: 'https://ota.tidehand.app' },
      }),
    );
    const invalidConfigPath = join(dir, 'expo-client-no-scheme.json');
    writeFileSync(invalidConfigPath, JSON.stringify({ name: 'TideHand', slug: 'tidehand-mobile' }));

    throws(() => loadExpoClientConfig(invalidConfigPath), /missing non-empty "scheme"/i);
    const expoClient = loadExpoClientConfig(validConfigPath);
    const { launchAsset, extraAssets } = loadExpoExportBundleAndAssets(dir, 'ios');
    equal(launchAsset.fileExtension, '.hbc');
    equal(launchAsset.contentType, 'application/javascript');
    equal(extraAssets.length, 1);
    equal(extraAssets[0]!.key, 'deadbeef01');
    equal(extraAssets[0]!.fileExtension, '.png');
    equal(extraAssets[0]!.contentType, 'image/png');

    const { privateKeyPem, publicKeyPem } = generateOtaSigningKeypair();
    const { bucket, store } = createMemoryR2AndStore();
    await rejects(
      publishSignedOtaUpdate({
        store,
        channel: 'production',
        platform: 'ios',
        runtimeVersion: 'fp-test-01',
        assetsBaseUrl: 'https://ota.tidehand.app',
        launchAsset,
        extraAssets,
        privateKeyPem,
        commit: 'abc1234',
        message: 'Invalid expoClient',
        expoClient: { name: 'TideHand' },
      }),
      /Invalid manifest extra\.expoClient/i,
    );

    const published = await publishSignedOtaUpdate({
      store,
      channel: 'production',
      platform: 'ios',
      runtimeVersion: 'fp-test-01',
      // Legacy env values that already include `/assets` must still emit single `/assets/<hash>` URLs.
      assetsBaseUrl: 'https://ota.tidehand.app/assets/',
      launchAsset,
      extraAssets,
      privateKeyPem,
      commit: 'abc1234',
      message: 'Fix crypto polyfill',
      expoClient,
    });
    equal(published.assetHashes.length, 2);

    const res = await routeRequest(
      new Request('https://ota.tidehand.app/manifest', {
        headers: {
          'expo-protocol-version': '1',
          'expo-platform': 'ios',
          'expo-runtime-version': 'fp-test-01',
          'expo-channel-name': 'production',
          'expo-expect-signature': 'sig, keyid, alg',
        },
      }),
      { UPDATES: bucket },
    );
    equal(res.status, 200);
    const manifestPart = extractMultipartPart(await res.text(), 'manifest');
    ok(manifestPart?.signature);
    equal(verifyExpoPartSignature(manifestPart.content, manifestPart.signature, publicKeyPem), true);
    const parsed = JSON.parse(manifestPart.content) as {
      launchAsset: { url: string; hash: string };
      assets: Array<{ key: string; fileExtension: string; contentType: string; url: string; hash: string }>;
      extra: { expoClient?: { scheme?: string; extra?: { otaPolicyBaseUrl?: string } } };
    };
    equal(parsed.launchAsset.url, `https://ota.tidehand.app/assets/${parsed.launchAsset.hash}`);
    equal(parsed.assets[0]?.url, `https://ota.tidehand.app/assets/${parsed.assets[0]?.hash}`);
    equal(parsed.extra.expoClient?.scheme, 'tidehand');
    equal(parsed.extra.expoClient?.extra?.otaPolicyBaseUrl, 'https://ota.tidehand.app');
    equal(parsed.assets.length, 1);
    equal(parsed.assets[0]?.key, 'deadbeef01');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AC-ANDROID-UPD-1: GET /policy.json resolves latest Android APK dynamically via Git v2 + sha256 and caches 300s', async () => {
  const { bucket } = createMemoryR2AndStore();
  const cache = createMemoryCache();
  const pending: Promise<void>[] = [];
  const expectedSha = 'a'.repeat(64);
  const calls: string[] = [];

  const mockFetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    if (url.endsWith('/git-upload-pack')) {
      return new Response(
        [
          '003e1111111111111111111111111111111111111111 refs/tags/mobile-v0.1.2\n',
          '003e2222222222222222222222222222222222222222 refs/tags/mobile-v0.1.4\n',
          '00413333333333333333333333333333333333333333 refs/tags/mobile-v0.1.5-rc.1\n',
          '0000',
        ].join(''),
        { status: 200 },
      );
    }
    if (url.endsWith('/releases/expanded_assets/mobile-v0.1.4')) {
      return new Response(
        [
          '<a href="/FiftySea-Labs/tidehand/releases/download/mobile-v0.1.4/tidehand-mobile-0.1.4-android-preview.apk">preview</a>',
          '<a href="/FiftySea-Labs/tidehand/releases/download/mobile-v0.1.4/tidehand-mobile-0.1.4-android-production-apk.apk">prod</a>',
          '<a href="/FiftySea-Labs/tidehand/releases/download/mobile-v0.1.4/tidehand-mobile-0.1.4-android-production-apk.apk.sha256">sha</a>',
        ].join('\n'),
        { status: 200 },
      );
    }
    if (url.endsWith('/tidehand-mobile-0.1.4-android-production-apk.apk.sha256')) {
      return new Response(`${expectedSha}  tidehand-mobile-0.1.4-android-production-apk.apk\n`, { status: 200 });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  const res = await routeRequest(
    new Request('https://ota-staging.tidehand.app/policy.json'),
    { UPDATES: bucket },
    { cache, schedule: (p) => pending.push(p), fetchImpl: mockFetch },
  );
  await Promise.all(pending);
  equal(res.status, 200);
  equal(res.headers.get('cache-control'), 'public, max-age=300');
  const body = (await res.json()) as {
    schemaVersion: number;
    surfaces: { android?: { latestVersion?: string; apkUrl?: string; apkSha256?: string; releaseUrl?: string } };
  };
  equal(body.schemaVersion, 1);
  equal(body.surfaces.android?.latestVersion, '0.1.4');
  equal(
    body.surfaces.android?.apkUrl,
    'https://github.com/FiftySea-Labs/tidehand/releases/download/mobile-v0.1.4/tidehand-mobile-0.1.4-android-production-apk.apk',
  );
  equal(body.surfaces.android?.apkSha256, expectedSha);
  equal(body.surfaces.android?.releaseUrl, 'https://github.com/FiftySea-Labs/tidehand/releases/tag/mobile-v0.1.4');

  // Second request hits edge cache with zero upstream calls.
  const callsAfterFirst = calls.length;
  const cachedRes = await routeRequest(
    new Request('https://ota-staging.tidehand.app/policy.json'),
    { UPDATES: bucket },
    { cache, schedule: (p) => pending.push(p), fetchImpl: mockFetch },
  );
  equal(cachedRes.status, 200);
  equal(calls.length, callsAfterFirst);
});

test('AC-ANDROID-UPD-2: GET /policy.json falls back to Atom and REST API digest, respects R2 overrides, and negative-caches failures', async () => {
  const expectedSha = 'b'.repeat(64);
  const { bucket, raw } = createMemoryR2AndStore();

  // Case 1: Git v2 fails, Atom fails, REST API succeeds with asset.digest while skipping drafts.
  const apiFallbackFetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/api.github.com/repos/FiftySea-Labs/tidehand/releases')) {
      return new Response(
        JSON.stringify([
          {
            tag_name: 'mobile-v0.1.9',
            draft: true,
            prerelease: false,
            assets: [
              {
                name: 'tidehand-mobile-0.1.9-android-production-apk.apk',
                browser_download_url:
                  'https://github.com/FiftySea-Labs/tidehand/releases/download/mobile-v0.1.9/tidehand-mobile-0.1.9-android-production-apk.apk',
              },
            ],
          },
          {
            tag_name: 'mobile-v0.1.5',
            draft: false,
            prerelease: false,
            assets: [
              {
                name: 'tidehand-mobile-0.1.5-android-production-apk.apk',
                browser_download_url:
                  'https://github.com/FiftySea-Labs/tidehand/releases/download/mobile-v0.1.5/tidehand-mobile-0.1.5-android-production-apk.apk',
                digest: `sha256:${expectedSha}`,
              },
            ],
          },
        ]),
        { status: 200 },
      );
    }
    return new Response('unavailable', { status: 503 });
  }) as typeof fetch;

  const apiRes = await routeRequest(
    new Request('https://ota.tidehand.app/policy.json'),
    { UPDATES: bucket },
    { fetchImpl: apiFallbackFetch },
  );
  equal(apiRes.status, 200);
  const apiBody = (await apiRes.json()) as { surfaces: { android?: { latestVersion?: string; apkSha256?: string } } };
  equal(apiBody.surfaces.android?.latestVersion, '0.1.5');
  equal(apiBody.surfaces.android?.apkSha256, expectedSha);

  // Case 2: R2 contains iOS-only policy -> preserves iOS and merges dynamic Android.
  raw.set(POLICY_OBJECT_KEY, {
    bytes: Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        updatedAt: '2026-12-14T00:00:00Z',
        surfaces: {
          ios: { latestVersion: '0.1.3', minimumVersion: null, storeUrl: 'https://apps.apple.com/app/id6840274664' },
        },
      }),
    ),
    contentType: 'application/json',
  });
  const mergedRes = await routeRequest(
    new Request('https://ota.tidehand.app/policy.json'),
    { UPDATES: bucket },
    { fetchImpl: apiFallbackFetch },
  );
  equal(mergedRes.status, 200);
  const mergedBody = (await mergedRes.json()) as {
    surfaces: { ios?: { latestVersion?: string }; android?: { latestVersion?: string } };
  };
  equal(mergedBody.surfaces.ios?.latestVersion, '0.1.3');
  equal(mergedBody.surfaces.android?.latestVersion, '0.1.5');

  // Case 3: R2 explicitly pins Android latestVersion -> zero upstream calls.
  let upstreamCalled = false;
  raw.set(POLICY_OBJECT_KEY, {
    bytes: Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        updatedAt: '2026-12-14T01:00:00Z',
        surfaces: {
          android: {
            latestVersion: '0.1.4',
            minimumVersion: '0.1.3',
            apkUrl: 'https://github.com/FiftySea-Labs/tidehand/releases/download/mobile-v0.1.4/custom.apk',
          },
        },
      }),
    ),
    contentType: 'application/json',
  });
  const pinnedRes = await routeRequest(
    new Request('https://ota.tidehand.app/policy.json'),
    { UPDATES: bucket },
    {
      fetchImpl: (async () => {
        upstreamCalled = true;
        return new Response('', { status: 500 });
      }) as typeof fetch,
    },
  );
  equal(pinnedRes.status, 200);
  equal(upstreamCalled, false);
  const pinnedBody = (await pinnedRes.json()) as {
    surfaces: { android?: { latestVersion?: string; minimumVersion?: string } };
  };
  equal(pinnedBody.surfaces.android?.latestVersion, '0.1.4');
  equal(pinnedBody.surfaces.android?.minimumVersion, '0.1.3');

  // Case 4: Empty R2 and failing upstream -> 404 with 60s negative edge cache.
  raw.clear();
  const negCache = createMemoryCache();
  const negPending: Promise<void>[] = [];
  let failedFetches = 0;
  const failFetch = (async () => {
    failedFetches++;
    return new Response('down', { status: 503 });
  }) as typeof fetch;
  const missRes1 = await routeRequest(
    new Request('https://ota.tidehand.app/policy.json'),
    { UPDATES: bucket },
    { cache: negCache, schedule: (p) => negPending.push(p), fetchImpl: failFetch },
  );
  await Promise.all(negPending);
  equal(missRes1.status, 404);
  const callsAfterMiss = failedFetches;
  const missRes2 = await routeRequest(
    new Request('https://ota.tidehand.app/policy.json'),
    { UPDATES: bucket },
    { cache: negCache, schedule: (p) => negPending.push(p), fetchImpl: failFetch },
  );
  equal(missRes2.status, 404);
  equal(failedFetches, callsAfterMiss);
});

test('AC-ANDROID-UPD-5: Worker excludes prerelease leapfrogging, debug/unsigned APKs, out-of-order API regressions, and short-caches degraded partial R2', async () => {
  const { bucket, raw } = createMemoryR2AndStore();

  // 1) Stable tag with preview.apk MUST beat prerelease tag with production-apk; debug/unsigned APKs are rejected.
  const prereleaseGuardFetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/git-upload-pack')) {
      return new Response(
        [
          '00411111111111111111111111111111111111111111 refs/tags/mobile-v0.1.5-rc.1\n',
          '003e2222222222222222222222222222222222222222 refs/tags/mobile-v0.1.4\n',
          '003e3333333333333333333333333333333333333333 refs/tags/mobile-v0.1.3\n',
          '0000',
        ].join(''),
        { status: 200 },
      );
    }
    if (url.endsWith('/releases/expanded_assets/mobile-v0.1.5-rc.1')) {
      return new Response(
        '<a href="/FiftySea-Labs/tidehand/releases/download/mobile-v0.1.5-rc.1/tidehand-mobile-0.1.5-rc.1-android-production-apk.apk">rc</a>',
        { status: 200 },
      );
    }
    if (url.endsWith('/releases/expanded_assets/mobile-v0.1.4')) {
      return new Response(
        '<a href="/FiftySea-Labs/tidehand/releases/download/mobile-v0.1.4/tidehand-mobile-0.1.4-android-debug.apk">debug</a>',
        { status: 200 },
      );
    }
    if (url.endsWith('/releases/expanded_assets/mobile-v0.1.3')) {
      return new Response(
        '<a href="/FiftySea-Labs/tidehand/releases/download/mobile-v0.1.3/tidehand-mobile-0.1.3-android-preview.apk">preview</a>',
        { status: 200 },
      );
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  const stableOnlyRes = await routeRequest(
    new Request('https://ota.tidehand.app/policy.json'),
    { UPDATES: bucket },
    { fetchImpl: prereleaseGuardFetch },
  );
  equal(stableOnlyRes.status, 200);
  const stableBody = (await stableOnlyRes.json()) as {
    surfaces: { android?: { latestVersion?: string; apkUrl?: string } };
  };
  equal(stableBody.surfaces.android?.latestVersion, '0.1.3');
  equal(
    stableBody.surfaces.android?.apkUrl,
    'https://github.com/FiftySea-Labs/tidehand/releases/download/mobile-v0.1.3/tidehand-mobile-0.1.3-android-preview.apk',
  );

  // 2) Tier 2B REST API sorts strictly by SemVer descending even if older maintenance release is returned first.
  const outOfOrderApiFetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/api.github.com/repos/FiftySea-Labs/tidehand/releases')) {
      return new Response(
        JSON.stringify([
          {
            tag_name: 'mobile-v0.1.2',
            draft: false,
            prerelease: false,
            assets: [
              {
                name: 'tidehand-mobile-0.1.2-android-production-apk.apk',
                browser_download_url:
                  'https://github.com/FiftySea-Labs/tidehand/releases/download/mobile-v0.1.2/tidehand-mobile-0.1.2-android-production-apk.apk',
              },
            ],
          },
          {
            tag_name: 'mobile-v0.1.6',
            draft: false,
            prerelease: false,
            assets: [
              {
                name: 'tidehand-mobile-0.1.6-android-production-apk.apk',
                browser_download_url:
                  'https://github.com/FiftySea-Labs/tidehand/releases/download/mobile-v0.1.6/tidehand-mobile-0.1.6-android-production-apk.apk',
              },
            ],
          },
        ]),
        { status: 200 },
      );
    }
    return new Response('down', { status: 503 });
  }) as typeof fetch;

  const sortedRes = await routeRequest(
    new Request('https://ota.tidehand.app/policy.json'),
    { UPDATES: bucket },
    { fetchImpl: outOfOrderApiFetch },
  );
  equal(sortedRes.status, 200);
  const sortedBody = (await sortedRes.json()) as { surfaces: { android?: { latestVersion?: string } } };
  equal(sortedBody.surfaces.android?.latestVersion, '0.1.6');

  // 3) Partial static R2 policy (iOS only) + failing GitHub upstream returns 200 with degraded 60s TTL (not 300s).
  raw.set(POLICY_OBJECT_KEY, {
    bytes: Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        updatedAt: '2026-12-15T00:00:00Z',
        surfaces: {
          ios: { latestVersion: '0.1.3', minimumVersion: null, storeUrl: 'https://apps.apple.com/app/id6840274664' },
        },
      }),
    ),
    contentType: 'application/json',
  });
  const degradedCache = createMemoryCache();
  const degradedPending: Promise<void>[] = [];
  const degradedRes = await routeRequest(
    new Request('https://ota.tidehand.app/policy.json'),
    { UPDATES: bucket },
    {
      cache: degradedCache,
      schedule: (p) => degradedPending.push(p),
      fetchImpl: (async () => new Response('down', { status: 503 })) as typeof fetch,
    },
  );
  await Promise.all(degradedPending);
  equal(degradedRes.status, 200);
  equal(degradedRes.headers.get('cache-control'), 'public, max-age=60');
  const degradedCachedHit = await routeRequest(
    new Request('https://ota.tidehand.app/policy.json'),
    { UPDATES: bucket },
    {
      cache: degradedCache,
      schedule: (p) => degradedPending.push(p),
      fetchImpl: (async () => new Response('down', { status: 503 })) as typeof fetch,
    },
  );
  equal(degradedCachedHit.headers.get('cache-control'), 'public, max-age=60');
});
