/**
 * Pure artifact-resolution, error-classification, and read-only release checking
 * helpers shared by `electron-updater-adapter.ts`.
 */

import { existsSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, join } from 'node:path';
import { HostError } from '../../shared/host';
import {
  aggregateReleaseNotesSince,
  compareSemver,
  parseReleasesNotesDocument,
  validateCustomUpdateFeedUrl,
  type UpdateChannel,
} from '../../shared/update-policy';
import type { UpdateBackend, UpdateBackendConfig } from './electron-updater-adapter';

function getRuntimeRequire(): NodeRequire {
  if (typeof require === 'function') return require;
  return createRequire(join(process.cwd(), 'package.json'));
}

export interface ResolvedTargetArtifactFile {
  fileName: string;
  size?: number;
  sha512?: string;
  isAdminRightsRequired?: boolean;
}

export function normalizeReleaseNotes(raw: unknown): string | undefined {
  if (typeof raw === 'string') return raw.slice(0, 12_000);
  if (Array.isArray(raw)) {
    const parts = raw
      .map((item) => {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object' && typeof (item as { note?: unknown }).note === 'string') {
          return (item as { note: string }).note;
        }
        return '';
      })
      .filter(Boolean);
    return parts.length > 0 ? parts.join('\n\n').slice(0, 12_000) : undefined;
  }
  return undefined;
}

export function resolveTargetArtifactFile(
  files: Array<{ url?: string; size?: number; sha512?: string; isAdminRightsRequired?: boolean }> | undefined,
  platform: NodeJS.Platform,
  arch: string,
): ResolvedTargetArtifactFile | null {
  if (!Array.isArray(files) || files.length === 0) return null;
  const preferredExt = platform === 'darwin' ? '.zip' : platform === 'win32' ? '.exe' : '.appimage';
  const normalizedArch = arch.toLowerCase();
  const isArm64 = normalizedArch === 'arm64' || normalizedArch === 'aarch64';
  const matching = files.filter(
    (entry) => typeof entry?.url === 'string' && entry.url.toLowerCase().endsWith(preferredExt),
  );
  const pool = matching.length > 0 ? matching : files;
  const isArm64Name = (url: string) => /(?:^|[-_.])(arm64|aarch64)(?:[-_.]|$)/i.test(url);
  const isX64Name = (url: string) => /(?:^|[-_.])(x64|x86_64|amd64)(?:[-_.]|$)/i.test(url);
  const isUniversalName = (url: string) => /(?:^|[-_.])universal(?:[-_.]|$)/i.test(url);

  const exactMatch = pool.find((entry) => {
    const lower = entry.url?.toLowerCase() ?? '';
    return isArm64 ? isArm64Name(lower) : isX64Name(lower);
  });
  const archCompatible = pool.find((entry) => {
    const lower = entry.url?.toLowerCase() ?? '';
    if (isUniversalName(lower)) return true;
    return isArm64 ? !isX64Name(lower) : !isArm64Name(lower);
  });
  const picked = exactMatch ?? archCompatible ?? pool[0];
  if (!picked?.url) return null;
  let rawPath = picked.url;
  try {
    rawPath = new URL(picked.url).pathname;
  } catch {
    // Relative filename inside manifest.
  }
  const fileName = basename(decodeURIComponent(rawPath));
  if (!fileName || fileName === '.' || fileName === '..') return null;
  const size =
    typeof picked.size === 'number' && Number.isFinite(picked.size) && picked.size > 0 ? picked.size : undefined;
  const sha512 = typeof picked.sha512 === 'string' && picked.sha512.trim() ? picked.sha512.trim() : undefined;
  return {
    fileName,
    ...(size !== undefined ? { size } : {}),
    ...(sha512 ? { sha512 } : {}),
    ...(picked.isAdminRightsRequired === true ? { isAdminRightsRequired: true } : {}),
  };
}

export function resolveArtifactTotalSize(
  files: Array<{ url?: string; size?: number; sha512?: string; isAdminRightsRequired?: boolean }> | undefined,
  platform: NodeJS.Platform,
  arch: string,
): number | undefined {
  return resolveTargetArtifactFile(files, platform, arch)?.size;
}

export function hasLocalDifferentialBaseline(
  cacheDir: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): boolean {
  try {
    if (platform === 'darwin') {
      const p = join(cacheDir, 'update.zip');
      return existsSync(p) && statSync(p).size > 0;
    }
    if (platform === 'win32') {
      const p = join(cacheDir, 'installer.exe');
      return existsSync(p) && statSync(p).size > 0;
    }
    if (platform === 'linux') {
      const p = env.APPIMAGE?.trim();
      return Boolean(p && existsSync(p) && statSync(p).size > 0);
    }
  } catch {
    return false;
  }
  return false;
}

export function resolveResumableTransferFetch(explicitFetch?: typeof fetch): typeof fetch {
  if (explicitFetch) return explicitFetch;
  if (!process.versions.electron) return fetch;
  try {
    const electronMod = getRuntimeRequire()('electron') as { net?: { fetch?: typeof fetch } };
    if (typeof electronMod?.net?.fetch === 'function') {
      return electronMod.net.fetch.bind(electronMod.net);
    }
  } catch {
    // Non-Electron Node test environment.
  }
  return fetch;
}

