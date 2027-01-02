/**
 * Dynamic Android APK release resolver and static R2 policy merger for
 * `@tidehand/mobile-updates-worker`.
 *
 * Resolution cascade for the latest Android APK release:
 *   1. Primary: Git Smart HTTP v2 `ls-refs` (`ref-prefix refs/tags/mobile-v`,
 *      exempt from unauthenticated GitHub REST API 60 req/hr limits) ->
 *      SemVer-descending stable-first tag probes via `releases/expanded_assets/<tag>`.
 *   2. Secondary A: `github.com/<repo>/releases.atom` -> `releases/expanded_assets/<tag>`.
 *   3. Secondary B: `api.github.com/repos/<repo>/releases?per_page=100`
 *      (with optional `GITHUB_TOKEN`), sorted strictly by SemVer descending.
 */

export const DEFAULT_POLICY_GITHUB_REPO = 'FiftySea-Labs/tidehand';

const UPSTREAM_TIMEOUT_MS = 4_500;
const MAX_TOTAL_TIMEOUT_MS = 10_000;
const MAX_MOBILE_TAG_PROBES = 5;
const PRODUCTION_APK_MIN_RANK = 3;
const MAX_HTML_OR_FEED_BYTES = 512 * 1024;
const MAX_RELEASES_API_BYTES = 1024 * 1024;
const MAX_SHA256_FILE_BYTES = 4 * 1024;

