/**
 * Pure release resolution and edge routing logic for TideHand's landing page Worker.
 *
 * Resolution cascade for macOS installers:
 *   1. Primary: `github.com/.../releases/latest/download/latest-mac.yml`
 *      (standard GitHub web redirect, exempt from unauthenticated `api.github.com` 60 req/hr limits).
 *   2. Secondary A: `github.com/.../releases.atom` -> newest stable desktop SemVer tag `vX.Y.Z`
 *      -> `releases/download/<tag>/latest-mac.yml` (zero REST API rate limit, guards against
 *      non-desktop releases accidentally marked as GitHub Latest).
 *   3. Secondary B: `api.github.com/repos/.../releases?per_page=100` scanning for the newest
 *      stable non-draft, non-prerelease release containing macOS `.dmg` assets.
 *   4. Tertiary fail-safe: `https://github.com/FiftySea-Labs/tidehand/releases/latest`
 *      (guarantees zero 404/500 responses even during upstream outages).
 *
 * Resolution cascade for Android APKs:
 *   1. Primary: Git Smart HTTP v2 `ls-refs` (`ref-prefix refs/tags/mobile-v`, exempt from
 *      `api.github.com` 60 req/hr limits and unaffected by desktop/relay release volume)
 *      -> SemVer-descending tag probe via `releases/expanded_assets/<tag>`.
 *   2. Secondary A: `github.com/.../releases.atom` -> `releases/expanded_assets/<tag>`.
 *   3. Secondary B: `api.github.com/repos/.../git/matching-refs/tags/mobile-v` +
 *      `releases/tags/<tag>`, then `releases?per_page=100` scan.
 *   4. Tertiary fail-safe: `https://github.com/FiftySea-Labs/tidehand/releases`.
 *
 * Caching invariant:
 *   Edge cache TTL (`caches.default`) is strictly decoupled from client `Cache-Control`.
 *   Cloudflare's default Browser Cache TTL (4h / 14400s) can inflate cached `max-age` on
 *   `edgeCache.match()`, so every response returned to clients (both HIT and MISS) explicitly
 *   rewrites client `Cache-Control` (`no-store` for `/download/*`, `no-cache` for `/api/release`).
 */

