import { createEffect, createSignal, onCleanup } from 'solid-js';
import type { AttachmentMeta, ObjectRef } from '../../../shared/host';
import { createHostQuery, invoke } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';

type AttachmentReadPayload = {
  meta: AttachmentMeta;
  dataUrl?: string;
};

// Keep renderer-side cache strictly within the main process's preview-protocol bounds (128 entries / 30 min TTL).
const MAX_PROTOCOL_URL_CACHE = 96;
const PROTOCOL_URL_TTL_MS = 20 * 60 * 1000;

interface CachedProtocolUrl {
  url: string;
  expiresAt: number;
}

const localProtocolUrlCache = new Map<string, CachedProtocolUrl>();
const localProtocolInflight = new Map<string, Promise<string | undefined>>();

function readCachedProtocolUrl(key: string): string | undefined {
  const hit = localProtocolUrlCache.get(key);
  if (!hit) return undefined;
  if (Date.now() >= hit.expiresAt) {
    localProtocolUrlCache.delete(key);
    return undefined;
  }
  localProtocolUrlCache.delete(key);
  localProtocolUrlCache.set(key, hit);
  return hit.url;
}

function writeCachedProtocolUrl(key: string, url: string): void {
  if (localProtocolUrlCache.has(key)) localProtocolUrlCache.delete(key);
  localProtocolUrlCache.set(key, { url, expiresAt: Date.now() + PROTOCOL_URL_TTL_MS });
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

function resolveLocalProtocolUrl(
  cacheKey: string,
  owner: ObjectRef,
  attachmentId: string,
): Promise<string | undefined> {
  const cached = readCachedProtocolUrl(cacheKey);
  if (cached) return Promise.resolve(cached);
  const existing = localProtocolInflight.get(cacheKey);
  if (existing) return existing;

  const task = invoke<{ url?: string }>('previewProtocol.registerAttachment', {
    owner,
    attachmentId,
  })
    .then((res) => {
      const url = typeof res?.url === 'string' && res.url.length > 0 ? res.url : undefined;
      if (url) writeCachedProtocolUrl(cacheKey, url);
      return url;
    })
    .catch(() => undefined)
    .finally(() => {
      if (localProtocolInflight.get(cacheKey) === task) {
        localProtocolInflight.delete(cacheKey);
      }
    });
  localProtocolInflight.set(cacheKey, task);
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
 * prefers `previewProtocol.registerAttachment` (`tidehand-preview://`) keyed by primitive
 * `(hostScope, owner.kind, owner.id, attachmentId)` with a bounded TTL LRU cache,
 * retries protocol registration once on stale token eviction, and transparently falls back
 * to `attachments.read` on remote hosts or when the protocol handler is unavailable.
 */
export function useAttachmentPreviewSrc(options: AttachmentPreviewSourceOptions) {
  const remote = useRemoteContext();
  const [protocolUrl, setProtocolUrl] = createSignal<string | undefined>(undefined);
  const [protocolLoading, setProtocolLoading] = createSignal(false);
  const [resolvedTargetKey, setResolvedTargetKey] = createSignal<string | undefined>(undefined);
  const [fallbackToRead, setFallbackToRead] = createSignal(false);
  const [retryTick, setRetryTick] = createSignal(0);

  let activeEpoch = 0;
  let retriedProtocolKey: string | undefined;

  const currentTarget = () => {
    const enabled = options.enabled ? options.enabled() : true;
    const owner = options.owner();
    const attachmentId = options.attachmentId();
    if (!enabled || !owner || !attachmentId) return undefined;
    const hostScope = remote.activeHost()?.hostId ?? 'local';
    const isRemote = remote.isRemote();
    const cacheKey = `${hostScope}:${owner.kind}:${owner.id}:${attachmentId}`;
    return {
      hostScope,
      isRemote,
      ownerKind: owner.kind,
      ownerId: owner.id,
      attachmentId,
      cacheKey,
      targetKey: `${isRemote ? 'remote' : 'local'}:${cacheKey}`,
    };
  };

  createEffect(
    () => {
      const target = currentTarget();
      const tick = retryTick();
      if (!target) return { targetKey: undefined as string | undefined, tick };
      return {
        targetKey: target.targetKey,
        cacheKey: target.cacheKey,
        isRemote: target.isRemote,
        ownerKind: target.ownerKind,
        ownerId: target.ownerId,
        attachmentId: target.attachmentId,
        tick,
      };
    },
    (state) => {
      const epoch = ++activeEpoch;
      if (!state.targetKey || !state.cacheKey || !state.ownerKind || !state.ownerId || !state.attachmentId) {
        setProtocolUrl(undefined);
        setProtocolLoading(false);
        setFallbackToRead(false);
        setResolvedTargetKey(undefined);
        retriedProtocolKey = undefined;
        return;
      }

      if (state.isRemote) {
        setProtocolUrl(undefined);
        setProtocolLoading(false);
        setFallbackToRead(true);
        setResolvedTargetKey(state.targetKey);
        return;
      }

      const cached = readCachedProtocolUrl(state.cacheKey);
      if (cached) {
        setProtocolUrl(cached);
        setProtocolLoading(false);
        setFallbackToRead(false);
        setResolvedTargetKey(state.targetKey);
        return;
      }

      setProtocolUrl(undefined);
      setFallbackToRead(false);
      setProtocolLoading(true);

      const ownerRef: ObjectRef = { kind: state.ownerKind, id: state.ownerId };
      void resolveLocalProtocolUrl(state.cacheKey, ownerRef, state.attachmentId).then((url) => {
        if (epoch !== activeEpoch) return;
        setProtocolLoading(false);
        setResolvedTargetKey(state.targetKey);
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
    const target = currentTarget();
    if (!target || !fallbackToRead()) return undefined;
    const variant = options.variant?.();
    const maxEdge = options.maxEdge?.();
    return {
      owner: { kind: target.ownerKind, id: target.ownerId },
      attachmentId: target.attachmentId,
      ...(variant ? { variant } : {}),
      ...(typeof maxEdge === 'number' ? { maxEdge } : {}),
    };
  });

  const src = () => {
    const target = currentTarget();
    if (!target || resolvedTargetKey() !== target.targetKey) return undefined;
    return protocolUrl() ?? readQuery.data()?.dataUrl;
  };
  const loading = () => {
    const target = currentTarget();
    if (!target) return false;
    if (resolvedTargetKey() !== target.targetKey) return true;
    return protocolLoading() || (fallbackToRead() && readQuery.loading());
  };
  const error = () => (fallbackToRead() ? readQuery.error() : undefined);

  function handleDecodeError(): boolean {
    const target = currentTarget();
    if (!target) return false;
    if (protocolUrl() && !fallbackToRead()) {
      localProtocolUrlCache.delete(target.cacheKey);
      // First failure on a cached protocol URL may be main-process FIFO eviction: re-register once before Base64 fallback.
      if (retriedProtocolKey !== target.targetKey) {
        retriedProtocolKey = target.targetKey;
        setProtocolUrl(undefined);
        setRetryTick((n) => n + 1);
        return true;
      }
      setProtocolUrl(undefined);
      setFallbackToRead(true);
      return true;
    }
    return false;
  }

  function refresh(): void {
    const target = currentTarget();
    if (target) {
      localProtocolUrlCache.delete(target.cacheKey);
    }
    retriedProtocolKey = undefined;
    if (fallbackToRead()) {
      readQuery.refresh();
    } else {
      setRetryTick((n) => n + 1);
    }
  }

  return { src, loading, error, handleDecodeError, refresh };
}
