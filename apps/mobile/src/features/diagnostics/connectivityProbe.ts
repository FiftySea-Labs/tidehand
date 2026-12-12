import { buildDirectHttpBaseUrl, isIosAtsSafeDirectEndpoint, type MobileNetworkKind } from '@tidehand/remote-protocol';

export type ConnectivityVerdictCode =
  | 'network_offline'
  | 'direct_ok_relay_blocked'
  | 'proxy_or_crossborder_stall'
  | 'dns_or_network_blocked'
  | 'http_ok_ws_blocked'
  | 'relay_healthy';

export interface RedactedConnectivityProbeSummary {
  at: string;
  verdict: ConnectivityVerdictCode;
  networkKind: MobileNetworkKind;
  httpsOk: boolean;
  httpsStatus?: number;
  httpsLatencyMs?: number;
  protocolVersion?: number;
  wsOk?: boolean;
  wsLatencyMs?: number;
  dohReachable?: boolean;
  dohResolvedCount?: number;
  directOk?: boolean;
  directLatencyMs?: number;
}

export interface ProbeSocketLike {
  onopen: (() => void) | null;
  onerror: ((ev: { message?: string } | unknown) => void) | null;
  onclose: ((ev: { code?: number; reason?: string } | unknown) => void) | null;
  close(code?: number, reason?: string): void;
}

export interface RunConnectivityProbeOptions {
  relayUrl: string;
  networkKind: MobileNetworkKind;
  directHint?: string;
  isIos?: boolean;
  httpsTimeoutMs?: number;
  directTimeoutMs?: number;
  dohTimeoutMs?: number;
  wsTimeoutMs?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  createSocket?: (url: string) => ProbeSocketLike;
  now?: () => number;
}

const DEFAULT_HTTPS_TIMEOUT_MS = 5_000;
const DEFAULT_DIRECT_TIMEOUT_MS = 1_500;
const DEFAULT_DOH_TIMEOUT_MS = 2_500;
const DEFAULT_WS_TIMEOUT_MS = 5_000;

const DOH_ENDPOINTS: ReadonlyArray<{ url: (host: string) => string; headers?: Record<string, string> }> = [
  { url: (host) => `https://223.5.5.5/resolve?name=${encodeURIComponent(host)}&type=A` },
  {
    url: (host) => `https://1.1.1.1/dns-query?name=${encodeURIComponent(host)}&type=A`,
    headers: { accept: 'application/dns-json' },
  },
];

function isFakeIpAddress(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  return parts.length === 4 && parts[0] === 198 && (parts[1] === 18 || parts[1] === 19);
}

function countValidDohAnswers(body: string): number {
  let parsed: { Status?: unknown; Answer?: unknown };
  try {
    parsed = JSON.parse(body) as { Status?: unknown; Answer?: unknown };
  } catch {
    return 0;
  }
  if (parsed.Status !== 0 || !Array.isArray(parsed.Answer)) return 0;
  let count = 0;
  for (const record of parsed.Answer) {
    if (!record || typeof record !== 'object') continue;
    const { type, data } = record as { type?: unknown; data?: unknown };
    if (type === 1 && typeof data === 'string' && !isFakeIpAddress(data.trim())) {
      count++;
    }
  }
  return count;
}

function createScopedAbort(
  timeoutMs: number,
  outer?: AbortSignal,
): { controller: AbortController; cleanup: () => void } {
  const controller = new AbortController();
  const onOuterAbort = () => {
    if (!controller.signal.aborted) controller.abort();
  };
  if (outer?.aborted) {
    controller.abort();
  } else {
    outer?.addEventListener('abort', onOuterAbort, { once: true });
  }
  const timer = setTimeout(() => {
    if (!controller.signal.aborted) controller.abort();
  }, timeoutMs);
  return {
    controller,
    cleanup: () => {
      clearTimeout(timer);
      outer?.removeEventListener('abort', onOuterAbort);
    },
  };
}

async function probeHttpsHealth(
  baseUrl: string,
  timeoutMs: number,
  fetchImpl: typeof fetch,
  now: () => number,
  outerSignal?: AbortSignal,
): Promise<{ ok: boolean; status?: number; latencyMs: number; protocolVersion?: number }> {
  const startedAt = now();
  const normalized = baseUrl.replace(/\/+$/, '');
  const { controller, cleanup } = createScopedAbort(timeoutMs, outerSignal);
  try {
    const res = await fetchImpl(`${normalized}/health`, {
      method: 'GET',
      cache: 'no-store',
      signal: controller.signal,
    });
    const latencyMs = Math.max(0, Math.round(now() - startedAt));
    if (!res.ok) {
      return { ok: false, status: res.status, latencyMs };
    }
    let protocolVersion: number | undefined;
    try {
      const json = (await res.json()) as { protocolVersion?: unknown };
      if (typeof json?.protocolVersion === 'number' && Number.isFinite(json.protocolVersion)) {
        protocolVersion = json.protocolVersion;
      }
    } catch {
      // Non-JSON 200 still confirms HTTP reachability.
    }
    return { ok: true, status: res.status, latencyMs, protocolVersion };
  } catch {
    return { ok: false, latencyMs: Math.max(0, Math.round(now() - startedAt)) };
  } finally {
    cleanup();
  }
}

