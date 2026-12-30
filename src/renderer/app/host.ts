import { createEffect, createSignal, onCleanup } from 'solid-js';
import { ACTIVE_RUN_STATUSES, type CoreHostActionName, type CoreHostActionSchemaMap } from '@tidehand/remote-protocol';
import type { Data } from '../../shared/host';
import { isClientLocalQueryAction } from '../../shared/local-host-actions';
import {
  deleteQueryCacheEntry,
  getQueryCacheEntry,
  getQueryCacheHostScope,
  isSwrCacheableAction,
  onClearAllQueryCache,
  setQueryCacheEntry,
  stableQueryKey,
  subscribeQueryCacheHostScope,
  subscribeQueryCacheKey,
} from './query-cache';
import {
  inferWatchDebounceMs,
  inferWatchedScopes,
  shouldRefreshForScopes,
  stabilizeQueryData,
} from './query-stabilizer';

type InvokeResultWithMeta<T = unknown> = {
  value: T;
  offlineFallback: boolean;
};

const invalidation = new EventTarget();
const inflightInvokes = new Map<string, Promise<InvokeResultWithMeta<unknown>>>();
export const CACHE_PURGE_ERROR_CODES: ReadonlySet<string> = new Set([
  'ACL_FORBIDDEN',
  'FORBIDDEN',
  'DEVICE_REVOKED',
  'HOST_REVOKED',
  'NOT_FOUND',
  'BOT_NOT_FOUND',
  'CONVERSATION_NOT_FOUND',
  'GROUP_NOT_FOUND',
  'PROJECT_NOT_FOUND',
  'FILE_NOT_FOUND',
]);

export function shouldPurgeQueryCacheForError(error: unknown): boolean {
  return error instanceof HostFailure && CACHE_PURGE_ERROR_CODES.has(error.code);
}

export function subscribeHostInvalidation(listener: (scopes?: readonly string[]) => void): () => void {
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<{ scopes?: readonly string[] }>).detail;
    listener(detail?.scopes);
  };
  invalidation.addEventListener('refresh', handler);
  return () => {
    invalidation.removeEventListener('refresh', handler);
  };
}

export function desktopBridge() {
  const bridge = window.tidehand;
  return typeof bridge?.invoke === 'function' && typeof bridge.subscribe === 'function' ? bridge : undefined;
}

export class HostFailure extends Error {
  constructor(
    readonly code: string,
    readonly details?: Data,
  ) {
    super(code);
  }
}

async function invokeWithMeta<T = unknown>(action: string, input?: Data): Promise<InvokeResultWithMeta<T>> {
  const bridge = desktopBridge();
  if (!bridge) throw new HostFailure('UNAVAILABLE');
  const response = await bridge.invoke(action, input);
  if (!response.ok) throw new HostFailure(response.error.code, response.error.details);
  return {
    value: response.value as T,
    offlineFallback: response.offlineFallback === true,
  };
}

export async function invoke<K extends CoreHostActionName>(
  action: K,
  input?: CoreHostActionSchemaMap[K]['input'],
): Promise<CoreHostActionSchemaMap[K]['output']>;
export async function invoke<T = unknown>(action: string, input?: Data): Promise<T>;
export async function invoke<T = unknown>(action: string, input?: Data): Promise<T> {
  const { value } = await invokeWithMeta<T>(action, input);
  return value;
}

/**
 * Coalesces identical concurrent read queries (e.g., multiple subscribers invoking
 * `runs.list {}` or `attention.list {}` on the same change tick) into one IPC round-trip.
 */
function invokeCoalesced<T>(action: string, input: Data, key: string): Promise<InvokeResultWithMeta<T>> {
  const dedupeKey = `${action}\u0000${key}`;
  const existing = inflightInvokes.get(dedupeKey);
  if (existing) return existing as Promise<InvokeResultWithMeta<T>>;
  const promise = invokeWithMeta<T>(action, input).finally(() => {
    if (inflightInvokes.get(dedupeKey) === promise) {
      inflightInvokes.delete(dedupeKey);
    }
  });
  inflightInvokes.set(dedupeKey, promise);
  return promise;
}

onClearAllQueryCache(() => {
  inflightInvokes.clear();
});

export function refreshHostViews(): void {
  invalidation.dispatchEvent(new Event('refresh'));
}

/**
 * Triggers a scoped refresh so only `createHostQuery` hooks watching one of `scopes`
 * re-fetch, avoiding app-wide Relay RPC storms on hot-path mutations such as sending a message.
 */
export function refreshHostScopes(scopes: readonly string[]): void {
  if (scopes.length === 0) {
    refreshHostViews();
    return;
  }
  invalidation.dispatchEvent(new CustomEvent('refresh', { detail: { scopes } }));
}

