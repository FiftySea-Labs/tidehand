/**
 * Full-package remote Skill fetcher with bounded streaming downloads, ClawHub ZIP
 * support, GitHub `codeload` archive extraction (with Tree API fallback for large
 * monorepos), TOCTOU-eliminating bundle digest caching, and install progress tracking.
 */

import { realpathSync } from 'node:fs';
import { HostError, type Handlers, type Store } from '../../shared/host';
import { resolveRuntimeFetch } from '../platform/runtime-fetch';
import { verifyManagedTargetDir } from '../skills/atomic-swap';
import {
  MAX_SKILL_ARCHIVE_BYTES,
  MAX_SKILL_MANIFEST_BYTES,
  MAX_SKILL_PACKAGE_FILES,
  MAX_SKILL_SINGLE_FILE_BYTES,
} from '../skills/limits';
import { optionalText, text } from './common';
import { resolveManagedSkillTargetDir } from './skill-files';
import { parseGitHubSkillSource } from './skill-github-source';
import {
  computeSkillBundleDigest,
  inspectSkillPackage,
  isIgnorableArchiveEntry,
  isUnsafeSkillArchivePath,
  isZipMagic,
  readSkillArchive,
  type InspectedSkillPackage,
  type SkillPackageContent,
} from './skill-package';
import {
  fetchGitHubSkillCompanionFiles,
  fetchRemoteSkillPreview,
  readBoundedSkillResponseText,
  searchSkillRegistry,
  type SkillRegistrySource,
} from './skill-registry';
import { SKILLS_TABLE, type Skill } from './skills/types';

export type RemoteSkillInstallSourceKind = SkillRegistrySource | 'github';

export type SkillInstallProgressPhase =
  | 'fetching_info'
  | 'downloading'
  | 'extracting'
  | 'installing'
  | 'done'
  | 'failed';

export interface SkillInstallProgressSnapshot {
  key: string;
  phase: SkillInstallProgressPhase;
  receivedBytes?: number;
  totalBytes?: number;
  fileCount?: number;
  updatedAt: number;
}

export interface FetchedRemoteSkillPackage {
  pkg: SkillPackageContent;
  inspected: InspectedSkillPackage;
  resolvedUrl: string;
  slug: string;
  sourceKind: RemoteSkillInstallSourceKind;
  source: string;
  sourceVersion?: string;
  packageKind: 'archive' | 'manifest_only';
  bundleDigest: string;
}

interface CachedRemotePackageEntry {
  fetched: FetchedRemoteSkillPackage;
  bytes: number;
  cachedAt: number;
}

const CACHE_MAX_ENTRIES = 8;
const CACHE_MAX_TOTAL_BYTES = 100 * 1024 * 1024;
const CACHE_TTL_MS = 5 * 60 * 1000;
const PROGRESS_TTL_MS = 30 * 1000;
const MAX_TREE_JSON_BYTES = 4 * 1024 * 1024;
const TREE_DOWNLOAD_CONCURRENCY = 6;
const SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

const packageCache = new Map<string, CachedRemotePackageEntry>();
const installProgressMap = new Map<string, SkillInstallProgressSnapshot>();

function pruneProgressMap(): void {
  const now = Date.now();
  for (const [key, entry] of installProgressMap) {
    if (now - entry.updatedAt > PROGRESS_TTL_MS) {
      installProgressMap.delete(key);
    }
  }
}

export function reportSkillInstallProgress(
  key: string | undefined,
  phase: SkillInstallProgressPhase,
  extra?: { receivedBytes?: number; totalBytes?: number; fileCount?: number },
): void {
  if (!key) return;
  pruneProgressMap();
  installProgressMap.set(key, {
    key,
    phase,
    ...(extra?.receivedBytes !== undefined ? { receivedBytes: extra.receivedBytes } : {}),
    ...(extra?.totalBytes !== undefined ? { totalBytes: extra.totalBytes } : {}),
    ...(extra?.fileCount !== undefined ? { fileCount: extra.fileCount } : {}),
    updatedAt: Date.now(),
  });
}