const SAFE_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const ANY_MOBILE_TAG_RE = /^mobile-v(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;
const SAFE_APK_NAME_RE = /^[A-Za-z0-9._-]+\.apk$/;
const PREVIEW_APK_RE = /(?:^|[-_.])preview(?:[-_.]|\.apk$)/i;
const DEBUG_OR_UNSIGNED_APK_RE = /(?:^|[-_.])(?:debug|unsigned)(?:[-_.]|\.apk$)/i;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const ASSET_DIGEST_RE = /^sha256:([0-9a-f]{64})$/i;

// Git Smart HTTP v2 pkt-line request: command=ls-refs + delimiter + ref-prefix refs/tags/mobile-v + flush
const MOBILE_TAGS_LS_REFS_BODY = '0014command=ls-refs\n00010022ref-prefix refs/tags/mobile-v\n0000';

export interface PolicySurface {
  latestVersion?: string;
  minimumVersion?: string | null;
  storeUrl?: string;
  releaseUrl?: string;
  apkUrl?: string;
  fallbackApkUrl?: string;
  apkSha256?: string;
  apkSize?: number;
  notes?: string;
  [key: string]: unknown;
}

export interface PolicyDocument {
  schemaVersion: 1;
  updatedAt: string;
  surfaces: Record<string, PolicySurface>;
}

export interface ResolvedAndroidPolicySurface {
  latestVersion: string;
  minimumVersion: null;
  apkUrl: string;
  apkSha256?: string;
  apkSize?: number;
  releaseUrl: string;
}

export interface ResolveAndroidPolicyOptions {
  repo?: string;
  githubToken?: string;
  timeoutMs?: number;
  totalTimeoutMs?: number;
  now?: () => Date;
}

interface ParsedMobileTag {
  tag: string;
  major: number;
  minor: number;
  patch: number;
  prerelease: string | null;
}

interface ExpandedApkCandidate {
  name: string;
  apkUrl: string;
  sha256Url: string | null;
  rank: number;
}

interface GitHubReleaseAsset {
  name?: string;
  browser_download_url?: string;
  digest?: string | null;
  size?: number;
}

interface GitHubReleaseRecord {
  tag_name?: string;
  draft?: boolean;
  prerelease?: boolean;
  assets?: GitHubReleaseAsset[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeRepo(raw?: string): string {
  const candidate = raw?.trim();
  if (candidate && SAFE_REPO_RE.test(candidate) && !candidate.includes('..')) {
    return candidate;
  }
  return DEFAULT_POLICY_GITHUB_REPO;
}

function safeDecodeURIComponent(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function isSafeApkName(name: string): boolean {
  return SAFE_APK_NAME_RE.test(name) && !name.includes('..') && !name.startsWith('.');
}

function buildAssetUrl(repo: string, tag: string, fileName: string): string {
  return `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(fileName)}`;
}

function buildReleaseUrl(repo: string, tag: string): string {
  return `https://github.com/${repo}/releases/tag/${encodeURIComponent(tag)}`;
}

function isSafeDownloadUrl(repo: string, url: unknown): url is string {
  if (typeof url !== 'string' || !url.trim()) return false;
  try {
    const parsed = new URL(url.trim());
    if (parsed.protocol !== 'https:' || parsed.hostname !== 'github.com') return false;
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return false;
    const expectedPrefix = `/${repo}/releases/download/`;
    return parsed.pathname.startsWith(expectedPrefix) && !parsed.pathname.includes('..');
  } catch {
    return false;
  }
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

function isPrereleaseTag(tag: string): boolean {
  const parsed = parseMobileTag(tag);
  return parsed ? parsed.prerelease !== null : true;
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
      return 1;
    } else if (aNum === null && bNum !== null) {
      return -1;
    } else if (ap !== bp) {
      return bp < ap ? -1 : 1;
    }
  }
  return 0;
}

function compareParsedMobileTagsDescending(a: ParsedMobileTag, b: ParsedMobileTag): number {
  const aStable = a.prerelease === null ? 1 : 0;
  const bStable = b.prerelease === null ? 1 : 0;
  if (aStable !== bStable) return bStable - aStable;
  if (a.major !== b.major) return b.major - a.major;
  if (a.minor !== b.minor) return b.minor - a.minor;
  if (a.patch !== b.patch) return b.patch - a.patch;
  if (a.prerelease && b.prerelease) return comparePrereleaseDescending(a.prerelease, b.prerelease);
  return 0;
}

/**
 * Deduplicate and sort `mobile-v*` tags in SemVer descending order,
 * preferring stable `mobile-vX.Y.Z` tags ahead of prerelease `mobile-vX.Y.Z-*` tags.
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
  parsed.sort(compareParsedMobileTagsDescending);
  return parsed.map((item) => item.tag);
}

/** Extracts sorted `mobile-v*` tags from a Git Smart HTTP v2 `ls-refs` response. */
export function extractMobileTagsFromGitLsRefs(payload: string): string[] {
  if (!payload || payload.length > MAX_HTML_OR_FEED_BYTES) return [];
  const tags: string[] = [];
  const refRe = /refs\/tags\/(mobile-v[^\s\0^{}]+)(\^\{\})?/g;
  for (const match of payload.matchAll(refRe)) {
    if (match[2]) continue;
    const candidate = match[1];
    if (candidate && ANY_MOBILE_TAG_RE.test(candidate)) {
      tags.push(candidate);
    }
  }
  return sortMobileTagsDescending(tags);
}

/** Extracts sorted `mobile-v*` tags from a GitHub `releases.atom` feed. */
export function extractMobileTagsFromAtom(atomXml: string, repo = DEFAULT_POLICY_GITHUB_REPO): string[] {
  if (!atomXml || atomXml.length > MAX_HTML_OR_FEED_BYTES) return [];
  const safeRepo = normalizeRepo(repo);
  const escapedRepo = safeRepo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const linkRe = new RegExp(`/${escapedRepo}/releases/tag/([^"'<>\\s/?#]+)`, 'gi');
  const tags: string[] = [];
  for (const match of atomXml.matchAll(linkRe)) {
    const raw = match[1];
    if (!raw) continue;
    const decoded = safeDecodeURIComponent(raw);
    if (decoded && ANY_MOBILE_TAG_RE.test(decoded)) {
      tags.push(decoded);
    }
  }
  return sortMobileTagsDescending(tags);
}

/**
 * Ranks Android APK filenames so production direct-install APKs are always preferred
 * over preview APKs. Debug and unsigned APKs receive rank 0 and are excluded from
 * in-app update distribution.
 */
export function rankAndroidApkAsset(fileName: string): number {
  const lower = fileName.toLowerCase();
  if (DEBUG_OR_UNSIGNED_APK_RE.test(lower)) return 0;
  if (lower.includes('production-apk') || lower.endsWith('-production.apk')) return 4;
  if (PREVIEW_APK_RE.test(lower)) return 2;
  return 3;
}

/** Extracts a validated 64-char lowercase SHA-256 hex digest from a `.sha256` file body. */
export function parseSha256ChecksumText(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_SHA256_FILE_BYTES) return undefined;
  const firstToken = trimmed.split(/\s+/, 1)[0] ?? '';
  const cleaned = firstToken.replace(/^sha256:/i, '');
  return SHA256_HEX_RE.test(cleaned) ? cleaned.toLowerCase() : undefined;
}

function parseAssetDigest(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const match = ASSET_DIGEST_RE.exec(raw.trim());
  return match?.[1]?.toLowerCase();
}

/**
 * Reads an upstream response body as UTF-8 while strictly capping consumed bytes
 * before decoding to protect the Worker isolate from oversized payloads.
 */
async function readBoundedText(res: Response, maxBytes: number): Promise<string | null> {
  const contentLengthHeader = res.headers.get('content-length');
  if (contentLengthHeader) {
    const declared = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
  }

  if (!res.body || typeof res.body.getReader !== 'function') {
    const text = await res.text();
    return new TextEncoder().encode(text).byteLength <= maxBytes ? text : null;
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

/**
 * Extracts the preferred `.apk` asset (excluding debug/unsigned builds) and optional
 * companion `.apk.sha256` URL from GitHub's `releases/expanded_assets/<tag>` HTML fragment.
 */
export function extractPreferredApkFromExpandedAssets(
  html: string,
  expectedTag: string,
  repo = DEFAULT_POLICY_GITHUB_REPO,
): ExpandedApkCandidate | null {
  if (!html || html.length > MAX_HTML_OR_FEED_BYTES) return null;
  const safeRepo = normalizeRepo(repo);
  const pathPrefix = `/${safeRepo}/releases/download/`;
  const encodedTag = encodeURIComponent(expectedTag);
  const hrefRe = /href="([^"]+\.apk(?:\.sha256)?)"/gi;
  const apks: Array<{ name: string; apkUrl: string; rank: number }> = [];
  const sha256Files = new Set<string>();

  for (const match of html.matchAll(hrefRe)) {
    const rawPath = match[1];
    if (!rawPath?.startsWith(pathPrefix)) continue;
    const rest = rawPath.slice(pathPrefix.length);
    const parts = rest.split('/');
    if (parts.length !== 2) continue;
    const [pathTag, rawFile] = parts;
    if (!pathTag || !rawFile) continue;
    if (pathTag !== encodedTag && safeDecodeURIComponent(pathTag) !== expectedTag) continue;
    const fileName = safeDecodeURIComponent(rawFile);
    if (!fileName || fileName.includes('..') || fileName.startsWith('.')) continue;

    if (fileName.endsWith('.apk.sha256')) {
      const baseApk = fileName.slice(0, -'.sha256'.length);
      if (isSafeApkName(baseApk)) {
        sha256Files.add(baseApk);
      }
      continue;
    }

    if (isSafeApkName(fileName)) {
      const rank = rankAndroidApkAsset(fileName);
      if (rank > 0) {
        apks.push({
          name: fileName,
          apkUrl: buildAssetUrl(safeRepo, expectedTag, fileName),
          rank,
        });
      }
    }
  }

  let best: { name: string; apkUrl: string; rank: number } | null = null;
  for (const candidate of apks) {
    if (!best || candidate.rank > best.rank) {
      best = candidate;
    }
  }
  if (!best) return null;

  return {
    name: best.name,
    apkUrl: best.apkUrl,
    sha256Url: sha256Files.has(best.name) ? buildAssetUrl(safeRepo, expectedTag, `${best.name}.sha256`) : null,
    rank: best.rank,
  };
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(100, timeoutMs));
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchSha256FromUrl(
  fetchImpl: typeof fetch,
  sha256Url: string,
  remainingTimeout: () => number,
): Promise<string | undefined> {
  const budget = remainingTimeout();
  if (budget <= 0) return undefined;
  try {
    const res = await fetchWithTimeout(
      fetchImpl,
      sha256Url,
      {
        headers: { 'User-Agent': 'TideHand-MobileUpdates/1.0' },
        redirect: 'follow',
      },
      budget,
    );
    if (!res.ok) return undefined;
    const text = await readBoundedText(res, MAX_SHA256_FILE_BYTES);
    return text ? parseSha256ChecksumText(text) : undefined;
  } catch {
    return undefined;
  }
}

async function probeTagsForAndroidPolicy(
  tags: string[],
  repo: string,
  fetchImpl: typeof fetch,
  remainingTimeout: () => number,
): Promise<ResolvedAndroidPolicySurface | null> {
  // Never let a prerelease (e.g. mobile-v0.1.5-rc.1) leapfrog stable releases in production policy.json.
  const stableTags = tags.filter((tag) => !isPrereleaseTag(tag));
  if (stableTags.length === 0) return null;

  let fallback: { tag: string; candidate: ExpandedApkCandidate } | null = null;

  for (const tag of stableTags.slice(0, MAX_MOBILE_TAG_PROBES)) {
    const budget = remainingTimeout();
    if (budget <= 0) break;
    const expandedUrl = `https://github.com/${repo}/releases/expanded_assets/${encodeURIComponent(tag)}`;
    try {
      const res = await fetchWithTimeout(
        fetchImpl,
        expandedUrl,
        {
          headers: { 'User-Agent': 'TideHand-MobileUpdates/1.0', Accept: 'text/html' },
          redirect: 'follow',
        },
        budget,
      );
      if (!res.ok) continue;
      const html = await readBoundedText(res, MAX_HTML_OR_FEED_BYTES);
      if (!html) continue;
      const candidate = extractPreferredApkFromExpandedAssets(html, tag, repo);
      if (!candidate) continue;

      if (candidate.rank >= PRODUCTION_APK_MIN_RANK) {
        const apkSha256 = candidate.sha256Url
          ? await fetchSha256FromUrl(fetchImpl, candidate.sha256Url, remainingTimeout)
          : undefined;
        return {
          latestVersion: tag.slice('mobile-v'.length),
          minimumVersion: null,
          apkUrl: candidate.apkUrl,
          ...(apkSha256 ? { apkSha256 } : {}),
          releaseUrl: buildReleaseUrl(repo, tag),
        };
      }

      if (!fallback || candidate.rank > fallback.candidate.rank) {
        fallback = { tag, candidate };
      }
    } catch {
      // Try next stable tag candidate.
    }
  }

  if (!fallback) return null;
  const apkSha256 = fallback.candidate.sha256Url
    ? await fetchSha256FromUrl(fetchImpl, fallback.candidate.sha256Url, remainingTimeout)
    : undefined;
  return {
    latestVersion: fallback.tag.slice('mobile-v'.length),
    minimumVersion: null,
    apkUrl: fallback.candidate.apkUrl,
    ...(apkSha256 ? { apkSha256 } : {}),
    releaseUrl: buildReleaseUrl(repo, fallback.tag),
  };
}

async function selectAndroidPolicyFromApi(
  releases: GitHubReleaseRecord[],
  repo: string,
  fetchImpl: typeof fetch,
  remainingTimeout: () => number,
): Promise<ResolvedAndroidPolicySurface | null> {
  if (!Array.isArray(releases)) return null;

  // Sort eligible non-draft stable mobile-v* releases strictly by SemVer descending
  // so maintenance backports or out-of-order publish dates never regress latestVersion.
  const rankedReleases: Array<{ rel: GitHubReleaseRecord; parsed: ParsedMobileTag }> = [];
  for (const rel of releases) {
    if (!rel || rel.draft) continue;
    const tag = typeof rel.tag_name === 'string' ? rel.tag_name.trim() : '';
    const parsed = parseMobileTag(tag);
    if (!parsed || parsed.prerelease !== null) continue;
    rankedReleases.push({ rel, parsed });
  }
  rankedReleases.sort((a, b) => compareParsedMobileTagsDescending(a.parsed, b.parsed));

  const findRelease = (allowGithubPrereleaseFlag: boolean, minRank: number) => {
    for (const { rel, parsed } of rankedReleases) {
      if (!allowGithubPrereleaseFlag && rel.prerelease) continue;
      const assets = Array.isArray(rel.assets) ? rel.assets : [];
      let best: { asset: GitHubReleaseAsset; rank: number } | null = null;
      for (const asset of assets) {
        if (!asset || typeof asset.name !== 'string') continue;
        if (!isSafeApkName(asset.name) || !isSafeDownloadUrl(repo, asset.browser_download_url)) continue;
        const rank = rankAndroidApkAsset(asset.name);
        if (rank <= 0) continue;
        if (!best || rank > best.rank) {
          best = { asset, rank };
        }
      }
      if (best && best.rank >= minRank) {
        const assetName = best.asset.name!;
        const shaAsset = assets.find(
          (a) => a?.name === `${assetName}.sha256` && isSafeDownloadUrl(repo, a.browser_download_url),
        );
        const rawSize = best.asset.size;
        const apkSize =
          typeof rawSize === 'number' && Number.isSafeInteger(rawSize) && rawSize > 0 ? rawSize : undefined;
        return {
          tag: parsed.tag,
          apkUrl: buildAssetUrl(repo, parsed.tag, assetName),
          digest: parseAssetDigest(best.asset.digest),
          apkSize,
          sha256Url: shaAsset ? buildAssetUrl(repo, parsed.tag, `${assetName}.sha256`) : null,
        };
      }
    }
    return null;
  };

  const chosen =
    findRelease(false, PRODUCTION_APK_MIN_RANK) ??
    findRelease(true, PRODUCTION_APK_MIN_RANK) ??
    findRelease(false, 2) ??
    findRelease(true, 2);
  if (!chosen) return null;

  const apkSha256 =
    chosen.digest ??
    (chosen.sha256Url ? await fetchSha256FromUrl(fetchImpl, chosen.sha256Url, remainingTimeout) : undefined);

  return {
    latestVersion: chosen.tag.slice('mobile-v'.length),
    minimumVersion: null,
    apkUrl: chosen.apkUrl,
    ...(apkSha256 ? { apkSha256 } : {}),
    ...(chosen.apkSize !== undefined ? { apkSize: chosen.apkSize } : {}),
    releaseUrl: buildReleaseUrl(repo, chosen.tag),
  };
}

/**
 * Resolves the newest published stable Android APK release from GitHub Releases
 * using a zero-rate-limit Git Smart HTTP v2 cascade with Atom and REST API fallbacks.
 */
export async function resolveLatestAndroidPolicySurface(
  fetchImpl: typeof fetch,
  options: ResolveAndroidPolicyOptions = {},
): Promise<ResolvedAndroidPolicySurface | null> {
  const repo = normalizeRepo(options.repo);
  const timeoutMs = options.timeoutMs ?? UPSTREAM_TIMEOUT_MS;
  const totalTimeoutMs = options.totalTimeoutMs ?? MAX_TOTAL_TIMEOUT_MS;
  const deadline = Date.now() + totalTimeoutMs;
  const remainingTimeout = () => Math.min(timeoutMs, Math.max(0, deadline - Date.now()));

  // Tier 1: Git Smart HTTP v2 ls-refs (exempt from GitHub REST API 60 req/hr limit).
  try {
    const budget = remainingTimeout();
    if (budget > 0) {
      const res = await fetchWithTimeout(
        fetchImpl,
        `https://github.com/${repo}.git/git-upload-pack`,
        {
          method: 'POST',
          headers: {
            'User-Agent': 'TideHand-MobileUpdates/1.0',
            'Git-Protocol': 'version=2',
            'Content-Type': 'application/x-git-upload-pack-request',
            Accept: 'application/x-git-upload-pack-result',
          },
          body: MOBILE_TAGS_LS_REFS_BODY,
        },
        budget,
      );
      if (res.ok) {
        const text = await readBoundedText(res, MAX_HTML_OR_FEED_BYTES);
        if (text) {
          const tags = extractMobileTagsFromGitLsRefs(text);
          const resolved = await probeTagsForAndroidPolicy(tags, repo, fetchImpl, remainingTimeout);
          if (resolved) return resolved;
        }
      }
    }
  } catch {
    // Fall through to Tier 2A.
  }

  // Tier 2A: GitHub Releases Atom feed -> expanded_assets probe.
  try {
    const budget = remainingTimeout();
    if (budget > 0) {
      const atomRes = await fetchWithTimeout(
        fetchImpl,
        `https://github.com/${repo}/releases.atom`,
        {
          headers: {
            'User-Agent': 'TideHand-MobileUpdates/1.0',
            Accept: 'application/atom+xml, application/xml',
          },
          redirect: 'follow',
        },
        budget,
      );
      if (atomRes.ok) {
        const atomText = await readBoundedText(atomRes, MAX_HTML_OR_FEED_BYTES);
        if (atomText) {
          const tags = extractMobileTagsFromAtom(atomText, repo);
          const resolved = await probeTagsForAndroidPolicy(tags, repo, fetchImpl, remainingTimeout);
          if (resolved) return resolved;
        }
      }
    }
  } catch {
    // Fall through to Tier 2B.
  }

  // Tier 2B: GitHub Releases REST API fallback (optional GITHUB_TOKEN).
  try {
    const budget = remainingTimeout();
    if (budget > 0) {
      const headers: Record<string, string> = {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'TideHand-MobileUpdates/1.0',
      };
      if (options.githubToken?.trim()) {
        headers.Authorization = `Bearer ${options.githubToken.trim()}`;
      }
      const apiRes = await fetchWithTimeout(
        fetchImpl,
        `https://api.github.com/repos/${repo}/releases?per_page=100`,
        { headers },
        budget,
      );
      if (apiRes.ok) {
        const rawJson = await readBoundedText(apiRes, MAX_RELEASES_API_BYTES);
        if (rawJson) {
          const records = JSON.parse(rawJson) as GitHubReleaseRecord[];
          const resolved = await selectAndroidPolicyFromApi(records, repo, fetchImpl, remainingTimeout);
          if (resolved) return resolved;
        }
      }
    }
  } catch {
    // Fail-open; caller returns 404 when no static policy exists either.
  }

  return null;
}

/**
 * Parses an optional static R2 `policy.json` text and checks whether `surfaces.android`
 * already pins an explicit `latestVersion` (skipping dynamic GitHub resolution).
 */
export function parseStaticPolicyDocument(rawText: string | null): PolicyDocument | null {
  if (!rawText) return null;
  try {
    const parsed = JSON.parse(rawText);
    if (!isRecord(parsed) || parsed.schemaVersion !== 1 || !isRecord(parsed.surfaces)) return null;
    const surfaces: Record<string, PolicySurface> = {};
    for (const [key, val] of Object.entries(parsed.surfaces)) {
      if (isRecord(val)) {
        surfaces[key] = { ...val } as PolicySurface;
      }
    }
    return {
      schemaVersion: 1,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
      surfaces,
    };
  } catch {
    return null;
  }
}

export function hasPinnedAndroidVersion(doc: PolicyDocument | null): boolean {
  const android = doc?.surfaces.android;
  return typeof android?.latestVersion === 'string' && android.latestVersion.trim().length > 0;
}

/**
 * Merges an optional static R2 policy document with a dynamically resolved Android
 * release surface. Static R2 fields always take precedence over dynamic defaults.
 */
export function mergePolicyWithAndroidRelease(
  staticDoc: PolicyDocument | null,
  dynamicAndroid: ResolvedAndroidPolicySurface | null,
  now: () => Date = () => new Date(),
): PolicyDocument | null {
  if (staticDoc && hasPinnedAndroidVersion(staticDoc)) {
    return staticDoc;
  }

  if (!staticDoc && !dynamicAndroid) {
    return null;
  }

  const baseSurfaces: Record<string, PolicySurface> = staticDoc ? { ...staticDoc.surfaces } : {};
  if (dynamicAndroid) {
    const existingAndroid = isRecord(baseSurfaces.android) ? baseSurfaces.android : {};
    baseSurfaces.android = {
      ...dynamicAndroid,
      ...existingAndroid,
      latestVersion:
        typeof existingAndroid.latestVersion === 'string' && existingAndroid.latestVersion.trim()
          ? existingAndroid.latestVersion.trim()
          : dynamicAndroid.latestVersion,
    };
  }

  return {
    schemaVersion: 1,
    updatedAt: staticDoc?.updatedAt ?? now().toISOString(),
    surfaces: baseSurfaces,
  };
}