import {
  GITHUB_GIT_UPLOAD_PACK_URL,
  GITHUB_MOBILE_TAGS_API_URL,
  GITHUB_RELEASES_API_URL,
  GITHUB_RELEASE_BY_TAG_API_PREFIX,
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
const ANDROID_MAX_TOTAL_TIMEOUT_MS = 12000;

const DOWNLOAD_ORIGIN_PREFIX = `https://github.com/${GITHUB_REPO}/releases/download/`;
const DOWNLOAD_PATH_PREFIX = `/${GITHUB_REPO}/releases/download/`;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const SAFE_TAG_RE = /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const STABLE_DESKTOP_TAG_RE = /^v\d+\.\d+\.\d+$/;
const ANY_MOBILE_TAG_RE = /^mobile-v(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;
const SAFE_DMG_NAME_RE = /^[A-Za-z0-9._-]+\.dmg$/;
const SAFE_EXE_NAME_RE = /^[A-Za-z0-9._-]+\.exe$/;
const SAFE_APK_NAME_RE = /^[A-Za-z0-9._-]+\.apk$/;
const PREVIEW_APK_RE = /(?:^|[-_.])preview(?:[-_.]|\.apk$)/i;
const DEBUG_OR_UNSIGNED_APK_RE = /(?:^|[-_.])(?:debug|unsigned)(?:[-_.]|\.apk$)/i;
const PRODUCTION_APK_MIN_RANK = 3;
const MAX_MOBILE_TAG_PROBES = 5;
// Git Smart HTTP v2 pkt-line request: command=ls-refs + delimiter + ref-prefix refs/tags/mobile-v + flush
const MOBILE_TAGS_LS_REFS_BODY = '0014command=ls-refs\n00010022ref-prefix refs/tags/mobile-v\n0000';

export interface GitHubMatchingRefRecord {
  ref?: string;
}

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
  totalTimeoutMs?: number;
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

interface ParsedMobileTag {
  tag: string;
  major: number;
  minor: number;
  patch: number;
  prerelease: string | null;
}

function parseMobileTag(tag: string): ParsedMobileTag | null {
  if (tag.includes('..')) return null;
  const match = tag.match(ANY_MOBILE_TAG_RE);
  if (!match) return null;
  return {
    tag,
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ?? null,
  };
}

function comparePrereleaseDescending(a: string, b: string): number {
  const aParts = a.split('.');
  const bParts = b.split('.');
  const len = Math.max(aParts.length, bParts.length);
  for (let i = 0; i < len; i += 1) {
    const ap = aParts[i];
    const bp = bParts[i];
    if (ap === undefined) return 1;
    if (bp === undefined) return -1;
    const aNum = /^\d+$/.test(ap) ? Number(ap) : null;
    const bNum = /^\d+$/.test(bp) ? Number(bp) : null;
    if (aNum !== null && bNum !== null) {
      if (aNum !== bNum) return bNum - aNum;
    } else if (aNum !== null && bNum === null) {
      // SemVer 2.0.0 §11.4.4: numeric identifiers always have lower precedence than non-numeric.
      return 1;
    } else if (aNum === null && bNum !== null) {
      return -1;
    } else if (ap !== bp) {
      return bp < ap ? -1 : 1;
    }
  }
  return 0;
}

/**
 * Deduplicate and sort `mobile-v*` tags in SemVer descending order, preferring
 * stable `mobile-vX.Y.Z` tags ahead of prerelease `mobile-vX.Y.Z-*` tags.
 */
export function sortMobileTagsDescending(tags: string[]): string[] {
  const seen = new Set<string>();
  const parsed: ParsedMobileTag[] = [];
  for (const raw of tags) {
    const tag = raw.trim();
    if (!tag || seen.has(tag)) continue;
    const item = parseMobileTag(tag);
    if (!item) continue;
    seen.add(tag);
    parsed.push(item);
  }
  parsed.sort((a, b) => {
    const aStable = a.prerelease === null ? 1 : 0;
    const bStable = b.prerelease === null ? 1 : 0;
    if (aStable !== bStable) return bStable - aStable;
    if (a.major !== b.major) return b.major - a.major;
    if (a.minor !== b.minor) return b.minor - a.minor;
    if (a.patch !== b.patch) return b.patch - a.patch;
    if (a.prerelease && b.prerelease) return comparePrereleaseDescending(a.prerelease, b.prerelease);
    return 0;
  });
  return parsed.map((item) => item.tag);
}

/**
 * Extract valid `mobile-v*` tags from a Git Smart HTTP v2 `ls-refs` pkt-line response.
 */
export function extractMobileTagsFromGitLsRefs(payload: string): string[] {
  if (!payload || payload.length > 512 * 1024) return [];
  const tags: string[] = [];
  const refRe = /refs\/tags\/(mobile-v[^\s\0^{}]+)(\^\{\})?/g;
  for (const match of payload.matchAll(refRe)) {
    // Ignore peeled tag entries (`^{}`) and validate against strict mobile SemVer pattern.
    if (match[2]) continue;
    const candidate = match[1];
    if (candidate && ANY_MOBILE_TAG_RE.test(candidate)) {
      tags.push(candidate);
    }
  }
  return sortMobileTagsDescending(tags);
}

/**
 * Extract valid `mobile-v*` tags from GitHub's `git/matching-refs/tags/mobile-v` API response.
 */
export function extractMobileTagsFromMatchingRefsApi(records: GitHubMatchingRefRecord[]): string[] {
  if (!Array.isArray(records)) return [];
  const tags: string[] = [];
  for (const rec of records) {
    if (typeof rec?.ref !== 'string' || !rec.ref.startsWith('refs/tags/')) continue;
    const candidate = rec.ref.slice('refs/tags/'.length).trim();
    if (ANY_MOBILE_TAG_RE.test(candidate)) {
      tags.push(candidate);
    }
  }
  return sortMobileTagsDescending(tags);
}

/**
 * Rank Android APK assets so direct-install production APKs are always preferred over
 * staging preview or debug/unsigned APKs when multiple APKs exist on the same or recent releases.
 */
export function rankAndroidApkAsset(fileName: string): number {
  const lower = fileName.toLowerCase();
  if (lower.includes('production-apk') || lower.endsWith('-production.apk')) return 4;
  if (DEBUG_OR_UNSIGNED_APK_RE.test(lower)) return 1;
  if (PREVIEW_APK_RE.test(lower)) return 2;
  return 3;
}

function pickPreferredApk<T extends { name: string }>(candidates: T[]): { item: T; rank: number } | null {
  let best: { item: T; rank: number } | null = null;
  for (const item of candidates) {
    const rank = rankAndroidApkAsset(item.name);
    if (!best || rank > best.rank) {
      best = { item, rank };
    }
  }
  return best;
}

function extractRankedApkFromExpandedAssets(html: string, expectedTag: string): { url: string; rank: number } | null {
  if (!html || html.length > 512 * 1024) return null;
  const encodedTag = encodeURIComponent(expectedTag);
  const hrefRe = /href="([^"]+\.apk)"/gi;
  const candidates: Array<{ name: string; url: string }> = [];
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
    candidates.push({ name: fileName, url: buildAssetUrl(expectedTag, fileName) });
  }
  const best = pickPreferredApk(candidates);
  return best ? { url: best.item.url, rank: best.rank } : null;
}

