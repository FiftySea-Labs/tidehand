import * as FileSystem from 'expo-file-system';
import * as ImagePicker from 'expo-image-picker';
import { useEffect, useState } from 'react';
import {
  notifyNotificationAvatarImageCached,
  setNotificationAvatarImageResolver,
} from '../notifications/notificationAvatarSync';

export const MAX_MOBILE_AVATAR_BYTES = 128 * 1024;
const ASSET_ID_RE = /^[0-9a-f]{64}$/;
const AVATAR_CACHE_SUBDIR = 'tidehand-avatars/';
const MIME_TO_EXT: Record<string, string> = {
  'image/webp': 'webp',
  'image/png': 'png',
  'image/jpeg': 'jpg',
};
const EXT_CANDIDATES = ['webp', 'png', 'jpg'] as const;

export interface RemoteAvatarBlob {
  assetId: string;
  mimeType: string;
  dataBase64: string;
  bytes: number;
}

type AvatarFetcher = (assetId: string) => Promise<RemoteAvatarBlob | undefined>;

const memoryUriCache = new Map<string, string>();
const inflightFetches = new Map<string, Promise<string | undefined>>();
let activeFetcher: AvatarFetcher | null = null;
let dirReadyPromise: Promise<string | undefined> | null = null;

/** Registers the active host RPC fetcher for on-demand content-addressed avatar image hydration. */
export function setMobileAvatarFetcher(fetcher: AvatarFetcher | null): void {
  activeFetcher = fetcher;
}

/** Clears in-memory avatar URI cache after offline media cache wipe. */
export function clearMobileAvatarMemoryCache(): void {
  memoryUriCache.clear();
  inflightFetches.clear();
  dirReadyPromise = null;
}

async function ensureAvatarCacheDir(): Promise<string | undefined> {
  if (!FileSystem.cacheDirectory) return undefined;
  if (!dirReadyPromise) {
    const dir = `${FileSystem.cacheDirectory}${AVATAR_CACHE_SUBDIR}`;
    dirReadyPromise = FileSystem.makeDirectoryAsync(dir, { intermediates: true })
      .then(() => dir)
      .catch(() => dir);
  }
  return dirReadyPromise;
}

async function findExistingDiskUri(assetId: string): Promise<string | undefined> {
  if (!FileSystem.cacheDirectory) return undefined;
  const dir = `${FileSystem.cacheDirectory}${AVATAR_CACHE_SUBDIR}`;
  for (const ext of EXT_CANDIDATES) {
    const candidate = `${dir}${assetId}.${ext}`;
    const info = await FileSystem.getInfoAsync(candidate).catch(() => null);
    if (info?.exists && !info.isDirectory) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * Seeds both disk and memory caches immediately after an upload or RPC download
 * so every avatar surface renders without an extra round-trip.
 */
export async function seedMobileAvatarCache(
  assetId: string,
  mimeType: string,
  dataBase64: string,
): Promise<string | undefined> {
  const normalized = assetId.trim().toLowerCase();
  if (!ASSET_ID_RE.test(normalized) || !dataBase64) return undefined;
  const ext = MIME_TO_EXT[mimeType] ?? 'webp';
  const dir = await ensureAvatarCacheDir();
  if (!dir) {
    const dataUri = `data:${mimeType};base64,${dataBase64}`;
    memoryUriCache.set(normalized, dataUri);
    return dataUri;
  }
  const target = `${dir}${normalized}.${ext}`;
  await FileSystem.writeAsStringAsync(target, dataBase64, {
    encoding: FileSystem.EncodingType.Base64,
  });
  memoryUriCache.set(normalized, target);
  notifyNotificationAvatarImageCached();
  return target;
}

export async function resolveMobileAvatarImageUri(assetId: string): Promise<string | undefined> {
  const normalized = assetId.trim().toLowerCase();
  if (!ASSET_ID_RE.test(normalized)) return undefined;

  const mem = memoryUriCache.get(normalized);
  if (mem) return mem;

  const existing = inflightFetches.get(normalized);
  if (existing) return existing;

  const task = (async () => {
    const onDisk = await findExistingDiskUri(normalized);
    if (onDisk) {
      memoryUriCache.set(normalized, onDisk);
      return onDisk;
    }
    if (!activeFetcher) return undefined;
    const blob = await activeFetcher(normalized).catch(() => undefined);
    if (!blob?.dataBase64 || !blob.mimeType) return undefined;
    return seedMobileAvatarCache(normalized, blob.mimeType, blob.dataBase64);
  })().finally(() => {
    if (inflightFetches.get(normalized) === task) {
      inflightFetches.delete(normalized);
    }
  });

  inflightFetches.set(normalized, task);
  return task;
}

setNotificationAvatarImageResolver(resolveMobileAvatarImageUri);

export function useMobileAvatarImageUri(assetId?: string): string | undefined {
  const normalized = assetId?.trim().toLowerCase();
  const [uri, setUri] = useState<string | undefined>(() => (normalized ? memoryUriCache.get(normalized) : undefined));

  useEffect(() => {
    if (!normalized || !ASSET_ID_RE.test(normalized)) {
      setUri(undefined);
      return;
    }
    const cached = memoryUriCache.get(normalized);
    if (cached) {
      setUri(cached);
      return;
    }
    setUri(undefined);
    let cancelled = false;
    void resolveMobileAvatarImageUri(normalized).then((resolved) => {
      if (!cancelled) setUri(resolved);
    });
    return () => {
      cancelled = true;
    };
  }, [normalized]);

  return uri;
}

function estimateBase64Bytes(base64: string): number {
  const compact = base64.replace(/\s+/g, '');
  const padding = compact.endsWith('==') ? 2 : compact.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((compact.length * 3) / 4) - padding);
}

/**
 * Picks a 1:1 cropped avatar photo with Just-in-Time photo library permission
 * and enforces the host's 128 KB size ceiling before uploading over the relay.
 */
export async function pickMobileAvatarPhoto(): Promise<{
  dataBase64: string;
  mimeType: string;
  bytes: number;
} | null> {
  const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
  if (!perm.granted) {
    throw new Error('PHOTO_PERMISSION_DENIED');
  }
  const result = await ImagePicker.launchImageLibraryAsync({
    mediaTypes: ['images'],
    allowsEditing: true,
    aspect: [1, 1],
    quality: 0.35,
    base64: true,
  });
  if (result.canceled || !result.assets?.[0]) return null;
  const asset = result.assets[0];
  let dataBase64 = asset.base64 ?? '';
  if (!dataBase64 && asset.uri) {
    dataBase64 = await FileSystem.readAsStringAsync(asset.uri, {
      encoding: FileSystem.EncodingType.Base64,
    });
  }
  const compact = dataBase64.replace(/\s+/g, '');
  if (!compact) throw new Error('AVATAR_LOAD_FAILED');
  const bytes = estimateBase64Bytes(compact);
  if (bytes > MAX_MOBILE_AVATAR_BYTES) {
    throw new Error('AVATAR_TOO_LARGE');
  }
  const mimeType =
    asset.mimeType === 'image/webp' || asset.mimeType === 'image/png' || asset.mimeType === 'image/jpeg'
      ? asset.mimeType
      : 'image/jpeg';
  return { dataBase64: compact, mimeType, bytes };
}
