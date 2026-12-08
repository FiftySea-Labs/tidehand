import { createEffect, createSignal, onCleanup } from 'solid-js';
import { ACTIVE_RUN_STATUSES, type CoreHostActionName, type CoreHostActionSchemaMap } from '@tidehand/remote-protocol';
import type { Data } from '../../shared/host';
import {
  inferWatchDebounceMs,
  inferWatchedScopes,
  shouldRefreshForScopes,
  stabilizeQueryData,
} from './query-stabilizer';

const invalidation = new EventTarget();
const inflightInvokes = new Map<string, Promise<unknown>>();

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

export async function invoke<K extends CoreHostActionName>(
  action: K,
  input?: CoreHostActionSchemaMap[K]['input'],
): Promise<CoreHostActionSchemaMap[K]['output']>;
export async function invoke<T = unknown>(action: string, input?: Data): Promise<T>;
export async function invoke<T = unknown>(action: string, input?: Data): Promise<T> {
  const bridge = desktopBridge();
  if (!bridge) throw new HostFailure('UNAVAILABLE');
  const response = await bridge.invoke(action, input);
  if (!response.ok) throw new HostFailure(response.error.code, response.error.details);
  return response.value as T;
}

/**
 * Coalesces identical concurrent read queries (e.g., multiple subscribers invoking
 * `runs.list {}` or `attention.list {}` on the same change tick) into one IPC round-trip.
 */
function invokeCoalesced<T>(action: string, input: Data, key: string): Promise<T> {
  const dedupeKey = `${action}\u0000${key}`;
  const existing = inflightInvokes.get(dedupeKey);
  if (existing) return existing as Promise<T>;
  const promise = invoke<T>(action, input).finally(() => {
    if (inflightInvokes.get(dedupeKey) === promise) {
      inflightInvokes.delete(dedupeKey);
    }
  });
  inflightInvokes.set(dedupeKey, promise);
  return promise;
}

export function refreshHostViews() {
  invalidation.dispatchEvent(new Event('refresh'));
}

export interface HostQueryOptions {
  /** Optional explicit SQLite/runtime scope list overriding action-based inference. */
  scopes?: readonly string[];
  /** Optional debounce override in milliseconds for watched events. */
  debounceMs?: number;
}

export function createHostQuery<T>(
  action: string,
  params: () => Data | undefined = () => ({}),
  watching = false,
  options?: HostQueryOptions,
) {
  const [state, setState] = createSignal<{ key?: string; data?: T; error?: unknown; loading: boolean }>({
    loading: false,
  });
  const [generation, setGeneration] = createSignal(0);
  const refresh = () => setGeneration((current) => current + 1);
  const currentKey = () => {
    const input = params();
    return input === undefined ? undefined : JSON.stringify(input);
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
  invalidation.addEventListener('refresh', refresh);
  let lastVersion = 0;
  let lastKey: string | undefined;
  onCleanup(() => {
    ++lastVersion;
    invalidation.removeEventListener('refresh', refresh);
    unsubscribe?.();
    clearTimeout(streamTimer);
  });
  createEffect(
    () => ({ input: params(), generation: generation() }),
    ({ input }) => {
      const version = ++lastVersion;
      if (input === undefined || !desktopBridge()) {
        lastKey = undefined;
        setState({ loading: false });
        return;
      }
      const key = JSON.stringify(input);
      const isNewKey = lastKey !== key;
      if (isNewKey) setState({ key, loading: true });
      lastKey = key;
      void invokeCoalesced<T>(action, input, key).then(
        (raw) => {
          if (version !== lastVersion) return;
          setState((prev) => {
            const stabilized = isNewKey ? raw : stabilizeQueryData(prev.data, raw);
            if (
              !isNewKey &&
              prev.key === key &&
              prev.data === stabilized &&
              prev.error === undefined &&
              !prev.loading
            ) {
              return prev;
            }
            return { key, data: stabilized, loading: false };
          });
        },
        (error: unknown) => {
          if (version === lastVersion) setState({ key, error, loading: false });
        },
      );
    },
  );
  return {
    data: () => {
      const key = currentKey();
      const s = state();
      return key !== undefined && s.key === key ? s.data : undefined;
    },
    error: () => {
      const key = currentKey();
      const s = state();
      return key !== undefined && s.key === key ? s.error : undefined;
    },
    loading: () => {
      const key = currentKey();
      if (key === undefined || !desktopBridge()) return false;
      const s = state();
      return s.key === key ? s.loading : true;
    },
    refresh,
  };
}

export function createHostAction() {
  const [pending, setPending] = createSignal(false);
  const [error, setError] = createSignal<unknown>();
  async function execute<T>(work: () => Promise<T>, onSuccess?: (result: T) => void) {
    if (pending()) return;
    setPending(true);
    setError(undefined);
    try {
      const result = await work();
      refreshHostViews();
      onSuccess?.(result);
    } catch (failure) {
      setError(failure);
    } finally {
      setPending(false);
    }
  }
  return { pending, error, execute, clearError: () => setError(undefined) };
}

export function requestId() {
  return crypto.randomUUID();
}

export const activeRunStatuses: ReadonlySet<string> = ACTIVE_RUN_STATUSES;
