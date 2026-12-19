import * as FileSystem from 'expo-file-system';

const HOST_MEDIA_ROOT_SUBDIR = 'tidehand-host-media/';
const LEGACY_ARTIFACTS_SUBDIR = 'tidehand-artifacts/';
const LEGACY_LIBRARY_SUBDIR = 'tidehand-library/';
const AVATARS_SUBDIR = 'tidehand-avatars/';
const PROJECT_PDFS_SUBDIR = 'tidehand-project-pdfs/';

function safeHostSegment(hostId: string): string {
  const cleaned = hostId.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 128);
  return cleaned || 'default';
}

export function getHostMediaBaseDir(hostId?: string | null): string | null {
  if (!FileSystem.cacheDirectory) return null;
  if (!hostId) return `${FileSystem.cacheDirectory}${LEGACY_ARTIFACTS_SUBDIR}`;
  return `${FileSystem.cacheDirectory}${HOST_MEDIA_ROOT_SUBDIR}${safeHostSegment(hostId)}/`;
}

export function getHostArtifactsDir(hostId?: string | null): string | null {
  if (!FileSystem.cacheDirectory) return null;
  if (!hostId) return `${FileSystem.cacheDirectory}${LEGACY_ARTIFACTS_SUBDIR}`;
  return `${FileSystem.cacheDirectory}${HOST_MEDIA_ROOT_SUBDIR}${safeHostSegment(hostId)}/artifacts/`;
}

export function getHostLibraryDir(hostId?: string | null): string | null {
  if (!FileSystem.cacheDirectory) return null;
  if (!hostId) return `${FileSystem.cacheDirectory}${LEGACY_LIBRARY_SUBDIR}`;
  return `${FileSystem.cacheDirectory}${HOST_MEDIA_ROOT_SUBDIR}${safeHostSegment(hostId)}/library/`;
}

/**
 * Deletes only the cached artifacts and library previews owned by `hostId`,
 * leaving other paired hosts' downloaded media untouched.
 */
export async function wipeHostMediaDir(hostId: string): Promise<void> {
  const hostDir = getHostMediaBaseDir(hostId);
  if (!hostDir) return;
  await FileSystem.deleteAsync(hostDir, { idempotent: true }).catch(() => {});
}

/**
 * Clears all offline media, library preview, legacy artifact, and avatar caches
 * on the device (used by manual "Clear offline cache" or when the final host is removed).
 */
export async function clearAllOfflineMediaDirs(): Promise<void> {
  if (!FileSystem.cacheDirectory) return;
  const targets = [
    `${FileSystem.cacheDirectory}${HOST_MEDIA_ROOT_SUBDIR}`,
    `${FileSystem.cacheDirectory}${LEGACY_ARTIFACTS_SUBDIR}`,
    `${FileSystem.cacheDirectory}${LEGACY_LIBRARY_SUBDIR}`,
    `${FileSystem.cacheDirectory}${AVATARS_SUBDIR}`,
    `${FileSystem.cacheDirectory}${PROJECT_PDFS_SUBDIR}`,
  ];
  await Promise.all(targets.map((dir) => FileSystem.deleteAsync(dir, { idempotent: true }).catch(() => {})));
}

async function dirSizeBytes(dirUri: string, depth = 0): Promise<number> {
  if (depth > 4) return 0;
  try {
    const info = await FileSystem.getInfoAsync(dirUri);
    if (!info.exists) return 0;
    if (!info.isDirectory) return typeof info.size === 'number' ? info.size : 0;
    if (typeof FileSystem.readDirectoryAsync !== 'function') return 0;
    const entries = await FileSystem.readDirectoryAsync(dirUri);
    let total = 0;
    for (const entry of entries) {
      const child = dirUri.endsWith('/') ? `${dirUri}${entry}` : `${dirUri}/${entry}`;
      const childInfo = await FileSystem.getInfoAsync(child).catch(() => null);
      if (!childInfo?.exists) continue;
      if (childInfo.isDirectory) {
        total += await dirSizeBytes(child, depth + 1);
      } else if (typeof childInfo.size === 'number') {
        total += childInfo.size;
      }
    }
    return total;
  } catch {
    return 0;
  }
}

async function estimateMmkvOfflineCacheBytes(): Promise<number> {
  if (!FileSystem.documentDirectory || typeof FileSystem.readDirectoryAsync !== 'function') return 0;
  const mmkvDir = `${FileSystem.documentDirectory}mmkv/`;
  try {
    const info = await FileSystem.getInfoAsync(mmkvDir);
    if (!info.exists || !info.isDirectory) return 0;
    const entries = await FileSystem.readDirectoryAsync(mmkvDir);
    let total = 0;
    for (const entry of entries) {
      // Count only the encrypted offline cache MMKV files, excluding UI preferences (`tidehand.prefs.v1`).
      if (!entry.startsWith('tidehand.cache.v1')) continue;
      const childInfo = await FileSystem.getInfoAsync(`${mmkvDir}${entry}`).catch(() => null);
      if (childInfo?.exists && !childInfo.isDirectory && typeof childInfo.size === 'number') {
        total += childInfo.size;
      }
    }
    return total;
  } catch {
    return 0;
  }
}

/** Estimates total bytes used by offline cache files, MMKV cache store & cached media on disk. */
export async function estimateMobileOfflineCacheBytes(): Promise<number> {
  const dirs: string[] = [];
  if (FileSystem.documentDirectory) {
    dirs.push(`${FileSystem.documentDirectory}th-cache/`);
  }
  if (FileSystem.cacheDirectory) {
    dirs.push(
      `${FileSystem.cacheDirectory}${HOST_MEDIA_ROOT_SUBDIR}`,
      `${FileSystem.cacheDirectory}${LEGACY_ARTIFACTS_SUBDIR}`,
      `${FileSystem.cacheDirectory}${LEGACY_LIBRARY_SUBDIR}`,
      `${FileSystem.cacheDirectory}${AVATARS_SUBDIR}`,
      `${FileSystem.cacheDirectory}${PROJECT_PDFS_SUBDIR}`,
    );
  }
  const [dirSizes, mmkvBytes] = await Promise.all([
    Promise.all(dirs.map((d) => dirSizeBytes(d))),
    estimateMmkvOfflineCacheBytes(),
  ]);
  return dirSizes.reduce((sum, n) => sum + n, mmkvBytes);
}