export async function fetchAggregatedReleaseNotes(options: {
  mirrorUrl?: string;
  currentVersion: string;
  targetVersion: string;
  locale?: string;
  fetchImpl?: typeof fetch;
  allowLoopbackHttp?: boolean;
}): Promise<string | undefined> {
  if (!options.mirrorUrl || !options.fetchImpl) return undefined;
  const validated = validateCustomUpdateFeedUrl(options.mirrorUrl, {
    allowLoopbackHttp: options.allowLoopbackHttp,
  });
  if (!validated.ok) return undefined;
  try {
    const res = await options.fetchImpl(`${validated.url}/releases-notes.json`, {
      headers: { accept: 'application/json', 'user-agent': `TideHand/${options.currentVersion}` },
      signal: AbortSignal.timeout(4_000),
    });
    if (!res.ok) return undefined;
    const entries = parseReleasesNotesDocument(await res.json());
    if (entries.length === 0) return undefined;
    return aggregateReleaseNotesSince(entries, options.currentVersion, options.targetVersion, options.locale);
  } catch {
    return undefined;
  }
}

const DESKTOP_SEMVER_TAG_RE = /^v?(\d+\.\d+\.\d+)(?:-([0-9A-Za-z.-]+))?$/;

/**
 * Matches desktop GitHub release tags accepted by `electron-updater@6.8.11` `GitHubProvider`:
 * skips non-desktop tags (such as `mobile-v*`) and, on the `beta` channel, accepts only
 * clean stable releases (`vX.Y.Z`) and `-beta.*` prereleases.
 */
export function isDesktopReleaseTagForChannel(tag: string, channel: UpdateChannel): boolean {
  const match = DESKTOP_SEMVER_TAG_RE.exec(tag.trim());
  if (!match) return false;
  const prerelease = match[2];
  if (!prerelease) return true;
  if (channel !== 'beta') return false;
  return prerelease.split('.')[0] === 'beta';
}

/**
 * Lightweight read-only release checker used in unpackaged development builds or unsupported
 * Linux package formats. Strictly respects `sourceMode === 'disabled'` (zero network calls)
 * and `sourceMode === 'custom'` (queries `<customFeedUrl>/policy.json`, never GitHub).
 */
export function createReadonlyReleaseBackend(
  options: { fetchImpl?: typeof fetch; allowLoopbackHttp?: boolean } = {},
): UpdateBackend {
  const fetchImpl = options.fetchImpl ?? fetch;

  return {
    nativeInstallSupported: false,

    async check(config: UpdateBackendConfig, currentVersion: string) {
      if (config.sourceMode === 'disabled') {
        return { available: false };
      }

      if (config.sourceMode === 'custom') {
        const validated = validateCustomUpdateFeedUrl(config.customFeedUrl ?? '', {
          allowLoopbackHttp: options.allowLoopbackHttp,
        });
        if (!validated.ok) {
          throw new HostError('UPDATE_INVALID_CUSTOM_URL', { reason: validated.code });
        }
        const res = await fetchImpl(`${validated.url}/policy.json`, {
          headers: { accept: 'application/json', 'user-agent': `TideHand/${currentVersion}` },
          signal: AbortSignal.timeout(10_000),
        });
        if (res.status === 404) return { available: false };
        if (!res.ok) throw new Error(`UPDATE_HTTP_${res.status}`);
        const data = (await res.json()) as {
          surfaces?: { desktop?: { latestVersion?: string; releaseUrl?: string; notes?: string } };
        };
        const latest = data.surfaces?.desktop?.latestVersion?.trim();
        if (!latest || compareSemver(latest, currentVersion) <= 0) return { available: false };
        return {
          available: true,
          downloaded: false,
          release: {
            version: latest.replace(/^v/i, ''),
            releaseUrl: data.surfaces?.desktop?.releaseUrl ?? validated.url,
            notes: data.surfaces?.desktop?.notes,
          },
        };
      }

      const endpoint =
        config.channel === 'beta'
          ? `https://api.github.com/repos/${config.githubRepo}/releases?per_page=10`
          : `https://api.github.com/repos/${config.githubRepo}/releases/latest`;
      const res = await fetchImpl(endpoint, {
        headers: {
          accept: 'application/vnd.github+json',
          'user-agent': `TideHand/${currentVersion}`,
        },
        signal: AbortSignal.timeout(10_000),
      });
      if (res.status === 404) return { available: false };
      if (!res.ok) throw new Error(`UPDATE_HTTP_${res.status}`);
      const data = await res.json();
      const candidate = Array.isArray(data)
        ? (data as Array<Record<string, unknown>>).find(
            (item) =>
              item &&
              item.draft !== true &&
              typeof item.tag_name === 'string' &&
              isDesktopReleaseTagForChannel(item.tag_name, config.channel),
          )
        : (data as Record<string, unknown>);
      const tag = typeof candidate?.tag_name === 'string' ? candidate.tag_name.trim() : '';
      if (!tag || !isDesktopReleaseTagForChannel(tag, config.channel) || compareSemver(tag, currentVersion) <= 0) {
        return { available: false };
      }
      const htmlUrl =
        typeof candidate?.html_url === 'string' && candidate.html_url.startsWith('https://')
          ? candidate.html_url
          : `https://github.com/${config.githubRepo}/releases`;
      return {
        available: true,
        downloaded: false,
        release: {
          version: tag.replace(/^v/i, ''),
          releaseUrl: htmlUrl,
          publishedAt: typeof candidate?.published_at === 'string' ? candidate.published_at : undefined,
          notes: typeof candidate?.body === 'string' ? candidate.body.slice(0, 2_000) : undefined,
        },
      };
    },

    quitAndInstall() {
      throw new HostError('UPDATE_INSTALL_UNAVAILABLE');
    },
  };
}
