import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MAX_FRAME_BYTES,
  RELAY_CLOSE_DEVICE_REMOVED,
  RELAY_CLOSE_REPLACED,
  type RelayEnvelope,
} from '@tidehand/remote-protocol';
import WebSocket from 'ws';
import { startRelayServer } from './server';
import { sha256Hex } from './store';

function openWs(url: string, token: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: { authorization: `Bearer ${token}` } });
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

function nextEnvelope(ws: WebSocket, predicate?: (env: RelayEnvelope) => boolean): Promise<RelayEnvelope> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WS_RECV_TIMEOUT')), 3_000);
    const onMsg = (raw: WebSocket.RawData) => {
      const env = JSON.parse(raw.toString('utf8')) as RelayEnvelope;
      if (!predicate || predicate(env)) {
        clearTimeout(timer);
        ws.off('message', onMsg);
        resolve(env);
      }
    };
    ws.on('message', onMsg);
  });
}

test('RelayHub enforces same-host isolation, overwrites from, handles 4409 replacement, 4410 revocation, and PAYLOAD_TOO_LARGE', async () => {
  const audited: RelayEnvelope[] = [];
  const relay = await startRelayServer({
    host: '127.0.0.1',
    port: 0,
    onForwardAudit: (env) => audited.push(env),
  });

  try {
    const hostA = relay.registerHost('host-A');
    const hostB = relay.registerHost('host-B');
    const devAToken = 'th_d_dev_a_secret_token_123456';
    const devBToken = 'th_d_dev_b_secret_token_123456';

    relay.store.upsertPeer({
      peerId: 'dev-A',
      hostId: 'host-A',
      role: 'device',
      tokenHash: sha256Hex(devAToken),
      createdAt: Date.now(),
    });
    relay.store.upsertPeer({
      peerId: 'dev-B',
      hostId: 'host-B',
      role: 'device',
      tokenHash: sha256Hex(devBToken),
      createdAt: Date.now(),
    });

    const wsHostA = await openWs(relay.wsUrl, hostA.hostToken);
    const wsDevA1 = await openWs(relay.wsUrl, devAToken);
    const wsHostB = await openWs(relay.wsUrl, hostB.hostToken);

    // 1. Forward overwrites spoofed `from` and delivers opaque ciphertext.
    const hostRecv = nextEnvelope(wsHostA, (e) => e.kind === 'forward');
    wsDevA1.send(
      JSON.stringify({
        v: 1,
        kind: 'forward',
        from: 'spoofed-peer',
        to: 'host-A',
        lane: 'control',
        ciphertext: 'opaque-e2ee-blob',
      }),
    );
    const delivered = await hostRecv;
    assert.equal(delivered.from, 'dev-A');
    assert.equal(delivered.ciphertext, 'opaque-e2ee-blob');
    assert.equal(audited.length, 1);

    // 2. Cross-host forwarding (dev-A -> host-B) is rejected as PEER_OFFLINE.
    const crossErr = nextEnvelope(wsDevA1, (e) => e.kind === 'error');
    wsDevA1.send(
      JSON.stringify({
        v: 1,
        kind: 'forward',
        to: 'host-B',
        msgId: 'cross-1',
        ciphertext: 'forbidden',
      }),
    );
    const errEnv = await crossErr;
    assert.equal(errEnv.payload?.code, 'PEER_OFFLINE');

    // 3. Oversized frame (> 1 MiB) returns PAYLOAD_TOO_LARGE without closing socket.
    const oversizeErr = nextEnvelope(wsDevA1, (e) => e.kind === 'error');
    wsDevA1.send(
      JSON.stringify({
        v: 1,
        kind: 'forward',
        to: 'host-A',
        ciphertext: 'x'.repeat(MAX_FRAME_BYTES + 1024),
      }),
    );
    const bigErr = await oversizeErr;
    assert.equal(bigErr.payload?.code, 'PAYLOAD_TOO_LARGE');
    assert.equal(wsDevA1.readyState, WebSocket.OPEN);

    // 4. Duplicate device connection replaces older socket with close code 4409.
    const oldClosed = new Promise<number>((resolve) => wsDevA1.once('close', (code) => resolve(code)));
    const wsDevA2 = await openWs(relay.wsUrl, devAToken);
    assert.equal(await oldClosed, RELAY_CLOSE_REPLACED);

    // 5. Revoking peer disconnects active socket with close code 4410.
    const revokedClosed = new Promise<number>((resolve) => wsDevA2.once('close', (code) => resolve(code)));
    const revokeRes = await fetch(new URL('/v1/peers/revoke', relay.httpUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${hostA.hostToken}` },
      body: JSON.stringify({ deviceId: 'dev-A' }),
    });
    assert.equal(revokeRes.status, 200);
    assert.equal(await revokedClosed, RELAY_CLOSE_DEVICE_REMOVED);

    wsHostA.close();
    wsHostB.close();
  } finally {
    await relay.close();
  }
});

test('self-hosted relay: opt-in GET /metrics stays 404 by default and supports bearer token auth', async () => {
  const defaultRelay = await startRelayServer({ host: '127.0.0.1', port: 0 });
  try {
    const disabledRes = await fetch(new URL('/metrics', defaultRelay.httpUrl));
    assert.equal(disabledRes.status, 404);
  } finally {
    await defaultRelay.close();
  }

  const metricsRelay = await startRelayServer({
    host: '127.0.0.1',
    port: 0,
    metricsEnabled: true,
    metricsToken: 'secret-metrics-token',
  });
  try {
    const unauth = await fetch(new URL('/metrics', metricsRelay.httpUrl));
    assert.equal(unauth.status, 401);

    const health = await fetch(new URL('/v1/health', metricsRelay.httpUrl));
    assert.equal(health.status, 200);

    const ok = await fetch(new URL('/metrics', metricsRelay.httpUrl), {
      headers: { authorization: 'Bearer secret-metrics-token' },
    });
    assert.equal(ok.status, 200);
    const body = await ok.text();
    assert.match(body, /tidehand_relay_online_peers \d+/);
    assert.match(body, /tidehand_relay_http_requests_total\{status="2xx"\} [1-9]\d*/);
  } finally {
    await metricsRelay.close();
  }
});
