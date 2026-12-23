import { isValidRelaySpkiPin, RemoteProtocolError } from '@tidehand/remote-protocol';
import type { WebSocketFactory, WebSocketLike } from '@tidehand/remote-client';

export interface PinnedFetchNativeRequest {
  url: string;
  method: string;
  headers?: Record<string, string>;
  body?: string;
  spkiPin: string;
  timeoutMs?: number;
}

export interface PinnedFetchNativeResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export interface InspectedPeerPin {
  spkiPin: string;
  shortFingerprint: string;
}

export interface NativeEventSubscription {
  remove(): void;
}

export interface TideHandPinnedTransportNativeModule {
  pinnedFetch(req: PinnedFetchNativeRequest): Promise<PinnedFetchNativeResponse>;
  inspectPeerPin(url: string, timeoutMs?: number): Promise<InspectedPeerPin>;
  wsConnect(socketId: string, opts: { url: string; spkiPin: string; timeoutMs?: number }): Promise<void>;
  wsSend(socketId: string, data: string): Promise<void>;
  wsClose(socketId: string, code?: number, reason?: string): Promise<void>;
  addListener?(eventName: string, listener: (payload: Record<string, unknown>) => void): NativeEventSubscription;
}

const WS_CONNECTING = 0;
const WS_OPEN = 1;
const WS_CLOSING = 2;
const WS_CLOSED = 3;

let cachedNativeModule: TideHandPinnedTransportNativeModule | null | undefined;
let testOverrideModule: TideHandPinnedTransportNativeModule | null | undefined;
let nextSocketSeq = 1;

interface ActiveSocketEntry {
  onOpen: () => void;
  onMessage: (data: string) => void;
  onError: (message: string) => void;
  onClose: (code: number, reason: string) => void;
}

const activeSockets = new Map<string, ActiveSocketEntry>();
let listenersAttachedTo: TideHandPinnedTransportNativeModule | null = null;
let listenerSubscriptions: NativeEventSubscription[] = [];

function resolveNativeModule(): TideHandPinnedTransportNativeModule | null {
  if (testOverrideModule !== undefined) return testOverrideModule;
  if (cachedNativeModule !== undefined) return cachedNativeModule;
  try {
    // Lazy require keeps pure Node unit tests free of native Expo module bindings.
    const { requireOptionalNativeModule } = require('expo-modules-core') as {
      requireOptionalNativeModule?: (name: string) => TideHandPinnedTransportNativeModule | null;
    };
    cachedNativeModule = requireOptionalNativeModule?.('TideHandPinnedTransport') ?? null;
  } catch {
    cachedNativeModule = null;
  }
  return cachedNativeModule;
}

function ensureNativeEventListeners(mod: TideHandPinnedTransportNativeModule): void {
  if (listenersAttachedTo === mod) return;
  for (const sub of listenerSubscriptions) {
    try {
      sub.remove();
    } catch {
      // Ignore cleanup errors.
    }
  }
  listenerSubscriptions = [];
  listenersAttachedTo = mod;
  if (typeof mod.addListener !== 'function') return;

  listenerSubscriptions.push(
    mod.addListener('onWsOpen', (ev) => {
      const id = typeof ev.socketId === 'string' ? ev.socketId : '';
      activeSockets.get(id)?.onOpen();
    }),
    mod.addListener('onWsMessage', (ev) => {
      const id = typeof ev.socketId === 'string' ? ev.socketId : '';
      const data = typeof ev.data === 'string' ? ev.data : '';
      activeSockets.get(id)?.onMessage(data);
    }),
    mod.addListener('onWsError', (ev) => {
      const id = typeof ev.socketId === 'string' ? ev.socketId : '';
      const msg = typeof ev.message === 'string' ? ev.message : 'Pinned WebSocket error';
      activeSockets.get(id)?.onError(msg);
    }),
    mod.addListener('onWsClose', (ev) => {
      const id = typeof ev.socketId === 'string' ? ev.socketId : '';
      const code = typeof ev.code === 'number' ? ev.code : 1006;
      const reason = typeof ev.reason === 'string' ? ev.reason : '';
      const entry = activeSockets.get(id);
      activeSockets.delete(id);
      entry?.onClose(code, reason);
    }),
  );
}

