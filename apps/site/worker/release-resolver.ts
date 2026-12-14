/**
 * Pure release resolution and edge routing logic for TideHand's landing page Worker.
 *
 * Resolution cascade for macOS installers:
 *   1. Primary: `github.com/.../releases/latest/download/latest-mac.yml`
 *      (standard GitHub web redirect, exempt from unauthenticated `api.github.com` 60 req/hr limits).
 *   2. Secondary A: `github.com/.../releases.atom` -> newest stable desktop SemVer tag `vX.Y.Z`
 *      -> `releases/download/<tag>/latest-mac.yml` (zero REST API rate limit, guards against
 *      non-desktop releases accidentally marked as GitHub Latest).
 *   3. Secondary B: `api.github.com/repos/.../releases?per_page=15` scanning for the newest
 *      stable non-draft, non-prerelease release containing macOS `.dmg` assets.
 *   4. Tertiary fail-safe: `https://github.com/FiftySea-Labs/tidehand/releases/latest`
 *      (guarantees zero 404/500 responses even during upstream outages).
 *
 * Caching invariant:
 *   Edge cache TTL (`caches.default`) is strictly decoupled from client `Cache-Control`.
 *   Cloudflare's default Browser Cache TTL (4h / 14400s) can inflate cached `max-age` on
 *   `edgeCache.match()`, so every response returned to clients (both HIT and MISS) explicitly
 *   rewrites client `Cache-Control` (`no-store` for `/download/*`, `no-cache` for `/api/release`).
 */

import {
  GITHUB_RELEASES_API_URL,
  GITHUB_REPO,
  LATEST_MAC_MANIFEST_URL,
  LATEST_RELEASE_URL,
  LATEST_WIN_MANIFEST_URL,
  RELEASES_ATOM_URL,
  RELEASES_URL,
  TESTFLIGHT_URL,
  type ReleaseApiPayload,
} from '../src/data/releases';

export const EDGE_CACHE_TTL_SECONDS = 300;
export const FALLBACK_CACHE_TTL_SECONDS = 60;
export const CLIENT_DOWNLOAD_CACHE_CONTROL = 'no-store';
export const CLIENT_API_CACHE_CONTROL = 'no-cache';
const UPSTREAM_TIMEOUT_MS = 4500;

const DOWNLOAD_ORIGIN_PREFIX = `https://github.com/${GITHUB_REPO}/releases/download/`;
const DOWNLOAD_PATH_PREFIX = `/${GITHUB_REPO}/releases/download/`;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const SAFE_TAG_RE = /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const STABLE_DESKTOP_TAG_RE = /^v\d+\.\d+\.\d+$/;
const STABLE_MOBILE_TAG_RE = /^mobile-v\d+\.\d+\.\d+$/;
const ANY_MOBILE_TAG_RE = /^mobile-v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const SAFE_DMG_NAME_RE = /^[A-Za-z0-9._-]+\.dmg$/;
const SAFE_EXE_NAME_RE = /^[A-Za-z0-9._-]+\.exe$/;
const SAFE_APK_NAME_RE = /^[A-Za-z0-9._-]+\.apk$/;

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
  source: 'manifest' | 'atom' | 'api' | 'fallback';
  version: string | null;
  tag: string | null;
  releaseDate: string | null;
  releaseUrl: string;
  macArm64Url: string;
  macX64Url: string;
  sha256Url: string;
}

