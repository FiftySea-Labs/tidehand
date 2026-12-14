import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import { LATEST_RELEASE_URL, RELEASES_URL, TESTFLIGHT_URL } from '../apps/site/src/data/releases.ts';
import {
  CLIENT_API_CACHE_CONTROL,
  CLIENT_DOWNLOAD_CACHE_CONTROL,
  EDGE_CACHE_TTL_SECONDS,
  FALLBACK_CACHE_TTL_SECONDS,
  type EdgeCacheLike,
  type GitHubReleaseRecord,
  extractApkUrlFromExpandedAssets,
  extractMobileTagsFromGitLsRefs,
  extractMobileTagsFromMatchingRefsApi,
  extractReleaseTagsFromAtom,
  handleWorkerRequest,
  parseLatestMacYaml,
  parseLatestWinYaml,
  rankAndroidApkAsset,
  resolveLatestAndroidApk,
  resolveLatestDesktopRelease,
  resolveLatestWindowsRelease,
  selectAndroidApkFromApi,
  selectDesktopReleaseFromApi,
  selectWindowsReleaseFromApi,
  sortMobileTagsDescending,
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

const SAMPLE_LATEST_WIN_YML = `version: 0.2.4
files:
  - url: TideHand-0.2.4-win-x64.exe
    sha512: win123==
    size: 159368818
path: TideHand-0.2.4-win-x64.exe
sha512: win123==
releaseDate: '2026-12-10T08:47:17.468Z'
`;

const SAMPLE_RELEASES_ATOM = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <link rel="alternate" type="text/html" href="https://github.com/FiftySea-Labs/tidehand/releases/tag/relay-v0.1.5"/>
  </entry>
  <entry>
    <link rel="alternate" type="text/html" href="https://github.com/FiftySea-Labs/tidehand/releases/tag/v0.3.0-beta.1"/>
  </entry>
  <entry>
    <link rel="alternate" type="text/html" href="https://github.com/FiftySea-Labs/tidehand/releases/tag/v0.2.4"/>
  </entry>
  <entry>
    <link rel="alternate" type="text/html" href="https://github.com/FiftySea-Labs/tidehand/releases/tag/mobile-v0.1.2"/>
  </entry>
</feed>
`;

const SAMPLE_EXPANDED_ASSETS_HTML = `
<ul>
  <li><a href="/FiftySea-Labs/tidehand/releases/download/mobile-v0.1.2/tidehand-mobile-0.1.2-android-preview.apk">APK</a></li>
  <li><a href="/FiftySea-Labs/tidehand/releases/download/mobile-v0.1.2/tidehand-mobile-0.1.2-android-preview.apk.sha256">SHA</a></li>
</ul>
`;

function createMemoryCache(options?: { simulateCloudflareBrowserTtlInflation?: boolean }): EdgeCacheLike & {
  size: () => number;
  getStoredHeader: (url: string, name: string) => string | null;
} {
  const store = new Map<string, Response>();
  return {
    async match(req: Request) {
      const hit = store.get(req.url);
      if (!hit) return undefined;
      if (!options?.simulateCloudflareBrowserTtlInflation) {
        return hit.clone();
      }
      const inflatedHeaders = new Headers(hit.headers);
      inflatedHeaders.set('Cache-Control', 'public, max-age=14400');
      return new Response(hit.clone().body, { status: hit.status, headers: inflatedHeaders });
    },
    async put(req: Request, res: Response) {
      store.set(req.url, res.clone());
    },
    size: () => store.size,
    getStoredHeader: (url: string, name: string) => store.get(url)?.headers.get(name) ?? null,
  };
}

describe('site release resolver — parseLatestMacYaml & Atom helpers', () => {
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

  it('rejects unsafe filenames, leading dots, double dots, and malformed percent-encoding gracefully', () => {
    const malicious = `version: 0.2.4
files:
  - url: ../evil-arm64.dmg
  - url: ..arm64.dmg
  - url: .hidden-x64.dmg
  - url: https://evil.example/TideHand-0.2.4-mac-x64.dmg
`;
    assert.equal(parseLatestMacYaml(malicious), null);

    // Malformed percent encoding in finalUrl must not throw; falls back cleanly to v${version}
    const parsed = parseLatestMacYaml(
      SAMPLE_LATEST_MAC_YML,
      'https://github.com/FiftySea-Labs/tidehand/releases/download/%E0%A4%A/latest-mac.yml',
    );
    assert.ok(parsed);
    assert.equal(parsed.tag, 'v0.2.4');
  });

  it('parses Windows latest.yml and rejects unsafe .exe filenames', () => {
    const parsed = parseLatestWinYaml(
      SAMPLE_LATEST_WIN_YML,
      'https://github.com/FiftySea-Labs/tidehand/releases/download/v0.2.4/latest.yml',
    );
    assert.ok(parsed);
    assert.equal(parsed.source, 'manifest');
    assert.equal(parsed.version, '0.2.4');
    assert.equal(parsed.tag, 'v0.2.4');
    assert.equal(
      parsed.winX64Url,
      'https://github.com/FiftySea-Labs/tidehand/releases/download/v0.2.4/TideHand-0.2.4-win-x64.exe',
    );
    assert.equal(parsed.sha256Url, 'https://github.com/FiftySea-Labs/tidehand/releases/download/v0.2.4/SHA256SUMS.txt');

    const malicious = `version: 0.2.4
files:
  - url: ../evil-win.exe
  - url: .hidden.exe
`;
    assert.equal(parseLatestWinYaml(malicious), null);
  });

  it('extracts ordered tags from releases.atom and safe APK links from expanded_assets HTML', () => {
    assert.deepEqual(extractReleaseTagsFromAtom(SAMPLE_RELEASES_ATOM), [
      'relay-v0.1.5',
      'v0.3.0-beta.1',
      'v0.2.4',
      'mobile-v0.1.2',
    ]);
    assert.equal(
      extractApkUrlFromExpandedAssets(SAMPLE_EXPANDED_ASSETS_HTML, 'mobile-v0.1.2'),
      'https://github.com/FiftySea-Labs/tidehand/releases/download/mobile-v0.1.2/tidehand-mobile-0.1.2-android-preview.apk',
    );
    assert.equal(
      extractApkUrlFromExpandedAssets(
        '<a href="/FiftySea-Labs/tidehand/releases/download/mobile-v0.1.2/..evil.apk">x</a>',
        'mobile-v0.1.2',
      ),
      null,
    );
  });

  it('sorts mobile-v* tags by numeric SemVer descending, parses Git ls-refs & matching-refs, and prefers release APK over preview APK', () => {
    assert.deepEqual(
      sortMobileTagsDescending([
        'mobile-v0.1.9',
        'mobile-v0.1.10',
        'mobile-v0.2.0-1',
        'mobile-v0.2.0-rc.1',
        'mobile-v0.2.0-rc.10',
        'mobile-v0.2.0-rc.2',
        'mobile-v0.2.0-a..b',
        'mobile-v0.1.2',
        'mobile-v0.1.10',
        'v0.1.14',
      ]),
      [
        'mobile-v0.1.10',
        'mobile-v0.1.9',
        'mobile-v0.1.2',
        'mobile-v0.2.0-rc.10',
        'mobile-v0.2.0-rc.2',
        'mobile-v0.2.0-rc.1',
        'mobile-v0.2.0-1',
      ],
    );

    const lsRefsPayload = [
      '00453506091b991d173fa0784636e158feac55fc601c refs/tags/mobile-v0.1.2',
      '00483506091b991d173fa0784636e158feac55fc601c refs/tags/mobile-v0.1.2^{}',
      '00463506091b991d173fa0784636e158feac55fc601c refs/tags/mobile-v0.1.10',
      '00453506091b991d173fa0784636e158feac55fc601c refs/tags/mobile-v0.1.9',
      '0000',
    ].join('\n');
    assert.deepEqual(extractMobileTagsFromGitLsRefs(lsRefsPayload), [
      'mobile-v0.1.10',
      'mobile-v0.1.9',
      'mobile-v0.1.2',
    ]);

    assert.deepEqual(
      extractMobileTagsFromMatchingRefsApi([
        { ref: 'refs/tags/mobile-v0.1.2' },
        { ref: 'refs/tags/mobile-v0.1.11' },
        { ref: 'refs/tags/v0.1.14' },
      ]),
      ['mobile-v0.1.11', 'mobile-v0.1.2'],
    );

    const multiApkHtml = `
      <ul>
        <li><a href="/FiftySea-Labs/tidehand/releases/download/mobile-v0.2.0/tidehand-mobile-0.2.0-android-preview.apk">Preview</a></li>
        <li><a href="/FiftySea-Labs/tidehand/releases/download/mobile-v0.2.0/tidehand-mobile-0.2.0-android.apk">Release</a></li>
        <li><a href="/FiftySea-Labs/tidehand/releases/download/mobile-v0.2.0/tidehand-mobile-0.2.0-android-production-apk.apk">Production APK</a></li>
      </ul>
    `;
    assert.equal(
      extractApkUrlFromExpandedAssets(multiApkHtml, 'mobile-v0.2.0'),
      'https://github.com/FiftySea-Labs/tidehand/releases/download/mobile-v0.2.0/tidehand-mobile-0.2.0-android-production-apk.apk',
    );
    assert.ok(
      rankAndroidApkAsset('tidehand-mobile-0.1.2-android-production-apk.apk') >
        rankAndroidApkAsset('tidehand-mobile-0.1.2-android.apk'),
    );
    assert.ok(
      rankAndroidApkAsset('tidehand-mobile-0.1.2-android.apk') >
        rankAndroidApkAsset('tidehand-mobile-0.1.2-android-preview.apk'),
    );
    assert.ok(
      rankAndroidApkAsset('tidehand-mobile-0.1.2-android-preview.apk') >
        rankAndroidApkAsset('tidehand-mobile-0.1.2-android-debug.apk'),
    );
  });
});

describe('site release resolver — multi-tier resolution & zero-404 fallback', () => {
  it('resolves via Atom feed (Tier 2A, zero REST API calls) when latest-mac.yml at /latest is 404', async () => {
    let apiCalls = 0;
    const mockFetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/releases/latest/download/latest-mac.yml')) {
        return new Response('Not Found', { status: 404 });
      }
      if (url.endsWith('/releases.atom')) {
        return new Response(SAMPLE_RELEASES_ATOM, { status: 200 });
      }
      if (url.endsWith('/releases/download/v0.2.4/latest-mac.yml')) {
        return new Response(SAMPLE_LATEST_MAC_YML, { status: 200 });
      }
      if (url.includes('api.github.com')) {
        apiCalls += 1;
        return new Response('Rate limited', { status: 403 });
      }
      return new Response('Unexpected', { status: 500 });
    }) as typeof fetch;

    const resolved = await resolveLatestDesktopRelease(mockFetch);
    assert.equal(resolved.source, 'atom');
    assert.equal(resolved.tag, 'v0.2.4');
    assert.equal(apiCalls, 0);
    assert.equal(
      resolved.macArm64Url,
      'https://github.com/FiftySea-Labs/tidehand/releases/download/v0.2.4/TideHand-0.2.4-mac-arm64.dmg',
    );
  });

  it('falls back to GitHub Releases API (Tier 2B) when both latest-mac.yml and releases.atom fail', async () => {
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
      if (url.endsWith('latest-mac.yml') || url.endsWith('releases.atom')) {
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

  it('resolves Android APK via Git Smart HTTP v2 ls-refs even when releases.atom has only desktop/relay tags and api.github.com is rate-limited', async () => {
    let apiCalls = 0;
    const desktopOnlyAtom = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry><link href="https://github.com/FiftySea-Labs/tidehand/releases/tag/v0.1.14"/></entry>
  <entry><link href="https://github.com/FiftySea-Labs/tidehand/releases/tag/v0.1.13"/></entry>
  <entry><link href="https://github.com/FiftySea-Labs/tidehand/releases/tag/relay-v0.1.4"/></entry>
</feed>`;
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('.git/git-upload-pack')) {
        assert.equal(init?.method, 'POST');
        const headers = new Headers(init?.headers);
        assert.equal(headers.get('Git-Protocol'), 'version=2');
        assert.match(String(init?.body ?? ''), /ref-prefix refs\/tags\/mobile-v/);
        return new Response(
          [
            '00453506091b991d173fa0784636e158feac55fc601c refs/tags/mobile-v0.1.2',
            '00453506091b991d173fa0784636e158feac55fc601c refs/tags/mobile-v0.1.3',
            '0000',
          ].join('\n'),
          { status: 200 },
        );
      }
      // Newer tag mobile-v0.1.3 only has AAB/IPA (no APK) -> must cleanly fall back to mobile-v0.1.2.
      if (url.endsWith('/releases/expanded_assets/mobile-v0.1.3')) {
        return new Response(
          '<a href="/FiftySea-Labs/tidehand/releases/download/mobile-v0.1.3/tidehand-mobile-0.1.3-android-production.aab">AAB</a>',
          { status: 200 },
        );
      }
      if (url.endsWith('/releases/expanded_assets/mobile-v0.1.2')) {
        return new Response(SAMPLE_EXPANDED_ASSETS_HTML, { status: 200 });
      }
      if (url.endsWith('/releases.atom')) {
        return new Response(desktopOnlyAtom, { status: 200 });
      }
      if (url.includes('api.github.com')) {
        apiCalls += 1;
        return new Response('Rate limited', { status: 403 });
      }
      return new Response('Not Found', { status: 404 });
    }) as typeof fetch;

    const android = await resolveLatestAndroidApk(mockFetch);
    assert.equal(android.fallback, false);
    assert.equal(apiCalls, 0);
    assert.equal(
      android.url,
      'https://github.com/FiftySea-Labs/tidehand/releases/download/mobile-v0.1.2/tidehand-mobile-0.1.2-android-preview.apk',
    );
  });

  it('falls back to Atom feed when Git Smart HTTP v2 fails, and to git/matching-refs API when both fail', async () => {
    let apiCalls = 0;
    const atomMockFetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('.git/git-upload-pack')) {
        return new Response('Service Unavailable', { status: 503 });
      }
      if (url.endsWith('/releases.atom')) {
        return new Response(SAMPLE_RELEASES_ATOM, { status: 200 });
      }
      if (url.endsWith('/releases/expanded_assets/mobile-v0.1.2')) {
        return new Response(SAMPLE_EXPANDED_ASSETS_HTML, { status: 200 });
      }
      if (url.includes('api.github.com')) {
        apiCalls += 1;
        return new Response('Rate limited', { status: 403 });
      }
      return new Response('Not Found', { status: 404 });
    }) as typeof fetch;

    const viaAtom = await resolveLatestAndroidApk(atomMockFetch);
    assert.equal(viaAtom.fallback, false);
    assert.equal(apiCalls, 0);
    assert.equal(
      viaAtom.url,
      'https://github.com/FiftySea-Labs/tidehand/releases/download/mobile-v0.1.2/tidehand-mobile-0.1.2-android-preview.apk',
    );

    const matchingRefsMockFetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('.git/git-upload-pack') || url.endsWith('/releases.atom')) {
        return new Response('Unavailable', { status: 503 });
      }
      if (url.includes('/git/matching-refs/tags/mobile-v')) {
        return new Response(JSON.stringify([{ ref: 'refs/tags/mobile-v0.1.2' }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith('/releases/tags/mobile-v0.1.2')) {
        return new Response(
          JSON.stringify({
            tag_name: 'mobile-v0.1.2',
            draft: false,
            prerelease: true,
            assets: [
              {
                name: 'tidehand-mobile-0.1.2-android-preview.apk',
                browser_download_url:
                  'https://github.com/FiftySea-Labs/tidehand/releases/download/mobile-v0.1.2/tidehand-mobile-0.1.2-android-preview.apk',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('Not Found', { status: 404 });
    }) as typeof fetch;

    const viaMatchingRefs = await resolveLatestAndroidApk(matchingRefsMockFetch);
    assert.equal(viaMatchingRefs.fallback, false);
    assert.equal(
      viaMatchingRefs.url,
      'https://github.com/FiftySea-Labs/tidehand/releases/download/mobile-v0.1.2/tidehand-mobile-0.1.2-android-preview.apk',
    );
  });

  it('cancels non-2xx upstream bodies, falls through to Tier 2B-2 releases scan, and short-circuits on 403/429 rate limits', async () => {
    let canceledCount = 0;
    const makeTrackedErrorResponse = (status: number): Response => {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(`error ${status}`));
          controller.close();
        },
        cancel() {
          canceledCount += 1;
        },
      });
      return new Response(stream, { status });
    };

    // Tier 1, Tier 2A, and Tier 2B-1 return non-2xx (non-rate-limit) -> bodies canceled, falls through to Tier 2B-2.
    const tier2b2Fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('.git/git-upload-pack')) return makeTrackedErrorResponse(503);
      if (url.endsWith('/releases.atom')) return makeTrackedErrorResponse(502);
      if (url.includes('/git/matching-refs/tags/mobile-v')) return makeTrackedErrorResponse(500);
      if (url.includes('/releases?per_page=100')) {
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
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return makeTrackedErrorResponse(404);
    }) as typeof fetch;

    const viaTier2b2 = await resolveLatestAndroidApk(tier2b2Fetch);
    assert.equal(viaTier2b2.fallback, false);
    assert.equal(
      viaTier2b2.url,
      'https://github.com/FiftySea-Labs/tidehand/releases/download/mobile-v0.1.2/tidehand-mobile-0.1.2-android-production-apk.apk',
    );
    assert.equal(canceledCount, 3);

    // Tier 2B-1: newer prerelease tag + older stable tag -> prefers stable production APK.
    const tier2b1MixedFetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('.git/git-upload-pack') || url.endsWith('/releases.atom')) {
        return new Response('err', { status: 503 });
      }
      if (url.includes('/git/matching-refs/tags/mobile-v')) {
        return new Response(JSON.stringify([{ ref: 'refs/tags/mobile-v0.1.3' }, { ref: 'refs/tags/mobile-v0.1.2' }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith('/releases/tags/mobile-v0.1.3')) {
        return new Response(
          JSON.stringify({
            tag_name: 'mobile-v0.1.3',
            draft: false,
            prerelease: true,
            assets: [
              {
                name: 'tidehand-mobile-0.1.3-android-preview.apk',
                browser_download_url:
                  'https://github.com/FiftySea-Labs/tidehand/releases/download/mobile-v0.1.3/tidehand-mobile-0.1.3-android-preview.apk',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/releases/tags/mobile-v0.1.2')) {
        return new Response(
          JSON.stringify({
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
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('Not Found', { status: 404 });
    }) as typeof fetch;

    const viaMixed2b1 = await resolveLatestAndroidApk(tier2b1MixedFetch);
    assert.equal(viaMixed2b1.fallback, false);
    assert.equal(
      viaMixed2b1.url,
      'https://github.com/FiftySea-Labs/tidehand/releases/download/mobile-v0.1.2/tidehand-mobile-0.1.2-android-production-apk.apk',
    );

    // Tier 2B-1 rate limit (429) must stop probing remaining tags and skip Tier 2B-2.
    const calledUrls: string[] = [];
    const rateLimitedFetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calledUrls.push(url);
      if (url.endsWith('.git/git-upload-pack') || url.endsWith('/releases.atom')) {
        return new Response('err', { status: 503 });
      }
      if (url.includes('/git/matching-refs/tags/mobile-v')) {
        return new Response(JSON.stringify([{ ref: 'refs/tags/mobile-v0.1.4' }, { ref: 'refs/tags/mobile-v0.1.3' }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith('/releases/tags/mobile-v0.1.4')) {
        return new Response('Rate limited', { status: 429 });
      }
      return new Response('Unexpected', { status: 500 });
    }) as typeof fetch;

    const rateLimited = await resolveLatestAndroidApk(rateLimitedFetch);
    assert.equal(rateLimited.fallback, true);
    assert.equal(rateLimited.url, RELEASES_URL);
    assert.equal(
      calledUrls.some((u) => u.endsWith('/releases/tags/mobile-v0.1.3') || u.includes('/releases?per_page=100')),
      false,
    );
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

    // Mixed assets on the same release: always prefer production-apk over staging preview APK.
    const mixedAssetsRelease: GitHubReleaseRecord = {
      tag_name: 'mobile-v0.1.2',
      draft: false,
      prerelease: true,
      assets: [
        {
          name: 'tidehand-mobile-0.1.2-android-preview.apk',
          browser_download_url:
            'https://github.com/FiftySea-Labs/tidehand/releases/download/mobile-v0.1.2/tidehand-mobile-0.1.2-android-preview.apk',
        },
        {
          name: 'tidehand-mobile-0.1.2-android-production-apk.apk',
          browser_download_url:
            'https://github.com/FiftySea-Labs/tidehand/releases/download/mobile-v0.1.2/tidehand-mobile-0.1.2-android-production-apk.apk',
        },
      ],
    };
    assert.equal(
      selectAndroidApkFromApi([mixedAssetsRelease]),
      'https://github.com/FiftySea-Labs/tidehand/releases/download/mobile-v0.1.2/tidehand-mobile-0.1.2-android-production-apk.apk',
    );

    // Cross-tag preference: a newer preview-only tag must not hijack users away from an older production-apk tag.
    const crossTagMockFetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('.git/git-upload-pack')) {
        return new Response(
          [
            '00453506091b991d173fa0784636e158feac55fc601c refs/tags/mobile-v0.1.2',
            '00453506091b991d173fa0784636e158feac55fc601c refs/tags/mobile-v0.1.3',
            '0000',
          ].join('\n'),
          { status: 200 },
        );
      }
      if (url.endsWith('/releases/expanded_assets/mobile-v0.1.3')) {
        return new Response(
          '<a href="/FiftySea-Labs/tidehand/releases/download/mobile-v0.1.3/tidehand-mobile-0.1.3-android-preview.apk">Preview</a>',
          { status: 200 },
        );
      }
      if (url.endsWith('/releases/expanded_assets/mobile-v0.1.2')) {
        return new Response(
          '<a href="/FiftySea-Labs/tidehand/releases/download/mobile-v0.1.2/tidehand-mobile-0.1.2-android-production-apk.apk">Prod</a>',
          { status: 200 },
        );
      }
      return new Response('Not Found', { status: 404 });
    }) as typeof fetch;

    const crossTag = await resolveLatestAndroidApk(crossTagMockFetch);
    assert.equal(crossTag.fallback, false);
    assert.equal(
      crossTag.url,
      'https://github.com/FiftySea-Labs/tidehand/releases/download/mobile-v0.1.2/tidehand-mobile-0.1.2-android-production-apk.apk',
    );

    const fallback = await resolveLatestAndroidApk((async () => new Response('err', { status: 503 })) as typeof fetch);
    assert.equal(fallback.url, RELEASES_URL);
    assert.equal(fallback.fallback, true);
  });

  it('resolves Windows installer via latest.yml, Atom fallback, API fallback, and zero-404 fail-safe', async () => {
    let apiCalls = 0;
    const atomMockFetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/releases/latest/download/latest.yml')) {
        return new Response('Not Found', { status: 404 });
      }
      if (url.endsWith('/releases.atom')) {
        return new Response(SAMPLE_RELEASES_ATOM, { status: 200 });
      }
      if (url.endsWith('/releases/download/v0.2.4/latest.yml')) {
        return new Response(SAMPLE_LATEST_WIN_YML, { status: 200 });
      }
      if (url.includes('api.github.com')) {
        apiCalls += 1;
        return new Response('Rate limited', { status: 403 });
      }
      return new Response('Unexpected', { status: 500 });
    }) as typeof fetch;

    const viaAtom = await resolveLatestWindowsRelease(atomMockFetch);
    assert.equal(viaAtom.source, 'atom');
    assert.equal(viaAtom.tag, 'v0.2.4');
    assert.equal(apiCalls, 0);
    assert.equal(
      viaAtom.winX64Url,
      'https://github.com/FiftySea-Labs/tidehand/releases/download/v0.2.4/TideHand-0.2.4-win-x64.exe',
    );

    const apiWin = selectWindowsReleaseFromApi([
      {
        tag_name: 'v0.2.5',
        draft: false,
        prerelease: false,
        assets: [
          {
            name: 'TideHand-0.2.5-win-x64.exe',
            browser_download_url:
              'https://github.com/FiftySea-Labs/tidehand/releases/download/v0.2.5/TideHand-0.2.5-win-x64.exe',
          },
        ],
      },
    ]);
    assert.ok(apiWin);
    assert.equal(
      apiWin.winX64Url,
      'https://github.com/FiftySea-Labs/tidehand/releases/download/v0.2.5/TideHand-0.2.5-win-x64.exe',
    );

    const failSafe = await resolveLatestWindowsRelease(
      (async () => new Response('err', { status: 503 })) as typeof fetch,
    );
    assert.equal(failSafe.source, 'fallback');
    assert.equal(failSafe.winX64Url, LATEST_RELEASE_URL);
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

describe('site release resolver — Worker HTTP routes & decoupled caching', () => {
  it('routes /download/* with 302 Found, decoupled client Cache-Control even on Cloudflare 14400s HIT, case-insensitivity, HEAD & 405', async () => {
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
      if (url.endsWith('latest.yml')) {
        const res = new Response(SAMPLE_LATEST_WIN_YML, { status: 200 });
        Object.defineProperty(res, 'url', {
          value: 'https://github.com/FiftySea-Labs/tidehand/releases/download/v0.2.4/latest.yml',
        });
        return res;
      }
      if (url.endsWith('.git/git-upload-pack')) {
        return new Response('00453506091b991d173fa0784636e158feac55fc601c refs/tags/mobile-v0.1.2\n0000', {
          status: 200,
        });
      }
      if (url.endsWith('/releases/expanded_assets/mobile-v0.1.2')) {
        return new Response(SAMPLE_EXPANDED_ASSETS_HTML, { status: 200 });
      }
      return new Response('Not Found', { status: 404 });
    }) as typeof fetch;

    // Simulate Cloudflare's 4-hour Browser Cache TTL inflation on cache HIT
    const cache = createMemoryCache({ simulateCloudflareBrowserTtlInflation: true });

    // Apple Silicon DMG redirect (MISS -> stores 300s edge TTL, sends no-store to client)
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
    assert.equal(armRes.headers.get('Cache-Control'), CLIENT_DOWNLOAD_CACHE_CONTROL);
    assert.equal(
      cache.getStoredHeader('https://tidehand.app/download/mac-arm64', 'Cache-Control'),
      `public, s-maxage=${EDGE_CACHE_TTL_SECONDS}, max-age=${EDGE_CACHE_TTL_SECONDS}`,
    );
    assert.equal(manifestCalls, 1);

    // Second request (case-insensitive alias /download/Mac with HEAD) hits inflated edge cache
    // but MUST still return CLIENT_DOWNLOAD_CACHE_CONTROL (never max-age=14400)
    const armCachedHead = await handleWorkerRequest(
      new Request('https://tidehand.app/download/Mac', { method: 'HEAD' }),
      {},
      { fetchImpl: mockFetch, edgeCache: cache },
    );
    assert.equal(armCachedHead.status, 302);
    assert.equal(armCachedHead.headers.get('Cache-Control'), CLIENT_DOWNLOAD_CACHE_CONTROL);
    assert.equal(manifestCalls, 1);
    assert.equal(await armCachedHead.text(), '');

    // Intel DMG redirect (mixed case)
    const intelRes = await handleWorkerRequest(
      new Request('https://tidehand.app/download/MAC-X64'),
      {},
      { fetchImpl: mockFetch, edgeCache: cache },
    );
    assert.equal(intelRes.status, 302);
    assert.equal(
      intelRes.headers.get('Location'),
      'https://github.com/FiftySea-Labs/tidehand/releases/download/v0.2.4/TideHand-0.2.4-mac-x64.dmg',
    );

    // Windows EXE redirect (aliases /download/win, /download/win-x64, /download/windows)
    const winRes = await handleWorkerRequest(
      new Request('https://tidehand.app/download/Windows'),
      {},
      { fetchImpl: mockFetch, edgeCache: cache },
    );
    assert.equal(winRes.status, 302);
    assert.equal(
      winRes.headers.get('Location'),
      'https://github.com/FiftySea-Labs/tidehand/releases/download/v0.2.4/TideHand-0.2.4-win-x64.exe',
    );
    assert.equal(winRes.headers.get('Cache-Control'), CLIENT_DOWNLOAD_CACHE_CONTROL);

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

    // Case-insensitive iOS TestFlight redirect
    const iosRes = await handleWorkerRequest(
      new Request('https://tidehand.app/download/iOS'),
      {},
      { fetchImpl: mockFetch, edgeCache: cache },
    );
    assert.equal(iosRes.status, 302);
    assert.equal(iosRes.headers.get('Location'), TESTFLIGHT_URL);
    assert.equal(iosRes.headers.get('Cache-Control'), CLIENT_DOWNLOAD_CACHE_CONTROL);

    // Android APK redirect (MISS + Cloudflare-inflated HIT must both return no-store)
    const androidMiss = await handleWorkerRequest(
      new Request('https://tidehand.app/download/android'),
      {},
      { fetchImpl: mockFetch, edgeCache: cache },
    );
    assert.equal(androidMiss.status, 302);
    assert.equal(
      androidMiss.headers.get('Location'),
      'https://github.com/FiftySea-Labs/tidehand/releases/download/mobile-v0.1.2/tidehand-mobile-0.1.2-android-preview.apk',
    );
    assert.equal(androidMiss.headers.get('Cache-Control'), CLIENT_DOWNLOAD_CACHE_CONTROL);
    assert.equal(
      cache.getStoredHeader('https://tidehand.app/download/android', 'Cache-Control'),
      `public, s-maxage=${EDGE_CACHE_TTL_SECONDS}, max-age=${EDGE_CACHE_TTL_SECONDS}`,
    );

    const androidHit = await handleWorkerRequest(
      new Request('https://tidehand.app/download/Android', { method: 'HEAD' }),
      {},
      { fetchImpl: mockFetch, edgeCache: cache },
    );
    assert.equal(androidHit.status, 302);
    assert.equal(
      androidHit.headers.get('Location'),
      'https://github.com/FiftySea-Labs/tidehand/releases/download/mobile-v0.1.2/tidehand-mobile-0.1.2-android-preview.apk',
    );
    assert.equal(androidHit.headers.get('Cache-Control'), CLIENT_DOWNLOAD_CACHE_CONTROL);

    // /api/release MISS + HIT (even when cache HIT has inflated max-age=14400)
    const apiMiss = await handleWorkerRequest(
      new Request('https://tidehand.app/api/release'),
      {},
      { fetchImpl: mockFetch, edgeCache: cache },
    );
    assert.equal(apiMiss.status, 200);
    assert.equal(apiMiss.headers.get('Cache-Control'), CLIENT_API_CACHE_CONTROL);
    const body = (await apiMiss.json()) as {
      ok: boolean;
      tag: string;
      downloads: { ios: string; macArm64: string; winX64: string };
    };
    assert.equal(body.ok, true);
    assert.equal(body.tag, 'v0.2.4');
    assert.equal(body.downloads.ios, TESTFLIGHT_URL);
    assert.equal(body.downloads.winX64, '/download/win-x64');

    const apiHit = await handleWorkerRequest(
      new Request('https://tidehand.app/API/RELEASE'),
      {},
      { fetchImpl: mockFetch, edgeCache: cache },
    );
    assert.equal(apiHit.status, 200);
    assert.equal(apiHit.headers.get('Cache-Control'), CLIENT_API_CACHE_CONTROL);
    assert.equal(((await apiHit.json()) as { tag: string }).tag, 'v0.2.4');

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

  it('stores 60s edge TTL on upstream fallback while keeping client Cache-Control no-cache', async () => {
    const failingFetch = (async () => {
      throw new Error('network down');
    }) as typeof fetch;
    const cache = createMemoryCache({ simulateCloudflareBrowserTtlInflation: true });

    const res = await handleWorkerRequest(
      new Request('https://tidehand.app/api/release'),
      {},
      { fetchImpl: failingFetch, edgeCache: cache },
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Cache-Control'), CLIENT_API_CACHE_CONTROL);
    assert.equal(
      cache.getStoredHeader('https://tidehand.app/api/release', 'Cache-Control'),
      `public, s-maxage=${FALLBACK_CACHE_TTL_SECONDS}, max-age=${FALLBACK_CACHE_TTL_SECONDS}`,
    );
    const body = (await res.json()) as { ok: boolean; fallback: boolean; releaseUrl: string };
    assert.equal(body.ok, false);
    assert.equal(body.fallback, true);
    assert.equal(body.releaseUrl, LATEST_RELEASE_URL);

    // /download/android full upstream failure stores 60s edge TTL while keeping client no-store.
    const androidFallbackRes = await handleWorkerRequest(
      new Request('https://tidehand.app/download/android'),
      {},
      { fetchImpl: failingFetch, edgeCache: cache },
    );
    assert.equal(androidFallbackRes.status, 302);
    assert.equal(androidFallbackRes.headers.get('Location'), RELEASES_URL);
    assert.equal(androidFallbackRes.headers.get('Cache-Control'), CLIENT_DOWNLOAD_CACHE_CONTROL);
    assert.equal(
      cache.getStoredHeader('https://tidehand.app/download/android', 'Cache-Control'),
      `public, s-maxage=${FALLBACK_CACHE_TTL_SECONDS}, max-age=${FALLBACK_CACHE_TTL_SECONDS}`,
    );
  });
});

describe('landing page release constants & TestFlight guardrails', () => {
  it('points TestFlight to the official invite URL, detects iPadOS 13+, and gates local fallback strictly on 404', () => {
    assert.equal(TESTFLIGHT_URL, 'https://testflight.apple.com/join/YjJfxQmq');

    const rootDir = resolve(import.meta.dirname, '..');
    const matrixSource = readFileSync(resolve(rootDir, 'apps/site/src/components/islands/DownloadMatrix.tsx'), 'utf8');
    const copySource = readFileSync(resolve(rootDir, 'apps/site/src/data/copy.ts'), 'utf8');

    assert.match(matrixSource, /TESTFLIGHT_URL/);
    assert.match(matrixSource, /DOWNLOAD_ROUTES\.macArm64/);
    assert.match(matrixSource, /DOWNLOAD_ROUTES\.macX64/);
    assert.match(matrixSource, /DOWNLOAD_ROUTES\.winX64/);
    assert.match(matrixSource, /DOWNLOAD_ROUTES\.sha256/);
    assert.match(matrixSource, /navigator\.maxTouchPoints\s*>\s*1/);
    assert.match(matrixSource, /r\.status\s*===\s*404/);
    assert.match(matrixSource, /x86_64/);
    assert.doesNotMatch(matrixSource, /createSignal\(['"]v0\./);
    assert.doesNotMatch(matrixSource, /\/download\/SHA256SUMS\.txt/);
    assert.match(copySource, /TESTFLIGHT_URL/);
    assert.doesNotMatch(copySource, /on your Mac\./i);
    assert.doesNotMatch(copySource, /运行在你 Mac 本机/);
    assert.doesNotMatch(copySource, /Download for macOS/);
    assert.doesNotMatch(copySource, /下载 macOS 正式版/);
  });
});
