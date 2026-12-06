import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { OutboundPushDispatch } from '../../remote';
import { createHostPushDeliverer } from './push-delivery';

const SAMPLE_PAYLOAD = {
  deviceId: 'dev-1',
  platform: 'ios',
  pushToken: 'apns-token-1',
  collapseId: 'run-1',
  sealedPayload: { v: 1, alg: 'x25519-aes-256-gcm', epk: 'AA==', nonce: 'BB==', ct: 'CC==' },
} as unknown as OutboundPushDispatch;

function makeDeps(overrides: {
  settings?: Record<string, unknown>;
  target?:
    | { mode: 'disabled' }
    | { mode: 'blind_proxy'; endpointUrl: string }
    | { mode: 'relay'; httpUrl: string; hostToken?: string };
  fetchImpl?: typeof fetch;
}) {
  const warnings: Array<{ message: string; details?: Record<string, unknown> }> = [];
  const seed = new Uint8Array(32).fill(7);
  const deliver = createHostPushDeliverer({
    getRemoteService: () =>
      ({
        devices: {
          getSettings: () => ({
            enabled: true,
            relayMode: 'default',
            pushDeliveryMode: 'auto',
            ...(overrides.settings ?? {}),
          }),
        },
        resolvePushDeliveryTarget: async () => overrides.target ?? { mode: 'disabled' },
      }) as never,
    remoteIdentity: {
      ensure: async () => ({
        hostId: 'host-1',
        hostPubKeyB64u: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
        getSeed: async () => seed,
      }),
    } as never,
    logger: {
      info: () => {},
      warn: (message, details) => warnings.push({ message, details }),
    },
    fetchImpl: overrides.fetchImpl,
  });
  return { deliver, warnings, seed };
}

describe('createHostPushDeliverer security boundaries', () => {
  it('short-circuits when remote access or push delivery is disabled', async () => {
    const { deliver } = makeDeps({ settings: { pushDeliveryMode: 'disabled' } });
    assert.deepEqual(await deliver(SAMPLE_PAYLOAD), { forwarded: false, outcome: 'disabled' });
  });

  it('rejects non-HTTPS non-loopback push endpoints', async () => {
    let called = false;
    const { deliver } = makeDeps({
      target: { mode: 'relay', httpUrl: 'http://evil.example.com', hostToken: 'tok' },
      fetchImpl: (async () => {
        called = true;
        return new Response('{}', { status: 200 });
      }) as unknown as typeof fetch,
    });
    const res = await deliver(SAMPLE_PAYLOAD);
    assert.equal(called, false);
    assert.equal(res?.forwarded, false);
    assert.equal(res?.outcome, 'invalid_endpoint');
  });

  it('signs blind_proxy requests, zeros signing seed in finally, and propagates unregistered', async () => {
    const seenBodies: Array<Record<string, unknown>> = [];
    const { deliver, seed } = makeDeps({
      target: { mode: 'blind_proxy', endpointUrl: 'https://push.example.com/v1/blind' },
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        seenBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return new Response(JSON.stringify({ unregistered: true, forwarded: false, outcome: 'unregistered' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as unknown as typeof fetch,
    });
    const res = await deliver(SAMPLE_PAYLOAD);
    assert.equal(seenBodies.length, 1);
    assert.equal(seenBodies[0]?.hostId, 'host-1');
    assert.equal(typeof seenBodies[0]?.sig, 'string');
    assert.equal(res?.unregistered, true);
    assert.ok(
      seed.every((byte) => byte === 0),
      'signing seed must be zeroed after dispatch',
    );
  });

  it('resolves globalThis.fetch dynamically at call time when fetchImpl is omitted', async () => {
    const originalFetch = globalThis.fetch;
    const { deliver } = makeDeps({
      target: { mode: 'relay', httpUrl: 'http://127.0.0.1:49320', hostToken: 'tok-local' },
    });
    let hitUrl = '';
    globalThis.fetch = (async (url) => {
      hitUrl = String(url);
      return new Response(JSON.stringify({ forwarded: true, outcome: 'sent' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      const res = await deliver(SAMPLE_PAYLOAD);
      assert.equal(hitUrl, 'http://127.0.0.1:49320/v1/push/dispatch');
      assert.equal(res?.forwarded, true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