export interface HostQueryOptions {
  /** Optional explicit SQLite/runtime scope list overriding action-based inference. */
  scopes?: readonly string[];
  /** Optional debounce override in milliseconds for watched events. */
  debounceMs?: number;
  /** Controls host-scoped SWR caching (`'swr'` default for cacheable reads, `'none'` to disable). */
  cache?: 'swr' | 'none';
  /** Local-only partition for both cached results and in-flight reads. Never sent over RPC. */
  partition?: () => string;
  /** Optional reactive gate that defers individual RPCs while a composite hydration is in flight. */
  deferFetch?: () => boolean;
  /**
   * Whether this query is partitioned by the active remote host scope.
   * Defaults to `false` for client-local actions (`remoteClients.*`, `desktop.*`,
   * and `LOCAL_ALWAYS_*`) and `true` for all host-scoped domain queries.
   */
  hostScoped?: boolean;
}

export interface HostQueryState<T> {
  key?: string;
  data?: T;
  error?: unknown;
  loading: boolean;
  offlineFallback?: boolean;
}

/**
 * Applies a resolved host query response to `query-cache.ts` and the current
 * reactive query state, ensuring degraded `offlineFallback` responses never
 * clobber live SWR entries or mounted live state.
 */
export function reconcileHostQueryResponse<T>(params: {
  action: string;
  paramsKey: string;
  scope: string;
  scopedKey: string;
  swrEnabled: boolean;
  raw: T;
  offlineFallback: boolean;
  prev: HostQueryState<T>;
}): HostQueryState<T> {
  const { action, paramsKey, scope, scopedKey, swrEnabled, raw, offlineFallback, prev } = params;
  if (offlineFallback) {
    const existingCached = swrEnabled ? getQueryCacheEntry<T>(action, paramsKey, scope) : undefined;
    if (existingCached && !existingCached.fromOfflineDisk) {
      if (prev.key === scopedKey && prev.data !== undefined && prev.error === undefined && !prev.loading) {
        return prev;
      }
      const stabilized =
        prev.key === scopedKey && prev.data !== undefined
          ? stabilizeQueryData(prev.data, existingCached.data)
          : existingCached.data;
      return { key: scopedKey, data: stabilized, loading: false };
    }
    if (prev.key === scopedKey && prev.data !== undefined) {
      return prev.loading || prev.error !== undefined
        ? {
            key: scopedKey,
            data: prev.data,
            loading: false,
            ...(prev.offlineFallback ? { offlineFallback: true } : {}),
          }
        : prev;
    }
    if (swrEnabled) {
      setQueryCacheEntry(action, paramsKey, raw, {
        hostScope: scope,
        freshUntil: 0,
        fromOfflineDisk: true,
        onlyIfEmpty: true,
        notify: false,
      });
    }
    return { key: scopedKey, data: raw, loading: false, offlineFallback: true };
  }

  if (swrEnabled) {
    setQueryCacheEntry(action, paramsKey, raw, { hostScope: scope, notify: false });
  }
  const hasPrevForKey = prev.key === scopedKey && prev.data !== undefined;
  const stabilized = hasPrevForKey ? stabilizeQueryData(prev.data, raw) : raw;
  if (
    prev.key === scopedKey &&
    prev.data === stabilized &&
    prev.error === undefined &&
    !prev.loading &&
    !prev.offlineFallback
  ) {
    return prev;
  }
  return { key: scopedKey, data: stabilized, loading: false };
}

/**
 * Applies a failed host query response while preserving `offlineFallback` whenever
 * previous degraded data is retained so transient online refetch failures never
 * misclassify stale offline stubs as authoritative live responses.
 */
export function reconcileHostQueryError<T>(params: {
  scopedKey: string;
  error: unknown;
  shouldPurgeCached?: boolean;
  prev: HostQueryState<T>;
}): HostQueryState<T> {
  const { scopedKey, error, shouldPurgeCached, prev } = params;
  const purge = shouldPurgeCached ?? shouldPurgeQueryCacheForError(error);
  const keepPrevData = !purge && prev.key === scopedKey && prev.data !== undefined;
  return {
    key: scopedKey,
    ...(keepPrevData ? { data: prev.data, ...(prev.offlineFallback ? { offlineFallback: true } : {}) } : {}),
    error,
    loading: false,
  };
}

