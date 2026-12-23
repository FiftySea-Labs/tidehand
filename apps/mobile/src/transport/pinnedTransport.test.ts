import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { encodeRelaySpkiPin, RemoteProtocolError } from '@tidehand/remote-protocol';
import { runConnectivityProbe } from '../features/diagnostics/connectivityProbe';
import {
  createMobileEndpointFetchResolver,
  createMobileWebSocketFactory,
  createPinnedFetch,
  createPinnedWebSocket,
  isPinnedTransportAvailable,
  setPinnedTransportModuleForTest,
  type TideHandPinnedTransportNativeModule,
} from './pinnedTransport';

const VALID_PIN = encodeRelaySpkiPin(createHash('sha256').update('mobile-test-spki').digest());

afterEach(() => {
  setPinnedTransportModuleForTest(undefined);
});

describe('mobile pinnedTransport bridge & OTA fallback (AC-IP-8..10)', () => {
  it('degrades cleanly with PINNED_TRANSPORT_UNAVAILABLE on older native binaries while leaving unpinned paths intact (AC-IP-10)', async () => {
    setPinnedTransportModuleForTest(null);
    assert.equal(isPinnedTransportAvailable(), false);

    // Unpinned endpoints continue to use standard fetch/WebSocket without touching native module.
    let standardCalled = false;
    const standardFetch = (async () => {
      standardCalled = true;
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
    const resolver = createMobileEndpointFetchResolver(standardFetch);
    await resolver('https://relay.tidehand.app')('https://relay.tidehand.app/v1/info');
    assert.equal(standardCalled, true);

    // Pinned fetch & WebSocket fail cleanly with PINNED_TRANSPORT_UNAVAILABLE instead of crashing.
    const pinnedFetch = createPinnedFetch(VALID_PIN);
    await assert.rejects(() => pinnedFetch('https://203.0.113.10:8443/v1/info'), /PINNED_TRANSPORT_UNAVAILABLE/);
    assert.throws(
      () => createPinnedWebSocket('wss://203.0.113.10:8443/v1/ws', VALID_PIN),
      /PINNED_TRANSPORT_UNAVAILABLE/,
    );
  });

  it('bridges pinnedFetch and PinnedWebSocket events cleanly through native module', async () => {
    const listeners = new Map<string, (ev: Record<string, unknown>) => void>();
    const sentMessages: string[] = [];
    let closedSocketId: string | undefined;

    const fakeNative: TideHandPinnedTransportNativeModule = {
      async pinnedFetch(req) {
        assert.equal(req.spkiPin, VALID_PIN);
        assert.equal(req.method, 'POST');
        return {
          status: 202,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ requestId: 'req-1', pollToken: 'pt-1' }),
        };
      },
      async inspectPeerPin() {
        return { spkiPin: VALID_PIN, shortFingerprint: 'AAAA-BBBB-CCCC-DDDD' };
      },
      async wsConnect(socketId, opts) {
        assert.equal(opts.spkiPin, VALID_PIN);
        queueMicrotask(() => {
          listeners.get('onWsOpen')?.({ socketId });
          listeners.get('onWsMessage')?.({ socketId, data: '{"v":1,"kind":"pong"}' });
        });
      },
      async wsSend(_socketId, data) {
        sentMessages.push(data);
      },
      async wsClose(socketId) {
        closedSocketId = socketId;
      },
      addListener(eventName, fn) {
        listeners.set(eventName, fn);
        return {
          remove() {
            listeners.delete(eventName);
          },
        };
      },
    };

    setPinnedTransportModuleForTest(fakeNative);
    assert.equal(isPinnedTransportAvailable(), true);

    const pFetch = createPinnedFetch(VALID_PIN);
    const res = await pFetch('https://203.0.113.10:8443/v1/pair/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hello: 'world' }),
    });
    assert.equal(res.status, 202);
    assert.deepEqual(await res.json(), { requestId: 'req-1', pollToken: 'pt-1' });

    const factory = createMobileWebSocketFactory();
    const ws = factory('wss://203.0.113.10:8443/v1/ws', { spkiPin: VALID_PIN });
    const received: unknown[] = [];
    await new Promise<void>((resolve) => {
      ws.onopen = () => {
        ws.send('{"v":1,"kind":"ping"}');
      };
      ws.onmessage = (ev) => {
        received.push(ev.data);
        resolve();
      };
    });
    assert.deepEqual(sentMessages, ['{"v":1,"kind":"ping"}']);
    assert.deepEqual(received, ['{"v":1,"kind":"pong"}']);

    ws.close(1000, 'done');
    assert.ok(closedSocketId);
    assert.equal(ws.readyState, 3);
  });

  it('CR regressions: scales long-poll timeout up to 35s and flags RELAY_TLS_PIN_MISMATCH in connectivity probe', async () => {
    let observedTimeoutMs = 0;
    const fakeNative: TideHandPinnedTransportNativeModule = {
      async pinnedFetch(req) {
        observedTimeoutMs = req.timeoutMs ?? 0;
        return { status: 200, headers: {}, body: '{"status":"pending"}' };
      },
      async inspectPeerPin() {
        return { spkiPin: VALID_PIN, shortFingerprint: '1111-1111-1111-1111' };
      },
      async wsConnect() {},
      async wsSend() {},
      async wsClose() {},
      addListener() {
        return { remove() {} };
      },
    };
    setPinnedTransportModuleForTest(fakeNative);

    const pFetch = createPinnedFetch(VALID_PIN);
    await pFetch('https://203.0.113.10:8443/v1/pair/poll/req-1?waitMs=25000');
    assert.equal(observedTimeoutMs, 30_000);

    const probeSummary = await runConnectivityProbe({
      relayUrl: 'https://203.0.113.10:8443',
      relayPin: VALID_PIN,
      networkKind: 'wifi',
      fetchImpl: (async () => {
        throw new RemoteProtocolError('RELAY_TLS_PIN_MISMATCH');
      }) as unknown as typeof fetch,
    });
    assert.equal(probeSummary.httpsOk, false);
    assert.equal(probeSummary.pinMismatch, true);
  });

  it('throws WS_NOT_OPEN when sending on a non-open pinned WebSocket and reports iOS send failures via contentProcessed', async () => {
    const listeners = new Map<string, (ev: Record<string, unknown>) => void>();
    const fakeNative: TideHandPinnedTransportNativeModule = {
      async pinnedFetch() {
        return { status: 200, headers: {}, body: '{}' };
      },
      async inspectPeerPin() {
        return { spkiPin: VALID_PIN, shortFingerprint: '1111-1111-1111-1111' };
      },
      async wsConnect() {},
      async wsSend() {},
      async wsClose() {},
      addListener(eventName, fn) {
        listeners.set(eventName, fn);
        return { remove() {} };
      },
    };
    setPinnedTransportModuleForTest(fakeNative);

    const ws = createPinnedWebSocket('wss://203.0.113.10:8443/v1/ws', VALID_PIN);
    assert.throws(() => ws.send('early'), /WS_NOT_OPEN/);
    ws.close(1000, 'done');
    assert.throws(() => ws.send('after-close'), /WS_NOT_OPEN/);

    // Static contract guard: iOS native pinned WebSocket must observe send errors via `.contentProcessed`
    // and close the broken socket immediately instead of silently swallowing errors with `.idempotent`.
    const swiftPath = resolve(
      process.cwd(),
      'modules/tidehand-pinned-transport/ios/TideHandPinnedTransportModule.swift',
    );
    const swiftSrc = readFileSync(swiftPath, 'utf8');
    const wsSendSection = swiftSrc.slice(
      swiftSrc.indexOf('private func handleWsSend'),
      swiftSrc.indexOf('private func handleWsClose'),
    );
    assert.match(wsSendSection, /\.contentProcessed/);
    assert.doesNotMatch(wsSendSection, /\.idempotent/);
    assert.match(wsSendSection, /closeManagedSocket\(/);
  });
});
