import { createHash } from 'node:crypto';
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  renameSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { UpdateChannel } from '../../shared/update-policy';

export const BASE_VERSION_MARKER_FILE = 'base-version.json';
export const DEFAULT_UPDATER_CACHE_DIR_NAME = 'tidehand-updater';
export const DEFAULT_PREWARM_DELAY_MS = 60_000;
const PREWARM_MANIFEST_TIMEOUT_MS = 10_000;
const PREWARM_STREAM_STALL_TIMEOUT_MS = 60_000;

export interface UpdateCacheBaselineMarker {
  version: string;
  fileName: string;
  updatedAt: number;
}

export interface BaselineArtifactTarget {
  baseFileName: string;
  artifactName: string;
  blockmapName: string;
  manifestName: string;
}

export interface ReconcileCacheBaselineResult {
  evicted: boolean;
  previousVersion: string | null;
}

export interface PrewarmCacheBaselineOptions {
  cacheDir: string;
  currentVersion: string;
  channel: UpdateChannel;
  mirrorUrl: string;
  platform?: NodeJS.Platform;
  arch?: string;
  signal?: AbortSignal;
  isDownloadInFlight?: () => boolean;
  fetchImpl?: typeof fetch;
  onLog?: (level: 'info' | 'warn', message: string, data?: Record<string, unknown>) => void;
}

export interface PrewarmCacheBaselineResult {
  status: 'prewarmed' | 'already_ready' | 'skipped' | 'aborted';
  reason?: string;
}

/**
 * Resolves the OS cache directory used by `electron-updater` for differential downloads.
 */
export function resolveElectronUpdaterCacheDir(
  options: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; homeDir?: string; cacheDirName?: string } = {},
): string {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const home = options.homeDir ?? homedir();
  const dirName = options.cacheDirName ?? DEFAULT_UPDATER_CACHE_DIR_NAME;
  if (platform === 'darwin') {
    return join(home, 'Library', 'Caches', dirName);
  }
  if (platform === 'win32') {
    const base = env.LOCALAPPDATA?.trim() || join(home, 'AppData', 'Local');
    return join(base, dirName);
  }
  const base = env.XDG_CACHE_HOME?.trim() || join(home, '.cache');
  return join(base, dirName);
}

/**
 * Maps platform, arch, version, and channel to the cached baseline file used by
 * `electron-updater`'s `MacUpdater` (`update.zip`) and `NsisUpdater` (`installer.exe`).
 * Linux AppImage diffs directly against `$APPIMAGE` and needs no separate baseline copy.
 */
export function resolveBaselineArtifactTarget(
  platform: NodeJS.Platform,
  arch: string,
  version: string,
  channel: UpdateChannel,
): BaselineArtifactTarget | null {
  const cleanVersion = version.trim().replace(/^v/i, '');
  const prefix = channel === 'beta' ? 'beta' : 'latest';
  if (platform === 'darwin') {
    const normalizedArch = arch === 'x64' ? 'x64' : 'arm64';
    const artifactName = `TideHand-${cleanVersion}-mac-${normalizedArch}.zip`;
    return {
      baseFileName: 'update.zip',
      artifactName,
      blockmapName: `${artifactName}.blockmap`,
      manifestName: `${prefix}-mac.yml`,
    };
  }
  if (platform === 'win32') {
    const normalizedArch = arch === 'arm64' ? 'arm64' : 'x64';
    const artifactName = `TideHand-${cleanVersion}-win-${normalizedArch}.exe`;
    return {
      baseFileName: 'installer.exe',
      artifactName,
      blockmapName: `${artifactName}.blockmap`,
      manifestName: `${prefix}.yml`,
    };
  }
  return null;
}

export function readUpdateCacheBaselineMarker(cacheDir: string): UpdateCacheBaselineMarker | null {
  try {
    const raw = JSON.parse(readFileSync(join(cacheDir, BASE_VERSION_MARKER_FILE), 'utf8')) as Record<string, unknown>;
    if (typeof raw.version !== 'string' || typeof raw.fileName !== 'string') return null;
    return {
      version: raw.version,
      fileName: raw.fileName,
      updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0,
    };
  } catch {
    return null;
  }
}

