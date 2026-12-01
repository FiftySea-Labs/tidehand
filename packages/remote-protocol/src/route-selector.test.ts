import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildDirectWsUrl,
  formatDirectEndpointLabel,
  isDirectTransportMode,
  isIosAtsSafeDirectEndpoint,
  isTailnetDomain,
  isTailscaleIpv4,
  isTailscaleIpv6,
  normalizeDirectEndpointHint,
  RemoteProtocolError,
  selectBestTransport,
  type TransportLink,
  type TransportMode,
} from './index';

function makeMockLink(mode: TransportMode, onCloseSpy?: (reason: string) => void): TransportLink {
  return {
    mode,
    send() {},
    bufferedAmount: () => 0,
    close(_code = 1000, reason = '') {
      onCloseSpy?.(reason);
    },
    onOpen: () => () => {},
    onFrame: () => () => {},
    onDrain: () => () => {},
    onClose: () => () => {},
  };
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('ABORTED'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('ABORTED'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

describe('direct-endpoint utilities (M02 §11.1)', () => {
  it('validates and normalizes host:port, IPv6, and wss:// endpoints', () => {
    assert.equal(normalizeDirectEndpointHint('192.168.1.24:49218'), '192.168.1.24:49218');
    assert.equal(normalizeDirectEndpointHint('macbook.tail1234.ts.net.:49218'), 'macbook.tail1234.ts.net:49218');
    assert.equal(normalizeDirectEndpointHint('[fd7a:115c:a1e0::1]:49218'), '[fd7a:115c:a1e0::1]:49218');
    assert.equal(
      normalizeDirectEndpointHint('https://macbook.tail1234.ts.net'),
      'wss://macbook.tail1234.ts.net/v1/lan',
    );
    assert.equal(
      normalizeDirectEndpointHint('wss://macbook.tail1234.ts.net/custom'),
      'wss://macbook.tail1234.ts.net/custom',
    );

    assert.equal(buildDirectWsUrl('192.168.1.24:49218'), 'ws://192.168.1.24:49218/v1/lan');
    assert.equal(buildDirectWsUrl('wss://macbook.tail1234.ts.net'), 'wss://macbook.tail1234.ts.net/v1/lan');
    assert.equal(formatDirectEndpointLabel('wss://macbook.tail1234.ts.net/v1/lan'), 'macbook.tail1234.ts.net');

    // Rejects credentials, spaces, missing ports, and unsupported schemes.
    assert.equal(normalizeDirectEndpointHint('user:pass@100.64.0.1:49218'), null);
    assert.equal(normalizeDirectEndpointHint('192.168.1.10'), null);
    assert.equal(normalizeDirectEndpointHint('ftp://example.com/lan'), null);
    assert.equal(normalizeDirectEndpointHint('macbook.local:49218/extra'), null);
  });

  it('classifies Tailscale ranges and iOS ATS safety accurately', () => {
    assert.equal(isTailscaleIpv4('100.64.0.1'), true);
    assert.equal(isTailscaleIpv4('::ffff:100.127.255.254'), true);
    assert.equal(isTailscaleIpv4('100.128.0.1'), false);
    assert.equal(isTailscaleIpv6('fd7a:115c:a1e0::abcd'), true);
    assert.equal(isTailscaleIpv6('fe80::1'), false);
    assert.equal(isTailnetDomain('MacBook.tail1234.ts.net.'), true);
    assert.equal(isTailnetDomain('evil.ts.net.example.com'), false);

    // iOS ATS safety: raw 100.64.0.0/10 cleartext is blocked; *.ts.net, wss://, RFC1918, .local, and ULA pass.
    assert.equal(isIosAtsSafeDirectEndpoint('100.101.102.103:49218'), false);
    assert.equal(isIosAtsSafeDirectEndpoint('macbook.tail1234.ts.net:49218'), true);
    assert.equal(isIosAtsSafeDirectEndpoint('wss://100.101.102.103/v1/lan'), true);
    assert.equal(isIosAtsSafeDirectEndpoint('192.168.1.24:49218'), true);
    assert.equal(isIosAtsSafeDirectEndpoint('[fd7a:115c:a1e0::1]:49218'), true);
    assert.equal(isIosAtsSafeDirectEndpoint('studio-mac.local:49218'), true);

    assert.equal(isDirectTransportMode('lan'), true);
    assert.equal(isDirectTransportMode('overlay'), true);
    assert.equal(isDirectTransportMode('relay'), false);
  });
});

describe('concurrent Happy Eyeballs route selector (AC-M02-8)', () => {
  it('wins on LAN within head-start window with ZERO Relay invocations', async () => {
    let relayCalls = 0;
    let overlayCalls = 0;
    const result = await selectBestTransport({
      preferLan: true,
      lanTimeoutMs: 1_000,
      lanHeadStartMs: 250,
      connectLan: async (signal) => {
        await delay(15, signal);
        return makeMockLink('lan');
      },
      connectOverlay: async () => {
        overlayCalls++;
        return makeMockLink('overlay');
      },
      connectRelay: async () => {
        relayCalls++;
        return makeMockLink('relay');
      },
    });

    assert.equal(result.mode, 'lan');
    assert.equal(relayCalls, 0, 'Same-network LAN win must not wake Relay');
    assert.equal(overlayCalls, 0, 'Same-network LAN win must not probe Overlay');
  });

  it('starts Relay concurrently after head-start instead of waiting full LAN timeout on off-network Wi-Fi', async () => {
    let lanAborted = false;
    const started = Date.now();
    const result = await selectBestTransport({
      preferLan: true,
      lanTimeoutMs: 1_400,
      lanHeadStartMs: 80,
      connectLan: async (signal) => {
        signal.addEventListener('abort', () => {
          lanAborted = true;
        });
        await delay(1_200, signal);
        return makeMockLink('lan');
      },
      connectRelay: async (signal) => {
        await delay(30, signal);
        return makeMockLink('relay');
      },
    });
    const elapsed = Date.now() - started;

    assert.equal(result.mode, 'relay');
    assert.equal(lanAborted, true, 'Losing LAN attempt must be aborted once Relay wins');
    assert.ok(elapsed < 500, `Expected concurrent fallback < 500ms, got ${elapsed}ms`);
  });

  it('immediately falls back to Relay when LAN fails fast before head-start expires', async () => {
    const started = Date.now();
    const result = await selectBestTransport({
      preferLan: true,
      lanTimeoutMs: 1_400,
      lanHeadStartMs: 500,
      connectLan: async () => {
        throw new Error('ECONNREFUSED');
      },
      connectRelay: async (signal) => {
        await delay(10, signal);
        return makeMockLink('relay');
      },
    });
    const elapsed = Date.now() - started;

    assert.equal(result.mode, 'relay');
    assert.ok(elapsed < 250, `Expected immediate fallback after fast LAN failure, got ${elapsed}ms`);
  });

  it('prefers Overlay over Relay on cellular when Overlay connects within head-start', async () => {
    let relayCalls = 0;
    const result = await selectBestTransport({
      preferLan: false,
      overlayTimeoutMs: 1_000,
      overlayHeadStartMs: 200,
      connectLan: async () => makeMockLink('lan'),
      connectOverlay: async (signal) => {
        await delay(20, signal);
        return makeMockLink('overlay');
      },
      connectRelay: async () => {
        relayCalls++;
        return makeMockLink('relay');
      },
    });

    assert.equal(result.mode, 'overlay');
    assert.equal(relayCalls, 0, 'Fast cellular Overlay win must not wake Relay');
  });

  it('closes late-resolving losing link cleanly when another transport already won', async () => {
    let lateCloseReason = '';
    const result = await selectBestTransport({
      preferLan: true,
      lanTimeoutMs: 1_000,
      lanHeadStartMs: 20,
      connectLan: async () => {
        // Deliberately ignore abort signal to verify late-resolution cleanup.
        await delay(80);
        return makeMockLink('lan', (reason) => {
          lateCloseReason = reason;
        });
      },
      connectRelay: async (signal) => {
        await delay(10, signal);
        return makeMockLink('relay');
      },
    });

    assert.equal(result.mode, 'relay');
    await delay(100);
    assert.equal(lateCloseReason, 'route_race_lost');
  });

  it('preserves structured Relay HOST_OFFLINE standby error when all routes fail', async () => {
    await assert.rejects(
      () =>
        selectBestTransport({
          preferLan: true,
          lanTimeoutMs: 100,
          lanHeadStartMs: 20,
          connectLan: async () => {
            throw new RemoteProtocolError('LAN_CONNECT_TIMEOUT');
          },
          connectOverlay: async () => {
            throw new RemoteProtocolError('OVERLAY_CONNECT_TIMEOUT');
          },
          connectRelay: async () => {
            throw new RemoteProtocolError('HOST_OFFLINE', { standbyActive: true });
          },
        }),
      (err: unknown) => {
        assert.ok(err instanceof RemoteProtocolError);
        assert.equal(err.code, 'HOST_OFFLINE');
        assert.equal(err.details?.standbyActive, true);
        return true;
      },
    );
  });
});
