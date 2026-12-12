import assert from 'node:assert/strict';
import test from 'node:test';
import { buildRedactedMobileDiagnostics } from './connectionDiagnostics';
import { classifyConnectivityVerdict, runConnectivityProbe, type ProbeSocketLike } from './connectivityProbe';

function mockJsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

test('AC-P1-6: classifyConnectivityVerdict covers all 6 diagnostic verdicts accurately', () => {
  assert.equal(classifyConnectivityVerdict({ networkKind: 'none', httpsOk: false }), 'network_offline');
  assert.equal(classifyConnectivityVerdict({ networkKind: 'wifi', httpsOk: true, wsOk: true }), 'relay_healthy');
  assert.equal(classifyConnectivityVerdict({ networkKind: 'wifi', httpsOk: true, wsOk: false }), 'http_ok_ws_blocked');
  assert.equal(
    classifyConnectivityVerdict({ networkKind: 'wifi', httpsOk: false, directOk: true, dohReachable: false }),
    'direct_ok_relay_blocked',
  );
  assert.equal(
    classifyConnectivityVerdict({ networkKind: 'cellular', httpsOk: false, directOk: false, dohReachable: true }),
    'proxy_or_crossborder_stall',
  );
  assert.equal(
    classifyConnectivityVerdict({ networkKind: 'cellular', httpsOk: false, directOk: false, dohReachable: false }),
    'dns_or_network_blocked',
  );
});

test('AC-P1-6: runConnectivityProbe detects healthy relay (HTTP 200 + expected WS 401 rejection) and WS block', async () => {
  let tick = 1_000;
  const now = () => {
    tick += 25;
    return tick;
  };

  const healthyFetch = (async (url: string) => {
    assert.match(String(url), /\/health$/);
    return mockJsonResponse({ ok: true, protocolVersion: 1 }, 200);
  }) as unknown as typeof fetch;

  const authRejectSocket = (_url: string): ProbeSocketLike => {
    const sock: ProbeSocketLike = {
      onopen: null,
      onerror: null,
      onclose: null,
      close() {},
    };
    setTimeout(() => {
      sock.onerror?.({ message: 'The operation could not be completed. (NSURLErrorDomain error -1011.)' });
      sock.onclose?.({ code: 1006, reason: '' });
    }, 5);
    return sock;
  };

  const healthy = await runConnectivityProbe({
    relayUrl: 'https://relay.tidehand.app',
    networkKind: 'wifi',
    fetchImpl: healthyFetch,
    createSocket: authRejectSocket,
    now,
  });
  assert.equal(healthy.verdict, 'relay_healthy');
  assert.equal(healthy.httpsOk, true);
  assert.equal(healthy.wsOk, true);
  assert.equal(healthy.protocolVersion, 1);

  const stalledSocket = (_url: string): ProbeSocketLike => ({
    onopen: null,
    onerror: null,
    onclose: null,
    close() {},
  });

  const wsBlocked = await runConnectivityProbe({
    relayUrl: 'https://relay.tidehand.app',
    networkKind: 'wifi',
    wsTimeoutMs: 25,
    fetchImpl: healthyFetch,
    createSocket: stalledSocket,
    now,
  });
  assert.equal(wsBlocked.verdict, 'http_ok_ws_blocked');
  assert.equal(wsBlocked.httpsOk, true);
  assert.equal(wsBlocked.wsOk, false);
});

test('AC-P1-6: runConnectivityProbe identifies proxy/crossborder stall via DoH control check and respects iOS ATS', async () => {
  const seenUrls: string[] = [];
  const stalledRelayFetch = (async (url: string) => {
    const str = String(url);
    seenUrls.push(str);
    if (str.includes('relay.tidehand.app/health')) {
      throw new Error('AbortError');
    }
    if (str.includes('223.5.5.5/resolve')) {
      return mockJsonResponse({
        Status: 0,
        Answer: [
          { type: 1, data: '198.18.0.5' }, // Fake-IP ignored
          { type: 1, data: '104.21.8.228' },
        ],
      });
    }
    throw new Error('network error');
  }) as unknown as typeof fetch;

  const summary = await runConnectivityProbe({
    relayUrl: 'https://relay.tidehand.app',
    networkKind: 'cellular',
    directHint: '[240e:3b4:1234::1]:49218',
    isIos: true,
    fetchImpl: stalledRelayFetch,
  });

  assert.equal(summary.verdict, 'proxy_or_crossborder_stall');
  assert.equal(summary.httpsOk, false);
  assert.equal(summary.dohReachable, true);
  assert.equal(summary.dohResolvedCount, 1);
  // iOS ATS skips plaintext public IPv6 direct probe.
  assert.equal(
    seenUrls.some((u) => u.includes('240e:3b4')),
    false,
  );
  // Strictly redacted: raw resolved IP never appears in the summary JSON.
  assert.equal(JSON.stringify(summary).includes('104.21.8.228'), false);
});