export function getSkillInstallProgress(key: string): SkillInstallProgressSnapshot | undefined {
  pruneProgressMap();
  return installProgressMap.get(key);
}

function prunePackageCache(): void {
  const now = Date.now();
  for (const [key, entry] of packageCache) {
    if (now - entry.cachedAt > CACHE_TTL_MS) {
      packageCache.delete(key);
    }
  }
}

function keepCachedPackage(fetched: FetchedRemoteSkillPackage): void {
  prunePackageCache();
  const bytes = fetched.inspected.totalBytes;
  if (bytes > CACHE_MAX_TOTAL_BYTES) return;
  packageCache.delete(fetched.bundleDigest);
  packageCache.set(fetched.bundleDigest, { fetched, bytes, cachedAt: Date.now() });

  let totalBytes = 0;
  for (const entry of packageCache.values()) totalBytes += entry.bytes;
  for (const [key, entry] of packageCache) {
    if (key === fetched.bundleDigest) continue;
    if (packageCache.size <= CACHE_MAX_ENTRIES && totalBytes <= CACHE_MAX_TOTAL_BYTES) break;
    packageCache.delete(key);
    totalBytes -= entry.bytes;
  }
}

export function getCachedRemoteSkillPackage(bundleDigest: string | undefined): FetchedRemoteSkillPackage | undefined {
  if (!bundleDigest) return undefined;
  prunePackageCache();
  return packageCache.get(bundleDigest)?.fetched;
}

export function clearRemoteSkillPackageCache(): void {
  packageCache.clear();
  installProgressMap.clear();
}

async function readBinaryResponseBounded(res: Response, maxBytes: number, progressKey?: string): Promise<Uint8Array> {
  const contentLengthHeader = res.headers.get('content-length');
  const declaredLength = contentLengthHeader ? Number.parseInt(contentLengthHeader, 10) : Number.NaN;
  const totalBytes = Number.isFinite(declaredLength) && declaredLength > 0 ? declaredLength : undefined;
  if (totalBytes !== undefined && totalBytes > maxBytes) {
    throw new HostError('RESOURCE_TOO_LARGE', {
      limitKind: 'skill_archive',
      maxBytes,
      actualBytes: totalBytes,
      reason: `Remote skill archive exceeds maximum allowed size (${Math.round(maxBytes / (1024 * 1024))} MB).`,
    });
  }

  if (!res.body) {
    const ab = await res.arrayBuffer();
    const out = new Uint8Array(ab);
    if (out.byteLength > maxBytes) {
      throw new HostError('RESOURCE_TOO_LARGE', {
        limitKind: 'skill_archive',
        maxBytes,
        actualBytes: out.byteLength,
        reason: `Remote skill archive exceeds maximum allowed size (${Math.round(maxBytes / (1024 * 1024))} MB).`,
      });
    }
    reportSkillInstallProgress(progressKey, 'downloading', {
      receivedBytes: out.byteLength,
      totalBytes: totalBytes ?? out.byteLength,
    });
    return out;
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      received += value.byteLength;
      if (received > maxBytes) {
        await reader.cancel().catch(() => {
          // Best-effort abort on oversized remote stream.
        });
        throw new HostError('RESOURCE_TOO_LARGE', {
          limitKind: 'skill_archive',
          maxBytes,
          actualBytes: received,
          reason: `Remote skill archive exceeds maximum allowed size (${Math.round(maxBytes / (1024 * 1024))} MB).`,
        });
      }
      chunks.push(value);
      reportSkillInstallProgress(progressKey, 'downloading', { receivedBytes: received, totalBytes });
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

function parseVersionFromContentDisposition(header: string | null): string | undefined {
  if (!header) return undefined;
  const match = /filename="?([^";]+)"?/iu.exec(header);
  if (!match?.[1]) return undefined;
  const verMatch = /-(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.]+)?)\.zip$/iu.exec(match[1].trim());
  return verMatch?.[1];
}

