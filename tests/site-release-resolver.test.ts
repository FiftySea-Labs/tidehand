import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import { LATEST_RELEASE_URL, RELEASES_URL, TESTFLIGHT_URL } from '../apps/site/src/data/releases.ts';
import {
  EDGE_CACHE_TTL_SECONDS,
  FALLBACK_CACHE_TTL_SECONDS,
  type EdgeCacheLike,
  type GitHubReleaseRecord,
  handleWorkerRequest,
  parseLatestMacYaml,
  resolveLatestAndroidApk,
  resolveLatestDesktopRelease,
  selectAndroidApkFromApi,
  selectDesktopReleaseFromApi,
} from '../apps/site/worker/release-resolver.ts';

const SAMPLE_LATEST_MAC_YML = `version: 0.2.4
files:
  - url: TideHand-0.2.4-mac-arm64.dmg
    sha512: abc123==
    size: 167594251
  - url: TideHand-0.2.4-mac-arm64.zip
    sha512: def456==
    size: 164719883
  - url: TideHand-0.2.4-mac-x64.dmg
    sha512: ghi789==
    size: 173396055
  - url: TideHand-0.2.4-mac-x64.zip
    sha512: jkl012==
    size: 170737409
path: TideHand-0.2.4-mac-arm64.dmg
sha512: abc123==
releaseDate: '2026-12-10T08:47:17.468Z'
`;

function createMemoryCache(): EdgeCacheLike & { size: () => number } {
  const store = new Map<string, Response>();
  return {
    async match(req: Request) {
      const hit = store.get(req.url);
      return hit ? hit.clone() : undefined;
    },
    async put(req: Request, res: Response) {
      store.set(req.url, res.clone());
    },
    size: () => store.size,
  };
}

describe('site release resolver — parseLatestMacYaml', () => {
  it('parses version, releaseDate, arm64/x64 DMG and SHA256SUMS URLs from latest-mac.yml', () => {
    const parsed = parseLatestMacYaml(
      SAMPLE_LATEST_MAC_YML,
      'https://github.com/FiftySea-Labs/tidehand/releases/download/v0.2.4/latest-mac.yml',
    );
    assert.ok(parsed);
    assert.equal(parsed.source, 'manifest');
    assert.equal(parsed.version, '0.2.4');
    assert.equal(parsed.tag, 'v0.2.4');
    assert.equal(parsed.releaseDate, '2026-12-10T08:47:17.468Z');
    assert.equal(
      parsed.macArm64Url,
      'https://github.com/FiftySea-Labs/tidehand/releases/download/v0.2.4/TideHand-0.2.4-mac-arm64.dmg',
    );
    assert.equal(
      parsed.macX64Url,
      'https://github.com/FiftySea-Labs/tidehand/releases/download/v0.2.4/TideHand-0.2.4-mac-x64.dmg',
    );
    assert.equal(parsed.sha256Url, 'https://github.com/FiftySea-Labs/tidehand/releases/download/v0.2.4/SHA256SUMS.txt');
  });

  it('rejects unsafe filenames or path traversal in manifest entries', () => {
    const malicious = `version: 0.2.4
files:
  - url: ../evil-arm64.dmg
  - url: https://evil.example/TideHand-0.2.4-mac-x64.dmg
`;
    assert.equal(parseLatestMacYaml(malicious), null);
  });
});

