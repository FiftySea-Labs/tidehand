/**
 * Pure release resolution and edge routing logic for TideHand's landing page Worker.
 *
 * Resolution cascade for macOS installers:
 *   1. Primary: `github.com/.../releases/latest/download/latest-mac.yml`
 *      (standard GitHub web redirect, exempt from unauthenticated `api.github.com` 60 req/hr limits).
 *   2. Secondary: `api.github.com/repos/.../releases?per_page=15` scanning for the newest
 *      stable non-draft, non-prerelease release containing macOS `.dmg` assets
 *      (guards against non-desktop releases accidentally marked as GitHub Latest).
 *   3. Tertiary fail-safe: `https://github.com/FiftySea-Labs/tidehand/releases/latest`
 *      (guarantees zero 404/500 responses even during upstream outages).
 */

import {
  GITHUB_RELEASES_API_URL,
  GITHUB_REPO,
  LATEST_MAC_MANIFEST_URL,
  LATEST_RELEASE_URL,
  RELEASES_URL,
  TESTFLIGHT_URL,
  type ReleaseApiPayload,
} from '../src/data/releases';

export const EDGE_CACHE_TTL_SECONDS = 300;
export const FALLBACK_CACHE_TTL_SECONDS = 60;
const UPSTREAM_TIMEOUT_MS = 4500;

const DOWNLOAD_ORIGIN_PREFIX = `https://github.com/${GITHUB_REPO}/releases/download/`;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const SAFE_TAG_RE = /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const SAFE_DMG_NAME_RE = /^[A-Za-z0-9._-]+\.dmg$/;

export interface GitHubReleaseAsset {
  name: string;
  browser_download_url: string;
}

export interface GitHubReleaseRecord {
  tag_name?: string;
  html_url?: string;
  draft?: boolean;
  prerelease?: boolean;
  published_at?: string;
  assets?: GitHubReleaseAsset[];
}

export interface ResolvedDesktopRelease {
  source: 'manifest' | 'api' | 'fallback';
  version: string | null;
  tag: string | null;
  releaseDate: string | null;
  releaseUrl: string;
  macArm64Url: string;
  macX64Url: string;
  sha256Url: string;
}

export interface ResolveOptions {
  githubToken?: string;
  timeoutMs?: number;
}

export interface AssetsBinding {
  fetch(request: Request): Promise<Response>;
}

export interface SiteWorkerEnv {
  ASSETS?: AssetsBinding;
  GITHUB_TOKEN?: string;
}

export interface EdgeCacheLike {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
}

export interface WorkerRuntimeDeps {
  fetchImpl?: typeof fetch;
  edgeCache?: EdgeCacheLike;
  waitUntil?: (promise: Promise<unknown>) => void;
}