async function probeDirectHealth(
  directHint: string,
  timeoutMs: number,
  fetchImpl: typeof fetch,
  now: () => number,
  outerSignal?: AbortSignal,
): Promise<{ ok: boolean; latencyMs: number }> {
  const startedAt = now();
  let baseUrl: string;
  try {
    baseUrl = buildDirectHttpBaseUrl(directHint);
  } catch {
    return { ok: false, latencyMs: 0 };
  }
  const { controller, cleanup } = createScopedAbort(timeoutMs, outerSignal);
  try {
    const res = await fetchImpl(`${baseUrl}/v1/health`, {
      method: 'GET',
      cache: 'no-store',
      signal: controller.signal,
    });
    return { ok: res.ok, latencyMs: Math.max(0, Math.round(now() - startedAt)) };
  } catch {
    return { ok: false, latencyMs: Math.max(0, Math.round(now() - startedAt)) };
  } finally {
    cleanup();
  }
}

async function probePublicDoh(
  hostname: string,
  timeoutMs: number,
  fetchImpl: typeof fetch,
  outerSignal?: AbortSignal,
): Promise<{ reachable: boolean; resolvedCount: number }> {
  if (!hostname || hostname === 'localhost' || /^\d+\.\d+\.\d+\.\d+$/.test(hostname) || hostname.includes(':')) {
    return { reachable: false, resolvedCount: 0 };
  }

  const attempts = DOH_ENDPOINTS.map(async (endpoint) => {
    const { controller, cleanup } = createScopedAbort(timeoutMs, outerSignal);
    try {
      const res = await fetchImpl(endpoint.url(hostname), {
        method: 'GET',
        headers: endpoint.headers,
        cache: 'no-store',
        signal: controller.signal,
      });
      if (!res.ok) return { reachable: false, resolvedCount: 0 };
      const text = await res.text();
      return { reachable: true, resolvedCount: countValidDohAnswers(text) };
    } catch {
      return { reachable: false, resolvedCount: 0 };
    } finally {
      cleanup();
    }
  });

  const results = await Promise.all(attempts);
  const reachable = results.some((item) => item.reachable);
  const resolvedCount = results.reduce((max, item) => Math.max(max, item.resolvedCount), 0);
  return { reachable, resolvedCount };
}

function isExpectedUnauthenticatedWsRejection(info: { code?: number; reason?: string; message?: string }): boolean {
  if (info.code === 4401 || info.code === 1008 || info.code === 4410) return true;
  const combined = `${info.reason ?? ''} ${info.message ?? ''}`.toLowerCase();
  // Unauthenticated `/v1/ws` probe receives HTTP 401/400 from the Relay (Apple URLSession reports NSURLErrorBadServerResponse -1011).
  return (
    combined.includes('401') ||
    combined.includes('400') ||
    combined.includes('unauthorized') ||
    combined.includes('-1011')
  );
}

async function probeRelayWebSocketReachability(
  relayUrl: string,
  timeoutMs: number,
  createSocket: (url: string) => ProbeSocketLike,
  now: () => number,
  outerSignal?: AbortSignal,
): Promise<{ ok: boolean; latencyMs: number }> {
  let wsUrl: string;
  try {
    const parsed = new URL(relayUrl);
    parsed.protocol = parsed.protocol === 'http:' || parsed.protocol === 'ws:' ? 'ws:' : 'wss:';
    parsed.pathname = '/v1/ws';
    parsed.search = '';
    wsUrl = parsed.toString();
  } catch {
    return { ok: false, latencyMs: 0 };
  }

  const startedAt = now();
  return new Promise<{ ok: boolean; latencyMs: number }>((resolve) => {
    let settled = false;
    let lastErrorMessage = '';
    const ws = createSocket(wsUrl);

    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      outerSignal?.removeEventListener('abort', onOuterAbort);
      try {
        ws.close(1000, 'probe_done');
      } catch {
        // Ignore close errors during probe cleanup.
      }
      resolve({ ok, latencyMs: Math.max(0, Math.round(now() - startedAt)) });
    };

    const onOuterAbort = () => finish(false);
    if (outerSignal?.aborted) {
      finish(false);
      return;
    }
    outerSignal?.addEventListener('abort', onOuterAbort, { once: true });

    const timer = setTimeout(() => finish(false), timeoutMs);

    ws.onopen = () => finish(true);
    ws.onerror = (ev) => {
      const msg =
        ev && typeof ev === 'object' && typeof (ev as { message?: unknown }).message === 'string'
          ? (ev as { message: string }).message
          : '';
      lastErrorMessage = msg;
      if (isExpectedUnauthenticatedWsRejection({ message: msg })) {
        finish(true);
      }
    };
    ws.onclose = (ev) => {
      const closeEv = ev && typeof ev === 'object' ? (ev as { code?: unknown; reason?: unknown }) : undefined;
      const code = typeof closeEv?.code === 'number' ? closeEv.code : undefined;
      const reason = typeof closeEv?.reason === 'string' ? closeEv.reason : undefined;
      finish(isExpectedUnauthenticatedWsRejection({ code, reason, message: lastErrorMessage }));
    };
  });
}