describe('site release resolver — multi-tier resolution & zero-404 fallback', () => {
  it('falls back to GitHub Releases API when latest-mac.yml is 404 (e.g. relay release marked latest)', async () => {
    const apiReleases: GitHubReleaseRecord[] = [
      {
        tag_name: 'relay-v0.1.5',
        draft: false,
        prerelease: false,
        published_at: '2026-12-11T00:00:00Z',
        assets: [
          {
            name: 'tidehand-relay-0.1.5-bundle.tar.gz',
            browser_download_url:
              'https://github.com/FiftySea-Labs/tidehand/releases/download/relay-v0.1.5/tidehand-relay-0.1.5-bundle.tar.gz',
          },
        ],
      },
      {
        tag_name: 'v0.3.0-beta.1',
        draft: false,
        prerelease: true,
        published_at: '2026-12-10T12:00:00Z',
        assets: [
          {
            name: 'TideHand-0.3.0-beta.1-mac-arm64.dmg',
            browser_download_url:
              'https://github.com/FiftySea-Labs/tidehand/releases/download/v0.3.0-beta.1/TideHand-0.3.0-beta.1-mac-arm64.dmg',
          },
        ],
      },
      {
        tag_name: 'v0.2.5',
        draft: false,
        prerelease: false,
        published_at: '2026-12-09T10:00:00Z',
        assets: [
          {
            name: 'TideHand-0.2.5-mac-arm64.dmg',
            browser_download_url:
              'https://github.com/FiftySea-Labs/tidehand/releases/download/v0.2.5/TideHand-0.2.5-mac-arm64.dmg',
          },
          {
            name: 'TideHand-0.2.5-mac-x64.dmg',
            browser_download_url:
              'https://github.com/FiftySea-Labs/tidehand/releases/download/v0.2.5/TideHand-0.2.5-mac-x64.dmg',
          },
          {
            name: 'SHA256SUMS.txt',
            browser_download_url: 'https://github.com/FiftySea-Labs/tidehand/releases/download/v0.2.5/SHA256SUMS.txt',
          },
        ],
      },
    ];

    const mockFetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('latest-mac.yml')) {
        return new Response('Not Found', { status: 404 });
      }
      if (url.includes('api.github.com/repos/FiftySea-Labs/tidehand/releases')) {
        return new Response(JSON.stringify(apiReleases), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('Unexpected', { status: 500 });
    }) as typeof fetch;

    const resolved = await resolveLatestDesktopRelease(mockFetch);
    assert.equal(resolved.source, 'api');
    assert.equal(resolved.tag, 'v0.2.5');
    assert.equal(resolved.version, '0.2.5');
    assert.equal(
      resolved.macArm64Url,
      'https://github.com/FiftySea-Labs/tidehand/releases/download/v0.2.5/TideHand-0.2.5-mac-arm64.dmg',
    );
    assert.equal(
      resolved.macX64Url,
      'https://github.com/FiftySea-Labs/tidehand/releases/download/v0.2.5/TideHand-0.2.5-mac-x64.dmg',
    );
  });

  it('gracefully degrades to GitHub releases/latest when all upstream fetches fail (zero 404)', async () => {
    const failingFetch = (async () => new Response('Rate limited', { status: 403 })) as typeof fetch;
    const resolved = await resolveLatestDesktopRelease(failingFetch);
    assert.equal(resolved.source, 'fallback');
    assert.equal(resolved.tag, null);
    assert.equal(resolved.macArm64Url, LATEST_RELEASE_URL);
    assert.equal(resolved.macX64Url, LATEST_RELEASE_URL);
    assert.equal(resolved.sha256Url, LATEST_RELEASE_URL);
  });

  it('selects newest Android APK preferring stable over prerelease and falling back cleanly', async () => {
    const releases: GitHubReleaseRecord[] = [
      {
        tag_name: 'mobile-v0.2.0-rc.1',
        draft: false,
        prerelease: true,
        assets: [
          {
            name: 'tidehand-mobile-0.2.0-android-preview.apk',
            browser_download_url:
              'https://github.com/FiftySea-Labs/tidehand/releases/download/mobile-v0.2.0-rc.1/tidehand-mobile-0.2.0-android-preview.apk',
          },
        ],
      },
      {
        tag_name: 'mobile-v0.1.9',
        draft: false,
        prerelease: false,
        assets: [
          {
            name: 'tidehand-mobile-0.1.9-android.apk',
            browser_download_url:
              'https://github.com/FiftySea-Labs/tidehand/releases/download/mobile-v0.1.9/tidehand-mobile-0.1.9-android.apk',
          },
        ],
      },
    ];
    assert.equal(
      selectAndroidApkFromApi(releases),
      'https://github.com/FiftySea-Labs/tidehand/releases/download/mobile-v0.1.9/tidehand-mobile-0.1.9-android.apk',
    );

    const previewOnly = selectAndroidApkFromApi([releases[0]]);
    assert.equal(
      previewOnly,
      'https://github.com/FiftySea-Labs/tidehand/releases/download/mobile-v0.2.0-rc.1/tidehand-mobile-0.2.0-android-preview.apk',
    );

    const fallback = await resolveLatestAndroidApk((async () => new Response('err', { status: 503 })) as typeof fetch);
    assert.equal(fallback.url, RELEASES_URL);
    assert.equal(fallback.fallback, true);
  });

  it('ignores untrusted external URLs returned by spoofed API payloads', () => {
    const spoofed: GitHubReleaseRecord[] = [
      {
        tag_name: 'v9.9.9',
        draft: false,
        prerelease: false,
        assets: [
          {
            name: 'TideHand-9.9.9-mac-arm64.dmg',
            browser_download_url: 'https://evil.example/TideHand-9.9.9-mac-arm64.dmg',
          },
        ],
      },
    ];
    assert.equal(selectDesktopReleaseFromApi(spoofed), null);
  });
});