export function createHostQuery<T>(
  action: string,
  params: () => Data | undefined = () => ({}),
  watching = false,
  options?: HostQueryOptions,
) {
  const hostScoped = options?.hostScoped ?? !isClientLocalQueryAction(action);
  const [hostScope, setHostScope] = createSignal(hostScoped ? getQueryCacheHostScope() : 'local');
  const unsubScope = hostScoped ? subscribeQueryCacheHostScope((next) => setHostScope(next)) : undefined;
  const [state, setState] = createSignal<HostQueryState<T>>({
    loading: false,
  });
  const [generation, setGeneration] = createSignal(0);
  const refresh = () => setGeneration((current) => current + 1);
  const cacheMode = options?.cache;

  const isSwrForInput = (input: Data | undefined): boolean => {
    if (cacheMode === 'none') return false;
    if (cacheMode === 'swr') return input !== undefined;
    return input !== undefined && isSwrCacheableAction(action, input);
  };

  const keyFor = (input: Data, partition?: string) => {
    const key = stableQueryKey(input);
    return partition === undefined ? key : JSON.stringify([partition, key]);
  };
  const currentScopedKey = () => {
    const input = params();
    if (input === undefined) return undefined;
    return `${hostScope()}\u0000${keyFor(input, options?.partition?.())}`;
  };

  const watchedScopes = options?.scopes ?? inferWatchedScopes(action);
  const debounceMs = options?.debounceMs ?? inferWatchDebounceMs(action);

  let streamTimer: ReturnType<typeof setTimeout> | undefined;
  const unsubscribe = watching
    ? desktopBridge()?.subscribe((event) => {
        if (!shouldRefreshForScopes(watchedScopes, event)) return;
        if (streamTimer !== undefined) return;
        streamTimer = setTimeout(() => {
          streamTimer = undefined;
          refresh();
        }, debounceMs);
      })
    : undefined;
  const onRefreshEvent = (event: Event) => {
    const scopes = (event as CustomEvent<{ scopes?: readonly string[] }>).detail?.scopes;
    if (scopes && scopes.length > 0 && !shouldRefreshForScopes(watchedScopes, { scopes })) {
      return;
    }
    refresh();
  };
  invalidation.addEventListener('refresh', onRefreshEvent);
  let lastVersion = 0;
  let lastScopedKey: string | undefined;
  let lastGeneration = 0;
  let unsubKey: (() => void) | undefined;
  onCleanup(() => {
    ++lastVersion;
    invalidation.removeEventListener('refresh', onRefreshEvent);
    unsubscribe?.();
    unsubScope?.();
    unsubKey?.();
    clearTimeout(streamTimer);
  });
  createEffect(
    () => ({
      input: params(),
      partition: options?.partition?.(),
      scope: hostScope(),
      generation: generation(),
      deferred: Boolean(options?.deferFetch?.()),
    }),
    ({ input, partition, scope, generation: gen, deferred }) => {
      const version = ++lastVersion;
      const isExplicitRefresh = gen !== lastGeneration;
      lastGeneration = gen;
      unsubKey?.();
      unsubKey = undefined;

      if (input === undefined || !desktopBridge()) {
        lastScopedKey = undefined;
        setState({ loading: false });
        return;
      }

      const paramsKey = keyFor(input, partition);
      const scopedKey = `${scope}\u0000${paramsKey}`;
      const isNewKey = lastScopedKey !== scopedKey;
      lastScopedKey = scopedKey;
      const swrEnabled = isSwrForInput(input);
      const cached = swrEnabled ? getQueryCacheEntry<T>(action, paramsKey, scope) : undefined;

      if (swrEnabled) {
        unsubKey = subscribeQueryCacheKey(scope, action, paramsKey, (entry) => {
          if (lastScopedKey !== scopedKey) return;
          setState((prev) => {
            const stabilized =
              prev.key === scopedKey && prev.data !== undefined
                ? stabilizeQueryData(prev.data, entry.data as T)
                : (entry.data as T);
            if (
              prev.key === scopedKey &&
              prev.data === stabilized &&
              prev.error === undefined &&
              !prev.loading &&
              Boolean(prev.offlineFallback) === Boolean(entry.fromOfflineDisk)
            ) {
              return prev;
            }
            return {
              key: scopedKey,
              data: stabilized,
              loading: false,
              ...(entry.fromOfflineDisk ? { offlineFallback: true } : {}),
            };
          });
        });
      }

      if (deferred && !isExplicitRefresh) {
        if (cached) {
          setState((prev) => {
            const stabilized =
              prev.key === scopedKey && prev.data !== undefined
                ? stabilizeQueryData(prev.data, cached.data)
                : cached.data;
            return {
              key: scopedKey,
              data: stabilized,
              loading: false,
              ...(cached.fromOfflineDisk ? { offlineFallback: true } : {}),
            };
          });
        } else if (isNewKey) {
          setState({ key: scopedKey, loading: true });
        }
        return;
      }

      if (cached && !isExplicitRefresh && cached.freshUntil > Date.now()) {
        setState((prev) => {
          const stabilized =
            prev.key === scopedKey && prev.data !== undefined
              ? stabilizeQueryData(prev.data, cached.data)
              : cached.data;
          if (
            prev.key === scopedKey &&
            prev.data === stabilized &&
            prev.error === undefined &&
            !prev.loading &&
            Boolean(prev.offlineFallback) === Boolean(cached.fromOfflineDisk)
          ) {
            return prev;
          }
          return {
            key: scopedKey,
            data: stabilized,
            loading: false,
            ...(cached.fromOfflineDisk ? { offlineFallback: true } : {}),
          };
        });
        return;
      }

      if (isNewKey) {
        if (cached) {
          setState({
            key: scopedKey,
            data: cached.data,
            loading: false,
            ...(cached.fromOfflineDisk ? { offlineFallback: true } : {}),
          });
        } else {
          setState({ key: scopedKey, loading: true });
        }
      }

      void invokeCoalesced<T>(action, input, scopedKey).then(
        ({ value: raw, offlineFallback }) => {
          if (version !== lastVersion) return;
          if (hostScoped && getQueryCacheHostScope() !== scope) return;
          setState((prev) =>
            reconcileHostQueryResponse({
              action,
              paramsKey,
              scope,
              scopedKey,
              swrEnabled,
              raw,
              offlineFallback,
              prev,
            }),
          );
        },
        (error: unknown) => {
          if (version !== lastVersion) return;
          const shouldPurgeCached = shouldPurgeQueryCacheForError(error);
          if (shouldPurgeCached && swrEnabled) {
            deleteQueryCacheEntry(action, paramsKey, scope);
          }
          setState((prev) =>
            reconcileHostQueryError({
              scopedKey,
              error,
              shouldPurgeCached,
              prev,
            }),
          );
        },
      );
    },
  );
  return {
    data: () => {
      const sk = currentScopedKey();
      if (sk === undefined) return undefined;
      const s = state();
      if (s.key === sk && s.data !== undefined) return s.data;
      const input = params();
      if (isSwrForInput(input)) {
        return getQueryCacheEntry<T>(action, keyFor(input!, options?.partition?.()), hostScope())?.data;
      }
      return undefined;
    },
    error: () => {
      const sk = currentScopedKey();
      const s = state();
      return sk !== undefined && s.key === sk ? s.error : undefined;
    },
    loading: () => {
      const sk = currentScopedKey();
      if (sk === undefined || !desktopBridge()) return false;
      const s = state();
      if (s.key === sk) return s.loading;
      const input = params();
      if (
        isSwrForInput(input) &&
        getQueryCacheEntry<T>(action, keyFor(input!, options?.partition?.()), hostScope()) !== undefined
      ) {
        return false;
      }
      return true;
    },
    offlineFallback: () => {
      const sk = currentScopedKey();
      if (sk === undefined) return false;
      const s = state();
      if (s.key === sk && s.data !== undefined) return s.offlineFallback === true;
      const input = params();
      if (isSwrForInput(input)) {
        return (
          getQueryCacheEntry<T>(action, keyFor(input!, options?.partition?.()), hostScope())?.fromOfflineDisk === true
        );
      }
      return false;
    },
    refresh,
  };
}