export function recordUpdateCacheBaseline(cacheDir: string, version: string, fileName: string): void {
  try {
    mkdirSync(cacheDir, { recursive: true });
    const marker: UpdateCacheBaselineMarker = {
      version: version.trim().replace(/^v/i, ''),
      fileName,
      updatedAt: Date.now(),
    };
    const markerPath = join(cacheDir, BASE_VERSION_MARKER_FILE);
    const tmpPath = `${markerPath}.tmp`;
    writeFileSync(tmpPath, JSON.stringify(marker), { mode: 0o600 });
    renameSync(tmpPath, markerPath);
  } catch {
    // Best-effort cache metadata write; never interrupt updates on cache I/O failures.
  }
}

/**
 * Evicts stale differential baseline caches left behind after manual DMG or package
 * replacements so `electron-updater` never attempts a mismatched blockmap diff.
 */
export function reconcileUpdateCacheBaseline(options: {
  cacheDir: string;
  currentVersion: string;
  platform?: NodeJS.Platform;
}): ReconcileCacheBaselineResult {
  const platform = options.platform ?? process.platform;
  const baseFileName = platform === 'darwin' ? 'update.zip' : platform === 'win32' ? 'installer.exe' : null;
  if (!baseFileName) return { evicted: false, previousVersion: null };

  const cleanVersion = options.currentVersion.trim().replace(/^v/i, '');
  const basePath = join(options.cacheDir, baseFileName);
  const blockmapPath = join(options.cacheDir, 'current.blockmap');
  const markerPath = join(options.cacheDir, BASE_VERSION_MARKER_FILE);
  const marker = readUpdateCacheBaselineMarker(options.cacheDir);

  if (marker && marker.version === cleanVersion && existsSync(basePath)) {
    try {
      if (statSync(basePath).size > 0) {
        return { evicted: false, previousVersion: null };
      }
    } catch {
      // Fall through to eviction when cached file cannot be stat'd.
    }
  }

  const hasStaleArtifacts = existsSync(basePath) || existsSync(blockmapPath) || existsSync(markerPath);
  if (!hasStaleArtifacts) {
    return { evicted: false, previousVersion: null };
  }

  for (const target of [basePath, `${basePath}.prewarm`, blockmapPath, markerPath]) {
    try {
      rmSync(target, { force: true });
    } catch {
      // Ignore best-effort stale cache removal errors.
    }
  }
  return { evicted: true, previousVersion: marker?.version ?? null };
}

/**
 * Extracts `version`, `sha512`, and `size` for a named artifact from an
 * `electron-builder` YAML update manifest (`latest-mac.yml`, `latest.yml`, etc.).
 */
export function parseManifestArtifactDigest(
  manifestYaml: string,
  artifactName: string,
): { version: string; sha512: string; size?: number } | null {
  const lines = manifestYaml.split(/\r?\n/);
  let version = '';
  let inFiles = false;
  let curUrl = '';
  let curSha512 = '';
  let curSize: number | undefined;

  const stripQuotes = (value: string): string => {
    const trimmed = value.trim();
    if ((trimmed.startsWith("'") && trimmed.endsWith("'")) || (trimmed.startsWith('"') && trimmed.endsWith('"'))) {
      return trimmed.slice(1, -1);
    }
    return trimmed;
  };

  const maybeMatch = (): { version: string; sha512: string; size?: number } | null => {
    if (!curUrl || !curSha512) return null;
    const base = curUrl.split('/').pop() ?? curUrl;
    if (base !== artifactName) return null;
    return { version, sha512: curSha512, ...(curSize !== undefined ? { size: curSize } : {}) };
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (!rawLine.startsWith(' ') && !rawLine.startsWith('\t') && !rawLine.startsWith('-')) {
      if (inFiles) {
        const hit = maybeMatch();
        if (hit && hit.version) return hit;
        inFiles = false;
      }
      const colon = rawLine.indexOf(':');
      if (colon === -1) continue;
      const key = rawLine.slice(0, colon).trim();
      const val = stripQuotes(rawLine.slice(colon + 1));
      if (key === 'version') version = val.replace(/^v/i, '');
      else if (key === 'files') inFiles = true;
      continue;
    }
    if (!inFiles) continue;
    let body = trimmed;
    if (body.startsWith('-')) {
      const hit = maybeMatch();
      if (hit && hit.version) return hit;
      curUrl = '';
      curSha512 = '';
      curSize = undefined;
      body = body.slice(1).trim();
      if (!body) continue;
    }
    const colon = body.indexOf(':');
    if (colon === -1) continue;
    const key = body.slice(0, colon).trim();
    const val = stripQuotes(body.slice(colon + 1));
    if (key === 'url') curUrl = val;
    else if (key === 'sha512') curSha512 = val;
    else if (key === 'size') {
      const parsed = Number.parseInt(val, 10);
      if (Number.isFinite(parsed) && parsed > 0) curSize = parsed;
    }
  }

  const finalHit = maybeMatch();
  return finalHit && finalHit.version ? finalHit : null;
}