describe('site release resolver — Worker HTTP routes & caching', () => {
  it('routes /download/* with 302 Found, edge caching, HEAD support, and 405 on POST', async () => {
    let manifestCalls = 0;
    const mockFetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('latest-mac.yml')) {
        manifestCalls += 1;
        const res = new Response(SAMPLE_LATEST_MAC_YML, { status: 200 });
        Object.defineProperty(res, 'url', {
          value: 'https://github.com/FiftySea-Labs/tidehand/releases/download/v0.2.4/latest-mac.yml',
        });
        return res;
      }
      return new Response('Not Found', { status: 404 });
    }) as typeof fetch;

    const cache = createMemoryCache();

    // Apple Silicon DMG redirect (must be 302, never 301)
    const armRes = await handleWorkerRequest(
      new Request('https://tidehand.app/download/mac-arm64'),
      {},
      { fetchImpl: mockFetch, edgeCache: cache },
    );
    assert.equal(armRes.status, 302);
    assert.equal(
      armRes.headers.get('Location'),
      'https://github.com/FiftySea-Labs/tidehand/releases/download/v0.2.4/TideHand-0.2.4-mac-arm64.dmg',
    );
    assert.equal(armRes.headers.get('Cache-Control'), `public, max-age=${EDGE_CACHE_TTL_SECONDS}`);
    assert.equal(manifestCalls, 1);

    // Second request (alias /download/mac with HEAD) hits edge cache directly
    const armCachedHead = await handleWorkerRequest(
      new Request('https://tidehand.app/download/mac', { method: 'HEAD' }),
      {},
      { fetchImpl: mockFetch, edgeCache: cache },
    );
    assert.equal(armCachedHead.status, 302);
    assert.equal(manifestCalls, 1);
    assert.equal(await armCachedHead.text(), '');

    // Intel DMG redirect
    const intelRes = await handleWorkerRequest(
      new Request('https://tidehand.app/download/mac-x64'),
      {},
      { fetchImpl: mockFetch, edgeCache: cache },
    );
    assert.equal(intelRes.status, 302);
    assert.equal(
      intelRes.headers.get('Location'),
      'https://github.com/FiftySea-Labs/tidehand/releases/download/v0.2.4/TideHand-0.2.4-mac-x64.dmg',
    );

    // SHA256SUMS redirect
    const shaRes = await handleWorkerRequest(
      new Request('https://tidehand.app/download/sha256'),
      {},
      { fetchImpl: mockFetch, edgeCache: cache },
    );
    assert.equal(shaRes.status, 302);
    assert.equal(
      shaRes.headers.get('Location'),
      'https://github.com/FiftySea-Labs/tidehand/releases/download/v0.2.4/SHA256SUMS.txt',
    );

    // iOS TestFlight redirect
    const iosRes = await handleWorkerRequest(
      new Request('https://tidehand.app/download/ios'),
      {},
      { fetchImpl: mockFetch, edgeCache: cache },
    );
    assert.equal(iosRes.status, 302);
    assert.equal(iosRes.headers.get('Location'), TESTFLIGHT_URL);

    // /api/release JSON payload
    const apiRes = await handleWorkerRequest(
      new Request('https://tidehand.app/api/release'),
      {},
      { fetchImpl: mockFetch, edgeCache: cache },
    );
    assert.equal(apiRes.status, 200);
    const body = (await apiRes.json()) as { ok: boolean; tag: string; downloads: { ios: string; macArm64: string } };
    assert.equal(body.ok, true);
    assert.equal(body.tag, 'v0.2.4');
    assert.equal(body.downloads.ios, TESTFLIGHT_URL);
    assert.equal(
      body.downloads.macArm64,
      'https://github.com/FiftySea-Labs/tidehand/releases/download/v0.2.4/TideHand-0.2.4-mac-arm64.dmg',
    );

    // /download root redirects to anchor
    const rootDl = await handleWorkerRequest(
      new Request('https://tidehand.app/download/'),
      {},
      { fetchImpl: mockFetch, edgeCache: cache },
    );
    assert.equal(rootDl.status, 302);
    assert.equal(rootDl.headers.get('Location'), '/#download');

    // POST rejected with 405
    const postRes = await handleWorkerRequest(
      new Request('https://tidehand.app/download/mac-arm64', { method: 'POST' }),
      {},
      { fetchImpl: mockFetch, edgeCache: cache },
    );
    assert.equal(postRes.status, 405);
  });

  it('uses shorter fallback Cache-Control when upstream is unavailable', async () => {
    const failingFetch = (async () => {
      throw new Error('network down');
    }) as typeof fetch;

    const res = await handleWorkerRequest(
      new Request('https://tidehand.app/api/release'),
      {},
      { fetchImpl: failingFetch },
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Cache-Control'), `public, max-age=${FALLBACK_CACHE_TTL_SECONDS}`);
    const body = (await res.json()) as { ok: boolean; fallback: boolean; releaseUrl: string };
    assert.equal(body.ok, false);
    assert.equal(body.fallback, true);
    assert.equal(body.releaseUrl, LATEST_RELEASE_URL);
  });
});

describe('landing page release constants & TestFlight guardrails', () => {
  it('points TestFlight to the official invite URL and avoids hardcoded desktop versions in DownloadMatrix', () => {
    assert.equal(TESTFLIGHT_URL, 'https://testflight.apple.com/join/YjJfxQmq');

    const rootDir = resolve(import.meta.dirname, '..');
    const matrixSource = readFileSync(resolve(rootDir, 'apps/site/src/components/islands/DownloadMatrix.tsx'), 'utf8');
    const copySource = readFileSync(resolve(rootDir, 'apps/site/src/data/copy.ts'), 'utf8');

    assert.match(matrixSource, /TESTFLIGHT_URL/);
    assert.match(matrixSource, /DOWNLOAD_ROUTES\.macArm64/);
    assert.match(matrixSource, /DOWNLOAD_ROUTES\.macX64/);
    assert.match(matrixSource, /DOWNLOAD_ROUTES\.sha256/);
    assert.doesNotMatch(matrixSource, /createSignal\(['"]v0\./);
    assert.match(copySource, /TESTFLIGHT_URL/);
  });
});