function stripQuotes(raw: string): string {
  const trimmed = raw.trim();
  if ((trimmed.startsWith("'") && trimmed.endsWith("'")) || (trimmed.startsWith('"') && trimmed.endsWith('"'))) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function isSafeDownloadUrl(url: string | undefined): url is string {
  return typeof url === 'string' && url.startsWith(DOWNLOAD_ORIGIN_PREFIX) && !url.includes('..');
}

function buildAssetUrl(tag: string, filename: string): string {
  return `${DOWNLOAD_ORIGIN_PREFIX}${encodeURIComponent(tag)}/${encodeURIComponent(filename)}`;
}

function extractTagFromManifestUrl(finalUrl?: string): string | null {
  if (!finalUrl) return null;
  const match = finalUrl.match(/\/releases\/download\/([^/?#]+)\/latest-mac\.yml(?:[?#]|$)/i);
  if (!match?.[1]) return null;
  const candidate = decodeURIComponent(match[1]);
  return SAFE_TAG_RE.test(candidate) ? candidate : null;
}

/**
 * Parse electron-builder's `latest-mac.yml` manifest without external YAML dependencies.
 */
export function parseLatestMacYaml(yamlText: string, finalUrl?: string): ResolvedDesktopRelease | null {
  if (!yamlText || yamlText.length > 64 * 1024) return null;

  let version: string | null = null;
  let releaseDate: string | null = null;
  const dmgNames: string[] = [];

  for (const rawLine of yamlText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    if (version === null) {
      const versionMatch = line.match(/^version:\s*(.+)$/);
      if (versionMatch?.[1]) {
        const candidate = stripQuotes(versionMatch[1]);
        if (SEMVER_RE.test(candidate)) {
          version = candidate;
        }
        continue;
      }
    }

    if (releaseDate === null) {
      const dateMatch = line.match(/^releaseDate:\s*(.+)$/);
      if (dateMatch?.[1]) {
        releaseDate = stripQuotes(dateMatch[1]) || null;
        continue;
      }
    }

    const fileUrlMatch = line.match(/^(?:-\s*)?(?:url|path):\s*(.+)$/);
    if (fileUrlMatch?.[1]) {
      const candidate = stripQuotes(fileUrlMatch[1]);
      if (SAFE_DMG_NAME_RE.test(candidate) && !dmgNames.includes(candidate)) {
        dmgNames.push(candidate);
      }
    }
  }

  if (!version) return null;

  const tag = extractTagFromManifestUrl(finalUrl) ?? `v${version}`;
  if (!SAFE_TAG_RE.test(tag)) return null;

  const armDmg = dmgNames.find((name) => /arm64/i.test(name));
  const x64Dmg = dmgNames.find((name) => /(?:x64|intel|x86_64)/i.test(name));
  if (!armDmg && !x64Dmg) return null;

  const releaseUrl = `${RELEASES_URL}/tag/${encodeURIComponent(tag)}`;
  return {
    source: 'manifest',
    version,
    tag,
    releaseDate,
    releaseUrl,
    macArm64Url: armDmg ? buildAssetUrl(tag, armDmg) : releaseUrl,
    macX64Url: x64Dmg ? buildAssetUrl(tag, x64Dmg) : releaseUrl,
    sha256Url: buildAssetUrl(tag, 'SHA256SUMS.txt'),
  };
}

/**
 * Select the newest stable Desktop release with macOS `.dmg` assets from GitHub Releases API records.
 */
export function selectDesktopReleaseFromApi(releases: GitHubReleaseRecord[]): ResolvedDesktopRelease | null {
  if (!Array.isArray(releases)) return null;

  for (const rel of releases) {
    if (rel.draft || rel.prerelease) continue;
    const tag = typeof rel.tag_name === 'string' ? rel.tag_name.trim() : '';
    if (!SAFE_TAG_RE.test(tag)) continue;

    const assets = Array.isArray(rel.assets) ? rel.assets : [];
    const arm = assets.find(
      (a) =>
        typeof a.name === 'string' &&
        a.name.endsWith('.dmg') &&
        /arm64/i.test(a.name) &&
        isSafeDownloadUrl(a.browser_download_url),
    );
    const x64 = assets.find(
      (a) =>
        typeof a.name === 'string' &&
        a.name.endsWith('.dmg') &&
        /(?:x64|intel|x86_64)/i.test(a.name) &&
        isSafeDownloadUrl(a.browser_download_url),
    );
    if (!arm && !x64) continue;

    const sha256 = assets.find(
      (a) =>
        typeof a.name === 'string' && /^SHA256SUMS(\.txt)?$/i.test(a.name) && isSafeDownloadUrl(a.browser_download_url),
    );
    const releaseUrl = `${RELEASES_URL}/tag/${encodeURIComponent(tag)}`;
    return {
      source: 'api',
      version: tag.replace(/^v/, ''),
      tag,
      releaseDate: typeof rel.published_at === 'string' ? rel.published_at : null,
      releaseUrl,
      macArm64Url: arm ? arm.browser_download_url : releaseUrl,
      macX64Url: x64 ? x64.browser_download_url : releaseUrl,
      sha256Url: sha256 ? sha256.browser_download_url : releaseUrl,
    };
  }

  return null;
}

/**
 * Select the newest Android APK asset from GitHub Releases API records.
 * Prefers stable non-prerelease mobile releases first, then falls back to preview mobile releases.
 */
export function selectAndroidApkFromApi(releases: GitHubReleaseRecord[]): string | null {
  if (!Array.isArray(releases)) return null;

  const findApk = (allowPrerelease: boolean): string | null => {
    for (const rel of releases) {
      if (rel.draft) continue;
      if (!allowPrerelease && rel.prerelease) continue;
      const assets = Array.isArray(rel.assets) ? rel.assets : [];
      const apk = assets.find(
        (a) => typeof a.name === 'string' && a.name.endsWith('.apk') && isSafeDownloadUrl(a.browser_download_url),
      );
      if (apk) return apk.browser_download_url;
    }
    return null;
  };

  return findApk(false) ?? findApk(true);
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function buildGithubApiHeaders(githubToken?: string): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'TideHand-Site/1.0',
  };
  if (githubToken) {
    headers.Authorization = `Bearer ${githubToken}`;
  }
  return headers;
}

export function fallbackDesktopRelease(): ResolvedDesktopRelease {
  return {
    source: 'fallback',
    version: null,
    tag: null,
    releaseDate: null,
    releaseUrl: LATEST_RELEASE_URL,
    macArm64Url: LATEST_RELEASE_URL,
    macX64Url: LATEST_RELEASE_URL,
    sha256Url: LATEST_RELEASE_URL,
  };
}

export async function resolveLatestDesktopRelease(
  fetchImpl: typeof fetch = fetch,
  options: ResolveOptions = {},
): Promise<ResolvedDesktopRelease> {
  const timeoutMs = options.timeoutMs ?? UPSTREAM_TIMEOUT_MS;

  // Tier 1: Direct GitHub web manifest (immune to REST API 60 req/hr limit).
  try {
    const res = await fetchWithTimeout(
      fetchImpl,
      LATEST_MAC_MANIFEST_URL,
      {
        headers: { 'User-Agent': 'TideHand-Site/1.0' },
        redirect: 'follow',
      },
      timeoutMs,
    );
    if (res.ok) {
      const yaml = await res.text();
      const parsed = parseLatestMacYaml(yaml, res.url || LATEST_MAC_MANIFEST_URL);
      if (parsed) return parsed;
    }
  } catch {
    // Fall through to Tier 2.
  }

  // Tier 2: GitHub Releases API scan (protects against non-desktop releases marked as Latest).
  try {
    const res = await fetchWithTimeout(
      fetchImpl,
      GITHUB_RELEASES_API_URL,
      {
        headers: buildGithubApiHeaders(options.githubToken),
      },
      timeoutMs,
    );
    if (res.ok) {
      const records = (await res.json()) as GitHubReleaseRecord[];
      const selected = selectDesktopReleaseFromApi(records);
      if (selected) return selected;
    }
  } catch {
    // Fall through to Tier 3.
  }

  // Tier 3: Zero-404 fail-safe redirect to GitHub's latest release page.
  return fallbackDesktopRelease();
}

export async function resolveLatestAndroidApk(
  fetchImpl: typeof fetch = fetch,
  options: ResolveOptions = {},
): Promise<{ url: string; fallback: boolean }> {
  const timeoutMs = options.timeoutMs ?? UPSTREAM_TIMEOUT_MS;
  try {
    const res = await fetchWithTimeout(
      fetchImpl,
      GITHUB_RELEASES_API_URL,
      {
        headers: buildGithubApiHeaders(options.githubToken),
      },
      timeoutMs,
    );
    if (res.ok) {
      const records = (await res.json()) as GitHubReleaseRecord[];
      const apkUrl = selectAndroidApkFromApi(records);
      if (apkUrl) {
        return { url: apkUrl, fallback: false };
      }
    }
  } catch {
    // Fall through to GitHub Releases list.
  }
  return { url: RELEASES_URL, fallback: true };
}

function withSecurityHeaders(headers: HeadersInit): Headers {
  const h = new Headers(headers);
  h.set('X-Content-Type-Options', 'nosniff');
  h.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  return h;
}

function redirect302(location: string, maxAgeSeconds: number): Response {
  return new Response(null, {
    status: 302,
    headers: withSecurityHeaders({
      Location: location,
      'Cache-Control': `public, max-age=${maxAgeSeconds}`,
    }),
  });
}

function normalizePath(pathname: string): string {
  if (pathname.length > 1 && pathname.endsWith('/')) {
    return pathname.slice(0, -1);
  }
  return pathname;
}

async function respondWithEdgeCache(
  request: Request,
  cacheKeyPath: string,
  deps: WorkerRuntimeDeps,
  compute: () => Promise<Response>,
): Promise<Response> {
  const edgeCache = deps.edgeCache;
  const cacheUrl = new URL(request.url);
  cacheUrl.pathname = cacheKeyPath;
  cacheUrl.search = '';
  const cacheKey = new Request(cacheUrl.toString(), { method: 'GET' });

  if (edgeCache) {
    try {
      const cached = await edgeCache.match(cacheKey);
      if (cached) {
        if (request.method === 'HEAD') {
          return new Response(null, { status: cached.status, headers: cached.headers });
        }
        return cached;
      }
    } catch {
      // Ignore cache read failure and compute live response.
    }
  }

  const response = await compute();

  if (edgeCache) {
    const toStore = response.clone();
    const putPromise = edgeCache.put(cacheKey, toStore).catch(() => {});
    if (deps.waitUntil) {
      deps.waitUntil(putPromise);
    } else {
      await putPromise;
    }
  }

  if (request.method === 'HEAD') {
    return new Response(null, { status: response.status, headers: response.headers });
  }
  return response;
}

export async function handleWorkerRequest(
  request: Request,
  env: SiteWorkerEnv,
  deps: WorkerRuntimeDeps = {},
): Promise<Response> {
  const url = new URL(request.url);
  const path = normalizePath(url.pathname);
  const fetchImpl = deps.fetchImpl ?? fetch;
  const resolveOpts: ResolveOptions = { githubToken: env.GITHUB_TOKEN };

  const isManagedRoute = path === '/api/release' || path === '/download' || path.startsWith('/download/');

  if (isManagedRoute && request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method Not Allowed', {
      status: 405,
      headers: withSecurityHeaders({
        Allow: 'GET, HEAD',
        'Cache-Control': 'no-store',
      }),
    });
  }

  if (path === '/download') {
    return redirect302('/#download', EDGE_CACHE_TTL_SECONDS);
  }

  if (path === '/download/ios' || path === '/download/testflight') {
    return redirect302(TESTFLIGHT_URL, EDGE_CACHE_TTL_SECONDS);
  }

  if (
    path === '/download/mac' ||
    path === '/download/mac-arm64' ||
    path === '/download/mac-x64' ||
    path === '/download/mac-intel' ||
    path === '/download/sha256'
  ) {
    const canonicalKey =
      path === '/download/mac' ? '/download/mac-arm64' : path === '/download/mac-intel' ? '/download/mac-x64' : path;

    return respondWithEdgeCache(request, canonicalKey, deps, async () => {
      const release = await resolveLatestDesktopRelease(fetchImpl, resolveOpts);
      const ttl = release.source === 'fallback' ? FALLBACK_CACHE_TTL_SECONDS : EDGE_CACHE_TTL_SECONDS;
      const target =
        canonicalKey === '/download/mac-x64'
          ? release.macX64Url
          : canonicalKey === '/download/sha256'
            ? release.sha256Url
            : release.macArm64Url;
      return redirect302(target, ttl);
    });
  }

  if (path === '/download/android') {
    return respondWithEdgeCache(request, '/download/android', deps, async () => {
      const android = await resolveLatestAndroidApk(fetchImpl, resolveOpts);
      const ttl = android.fallback ? FALLBACK_CACHE_TTL_SECONDS : EDGE_CACHE_TTL_SECONDS;
      return redirect302(android.url, ttl);
    });
  }

  if (path === '/api/release') {
    return respondWithEdgeCache(request, '/api/release', deps, async () => {
      const release = await resolveLatestDesktopRelease(fetchImpl, resolveOpts);
      const ttl = release.source === 'fallback' ? FALLBACK_CACHE_TTL_SECONDS : EDGE_CACHE_TTL_SECONDS;
      const payload: ReleaseApiPayload = {
        ok: release.source !== 'fallback',
        fallback: release.source === 'fallback',
        source: release.source,
        version: release.version,
        tag: release.tag,
        releaseDate: release.releaseDate,
        releaseUrl: release.releaseUrl,
        downloads: {
          macArm64: release.macArm64Url,
          macX64: release.macX64Url,
          sha256: release.sha256Url,
          ios: TESTFLIGHT_URL,
          android: '/download/android',
        },
      };
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: withSecurityHeaders({
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': `public, max-age=${ttl}`,
        }),
      });
    });
  }

  if (env.ASSETS) {
    return env.ASSETS.fetch(request);
  }

  return new Response('Not Found', {
    status: 404,
    headers: withSecurityHeaders({ 'Cache-Control': 'no-store' }),
  });
}