/** Test-only hook to inject or clear a mock native module implementation. */
export function setPinnedTransportModuleForTest(mod: TideHandPinnedTransportNativeModule | null | undefined): void {
  testOverrideModule = mod;
  activeSockets.clear();
  for (const sub of listenerSubscriptions) {
    try {
      sub.remove();
    } catch {
      // Ignore cleanup errors.
    }
  }
  listenerSubscriptions = [];
  listenersAttachedTo = null;
}

/**
 * Returns true when the native `TideHandPinnedTransport` module is linked in this app binary.
 * Older native binaries receiving an OTA JS update return `false` and degrade gracefully (AC-IP-10).
 */
export function isPinnedTransportAvailable(): boolean {
  return resolveNativeModule() !== null;
}

/**
 * Performs a zero-credential read-only TLS handshake to inspect a self-hosted relay's SPKI fingerprint.
 */
export async function inspectMobileRelayPeerPin(url: string, timeoutMs = 5_000): Promise<InspectedPeerPin> {
  const mod = resolveNativeModule();
  if (!mod) {
    throw new RemoteProtocolError('PINNED_TRANSPORT_UNAVAILABLE');
  }
  return mod.inspectPeerPin(url, timeoutMs);
}

function normalizeHeaders(raw?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) return out;
  if (typeof Headers !== 'undefined' && raw instanceof Headers) {
    raw.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }
  if (Array.isArray(raw)) {
    for (const [k, v] of raw) {
      out[k] = v;
    }
    return out;
  }
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

function resolvePinnedFetchTimeoutMs(url: string, defaultTimeoutMs: number): number {
  const base = Math.max(1_000, Math.min(35_000, defaultTimeoutMs));
  try {
    const parsed = new URL(url);
    const waitMsRaw = parsed.searchParams.get('waitMs');
    if (waitMsRaw) {
      const waitMs = Number.parseInt(waitMsRaw, 10);
      if (Number.isFinite(waitMs) && waitMs > 0) {
        return Math.min(35_000, Math.max(base, waitMs + 5_000));
      }
    }
  } catch {
    // Ignore malformed URL; native layer will validate.
  }
  return base;
}

/**
 * Builds a `fetch`-compatible function backed by native SPKI-pinned TLS (`Network.framework` / `OkHttp`).
 */
export function createPinnedFetch(spkiPin: string, defaultTimeoutMs = 12_000): typeof fetch {
  if (!isValidRelaySpkiPin(spkiPin)) {
    throw new RemoteProtocolError('INVALID_RELAY_PIN');
  }
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const mod = resolveNativeModule();
    if (!mod) {
      throw new RemoteProtocolError('PINNED_TRANSPORT_UNAVAILABLE');
    }
    if (init?.signal?.aborted) {
      throw new RemoteProtocolError('TRANSPORT_ABORTED');
    }
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = normalizeHeaders(init?.headers);
    const body = typeof init?.body === 'string' ? init.body : undefined;
    const timeoutMs = resolvePinnedFetchTimeoutMs(url, defaultTimeoutMs);

    let abortReject: ((err: Error) => void) | undefined;
    const abortPromise = init?.signal
      ? new Promise<never>((_resolve, reject) => {
          abortReject = reject;
        })
      : undefined;
    const onAbort = () => abortReject?.(new RemoteProtocolError('TRANSPORT_ABORTED'));
    init?.signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const reqPromise = mod.pinnedFetch({
        url,
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        spkiPin,
        timeoutMs,
      });
      const res = abortPromise ? await Promise.race([reqPromise, abortPromise]) : await reqPromise;
      const respHeaders = res.headers ?? {};
      const status = typeof res.status === 'number' ? res.status : 0;
      const bodyText = typeof res.body === 'string' ? res.body : '';
      return {
        ok: status >= 200 && status < 300,
        status,
        headers: {
          get(name: string) {
            return respHeaders[name.toLowerCase()] ?? null;
          },
        } as Headers,
        json: async () => JSON.parse(bodyText),
        text: async () => bodyText,
      } as unknown as Response;
    } finally {
      init?.signal?.removeEventListener('abort', onAbort);
    }
  }) as typeof fetch;
}