async function computeFileSha512Base64(filePath: string): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const hash = createHash('sha512');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('base64')));
  });
}

/**
 * Resumably pre-warms the running version's verified baseline archive into
 * `electron-updater`'s cache directory so the very next release can use fast
 * `.blockmap` differential downloads even after a fresh DMG/installer setup.
 */
export async function prewarmUpdateCacheBaseline(
  options: PrewarmCacheBaselineOptions,
): Promise<PrewarmCacheBaselineResult> {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const fetchImpl = options.fetchImpl ?? fetch;
  const cleanVersion = options.currentVersion.trim().replace(/^v/i, '');
  const target = resolveBaselineArtifactTarget(platform, arch, cleanVersion, options.channel);
  if (!target) {
    return { status: 'skipped', reason: 'platform_no_cache_baseline' };
  }
  if (options.signal?.aborted) {
    return { status: 'aborted', reason: 'signal_aborted' };
  }
  if (options.isDownloadInFlight?.()) {
    return { status: 'skipped', reason: 'download_in_flight' };
  }

  const basePath = join(options.cacheDir, target.baseFileName);
  const marker = readUpdateCacheBaselineMarker(options.cacheDir);
  if (marker?.version === cleanVersion && existsSync(basePath)) {
    try {
      if (statSync(basePath).size > 0) {
        return { status: 'already_ready' };
      }
    } catch {
      // Proceed to pre-warm when stat fails.
    }
  }

  const mirrorBase = options.mirrorUrl.replace(/\/+$/, '');
  const manifestAbort = new AbortController();
  const onOuterManifestAbort = () => manifestAbort.abort();
  options.signal?.addEventListener('abort', onOuterManifestAbort, { once: true });
  const manifestTimer = setTimeout(() => manifestAbort.abort(), PREWARM_MANIFEST_TIMEOUT_MS);
  manifestTimer.unref?.();
  let manifestRes: Response;
  try {
    manifestRes = await fetchImpl(`${mirrorBase}/${target.manifestName}`, {
      headers: { accept: 'text/yaml, text/plain, */*', 'user-agent': `TideHand/${cleanVersion}` },
      signal: manifestAbort.signal,
    });
  } catch {
    return { status: options.signal?.aborted ? 'aborted' : 'skipped', reason: 'manifest_timeout_or_error' };
  } finally {
    clearTimeout(manifestTimer);
    options.signal?.removeEventListener('abort', onOuterManifestAbort);
  }
  if (!manifestRes.ok) {
    return { status: 'skipped', reason: `manifest_http_${manifestRes.status}` };
  }
  const manifestText = await manifestRes.text();
  const digest = parseManifestArtifactDigest(manifestText, target.artifactName);
  if (!digest || digest.version !== cleanVersion) {
    return { status: 'skipped', reason: 'running_version_not_current_manifest' };
  }

  mkdirSync(options.cacheDir, { recursive: true });
  const stagingPath = `${basePath}.prewarm`;
  let existingBytes = 0;
  try {
    if (existsSync(stagingPath)) {
      const st = statSync(stagingPath);
      if (st.isFile() && st.size > 0) existingBytes = st.size;
    }
  } catch {
    existingBytes = 0;
  }

  if (digest.size !== undefined && existingBytes > digest.size) {
    rmSync(stagingPath, { force: true });
    existingBytes = 0;
  }

  const headers: Record<string, string> = { 'user-agent': `TideHand/${cleanVersion}` };
  if (existingBytes > 0) {
    headers.range = `bytes=${existingBytes}-`;
  }

  const streamAbort = new AbortController();
  const onOuterStreamAbort = () => streamAbort.abort();
  options.signal?.addEventListener('abort', onOuterStreamAbort, { once: true });
  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  const resetStallTimer = () => {
    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = setTimeout(() => streamAbort.abort(), PREWARM_STREAM_STALL_TIMEOUT_MS);
    stallTimer.unref?.();
  };
  resetStallTimer();

  let artifactRes: Response;
  try {
    artifactRes = await fetchImpl(`${mirrorBase}/${target.artifactName}`, {
      headers,
      signal: streamAbort.signal,
    });
  } catch {
    if (stallTimer) clearTimeout(stallTimer);
    options.signal?.removeEventListener('abort', onOuterStreamAbort);
    return { status: options.signal?.aborted ? 'aborted' : 'skipped', reason: 'artifact_fetch_timeout' };
  }

  try {
    if (artifactRes.status === 416 && existingBytes > 0 && digest.size === existingBytes) {
      // Staging file already holds all bytes; proceed directly to SHA-512 verification.
    } else if (artifactRes.status === 206 || artifactRes.status === 200) {
      const append = artifactRes.status === 206 && existingBytes > 0;
      if (!artifactRes.body) {
        return { status: 'skipped', reason: 'empty_response_body' };
      }
      const writer = createWriteStream(stagingPath, { flags: append ? 'a' : 'w' });
      let written = append ? existingBytes : 0;
      const reader = artifactRes.body.getReader();
      try {
        while (true) {
          if (streamAbort.signal.aborted || options.isDownloadInFlight?.()) {
            reader.cancel().catch(() => {
              // Ignore stream cancellation error on abort.
            });
            writer.destroy();
            return { status: 'aborted', reason: 'interrupted' };
          }
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          resetStallTimer();
          written += value.byteLength;
          if (digest.size !== undefined && written > digest.size) {
            reader.cancel().catch(() => {
              // Ignore stream cancellation error on overflow.
            });
            writer.destroy();
            rmSync(stagingPath, { force: true });
            return { status: 'skipped', reason: 'size_exceeded' };
          }
          if (!writer.write(value)) {
            await new Promise<void>((resolve, reject) => {
              writer.once('drain', resolve);
              writer.once('error', reject);
            });
          }
        }
        await new Promise<void>((resolve, reject) => {
          writer.once('finish', resolve);
          writer.once('error', reject);
          writer.end();
        });
      } catch (error) {
        writer.destroy();
        if (streamAbort.signal.aborted) return { status: 'aborted', reason: 'signal_or_stall_aborted' };
        throw error;
      }
    } else {
      return { status: 'skipped', reason: `artifact_http_${artifactRes.status}` };
    }
  } finally {
    if (stallTimer) clearTimeout(stallTimer);
    options.signal?.removeEventListener('abort', onOuterStreamAbort);
  }

  if (options.signal?.aborted || options.isDownloadInFlight?.()) {
    return { status: 'aborted', reason: 'interrupted_before_commit' };
  }

  const actualSha512 = await computeFileSha512Base64(stagingPath);
  if (actualSha512 !== digest.sha512) {
    rmSync(stagingPath, { force: true });
    options.onLog?.('warn', 'Desktop update baseline pre-warm failed SHA-512 verification', {
      version: cleanVersion,
    });
    return { status: 'skipped', reason: 'sha512_mismatch' };
  }

  if (options.isDownloadInFlight?.()) {
    rmSync(stagingPath, { force: true });
    return { status: 'aborted', reason: 'download_started_during_verify' };
  }

  renameSync(stagingPath, basePath);
  recordUpdateCacheBaseline(options.cacheDir, cleanVersion, target.baseFileName);

  // Best-effort companion blockmap fetch so electron-updater does not need to re-fetch it online.
  try {
    const bmRes = await fetchImpl(`${mirrorBase}/${target.blockmapName}`, {
      headers: { 'user-agent': `TideHand/${cleanVersion}` },
      signal: options.signal,
    });
    if (bmRes.ok) {
      const buf = Buffer.from(await bmRes.arrayBuffer());
      if (buf.byteLength > 0) {
        const bmTmp = join(options.cacheDir, 'current.blockmap.tmp');
        writeFileSync(bmTmp, buf);
        renameSync(bmTmp, join(options.cacheDir, 'current.blockmap'));
      }
    }
  } catch {
    // Non-fatal: electron-updater fetches old blockmap online when local copy is absent.
  }

  options.onLog?.('info', 'Desktop update differential baseline pre-warmed', {
    version: cleanVersion,
    fileName: target.baseFileName,
  });
  return { status: 'prewarmed' };
}