export interface ResolvedWindowsRelease {
  source: 'manifest' | 'atom' | 'api' | 'fallback';
  version: string | null;
  tag: string | null;
  releaseDate: string | null;
  releaseUrl: string;
  winX64Url: string;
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

function isSafeArtifactName(candidate: string, pattern: RegExp): boolean {
  return pattern.test(candidate) && !candidate.includes('..') && !candidate.startsWith('.');
}

function isSafeDownloadUrl(url: string | undefined): url is string {
  return typeof url === 'string' && url.startsWith(DOWNLOAD_ORIGIN_PREFIX) && !url.includes('..');
}

function buildAssetUrl(tag: string, filename: string): string {
  return `${DOWNLOAD_ORIGIN_PREFIX}${encodeURIComponent(tag)}/${encodeURIComponent(filename)}`;
}

function safeDecodeURIComponent(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function extractTagFromManifestUrl(finalUrl?: string, manifestFile = 'latest-mac.yml'): string | null {
  if (!finalUrl) return null;
  const escapedFile = manifestFile.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = finalUrl.match(new RegExp(`\\/releases\\/download\\/([^/?#]+)\\/${escapedFile}(?:[?#]|$)`, 'i'));
  if (!match?.[1]) return null;
  const candidate = safeDecodeURIComponent(match[1]);
  return candidate && SAFE_TAG_RE.test(candidate) ? candidate : null;
}

/**
 * Extract ordered GitHub release tag names from `releases.atom` without XML parser dependencies.
 */
export function extractReleaseTagsFromAtom(atomXml: string): string[] {
  if (!atomXml || atomXml.length > 512 * 1024) return [];
  const tags: string[] = [];
  const linkRe = new RegExp(`/${GITHUB_REPO}/releases/tag/([^"'<>\\s/?#]+)`, 'gi');
  for (const match of atomXml.matchAll(linkRe)) {
    const raw = match[1];
    if (!raw) continue;
    const decoded = safeDecodeURIComponent(raw);
    if (decoded && !tags.includes(decoded)) {
      tags.push(decoded);
    }
  }
  return tags;
}

function rankAndroidApkAsset(fileName: string): number {
  const lower = fileName.toLowerCase();
  if (lower.includes('production-apk') || lower.endsWith('-production.apk')) return 3;
  if (!/(?:^|[-_.])preview(?:[-_.]|$)/.test(lower)) return 2;
  return 1;
}

/**
 * Extract the preferred safe `.apk` asset download URL from GitHub's `releases/expanded_assets/<tag>` HTML fragment.
 * Prefers production direct-install APKs over staging preview APKs when both exist on the same release.
 */
export function extractApkUrlFromExpandedAssets(html: string, expectedTag: string): string | null {
  if (!html || html.length > 512 * 1024) return null;
  const encodedTag = encodeURIComponent(expectedTag);
  const hrefRe = /href="([^"]+\.apk)"/gi;
  let bestFileName: string | null = null;
  let bestRank = -1;
  for (const match of html.matchAll(hrefRe)) {
    const rawPath = match[1];
    if (!rawPath) continue;
    if (!rawPath.startsWith(DOWNLOAD_PATH_PREFIX)) continue;
    const rest = rawPath.slice(DOWNLOAD_PATH_PREFIX.length);
    const parts = rest.split('/');
    if (parts.length !== 2) continue;
    const [pathTag, rawFile] = parts;
    if (!pathTag || !rawFile) continue;
    if (pathTag !== encodedTag && safeDecodeURIComponent(pathTag) !== expectedTag) continue;
    const fileName = safeDecodeURIComponent(rawFile);
    if (!fileName || !isSafeArtifactName(fileName, SAFE_APK_NAME_RE)) continue;
    const rank = rankAndroidApkAsset(fileName);
    if (rank > bestRank) {
      bestRank = rank;
      bestFileName = fileName;
    }
  }
  return bestFileName ? buildAssetUrl(expectedTag, bestFileName) : null;
}

/**
 * Parse electron-builder's `latest-mac.yml` manifest without external YAML dependencies.
 */
