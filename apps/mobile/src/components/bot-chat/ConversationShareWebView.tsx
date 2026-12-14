import * as FileSystem from 'expo-file-system';
import { buildConversationShareFilename } from '@tidehand/composer-kit';

export interface ConversationShareExportResult {
  base64: string;
  width: number;
  height: number;
}

const SHARE_TEMP_DIR_NAME = 'tidehand-share';
const MAX_RETAINED_TEMP_PNGS = 3;

function getShareTempDir(): string {
  const base = FileSystem.cacheDirectory ?? FileSystem.documentDirectory;
  if (!base) {
    throw new Error('SHARE_CACHE_UNAVAILABLE');
  }
  return `${base.endsWith('/') ? base : `${base}/`}${SHARE_TEMP_DIR_NAME}/`;
}

/**
 * Removes older temporary share PNGs from cache, keeping at most `keepCount` newest files.
 */
export async function pruneConversationSharePngTemps(keepCount = MAX_RETAINED_TEMP_PNGS - 1): Promise<void> {
  try {
    const dir = getShareTempDir();
    const dirInfo = await FileSystem.getInfoAsync(dir);
    if (!dirInfo.exists) return;
    const entries = await FileSystem.readDirectoryAsync(dir);
    const pngs = entries.filter((name) => name.endsWith('.png'));
    if (pngs.length <= keepCount) return;

    const withTimes = await Promise.all(
      pngs.map(async (name) => {
        const uri = `${dir}${name}`;
        const info = await FileSystem.getInfoAsync(uri);
        const mtime =
          info.exists && 'modificationTime' in info && typeof info.modificationTime === 'number'
            ? info.modificationTime
            : 0;
        return { uri, mtime };
      }),
    );
    withTimes.sort((a, b) => b.mtime - a.mtime);
    const stale = withTimes.slice(Math.max(0, keepCount));
    await Promise.all(
      stale.map((item) =>
        FileSystem.deleteAsync(item.uri, { idempotent: true }).catch(() => {
          // Best-effort temp cleanup.
        }),
      ),
    );
  } catch {
    // Best-effort temp cleanup should never block share flow.
  }
}

let tempFileSeq = 0;

/**
 * Writes a base64-encoded PNG to the app cache directory and prunes older exports.
 */
export async function writeConversationSharePngTemp(base64: string, prefix = 'tidehand-share'): Promise<string> {
  const dir = getShareTempDir();
  await FileSystem.makeDirectoryAsync(dir, { intermediates: true });
  await pruneConversationSharePngTemps(MAX_RETAINED_TEMP_PNGS - 1);
  const now = new Date();
  tempFileSeq += 1;
  const baseName = buildConversationShareFilename(prefix, now).replace(/\.png$/i, '');
  const sec = String(now.getSeconds()).padStart(2, '0');
  const filename = `${baseName}${sec}-${tempFileSeq}.png`;
  const targetUri = `${dir}${filename}`;
  await FileSystem.writeAsStringAsync(targetUri, base64, {
    encoding: FileSystem.EncodingType.Base64,
  });
  return targetUri;
}