/**
 * Extract the preferred safe `.apk` asset download URL from GitHub's `releases/expanded_assets/<tag>` HTML fragment.
 * Prefers production direct-install APKs (`production-apk` / `-production.apk`) over staging `preview` APKs.
 */
export function extractApkUrlFromExpandedAssets(html: string, expectedTag: string): string | null {
  return extractRankedApkFromExpandedAssets(html, expectedTag)?.url ?? null;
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
 * Prefers production direct-install APKs over staging preview APKs, and stable non-prerelease
 * releases ahead of prereleases.
 */
export function selectAndroidApkFromApi(releases: GitHubReleaseRecord[]): string | null {
  if (!Array.isArray(releases)) return null;

  const findApk = (allowPrerelease: boolean, minRank: number): string | null => {
    for (const rel of releases) {
      if (!rel || rel.draft) continue;
      if (!allowPrerelease && rel.prerelease) continue;
      const assets = Array.isArray(rel.assets) ? rel.assets : [];
      const safeApks = assets.filter(
        (a) =>
          Boolean(a) &&
          typeof a.name === 'string' &&
          isSafeArtifactName(a.name, SAFE_APK_NAME_RE) &&
          isSafeDownloadUrl(a.browser_download_url),
      );
      const best = pickPreferredApk(safeApks);
      if (best && best.rank >= minRank) return best.item.browser_download_url;
    }
    return null;
  };

  return (
    findApk(false, PRODUCTION_APK_MIN_RANK) ??
    findApk(true, PRODUCTION_APK_MIN_RANK) ??
    findApk(false, 1) ??
    findApk(true, 1)
  );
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

function discardResponseBody(res: Response): void {
  void res.body?.cancel();
}

function isRateLimitedStatus(status: number): boolean {
  return status === 403 || status === 429;
}

function remainingTimeoutMs(deadline: number, perRequestTimeoutMs: number): number {
  return Math.min(perRequestTimeoutMs, deadline - Date.now());
}

async function probeExpandedAssetsForMobileTags(
  fetchImpl: typeof fetch,
  candidateTags: string[],
  timeoutMs: number,
  deadline: number,
  probedTags: Set<string>,
): Promise<string | null> {
  const tagsToCheck = candidateTags.filter((tag) => !probedTags.has(tag)).slice(0, MAX_MOBILE_TAG_PROBES);
  let fallbackPreview: { url: string; rank: number } | null = null;
  for (const mobileTag of tagsToCheck) {
    const budget = remainingTimeoutMs(deadline, timeoutMs);
    if (budget <= 0) break;
    probedTags.add(mobileTag);
    const expandedUrl = `${RELEASES_URL}/expanded_assets/${encodeURIComponent(mobileTag)}`;
    try {
      const assetsRes = await fetchWithTimeout(
        fetchImpl,
        expandedUrl,
        {
          headers: { 'User-Agent': 'TideHand-Site/1.0' },
          redirect: 'follow',
        },
        budget,
      );
      if (!assetsRes.ok) {
        discardResponseBody(assetsRes);
        continue;
      }
      const hit = extractRankedApkFromExpandedAssets(await assetsRes.text(), mobileTag);
      if (hit) {
        if (hit.rank >= PRODUCTION_APK_MIN_RANK) {
          return hit.url;
        }
        if (!fallbackPreview || hit.rank > fallbackPreview.rank) {
          fallbackPreview = hit;
        }
      }
    } catch {
      // Continue trying older candidate mobile tags within the remaining deadline.
    }
  }
  return fallbackPreview?.url ?? null;
}

export async function resolveLatestAndroidApk(
  fetchImpl: typeof fetch = fetch,
  options: ResolveOptions = {},
): Promise<{ url: string; fallback: boolean }> {
  const timeoutMs = options.timeoutMs ?? UPSTREAM_TIMEOUT_MS;
  const totalBudgetMs = options.totalTimeoutMs ?? Math.min(timeoutMs * 3, ANDROID_MAX_TOTAL_TIMEOUT_MS);
  const deadline = Date.now() + totalBudgetMs;
  const probedExpandedTags = new Set<string>();

  // Tier 1 (Primary): Git Smart HTTP v2 `ls-refs` scoped to `refs/tags/mobile-v*` + `expanded_assets`.
  // Exempt from `api.github.com` 60 req/hr rate limits and unaffected by high desktop/relay release volume.
  try {
    const budget = remainingTimeoutMs(deadline, timeoutMs);
    if (budget > 0) {
      const lsRefsRes = await fetchWithTimeout(
        fetchImpl,
        GITHUB_GIT_UPLOAD_PACK_URL,
        {
          method: 'POST',
          headers: {
            'User-Agent': 'TideHand-Site/1.0',
            'Git-Protocol': 'version=2',
            'Content-Type': 'application/x-git-upload-pack-request',
          },
          body: MOBILE_TAGS_LS_REFS_BODY,
        },
        budget,
      );
      if (lsRefsRes.ok) {
        const candidateTags = extractMobileTagsFromGitLsRefs(await lsRefsRes.text());
        const apkUrl = await probeExpandedAssetsForMobileTags(
          fetchImpl,
          candidateTags,
          timeoutMs,
          deadline,
          probedExpandedTags,
        );
        if (apkUrl) {
          return { url: apkUrl, fallback: false };
        }
      } else {
        discardResponseBody(lsRefsRes);
      }
    }
  } catch {
    // Fall through to Tier 2A (Atom feed).
  }

  // Tier 2A (Secondary A): GitHub Atom feed + expanded_assets (zero REST API rate limit).
  try {
    const budget = remainingTimeoutMs(deadline, timeoutMs);
    if (budget > 0) {
      const atomRes = await fetchWithTimeout(
        fetchImpl,
        RELEASES_ATOM_URL,
        {
          headers: { 'User-Agent': 'TideHand-Site/1.0', Accept: 'application/atom+xml, application/xml' },
          redirect: 'follow',
        },
        budget,
      );
      if (atomRes.ok) {
        const tags = extractReleaseTagsFromAtom(await atomRes.text());
        const candidateTags = sortMobileTagsDescending(tags.filter((tag) => ANY_MOBILE_TAG_RE.test(tag)));
        const apkUrl = await probeExpandedAssetsForMobileTags(
          fetchImpl,
          candidateTags,
          timeoutMs,
          deadline,
          probedExpandedTags,
        );
        if (apkUrl) {
          return { url: apkUrl, fallback: false };
        }
      } else {
        discardResponseBody(atomRes);
      }
    }
  } catch {
    // Fall through to Tier 2B (GitHub REST API).
  }

  let apiRateLimited = false;

  // Tier 2B-1: GitHub Git matching-refs API scoped to `mobile-v*` + release-by-tag lookup.
  try {
    const refsBudget = remainingTimeoutMs(deadline, timeoutMs);
    if (refsBudget > 0) {
      const refsRes = await fetchWithTimeout(
        fetchImpl,
        GITHUB_MOBILE_TAGS_API_URL,
        {
          headers: buildGithubApiHeaders(options.githubToken),
        },
        refsBudget,
      );
      if (refsRes.ok) {
        const refs = (await refsRes.json()) as GitHubMatchingRefRecord[];
        const candidateTags = extractMobileTagsFromMatchingRefsApi(refs).slice(0, MAX_MOBILE_TAG_PROBES);
        const fetchedReleases: GitHubReleaseRecord[] = [];
        for (const mobileTag of candidateTags) {
          const relBudget = remainingTimeoutMs(deadline, timeoutMs);
          if (relBudget <= 0) break;
          try {
            const relRes = await fetchWithTimeout(
              fetchImpl,
              `${GITHUB_RELEASE_BY_TAG_API_PREFIX}${encodeURIComponent(mobileTag)}`,
              {
                headers: buildGithubApiHeaders(options.githubToken),
              },
              relBudget,
            );
            if (!relRes.ok) {
              discardResponseBody(relRes);
              if (isRateLimitedStatus(relRes.status)) {
                apiRateLimited = true;
                break;
              }
              continue;
            }
            const record = (await relRes.json()) as GitHubReleaseRecord;
            fetchedReleases.push(record);
            if (!record.prerelease && !record.draft) {
              const assets = Array.isArray(record.assets) ? record.assets : [];
              const safeApks = assets.filter(
                (a) =>
                  Boolean(a) &&
                  typeof a.name === 'string' &&
                  isSafeArtifactName(a.name, SAFE_APK_NAME_RE) &&
                  isSafeDownloadUrl(a.browser_download_url),
              );
              const best = pickPreferredApk(safeApks);
              if (best && best.rank >= PRODUCTION_APK_MIN_RANK) {
                return { url: best.item.browser_download_url, fallback: false };
              }
            }
          } catch {
            // Continue probing remaining mobile tags within the remaining deadline.
          }
        }
        const bestFromTags = selectAndroidApkFromApi(fetchedReleases);
        if (bestFromTags) {
          return { url: bestFromTags, fallback: false };
        }
      } else {
        discardResponseBody(refsRes);
        if (isRateLimitedStatus(refsRes.status)) {
          apiRateLimited = true;
        }
      }
    }
  } catch {
    // Fall through to Tier 2B-2 (GitHub Releases API scan).
  }

  // Tier 2B-2: GitHub Releases API scan (`per_page=100`).
  if (!apiRateLimited) {
    try {
      const apiBudget = remainingTimeoutMs(deadline, timeoutMs);
      if (apiBudget > 0) {
        const res = await fetchWithTimeout(
          fetchImpl,
          GITHUB_RELEASES_API_URL,
          {
            headers: buildGithubApiHeaders(options.githubToken),
          },
          apiBudget,
        );
        if (res.ok) {
          const records = (await res.json()) as GitHubReleaseRecord[];
          const apkUrl = selectAndroidApkFromApi(records);
          if (apkUrl) {
            return { url: apkUrl, fallback: false };
          }
        } else {
          discardResponseBody(res);
        }
      }
    } catch {
      // Fall through to GitHub Releases list.
    }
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