/**
 * Pure classification matrix converting probe observations into a single actionable verdict.
 */
export function classifyConnectivityVerdict(params: {
  networkKind: MobileNetworkKind;
  httpsOk: boolean;
  wsOk?: boolean;
  directOk?: boolean;
  dohReachable?: boolean;
}): ConnectivityVerdictCode {
  if (params.networkKind === 'none') {
    return 'network_offline';
  }
  if (params.httpsOk) {
    return params.wsOk === false ? 'http_ok_ws_blocked' : 'relay_healthy';
  }
  if (params.directOk) {
    return 'direct_ok_relay_blocked';
  }
  if (params.dohReachable) {
    return 'proxy_or_crossborder_stall';
  }
  return 'dns_or_network_blocked';
}

/**
 * Executes a 4-step read-only, strictly redacted connectivity self-check without
 * sending any relay token, private key, or user conversation data.
 */
export async function runConnectivityProbe(
  options: RunConnectivityProbeOptions,
): Promise<RedactedConnectivityProbeSummary> {
  const now = options.now ?? Date.now;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const createSocket = options.createSocket ?? ((url: string) => new WebSocket(url) as unknown as ProbeSocketLike);
  const at = new Date(now()).toISOString();

  if (options.networkKind === 'none') {
    return {
      at,
      verdict: 'network_offline',
      networkKind: 'none',
      httpsOk: false,
    };
  }

  let relayHostname = '';
  try {
    relayHostname = new URL(options.relayUrl).hostname;
  } catch {
    relayHostname = '';
  }

  const canProbeDirect = Boolean(
    options.directHint && (!options.isIos || isIosAtsSafeDirectEndpoint(options.directHint)),
  );

  const httpsPromise = probeHttpsHealth(
    options.relayUrl,
    options.httpsTimeoutMs ?? DEFAULT_HTTPS_TIMEOUT_MS,
    fetchImpl,
    now,
    options.signal,
  );
  const directPromise = canProbeDirect
    ? probeDirectHealth(
        options.directHint!,
        options.directTimeoutMs ?? DEFAULT_DIRECT_TIMEOUT_MS,
        fetchImpl,
        now,
        options.signal,
      )
    : Promise.resolve(undefined);

  const [httpsRes, directRes] = await Promise.all([httpsPromise, directPromise]);

  let wsRes: { ok: boolean; latencyMs: number } | undefined;
  let dohRes: { reachable: boolean; resolvedCount: number } | undefined;

  if (httpsRes.ok) {
    wsRes = await probeRelayWebSocketReachability(
      options.relayUrl,
      options.wsTimeoutMs ?? DEFAULT_WS_TIMEOUT_MS,
      createSocket,
      now,
      options.signal,
    );
  } else {
    dohRes = await probePublicDoh(
      relayHostname,
      options.dohTimeoutMs ?? DEFAULT_DOH_TIMEOUT_MS,
      fetchImpl,
      options.signal,
    );
  }

  const verdict = classifyConnectivityVerdict({
    networkKind: options.networkKind,
    httpsOk: httpsRes.ok,
    wsOk: wsRes?.ok,
    directOk: directRes?.ok,
    dohReachable: dohRes?.reachable,
  });

  return {
    at,
    verdict,
    networkKind: options.networkKind,
    httpsOk: httpsRes.ok,
    ...(httpsRes.status !== undefined ? { httpsStatus: httpsRes.status } : {}),
    httpsLatencyMs: httpsRes.latencyMs,
    ...(httpsRes.protocolVersion !== undefined ? { protocolVersion: httpsRes.protocolVersion } : {}),
    ...(wsRes ? { wsOk: wsRes.ok, wsLatencyMs: wsRes.latencyMs } : {}),
    ...(dohRes ? { dohReachable: dohRes.reachable, dohResolvedCount: dohRes.resolvedCount } : {}),
    ...(directRes ? { directOk: directRes.ok, directLatencyMs: directRes.latencyMs } : {}),
  };
}
