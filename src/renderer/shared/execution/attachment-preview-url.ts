import { createEffect, createSignal, onCleanup } from 'solid-js';
import type { AttachmentMeta, ObjectRef } from '../../../shared/host';
import { createHostQuery, invoke } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';

type AttachmentReadPayload = {
  meta: AttachmentMeta;
  dataUrl?: string;
};

const MAX_PROTOCOL_URL_CACHE = 256;
const localProtocolUrlCache = new Map<string, string>();
const localProtocolInflight = new Map<string, Promise<string | undefined>>();

function readCachedProtocolUrl(key: string): string | undefined {
  const hit = localProtocolUrlCache.get(key);
  if (hit === undefined) return undefined;
  localProtocolUrlCache.delete(key);
  localProtocolUrlCache.set(key, hit);
  return hit;
}

function writeCachedProtocolUrl(key: string, url: string): void {
  if (localProtocolUrlCache.has(key)) localProtocolUrlCache.delete(key);
  localProtocolUrlCache.set(key, url);
  while (localProtocolUrlCache.size > MAX_PROTOCOL_URL_CACHE) {
    const oldest = localProtocolUrlCache.keys().next().value;
    if (oldest === undefined) break;
    localProtocolUrlCache.delete(oldest);
  }
}

export function clearAttachmentPreviewUrlCache(): void {
  localProtocolUrlCache.clear();
  localProtocolInflight.clear();
}

function resolveLocalProtocolUrl(owner: ObjectRef, attachmentId: string): Promise<string | undefined> {
  const key = `${owner.kind}:${owner.id}:${attachmentId}`;
  const cached = readCachedProtocolUrl(key);
  if (cached) return Promise.resolve(cached);
  const existing = localProtocolInflight.get(key);
  if (existing) return existing;

  const task = invoke<{ url?: string }>('previewProtocol.registerAttachment', {
    owner,
    attachmentId,
  })
    .then((res) => {
      const url = typeof res?.url === 'string' && res.url.length > 0 ? res.url : undefined;
      if (url) writeCachedProtocolUrl(key, url);
      return url;
    })
    .catch(() => undefined)
    .finally(() => {
      if (localProtocolInflight.get(key) === task) {
        localProtocolInflight.delete(key);
      }
    });
  localProtocolInflight.set(key, task);
  return task;
}

export interface AttachmentPreviewSourceOptions {
  enabled?: () => boolean;
  owner: () => ObjectRef | undefined;
  attachmentId: () => string | undefined;
  variant?: () => 'preview' | 'original' | undefined;
  maxEdge?: () => number | undefined;
}

/**
 * Resolves an inline image attachment URL with zero Base64 IPC overhead on local Desktop:
 * prefers `previewProtocol.registerAttachment` (`tidehand-preview://`) with an in-memory LRU cache,
 * and transparently falls back to `attachments.read` on remote hosts or when the protocol handler is unavailable.
 */
export function useAttachmentPreviewSrc(options: AttachmentPreviewSourceOptions) {
  const remote = useRemoteContext();
  const [protocolUrl, setProtocolUrl] = createSignal<string | undefined>(undefined);
  const [protocolLoading, setProtocolLoading] = createSignal(false);
  const [fallbackToRead, setFallbackToRead] = createSignal(false);
  const [retryTick, setRetryTick] = createSignal(0);

  let activeEpoch = 0;

  createEffect(
    () => ({
      enabled: options.enabled ? options.enabled() : true,
      owner: options.owner(),
      attachmentId: options.attachmentId(),
      isRemote: remote.isRemote(),
      tick: retryTick(),
    }),
    ({ enabled, owner, attachmentId, isRemote }) => {
      const epoch = ++activeEpoch;
      if (!enabled || !owner || !attachmentId) {
        setProtocolUrl(undefined);
        setProtocolLoading(false);
        setFallbackToRead(false);
        return;
      }
      if (isRemote) {
        setProtocolUrl(undefined);
        setProtocolLoading(false);
        setFallbackToRead(true);
        return;
      }

      const key = `${owner.kind}:${owner.id}:${attachmentId}`;
      const cached = readCachedProtocolUrl(key);
      if (cached) {
        setProtocolUrl(cached);
        setProtocolLoading(false);
        setFallbackToRead(false);
        return;
      }

      setProtocolUrl(undefined);
      setFallbackToRead(false);
      setProtocolLoading(true);

      void resolveLocalProtocolUrl(owner, attachmentId).then((url) => {
        if (epoch !== activeEpoch) return;
        setProtocolLoading(false);
        if (url) {
          setProtocolUrl(url);
          setFallbackToRead(false);
        } else {
          setFallbackToRead(true);
        }
      });
    },
  );

  onCleanup(() => {
    activeEpoch += 1;
  });

  const readQuery = createHostQuery<AttachmentReadPayload>('attachments.read', () => {
    if (options.enabled && !options.enabled()) return undefined;
    if (!fallbackToRead()) return undefined;
    const owner = options.owner();
    const attachmentId = options.attachmentId();
    if (!owner || !attachmentId) return undefined;
    const variant = options.variant?.();
    const maxEdge = options.maxEdge?.();
    return {
      owner,
      attachmentId,
      ...(variant ? { variant } : {}),
      ...(typeof maxEdge === 'number' ? { maxEdge } : {}),
    };
  });

  const src = () => protocolUrl() ?? readQuery.data()?.dataUrl;
  const loading = () => protocolLoading() || (fallbackToRead() && readQuery.loading());
  const error = () => (fallbackToRead() ? readQuery.error() : undefined);

  function handleDecodeError(): boolean {
    // If a local protocol URL failed to load in <img>, fall back once to `attachments.read`.
    if (protocolUrl() && !fallbackToRead()) {
      const owner = options.owner();
      const attachmentId = options.attachmentId();
      if (owner && attachmentId) {
        localProtocolUrlCache.delete(`${owner.kind}:${owner.id}:${attachmentId}`);
      }
      setProtocolUrl(undefined);
      setFallbackToRead(true);
      return true;
    }
    return false;
  }

  function refresh(): void {
    const owner = options.owner();
    const attachmentId = options.attachmentId();
    if (owner && attachmentId) {
      localProtocolUrlCache.delete(`${owner.kind}:${owner.id}:${attachmentId}`);
    }
    if (fallbackToRead()) {
      readQuery.refresh();
    } else {
      setRetryTick((n) => n + 1);
    }
  }

  return { src, loading, error, handleDecodeError, refresh };
}