function buildManifestOnlyPackage(params: {
  content: string;
  companions?: ReadonlyArray<{ relPath: string; content: string }>;
  fallbackName: string;
  slug: string;
  resolvedUrl: string;
  sourceKind: RemoteSkillInstallSourceKind;
  source: string;
}): FetchedRemoteSkillPackage {
  const files: Record<string, Uint8Array> = {
    'SKILL.md': new TextEncoder().encode(params.content),
  };
  for (const comp of params.companions ?? []) {
    files[comp.relPath] = new TextEncoder().encode(comp.content);
  }
  const executable = new Set<string>();
  const inspected = inspectSkillPackage(files, executable, params.fallbackName);
  const pkg: SkillPackageContent = { files, executable };
  const bundleDigest = computeSkillBundleDigest(pkg.files, pkg.executable);
  const fetched: FetchedRemoteSkillPackage = {
    pkg,
    inspected,
    resolvedUrl: params.resolvedUrl,
    slug: params.slug,
    sourceKind: params.sourceKind,
    source: params.source,
    packageKind: 'manifest_only',
    bundleDigest,
  };
  keepCachedPackage(fetched);
  return fetched;
}

function parseRawGitHubManifestUrl(resolvedUrl: string): {
  owner: string;
  repo: string;
  ref: string;
  subDir: string;
} | null {
  let parsed: URL;
  try {
    parsed = new URL(resolvedUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== 'raw.githubusercontent.com') {
    return null;
  }
  const parts = parsed.pathname.split('/').filter(Boolean);
  if (parts.length < 4 || parts[parts.length - 1]?.toLowerCase() !== 'skill.md') {
    return null;
  }
  // Support both modern `/owner/repo/refs/heads/<branch>/[sub/...]SKILL.md` (and `refs/tags/<tag>`)
  // and classic `/owner/repo/<ref>/[sub/...]SKILL.md`.
  const isRefsPath = parts[2] === 'refs' && (parts[3] === 'heads' || parts[3] === 'tags') && parts.length >= 6;
  const owner = parts[0];
  const repo = parts[1];
  const ref = isRefsPath ? parts[4] : parts[2];
  const subParts = isRefsPath ? parts.slice(5, -1) : parts.slice(3, -1);
  if (
    !owner ||
    !repo ||
    !ref ||
    [owner, repo, ref, ...subParts].some((seg) => !seg || seg === '.' || seg === '..' || !SAFE_SEGMENT_RE.test(seg))
  ) {
    return null;
  }
  return { owner, repo, ref, subDir: subParts.join('/') };
}

async function tryFetchCodeloadZip(params: {
  owner: string;
  repo: string;
  ref: string;
  subDir: string;
  fetchImpl: typeof fetch;
  timeoutMs: number;
  progressKey?: string;
}): Promise<{ pkg: SkillPackageContent; resolvedUrl: string } | { oversized: true } | null> {
  const refCandidates: string[] = [];
  if (params.ref === 'HEAD') {
    refCandidates.push('HEAD');
  } else {
    refCandidates.push(`refs/heads/${encodeURIComponent(params.ref)}`, encodeURIComponent(params.ref));
  }

  for (const refPath of refCandidates) {
    const zipUrl = `https://codeload.github.com/${encodeURIComponent(params.owner)}/${encodeURIComponent(params.repo)}/zip/${refPath}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), params.timeoutMs);
    timer.unref?.();
    try {
      const res = await params.fetchImpl(zipUrl, {
        method: 'GET',
        headers: { Accept: 'application/zip, application/octet-stream;q=0.9', 'User-Agent': 'TideHand/0.1.0' },
        redirect: 'error',
        signal: controller.signal,
      });
      if (res.status === 404) continue;
      if (!res.ok) continue;
      const bytes = await readBinaryResponseBounded(res, MAX_SKILL_ARCHIVE_BYTES, params.progressKey);
      if (!isZipMagic(bytes)) continue;
      reportSkillInstallProgress(params.progressKey, 'extracting');
      const pkg = readSkillArchive(bytes, params.subDir ? { subDir: params.subDir } : undefined);
      return { pkg, resolvedUrl: zipUrl };
    } catch (err) {
      if (err instanceof HostError && err.code === 'RESOURCE_TOO_LARGE' && err.details?.limitKind === 'skill_archive') {
        if (params.subDir) return { oversized: true };
        throw err;
      }
      if (err instanceof HostError && (err.code === 'SKILL_FILE_FORBIDDEN' || err.code === 'RESOURCE_TOO_LARGE')) {
        throw err;
      }
      // Network error / abort / non-zip response: try next candidate or fallback.
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

async function tryFetchGitHubSubDirViaTree(params: {
  owner: string;
  repo: string;
  ref: string;
  subDir: string;
  fetchImpl: typeof fetch;
  timeoutMs: number;
  progressKey?: string;
}): Promise<SkillPackageContent | null> {
  const treeUrl = `https://api.github.com/repos/${encodeURIComponent(params.owner)}/${encodeURIComponent(params.repo)}/git/trees/${encodeURIComponent(params.ref)}?recursive=1`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.min(params.timeoutMs, 10_000));
  timer.unref?.();
  let entries: Array<{ path?: string; type?: string; mode?: string; size?: number }> = [];
  try {
    const res = await params.fetchImpl(treeUrl, {
      method: 'GET',
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'TideHand/0.1.0' },
      redirect: 'error',
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const rawJson = await readBoundedSkillResponseText(res, MAX_TREE_JSON_BYTES);
    const parsed = JSON.parse(rawJson) as {
      tree?: Array<{ path?: string; type?: string; mode?: string; size?: number }>;
    };
    entries = Array.isArray(parsed.tree) ? parsed.tree : [];
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }

  const prefix = params.subDir ? `${params.subDir}/` : '';
  const selected: Array<{ fullPath: string; relPath: string; executable: boolean; size: number }> = [];
  const seenLower = new Set<string>();
  let declaredBytes = 0;
  for (const entry of entries) {
    if (entry.type !== 'blob' || typeof entry.path !== 'string') continue;
    if (prefix && !entry.path.startsWith(prefix)) continue;
    const relPath = prefix ? entry.path.slice(prefix.length) : entry.path;
    if (!relPath) continue;
    if (isIgnorableArchiveEntry(relPath)) continue;
    if (entry.mode === '120000') {
      throw new HostError('SKILL_FILE_FORBIDDEN', {
        path: relPath,
        reason: 'Symbolic links are not permitted in skill packages.',
      });
    }
    if (isUnsafeSkillArchivePath(relPath)) {
      throw new HostError('SKILL_FILE_FORBIDDEN', {
        path: relPath,
        reason: `Unsafe or disallowed file path "${relPath}" in remote skill repository.`,
      });
    }
    const lowerKey = relPath.toLowerCase();
    if (seenLower.has(lowerKey)) {
      throw new HostError('SKILL_FILE_FORBIDDEN', {
        path: relPath,
        reason: `Duplicate case-colliding file path "${relPath}" in remote skill repository.`,
      });
    }
    seenLower.add(lowerKey);
    const size = typeof entry.size === 'number' && Number.isFinite(entry.size) ? entry.size : 0;
    if (size > MAX_SKILL_SINGLE_FILE_BYTES) {
      throw new HostError('RESOURCE_TOO_LARGE', {
        limitKind: 'skill_single_file',
        maxBytes: MAX_SKILL_SINGLE_FILE_BYTES,
        actualBytes: size,
        path: relPath,
      });
    }
    selected.push({ fullPath: entry.path, relPath, executable: entry.mode === '100755', size });
    if (selected.length > MAX_SKILL_PACKAGE_FILES) {
      throw new HostError('RESOURCE_TOO_LARGE', {
        limitKind: 'skill_files',
        maxFiles: MAX_SKILL_PACKAGE_FILES,
        actualFiles: selected.length,
      });
    }
    declaredBytes += size;
    if (declaredBytes > MAX_SKILL_ARCHIVE_BYTES) {
      throw new HostError('RESOURCE_TOO_LARGE', {
        limitKind: 'skill_archive',
        maxBytes: MAX_SKILL_ARCHIVE_BYTES,
        actualBytes: declaredBytes,
      });
    }
  }
  if (!selected.some((item) => item.relPath === 'SKILL.md' || item.relPath === 'skill.md')) {
    return null;
  }

  const files: Record<string, Uint8Array> = {};
  const executable = new Set<string>();
  let totalBytes = 0;
  let index = 0;
  const downloadController = new AbortController();
  const downloadTimer = setTimeout(() => downloadController.abort(), params.timeoutMs);
  downloadTimer.unref?.();

  const worker = async (): Promise<void> => {
    while (index < selected.length) {
      if (downloadController.signal.aborted) return;
      const current = selected[index++]!;
      const encodedPath = current.fullPath.split('/').map(encodeURIComponent).join('/');
      const rawUrl = `https://raw.githubusercontent.com/${encodeURIComponent(params.owner)}/${encodeURIComponent(params.repo)}/${encodeURIComponent(params.ref)}/${encodedPath}`;
      const res = await params.fetchImpl(rawUrl, {
        method: 'GET',
        headers: { 'User-Agent': 'TideHand/0.1.0' },
        redirect: 'error',
        signal: downloadController.signal,
      });
      if (!res.ok) {
        downloadController.abort();
        throw new HostError('SKILL_DOWNLOAD_FAILED', { status: res.status, path: current.relPath });
      }
      const bytes = await readBinaryResponseBounded(res, MAX_SKILL_SINGLE_FILE_BYTES);
      totalBytes += bytes.byteLength;
      if (totalBytes > MAX_SKILL_ARCHIVE_BYTES) {
        downloadController.abort();
        throw new HostError('RESOURCE_TOO_LARGE', {
          limitKind: 'skill_archive',
          maxBytes: MAX_SKILL_ARCHIVE_BYTES,
          actualBytes: totalBytes,
        });
      }
      files[current.relPath] = bytes;
      if (current.executable) executable.add(current.relPath);
      reportSkillInstallProgress(params.progressKey, 'downloading', {
        receivedBytes: totalBytes,
        totalBytes: declaredBytes || undefined,
        fileCount: Object.keys(files).length,
      });
    }
  };

  try {
    await Promise.all(Array.from({ length: Math.min(TREE_DOWNLOAD_CONCURRENCY, selected.length) }, () => worker()));
  } catch (err) {
    downloadController.abort();
    if (err instanceof HostError) throw err;
    throw new HostError('SKILL_DOWNLOAD_FAILED', { reason: err instanceof Error ? err.message : 'Download aborted.' });
  } finally {
    clearTimeout(downloadTimer);
  }
  return Object.keys(files).length === selected.length ? { files, executable } : null;
}

async function fetchClawHubSkillPackage(params: {
  source: string;
  slug?: string;
  fetchImpl: typeof fetch;
  timeoutMs: number;
  progressKey?: string;
}): Promise<FetchedRemoteSkillPackage> {
  const cleanSlug = (params.slug || params.source.split('/').pop() || '').trim();
  if (!cleanSlug || !SAFE_SEGMENT_RE.test(cleanSlug)) {
    throw new HostError('SKILL_SOURCE_INVALID');
  }
  const safeSlugBase =
    cleanSlug
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .slice(0, 64) || 'skill';
  const managedSlug = `clawhub-${safeSlugBase}`.slice(0, 64);

  // Primary path: download full ClawHub ZIP archive containing SKILL.md + scripts + references.
  const downloadUrl = `https://clawhub.ai/api/v1/download?slug=${encodeURIComponent(cleanSlug)}`;
  reportSkillInstallProgress(params.progressKey, 'downloading');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), params.timeoutMs);
  timer.unref?.();
  try {
    const res = await params.fetchImpl(downloadUrl, {
      method: 'GET',
      headers: { Accept: 'application/zip, application/octet-stream;q=0.9', 'User-Agent': 'TideHand/0.1.0' },
      redirect: 'error',
      signal: controller.signal,
    });
    if (res.ok) {
      const bytes = await readBinaryResponseBounded(res, MAX_SKILL_ARCHIVE_BYTES, params.progressKey);
      if (isZipMagic(bytes)) {
        reportSkillInstallProgress(params.progressKey, 'extracting');
        const pkg = readSkillArchive(bytes);
        const inspected = inspectSkillPackage(pkg.files, pkg.executable, safeSlugBase);
        const bundleDigest = computeSkillBundleDigest(pkg.files, pkg.executable);
        const sourceVersion = parseVersionFromContentDisposition(res.headers.get('content-disposition'));
        const fetched: FetchedRemoteSkillPackage = {
          pkg,
          inspected,
          resolvedUrl: downloadUrl,
          slug: managedSlug,
          sourceKind: 'clawhub',
          source: params.source,
          ...(sourceVersion ? { sourceVersion } : {}),
          packageKind: 'archive',
          bundleDigest,
        };
        keepCachedPackage(fetched);
        return fetched;
      }
    }
  } catch (err) {
    if (err instanceof HostError && (err.code === 'RESOURCE_TOO_LARGE' || err.code === 'SKILL_FILE_FORBIDDEN')) {
      throw err;
    }
    // Fall through to single-manifest ClawHub preview when download endpoint is unavailable.
  } finally {
    clearTimeout(timer);
  }

  // Fallback path: fetch SKILL.md only.
  const preview = await fetchRemoteSkillPreview({
    sourceKind: 'clawhub',
    source: params.source,
    slug: params.slug,
    fetchImpl: params.fetchImpl,
    timeoutMs: Math.min(params.timeoutMs, 10_000),
  });
  return buildManifestOnlyPackage({
    content: preview.content,
    fallbackName: safeSlugBase,
    slug: preview.slug,
    resolvedUrl: preview.resolvedUrl,
    sourceKind: 'clawhub',
    source: params.source,
  });
}

async function fetchGitHubOrRegistrySkillPackage(params: {
  sourceKind: 'github' | 'skills.sh' | 'curated';
  source: string;
  skillId?: string;
  slug?: string;
  fetchImpl: typeof fetch;
  timeoutMs: number;
  progressKey?: string;
}): Promise<FetchedRemoteSkillPackage> {
  reportSkillInstallProgress(params.progressKey, 'fetching_info');

  let manifestContent: string | null = null;
  let resolvedManifestUrl = '';
  let managedSlug = '';

  if (params.sourceKind === 'github') {
    const parsed = parseGitHubSkillSource(params.source);
    managedSlug = parsed.slug;
    const tryFetchManifest = async (url: string): Promise<string | null> => {
      const res = await params.fetchImpl(url, {
        method: 'GET',
        headers: { Accept: 'text/plain', 'User-Agent': 'TideHand/0.1.0' },
        redirect: 'error',
      });
      if (res.status === 404) return null;
      if (!res.ok) throw new HostError('SKILL_DOWNLOAD_FAILED', { status: res.status });
      return readBoundedSkillResponseText(res, MAX_SKILL_MANIFEST_BYTES);
    };
    manifestContent = await tryFetchManifest(parsed.rawUrl);
    resolvedManifestUrl = parsed.rawUrl;
    if (manifestContent === null && parsed.fallbackRawUrl) {
      manifestContent = await tryFetchManifest(parsed.fallbackRawUrl);
      if (manifestContent !== null) resolvedManifestUrl = parsed.fallbackRawUrl;
    }
    if (manifestContent === null) {
      try {
        const repoSource = parsed.displaySource.split('@')[0]!;
        const fallback = await fetchRemoteSkillPreview({
          sourceKind: 'skills.sh',
          source: repoSource,
          fetchImpl: params.fetchImpl,
          timeoutMs: Math.min(params.timeoutMs, 10_000),
        });
        manifestContent = fallback.content;
        resolvedManifestUrl = fallback.resolvedUrl;
      } catch (err) {
        if (err instanceof HostError && err.code === 'RESOURCE_TOO_LARGE') throw err;
        // Keep missing-manifest error below.
      }
    }
    if (!manifestContent?.trim()) {
      throw new HostError('SKILL_MANIFEST_REQUIRED');
    }
  } else {
    const preview = await fetchRemoteSkillPreview({
      sourceKind: params.sourceKind,
      source: params.source,
      skillId: params.skillId,
      slug: params.slug,
      fetchImpl: params.fetchImpl,
      timeoutMs: Math.min(params.timeoutMs, 10_000),
    });
    manifestContent = preview.content;
    resolvedManifestUrl = preview.resolvedUrl;
    managedSlug = preview.slug;
  }

  const ghTarget = parseRawGitHubManifestUrl(resolvedManifestUrl);
  if (ghTarget) {
    reportSkillInstallProgress(params.progressKey, 'downloading');
    const zipResult = await tryFetchCodeloadZip({
      ...ghTarget,
      fetchImpl: params.fetchImpl,
      timeoutMs: params.timeoutMs,
      progressKey: params.progressKey,
    });
    if (zipResult && 'pkg' in zipResult) {
      const inspected = inspectSkillPackage(zipResult.pkg.files, zipResult.pkg.executable, managedSlug);
      const bundleDigest = computeSkillBundleDigest(zipResult.pkg.files, zipResult.pkg.executable);
      const fetched: FetchedRemoteSkillPackage = {
        pkg: zipResult.pkg,
        inspected,
        resolvedUrl: resolvedManifestUrl,
        slug: managedSlug,
        sourceKind: params.sourceKind,
        source: params.source,
        sourceVersion: ghTarget.ref,
        packageKind: 'archive',
        bundleDigest,
      };
      keepCachedPackage(fetched);
      return fetched;
    }
    if (zipResult && 'oversized' in zipResult && ghTarget.subDir) {
      const treePkg = await tryFetchGitHubSubDirViaTree({
        ...ghTarget,
        fetchImpl: params.fetchImpl,
        timeoutMs: params.timeoutMs,
        progressKey: params.progressKey,
      });
      if (treePkg) {
        const inspected = inspectSkillPackage(treePkg.files, treePkg.executable, managedSlug);
        const bundleDigest = computeSkillBundleDigest(treePkg.files, treePkg.executable);
        const fetched: FetchedRemoteSkillPackage = {
          pkg: treePkg,
          inspected,
          resolvedUrl: resolvedManifestUrl,
          slug: managedSlug,
          sourceKind: params.sourceKind,
          source: params.source,
          sourceVersion: ghTarget.ref,
          packageKind: 'archive',
          bundleDigest,
        };
        keepCachedPackage(fetched);
        return fetched;
      }
    }
  }

  // Fallback: preserve manifest + best-effort text companions (e.g. offline test mocks or GitHub outages).
  const companions = await fetchGitHubSkillCompanionFiles({
    resolvedManifestUrl,
    fetchImpl: params.fetchImpl,
    timeoutMs: Math.min(params.timeoutMs, 6_000),
  });
  return buildManifestOnlyPackage({
    content: manifestContent,
    companions,
    fallbackName: managedSlug,
    slug: managedSlug,
    resolvedUrl: resolvedManifestUrl,
    sourceKind: params.sourceKind,
    source: params.source,
  });
}

/**
 * Fetches a complete remote Skill package from ClawHub, Skills.sh, Curated catalog, or GitHub,
 * returning validated files, script inventory, dependency hints, and a TOCTOU-safe `bundleDigest`.
 */
export async function fetchRemoteSkillPackage(params: {
  sourceKind: RemoteSkillInstallSourceKind;
  source: string;
  skillId?: string;
  slug?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  progressKey?: string;
}): Promise<FetchedRemoteSkillPackage> {
  const fetchImpl = await resolveRuntimeFetch(params.fetchImpl);
  const timeoutMs = params.timeoutMs ?? 45_000;
  try {
    const result =
      params.sourceKind === 'clawhub'
        ? await fetchClawHubSkillPackage({
            source: params.source,
            slug: params.slug,
            fetchImpl,
            timeoutMs,
            progressKey: params.progressKey,
          })
        : await fetchGitHubOrRegistrySkillPackage({
            sourceKind: params.sourceKind,
            source: params.source,
            skillId: params.skillId,
            slug: params.slug,
            fetchImpl,
            timeoutMs,
            progressKey: params.progressKey,
          });
    reportSkillInstallProgress(params.progressKey, 'done', {
      receivedBytes: result.inspected.totalBytes,
      totalBytes: result.inspected.totalBytes,
      fileCount: result.inspected.fileNames.length,
    });
    return result;
  } catch (err) {
    reportSkillInstallProgress(params.progressKey, 'failed');
    throw err;
  }
}

export interface SkillRegistryHandlerOptions {
  fetchImpl?: typeof fetch;
  store?: Store;
  dataRoot?: string;
}

export function createSkillRegistryHandlers(fetchOrOptions?: typeof fetch | SkillRegistryHandlerOptions): Handlers {
  const opts: SkillRegistryHandlerOptions =
    typeof fetchOrOptions === 'function' ? { fetchImpl: fetchOrOptions } : (fetchOrOptions ?? {});
  const { fetchImpl, store, dataRoot } = opts;

  return {
    'registry.searchSkills': async (input) => {
      const query = optionalText(input.query, 'query', 120);
      const limit = typeof input.limit === 'number' ? input.limit : undefined;
      const source =
        input.source === 'skills.sh' ||
        input.source === 'clawhub' ||
        input.source === 'curated' ||
        input.source === 'all'
          ? input.source
          : 'all';
      return searchSkillRegistry({ query, source, limit, fetchImpl });
    },
    'registry.previewSkill': async (input) => {
      const sourceKind: RemoteSkillInstallSourceKind =
        input.sourceKind === 'clawhub' ||
        input.sourceKind === 'curated' ||
        input.sourceKind === 'skills.sh' ||
        input.sourceKind === 'github'
          ? input.sourceKind
          : 'skills.sh';
      const source = text(input.source, 'source', 500);
      const skillId = optionalText(input.skillId, 'skillId', 120);
      const slug = optionalText(input.slug, 'slug', 120);
      const progressKey = optionalText(input.progressKey, 'progressKey', 120);
      const fetched = await fetchRemoteSkillPackage({
        sourceKind,
        source,
        skillId,
        slug,
        fetchImpl,
        progressKey,
      });
      let alreadyExists = false;
      let existingSkillName: string | undefined;
      if (dataRoot && store) {
        try {
          const targetDir = resolveManagedSkillTargetDir(dataRoot, fetched.slug);
          if (verifyManagedTargetDir(targetDir, fetched.slug)) {
            const realTarget = realpathSync(targetDir);
            const matched = store
              .list<Skill>(SKILLS_TABLE)
              .find((row) => row.status !== 'removed' && row.root === realTarget);
            if (matched) {
              alreadyExists = true;
              existingSkillName = matched.name;
            }
          }
        } catch {
          // Non-fatal check for existing managed skill metadata.
        }
      }
      return {
        name: fetched.inspected.name,
        description: fetched.inspected.description,
        content: fetched.inspected.skillMd,
        resolvedUrl: fetched.resolvedUrl,
        slug: fetched.slug,
        sourceKind: fetched.sourceKind,
        source: fetched.source,
        packageKind: fetched.packageKind,
        fileNames: fetched.inspected.fileNames,
        scriptFiles: fetched.inspected.scriptFiles,
        dependencyHints: fetched.inspected.dependencyHints,
        totalBytes: fetched.inspected.totalBytes,
        bundleDigest: fetched.bundleDigest,
        ...(fetched.sourceVersion ? { sourceVersion: fetched.sourceVersion } : {}),
        alreadyExists,
        ...(existingSkillName ? { existingSkillName } : {}),
      };
    },
    'registry.installProgress': (input) => {
      const key = text(input.key, 'key', 120);
      return getSkillInstallProgress(key) ?? null;
    },
  };
}
