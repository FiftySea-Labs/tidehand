import { createEffect, createSignal, onCleanup, type Accessor } from 'solid-js';
import { invoke } from '../../app/host';

interface AvatarGetResponse {
  assetId: string;
  mimeType: string;
  dataBase64: string;
  bytes: number;
}

const MAX_CACHE_ENTRIES = 128;
const dataUrlCache = new Map<string, string>();
const inflightRequests = new Map<string, Promise<string | undefined>>();

function putCache(assetId: string, dataUrl: string): string {
  if (dataUrlCache.has(assetId)) {
    dataUrlCache.delete(assetId);
  } else if (dataUrlCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = dataUrlCache.keys().next().value;
    if (oldestKey) dataUrlCache.delete(oldestKey);
  }
  dataUrlCache.set(assetId, dataUrl);
  return dataUrl;
}

/**
 * Seeds the in-memory avatar cache immediately after upload so every surface
 * renders the new image without waiting for an extra `avatars.get` round-trip.
 */
export function seedAvatarImageCache(assetId: string, mimeType: string, dataBase64: string): string {
  return putCache(assetId, `data:${mimeType};base64,${dataBase64}`);
}

export async function resolveAvatarImageSrc(assetId: string): Promise<string | undefined> {
  const normalized = assetId.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(normalized)) return undefined;
  const cached = dataUrlCache.get(normalized);
  if (cached) {
    putCache(normalized, cached);
    return cached;
  }
  const existing = inflightRequests.get(normalized);
  if (existing) return existing;

  const request = invoke<AvatarGetResponse>('avatars.get', { assetId: normalized })
    .then((res) => {
      if (!res?.dataBase64 || !res?.mimeType) return undefined;
      return putCache(normalized, `data:${res.mimeType};base64,${res.dataBase64}`);
    })
    .catch(() => undefined)
    .finally(() => {
      if (inflightRequests.get(normalized) === request) {
        inflightRequests.delete(normalized);
      }
    });

  inflightRequests.set(normalized, request);
  return request;
}

export function useAvatarImageSrc(assetId: Accessor<string | undefined>): Accessor<string | undefined> {
  const [src, setSrc] = createSignal<string | undefined>(undefined);

  createEffect(
    () => assetId()?.trim().toLowerCase(),
    (id) => {
      if (!id) {
        setSrc(undefined);
        return;
      }
      const cached = dataUrlCache.get(id);
      if (cached) {
        setSrc(cached);
        return;
      }
      setSrc(undefined);
      let cancelled = false;
      void resolveAvatarImageSrc(id).then((resolved) => {
        if (!cancelled) setSrc(resolved);
      });
      onCleanup(() => {
        cancelled = true;
      });
    },
  );

  return src;
}