export interface HostActionExecuteOptions {
  /**
   * Controls automatic view invalidation after `work()` resolves:
   * - `undefined` (default): unscoped `refreshHostViews()` (backward compatible).
   * - `readonly string[]`: scoped `refreshHostScopes(scopes)`.
   * - `false`: skip automatic refresh (caller performs its own targeted refresh).
   */
  refreshScopes?: readonly string[] | false;
}

export function createHostAction() {
  const [pending, setPending] = createSignal(false);
  const [error, setError] = createSignal<unknown>();
  // Solid can batch the pending signal across two clicks in the same task.
  let executing = false;
  async function execute<T>(
    work: () => Promise<T>,
    onSuccess?: (result: T) => void,
    options?: HostActionExecuteOptions,
  ) {
    if (executing) return;
    executing = true;
    setPending(true);
    setError(undefined);
    try {
      const result = await work();
      if (options?.refreshScopes === false) {
        // Caller handles targeted refresh inside `onSuccess`.
      } else if (options?.refreshScopes) {
        refreshHostScopes(options.refreshScopes);
      } else {
        refreshHostViews();
      }
      onSuccess?.(result);
    } catch (failure) {
      setError(failure);
    } finally {
      executing = false;
      setPending(false);
    }
  }
  return { pending, error, execute, clearError: () => setError(undefined) };
}

export function requestId() {
  return crypto.randomUUID();
}

export const activeRunStatuses: ReadonlySet<string> = ACTIVE_RUN_STATUSES;