/**
 * Returns a `resolveFetchForEndpoint` adapter for pairing & diagnostics:
 * uses standard `fetch` for unpinned endpoints and native pinned fetch when `spkiPin` is present.
 */
export function createMobileEndpointFetchResolver(
  fallbackFetch?: typeof fetch,
): (baseHttp: string, spkiPin?: string) => typeof fetch {
  const defaultFetch = fallbackFetch ?? globalThis.fetch;
  return (_baseHttp: string, spkiPin?: string) => {
    if (!spkiPin) return defaultFetch;
    return createPinnedFetch(spkiPin);
  };
}

/**
 * `WebSocketLike` wrapper backed by native SPKI-pinned WebSocket (`NWProtocolWebSocket` / `OkHttp`).
 */
export function createPinnedWebSocket(url: string, spkiPin: string): WebSocketLike {
  const mod = resolveNativeModule();
  if (!mod) {
    throw new RemoteProtocolError('PINNED_TRANSPORT_UNAVAILABLE');
  }
  if (!isValidRelaySpkiPin(spkiPin)) {
    throw new RemoteProtocolError('INVALID_RELAY_PIN');
  }
  ensureNativeEventListeners(mod);

  const socketId = `pws-${nextSocketSeq++}`;
  let readyState = WS_CONNECTING;

  const wrapper: WebSocketLike = {
    get readyState() {
      return readyState;
    },
    get bufferedAmount() {
      return 0;
    },
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
    send(data: string) {
      if (readyState !== WS_OPEN) {
        throw new Error('WS_NOT_OPEN');
      }
      void mod.wsSend(socketId, data).catch((err) => {
        wrapper.onerror?.(err);
      });
    },
    close(code = 1000, reason = '') {
      if (readyState === WS_CLOSED || readyState === WS_CLOSING) return;
      readyState = WS_CLOSING;
      activeSockets.delete(socketId);
      void mod.wsClose(socketId, code, reason).catch(() => undefined);
      readyState = WS_CLOSED;
    },
  };

  activeSockets.set(socketId, {
    onOpen() {
      if (readyState !== WS_CONNECTING) return;
      readyState = WS_OPEN;
      wrapper.onopen?.();
    },
    onMessage(data: string) {
      if (readyState !== WS_OPEN) return;
      wrapper.onmessage?.({ data });
    },
    onError(message: string) {
      wrapper.onerror?.({ message });
    },
    onClose(code: number, reason: string) {
      if (readyState === WS_CLOSED) return;
      readyState = WS_CLOSED;
      wrapper.onclose?.({ code, reason });
    },
  });

  void mod.wsConnect(socketId, { url, spkiPin, timeoutMs: 12_000 }).catch((err) => {
    activeSockets.delete(socketId);
    if (readyState !== WS_CLOSED) {
      const msg = err instanceof Error ? err.message : String(err);
      wrapper.onerror?.({ message: msg });
      readyState = WS_CLOSED;
      wrapper.onclose?.({ code: 1006, reason: msg });
    }
  });

  return wrapper;
}

/**
 * Default mobile `WebSocketFactory`: uses standard RN `WebSocket` for unpinned URLs
 * and routes SPKI-pinned self-hosted IP:port relays through `TideHandPinnedTransport`.
 */
export function createMobileWebSocketFactory(fallbackFactory?: WebSocketFactory): WebSocketFactory {
  const defaultFactory: WebSocketFactory =
    fallbackFactory ?? ((url: string) => new WebSocket(url) as unknown as WebSocketLike);
  return (url: string, options?: { spkiPin?: string }): WebSocketLike => {
    if (options?.spkiPin) {
      return createPinnedWebSocket(url, options.spkiPin);
    }
    return defaultFactory(url);
  };
}