test('AC-P1-6 & AC-P1-7: buildRedactedMobileDiagnostics includes lastConnectivityProbe and normalizes embedded otaUpdateId', () => {
  const reportText = buildRedactedMobileDiagnostics({
    appVersion: '0.1.2',
    buildNumber: '56',
    gitCommit: '2062de5b',
    runtimeVersion: '0.1.2',
    otaUpdateId: 'embedded',
    platform: 'ios',
    language: 'zh-CN',
    relayEnv: 'production',
    connectionState: {
      kind: 'reconnecting',
      attempt: 3,
      nextRetryAt: 1_700_000_000_000,
      reason: 'RELAY_CONNECT_TIMEOUT',
    },
    activeHost: {
      hostId: 'host-1',
      hostName: 'Studio Mac',
      hostPubKey: 'abcdefghijklmnopqrstuvwxyz123456',
      deviceId: 'mob-1',
      relayUrl: 'https://relay.tidehand.app',
      lanHint: '192.168.1.10:49218',
    },
    hostCount: 1,
    effectiveAcl: null,
    pushStatus: null,
    events: [],
    lastConnectivityProbe: {
      at: '2026-12-12T04:00:00.000Z',
      verdict: 'proxy_or_crossborder_stall',
      networkKind: 'cellular',
      httpsOk: false,
      httpsLatencyMs: 5000,
      dohReachable: true,
      dohResolvedCount: 2,
    },
  });

  const parsed = JSON.parse(reportText) as {
    app: { otaUpdateId: string };
    lastConnectivityProbe?: { verdict: string; dohReachable?: boolean };
  };
  assert.equal(parsed.app.otaUpdateId, 'embedded');
  assert.equal(parsed.lastConnectivityProbe?.verdict, 'proxy_or_crossborder_stall');
  assert.equal(parsed.lastConnectivityProbe?.dohReachable, true);
});

test('CR regression: aborting between HTTPS and WSS probe never throws TDZ ReferenceError or leaks sockets', async () => {
  const ac = new AbortController();
  let createdSockets = 0;
  let closedSockets = 0;

  const fetchImpl = (async () => {
    ac.abort();
    return mockJsonResponse({ ok: true, protocolVersion: 1 }, 200);
  }) as unknown as typeof fetch;

  const createSocket = (_url: string): ProbeSocketLike => {
    createdSockets++;
    return {
      onopen: null,
      onerror: null,
      onclose: null,
      close() {
        closedSockets++;
      },
    };
  };

  const summary = await runConnectivityProbe({
    relayUrl: 'https://relay.tidehand.app',
    networkKind: 'wifi',
    signal: ac.signal,
    fetchImpl,
    createSocket,
  });
  assert.equal(createdSockets, 0);
  assert.equal(closedSockets, 0);
  assert.equal(summary.httpsOk, true);
});

test('CR regression: proxy 403/502 WS refusal is not misclassified as healthy, and lan_only skips external relay/DoH', async () => {
  const healthyFetch = (async () => mockJsonResponse({ ok: true, protocolVersion: 1 }, 200)) as unknown as typeof fetch;

  const proxy403Socket = (_url: string): ProbeSocketLike => {
    const sock: ProbeSocketLike = { onopen: null, onerror: null, onclose: null, close() {} };
    setTimeout(() => {
      sock.onerror?.({ message: 'HTTP 403 Forbidden (NSURLErrorDomain error -1011.)' });
      sock.onclose?.({ code: 1006, reason: '' });
    }, 5);
    return sock;
  };
  const blocked = await runConnectivityProbe({
    relayUrl: 'https://relay.tidehand.app',
    networkKind: 'wifi',
    fetchImpl: healthyFetch,
    createSocket: proxy403Socket,
  });
  assert.equal(blocked.verdict, 'http_ok_ws_blocked');
  assert.equal(blocked.wsOk, false);

  // Strict lan_only mode (empty relayUrl): probes direct Overlay/LAN only with zero official relay or DoH calls.
  const seenUrls: string[] = [];
  const lanOnlyFetch = (async (url: string) => {
    const str = String(url);
    seenUrls.push(str);
    if (str.includes('10.126.126.1:49218/v1/health')) {
      return mockJsonResponse({ ok: true }, 200);
    }
    throw new Error('unexpected external call');
  }) as unknown as typeof fetch;

  let socketCreated = false;
  const lanOnlyRes = await runConnectivityProbe({
    relayUrl: '',
    networkKind: 'cellular',
    directHints: ['[240e:3b4:1234::1]:49218', '10.126.126.1:49218'],
    isIos: true,
    fetchImpl: lanOnlyFetch,
    createSocket: () => {
      socketCreated = true;
      return { onopen: null, onerror: null, onclose: null, close() {} };
    },
  });
  assert.equal(lanOnlyRes.verdict, 'direct_ok_relay_blocked');
  assert.equal(lanOnlyRes.directOk, true);
  assert.equal(socketCreated, false);
  assert.deepEqual(seenUrls, ['http://10.126.126.1:49218/v1/health']);
});