export function parseLatestMacYaml(
  yamlText: string,
  finalUrl?: string,
  source: 'manifest' | 'atom' = 'manifest',
): ResolvedDesktopRelease | null {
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
      if (isSafeArtifactName(candidate, SAFE_DMG_NAME_RE) && !dmgNames.includes(candidate)) {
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
    source,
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
 * Parse electron-builder's Windows `latest.yml` manifest without external YAML dependencies.
 */
export function parseLatestWinYaml(
  yamlText: string,
  finalUrl?: string,
  source: 'manifest' | 'atom' = 'manifest',
): ResolvedWindowsRelease | null {
  if (!yamlText || yamlText.length > 64 * 1024) return null;

  let version: string | null = null;
  let releaseDate: string | null = null;
  const exeNames: string[] = [];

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
      if (isSafeArtifactName(candidate, SAFE_EXE_NAME_RE) && !exeNames.includes(candidate)) {
        exeNames.push(candidate);
      }
    }
  }

  if (!version) return null;

  const tag = extractTagFromManifestUrl(finalUrl, 'latest.yml') ?? `v${version}`;
  if (!SAFE_TAG_RE.test(tag)) return null;

  const winExe = exeNames.find((name) => /x64|win/i.test(name)) ?? exeNames[0];
  if (!winExe) return null;

  const releaseUrl = `${RELEASES_URL}/tag/${encodeURIComponent(tag)}`;
  return {
    source,
    version,
    tag,
    releaseDate,
    releaseUrl,
    winX64Url: buildAssetUrl(tag, winExe),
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
        isSafeArtifactName(a.name, SAFE_DMG_NAME_RE) &&
        /arm64/i.test(a.name) &&
        isSafeDownloadUrl(a.browser_download_url),
    );
    const x64 = assets.find(
      (a) =>
        typeof a.name === 'string' &&
        isSafeArtifactName(a.name, SAFE_DMG_NAME_RE) &&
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
 * Select the newest stable Desktop release with a Windows `.exe` installer from GitHub Releases API records.
 */
export function selectWindowsReleaseFromApi(releases: GitHubReleaseRecord[]): ResolvedWindowsRelease | null {
  if (!Array.isArray(releases)) return null;

  for (const rel of releases) {
    if (rel.draft || rel.prerelease) continue;
    const tag = typeof rel.tag_name === 'string' ? rel.tag_name.trim() : '';
    if (!SAFE_TAG_RE.test(tag)) continue;

    const assets = Array.isArray(rel.assets) ? rel.assets : [];
    const winExe =
      assets.find(
        (a) =>
          typeof a.name === 'string' &&
          isSafeArtifactName(a.name, SAFE_EXE_NAME_RE) &&
          /x64|win/i.test(a.name) &&
          isSafeDownloadUrl(a.browser_download_url),
      ) ??
      assets.find(
        (a) =>
          typeof a.name === 'string' &&
          isSafeArtifactName(a.name, SAFE_EXE_NAME_RE) &&
          isSafeDownloadUrl(a.browser_download_url),
      );
    if (!winExe) continue;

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
      winX64Url: winExe.browser_download_url,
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
      let bestUrl: string | null = null;
      let bestRank = -1;
      for (const a of assets) {
        if (
          typeof a.name === 'string' &&
          isSafeArtifactName(a.name, SAFE_APK_NAME_RE) &&
          isSafeDownloadUrl(a.browser_download_url)
        ) {
          const rank = rankAndroidApkAsset(a.name);
          if (rank > bestRank) {
            bestRank = rank;
            bestUrl = a.browser_download_url;
          }
        }
      }
      if (bestUrl) return bestUrl;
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

export function fallbackWindowsRelease(): ResolvedWindowsRelease {
  return {
    source: 'fallback',
    version: null,
    tag: null,
    releaseDate: null,
    releaseUrl: LATEST_RELEASE_URL,
    winX64Url: LATEST_RELEASE_URL,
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
      const parsed = parseLatestMacYaml(yaml, res.url || LATEST_MAC_MANIFEST_URL, 'manifest');
      if (parsed) return parsed;
    }
  } catch {
    // Fall through to Tier 2A.
  }

  // Tier 2A: GitHub Atom feed (zero REST API rate limit; guards against non-desktop releases marked Latest).
  try {
    const atomRes = await fetchWithTimeout(
      fetchImpl,
      RELEASES_ATOM_URL,
      {
        headers: { 'User-Agent': 'TideHand-Site/1.0', Accept: 'application/atom+xml, application/xml' },
        redirect: 'follow',
      },
      timeoutMs,
    );
    if (atomRes.ok) {
      const tags = extractReleaseTagsFromAtom(await atomRes.text());
      const stableDesktopTag = tags.find((tag) => STABLE_DESKTOP_TAG_RE.test(tag));
      if (stableDesktopTag) {
        const taggedManifestUrl = buildAssetUrl(stableDesktopTag, 'latest-mac.yml');
        const manifestRes = await fetchWithTimeout(
          fetchImpl,
          taggedManifestUrl,
          {
            headers: { 'User-Agent': 'TideHand-Site/1.0' },
            redirect: 'follow',
          },
          timeoutMs,
        );
        if (manifestRes.ok) {
          const parsed = parseLatestMacYaml(await manifestRes.text(), taggedManifestUrl, 'atom');
          if (parsed) return parsed;
        }
      }
    }
  } catch {
    // Fall through to Tier 2B.
  }

  // Tier 2B: GitHub Releases API scan (optional GITHUB_TOKEN supported).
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

export async function resolveLatestWindowsRelease(
  fetchImpl: typeof fetch = fetch,
  options: ResolveOptions = {},
): Promise<ResolvedWindowsRelease> {
  const timeoutMs = options.timeoutMs ?? UPSTREAM_TIMEOUT_MS;

  // Tier 1: Direct GitHub web manifest (`latest.yml`, exempt from REST API 60 req/hr limit).
  try {
    const res = await fetchWithTimeout(
      fetchImpl,
      LATEST_WIN_MANIFEST_URL,
      {
        headers: { 'User-Agent': 'TideHand-Site/1.0' },
        redirect: 'follow',
      },
      timeoutMs,
    );
    if (res.ok) {
      const yaml = await res.text();
      const parsed = parseLatestWinYaml(yaml, res.url || LATEST_WIN_MANIFEST_URL, 'manifest');
      if (parsed) return parsed;
    }
  } catch {
    // Fall through to Tier 2A.
  }

  // Tier 2A: GitHub Atom feed -> newest stable desktop SemVer tag -> `latest.yml`.
  try {
    const atomRes = await fetchWithTimeout(
      fetchImpl,
      RELEASES_ATOM_URL,
      {
        headers: { 'User-Agent': 'TideHand-Site/1.0', Accept: 'application/atom+xml, application/xml' },
        redirect: 'follow',
      },
      timeoutMs,
    );
    if (atomRes.ok) {
      const tags = extractReleaseTagsFromAtom(await atomRes.text());
      const stableDesktopTag = tags.find((tag) => STABLE_DESKTOP_TAG_RE.test(tag));
      if (stableDesktopTag) {
        const taggedManifestUrl = buildAssetUrl(stableDesktopTag, 'latest.yml');
        const manifestRes = await fetchWithTimeout(
          fetchImpl,
          taggedManifestUrl,
          {
            headers: { 'User-Agent': 'TideHand-Site/1.0' },
            redirect: 'follow',
          },
          timeoutMs,
        );
        if (manifestRes.ok) {
          const parsed = parseLatestWinYaml(await manifestRes.text(), taggedManifestUrl, 'atom');
          if (parsed) return parsed;
        }
      }
    }
  } catch {
    // Fall through to Tier 2B.
  }

  // Tier 2B: GitHub Releases API scan.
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
      const selected = selectWindowsReleaseFromApi(records);
      if (selected) return selected;
    }
  } catch {
    // Fall through to Tier 3.
  }

  // Tier 3: Zero-404 fail-safe redirect to GitHub's latest release page.
  return fallbackWindowsRelease();
}

export async function resolveLatestAndroidApk(
  fetchImpl: typeof fetch = fetch,
  options: ResolveOptions = {},
): Promise<{ url: string; fallback: boolean }> {
  const timeoutMs = options.timeoutMs ?? UPSTREAM_TIMEOUT_MS;

  // Primary: GitHub Atom feed + expanded_assets (zero REST API 60 req/hr rate limit).
  try {
    const atomRes = await fetchWithTimeout(
      fetchImpl,
      RELEASES_ATOM_URL,
      {
        headers: { 'User-Agent': 'TideHand-Site/1.0', Accept: 'application/atom+xml, application/xml' },
        redirect: 'follow',
      },
      timeoutMs,
    );
    if (atomRes.ok) {
      const tags = extractReleaseTagsFromAtom(await atomRes.text());
      const candidateTags = [
        ...tags.filter((tag) => STABLE_MOBILE_TAG_RE.test(tag)),
        ...tags.filter((tag) => ANY_MOBILE_TAG_RE.test(tag) && !STABLE_MOBILE_TAG_RE.test(tag)),
      ].slice(0, 3);
      for (const mobileTag of candidateTags) {
        const expandedUrl = `${RELEASES_URL}/expanded_assets/${encodeURIComponent(mobileTag)}`;
        const assetsRes = await fetchWithTimeout(
          fetchImpl,
          expandedUrl,
          {
            headers: { 'User-Agent': 'TideHand-Site/1.0' },
            redirect: 'follow',
          },
          timeoutMs,
        );
        if (assetsRes.ok) {
          const apkUrl = extractApkUrlFromExpandedAssets(await assetsRes.text(), mobileTag);
          if (apkUrl) {
            return { url: apkUrl, fallback: false };
          }
        }
      }
    }
  } catch {
    // Fall through to GitHub Releases API.
  }

  // Secondary: GitHub Releases API scan.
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

function withClientCacheControl(res: Response, clientCacheControl: string, headOnly: boolean): Response {
  const headers = withSecurityHeaders(res.headers);
  headers.set('Cache-Control', clientCacheControl);
  if (headOnly) {
    void res.body?.cancel();
    return new Response(null, { status: res.status, headers });
  }
  return new Response(res.body, { status: res.status, headers });
}

function redirect302(location: string, cacheControl: string): Response {
  return new Response(null, {
    status: 302,
    headers: withSecurityHeaders({
      Location: location,
      'Cache-Control': cacheControl,
    }),
  });
}

function edgeCacheControl(ttlSeconds: number): string {
  return `public, s-maxage=${ttlSeconds}, max-age=${ttlSeconds}`;
}

function normalizePath(pathname: string): string {
  const lower = pathname.toLowerCase();
  if (lower.length > 1 && lower.endsWith('/')) {
    return lower.slice(0, -1);
  }
  return lower;
}

async function respondWithEdgeCache(
  request: Request,
  cacheKeyPath: string,
  clientCacheControl: string,
  deps: WorkerRuntimeDeps,
  compute: () => Promise<Response>,
): Promise<Response> {
  const edgeCache = deps.edgeCache;
  const headOnly = request.method === 'HEAD';
  const cacheUrl = new URL(request.url);
  cacheUrl.pathname = cacheKeyPath;
  cacheUrl.search = '';
  const cacheKey = new Request(cacheUrl.toString(), { method: 'GET' });

  if (edgeCache) {
    try {
      const cached = await edgeCache.match(cacheKey);
      if (cached) {
        return withClientCacheControl(cached, clientCacheControl, headOnly);
      }
    } catch {
      // Ignore cache read failure and compute live response.
    }
  }

  const edgeResponse = await compute();

  if (edgeCache) {
    const toStore = edgeResponse.clone();
    const putPromise = edgeCache.put(cacheKey, toStore).catch(() => {});
    if (deps.waitUntil) {
      deps.waitUntil(putPromise);
    } else {
      await putPromise;
    }
  }

  return withClientCacheControl(edgeResponse, clientCacheControl, headOnly);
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
    return redirect302('/#download', CLIENT_DOWNLOAD_CACHE_CONTROL);
  }

  if (path === '/download/ios' || path === '/download/testflight') {
    return redirect302(TESTFLIGHT_URL, CLIENT_DOWNLOAD_CACHE_CONTROL);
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

    return respondWithEdgeCache(request, canonicalKey, CLIENT_DOWNLOAD_CACHE_CONTROL, deps, async () => {
      const release = await resolveLatestDesktopRelease(fetchImpl, resolveOpts);
      const ttl = release.source === 'fallback' ? FALLBACK_CACHE_TTL_SECONDS : EDGE_CACHE_TTL_SECONDS;
      const target =
        canonicalKey === '/download/mac-x64'
          ? release.macX64Url
          : canonicalKey === '/download/sha256'
            ? release.sha256Url
            : release.macArm64Url;
      return redirect302(target, edgeCacheControl(ttl));
    });
  }

  if (path === '/download/win' || path === '/download/win-x64' || path === '/download/windows') {
    return respondWithEdgeCache(request, '/download/win-x64', CLIENT_DOWNLOAD_CACHE_CONTROL, deps, async () => {
      const win = await resolveLatestWindowsRelease(fetchImpl, resolveOpts);
      const ttl = win.source === 'fallback' ? FALLBACK_CACHE_TTL_SECONDS : EDGE_CACHE_TTL_SECONDS;
      return redirect302(win.winX64Url, edgeCacheControl(ttl));
    });
  }

  if (path === '/download/android') {
    return respondWithEdgeCache(request, '/download/android', CLIENT_DOWNLOAD_CACHE_CONTROL, deps, async () => {
      const android = await resolveLatestAndroidApk(fetchImpl, resolveOpts);
      const ttl = android.fallback ? FALLBACK_CACHE_TTL_SECONDS : EDGE_CACHE_TTL_SECONDS;
      return redirect302(android.url, edgeCacheControl(ttl));
    });
  }

  if (path === '/api/release') {
    return respondWithEdgeCache(request, '/api/release', CLIENT_API_CACHE_CONTROL, deps, async () => {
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
          winX64: '/download/win-x64',
          sha256: release.sha256Url,
          ios: TESTFLIGHT_URL,
          android: '/download/android',
        },
      };
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: withSecurityHeaders({
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': edgeCacheControl(ttl),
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
