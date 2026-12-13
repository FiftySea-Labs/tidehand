import assert from 'node:assert/strict';
import test from 'node:test';
import {
  encodeBase64Url,
  formatSelfRoutingRequestId,
  formatSelfRoutingToken,
  parseRetryAfterMs,
  parseSelfRoutingRequestId,
  parseSelfRoutingToken,
  RELAY_PING_FRAME,
  RELAY_PONG_FRAME,
  RELAY_PROTOCOL_CAPABILITIES,
  SELF_HOSTED_RELAY_CAPABILITIES,
  signHostRegistration,
  verifyHostRegistrationProof,
} from '@tidehand/remote-protocol';
import { nodeCryptoProvider } from '@tidehand/remote-protocol/node';
import { createRelayTransportLink, type RelayStandbyHandle, type WebSocketLike } from '@tidehand/remote-client';
import WebSocket from 'ws';
import { startRelayServer } from './server';
import { sha256Hex } from './store';

test('self-routing token/requestId codecs and Ed25519 host registration proof roundtrip safely', () => {
  const trickyHostId = 'host_1.mac-studio-01';
  const hostToken = formatSelfRoutingToken('host', trickyHostId, 'random_secret_suffix_123456');
  const devToken = formatSelfRoutingToken('device', trickyHostId, 'device_secret_suffix_987654');
  assert.deepEqual(parseSelfRoutingToken(hostToken), { role: 'host', hostId: trickyHostId });
  assert.deepEqual(parseSelfRoutingToken(devToken), { role: 'device', hostId: trickyHostId });
  assert.equal(parseSelfRoutingToken('th_h_legacy_no_dots'), null);

  const reqId = formatSelfRoutingRequestId(trickyHostId, '0123456789abcdef01234567');
  assert.match(reqId, /^[A-Za-z0-9_-]+$/);
  assert.equal(parseSelfRoutingRequestId(reqId), trickyHostId);

  const seed = nodeCryptoProvider.randomBytes(32);
  const pubKey = encodeBase64Url(nodeCryptoProvider.ed25519PublicKey(seed));
  const now = 1_750_000_000_000;
  const proof = signHostRegistration(nodeCryptoProvider, seed, {
    hostId: trickyHostId,
    hostPubKey: pubKey,
    ts: now,
  });
  assert.deepEqual(verifyHostRegistrationProof(nodeCryptoProvider, trickyHostId, proof, now + 10_000), {
    hostPubKey: pubKey,
    ts: now,
  });
  // Expired timestamp (> 5m) and wrong hostId must fail verification.
  assert.equal(verifyHostRegistrationProof(nodeCryptoProvider, trickyHostId, proof, now + 10 * 60 * 1000), null);
  assert.equal(verifyHostRegistrationProof(nodeCryptoProvider, 'other-host', proof, now), null);

  assert.equal(parseRetryAfterMs('15', now), 15_000);
  assert.equal(parseRetryAfterMs('invalid', now), undefined);
});

test('Node relay is 100% wire-protocol isomorphic with CF hibernation relay (static ping, register proof, admit-batch)', async () => {
  const relay = await startRelayServer({
    host: '127.0.0.1',
    port: 0,
    requireRegisterSignature: true,
  });

  try {
    const infoRes = await fetch(new URL('/v1/info', relay.httpUrl));
    const info = (await infoRes.json()) as { capabilities?: string[] };
    assert.deepEqual(info.capabilities, [...RELAY_PROTOCOL_CAPABILITIES, ...SELF_HOSTED_RELAY_CAPABILITIES]);

    const hostId = 'host-node-iso-01';
    const seed = nodeCryptoProvider.randomBytes(32);
    const hostPubKey = encodeBase64Url(nodeCryptoProvider.ed25519PublicKey(seed));

    // Unsigned registration is rejected when `requireRegisterSignature` is enabled.
    const unsignedRes = await fetch(new URL('/v1/hosts/register', relay.httpUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hostId }),
    });
    assert.equal(unsignedRes.status, 400);

    // Valid Ed25519 registration proof succeeds and mints a self-routing token.
    const proof = signHostRegistration(nodeCryptoProvider, seed, { hostId, hostPubKey, ts: Date.now() });
    const regRes = await fetch(new URL('/v1/hosts/register', relay.httpUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hostId, ...proof }),
    });
    assert.equal(regRes.status, 201);
    const { hostToken } = (await regRes.json()) as { hostToken: string };
    assert.deepEqual(parseSelfRoutingToken(hostToken), { role: 'host', hostId });

    // Batch admit performs conditional writes (second identical batch updates 0 rows).
    const devToken = formatSelfRoutingToken('device', hostId, 'node_iso_dev_secret_123456');
    const batchBody = JSON.stringify({
      peers: [{ deviceId: 'dev-iso-1', tokenHash: sha256Hex(devToken) }],
    });
    const batch1 = await fetch(new URL('/v1/peers/admit-batch', relay.httpUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${hostToken}` },
      body: batchBody,
    });
    assert.equal(batch1.status, 200);
    assert.deepEqual(await batch1.json(), { admitted: 1, updated: 1 });

    const batch2 = await fetch(new URL('/v1/peers/admit-batch', relay.httpUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${hostToken}` },
      body: batchBody,
    });
    assert.deepEqual(await batch2.json(), { admitted: 1, updated: 0 });

    // Static ping frame returns exact canonical static pong frame.
    const ws = new WebSocket(
      `${relay.wsUrl}?token=${encodeURIComponent(devToken)}&hostId=${encodeURIComponent(hostId)}`,
    );
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    const pong = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('PONG_TIMEOUT')), 2_000);
      ws.on('message', (raw) => {
        const text = raw.toString('utf8');
        if (text === RELAY_PONG_FRAME) {
          clearTimeout(timer);
          resolve(text);
        }
      });
    });
    ws.send(RELAY_PING_FRAME);
    assert.equal(await pong, RELAY_PONG_FRAME);
    ws.close();
  } finally {
    await relay.close();
  }
});

test('AC-CF-GOV-1: createRelayTransportLink enters standby on hostOnline=false and wakes immediately when host connects', async () => {
  const relay = await startRelayServer({ host: '127.0.0.1', port: 0 });
  try {
    const hostId = 'host-standby-e2e-01';
    const { hostToken } = relay.registerHost(hostId);
    const devToken = formatSelfRoutingToken('device', hostId, 'standby_e2e_secret_123456');
    const admitRes = await fetch(new URL('/v1/peers/admit', relay.httpUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${hostToken}` },
      body: JSON.stringify({ deviceId: 'mob-e2e-1', tokenHash: sha256Hex(devToken) }),
    });
    assert.equal(admitRes.status, 200);

    const wrapNodeWs = (url: string): WebSocketLike => {
      const sock = new WebSocket(url);
      const adapter: WebSocketLike = {
        get readyState() {
          return sock.readyState;
        },
        get bufferedAmount() {
          return sock.bufferedAmount;
        },
        onopen: null,
        onmessage: null,
        onerror: null,
        onclose: null,
        send: (data) => sock.send(data),
        close: (code, reason) => sock.close(code, reason),
      };
      sock.on('open', () => adapter.onopen?.());
      sock.on('message', (data) => adapter.onmessage?.({ data: data.toString('utf8') }));
      sock.on('error', (err) => adapter.onerror?.(err));
      sock.on('close', (code, reason) => adapter.onclose?.({ code, reason: reason.toString('utf8') }));
      return adapter;
    };

    let standby: RelayStandbyHandle | undefined;
    let hostOnlineFired = false;
    let rejectedCode = '';
    let rejectedStandbyFlag = false;

    try {
      await createRelayTransportLink({
        relayUrl: relay.httpUrl,
        relayToken: devToken,
        hostId,
        createSocket: wrapNodeWs,
        onHostOfflineStandby: (handle) => {
          standby = handle;
          handle.onHostOnline(() => {
            hostOnlineFired = true;
          });
        },
      });
    } catch (err) {
      const e = err as { code?: string; details?: { standbyActive?: boolean } };
      rejectedCode = e.code ?? '';
      rejectedStandbyFlag = e.details?.standbyActive === true;
    }

    assert.equal(rejectedCode, 'HOST_OFFLINE');
    assert.equal(rejectedStandbyFlag, true);
    assert.ok(standby, 'standby handle should be provided');
    assert.equal(hostOnlineFired, false);

    // Host connects to the relay -> standby immediately receives presence { online: true }.
    const wsHost = new WebSocket(relay.wsUrl, {
      headers: { authorization: `Bearer ${hostToken}` },
    });
    await new Promise<void>((resolve, reject) => {
      wsHost.once('open', () => resolve());
      wsHost.once('error', reject);
    });

    const deadline = Date.now() + 2_000;
    while (!hostOnlineFired && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(hostOnlineFired, true);
    wsHost.close();
  } finally {
    await relay.close();
  }
});

test('AC-RTR-1..3 (Node Relay): same-key Ed25519 host token recovery, anti-replay, squatting rejection, non-revoked rotation presence, and resilient 4410 close', async () => {
  const relay = await startRelayServer({ host: '127.0.0.1', port: 0, requireRegisterSignature: false });
  try {
    const hostId = 'host-node-recover-01';
    const seed = nodeCryptoProvider.randomBytes(32);
    const hostPubKey = encodeBase64Url(nodeCryptoProvider.ed25519PublicKey(seed));
    const baseTs = Date.now() - 5_000;

    const proof1 = signHostRegistration(nodeCryptoProvider, seed, { hostId, hostPubKey, ts: baseTs });
    const reg1 = await fetch(new URL('/v1/hosts/register', relay.httpUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hostId, ...proof1 }),
    });
    assert.equal(reg1.status, 201);
    const { hostToken: token1 } = (await reg1.json()) as { hostToken: string };

    // Replay of identical proof1, unsigned re-register, and different key must all be rejected with 403.
    const replayRes = await fetch(new URL('/v1/hosts/register', relay.httpUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hostId, ...proof1 }),
    });
    assert.equal(replayRes.status, 403);

    const unsignedRes = await fetch(new URL('/v1/hosts/register', relay.httpUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hostId }),
    });
    assert.equal(unsignedRes.status, 403);

    const otherSeed = nodeCryptoProvider.randomBytes(32);
    const otherPub = encodeBase64Url(nodeCryptoProvider.ed25519PublicKey(otherSeed));
    const otherProof = signHostRegistration(nodeCryptoProvider, otherSeed, {
      hostId,
      hostPubKey: otherPub,
      ts: baseTs + 500,
    });
    const squatRes = await fetch(new URL('/v1/hosts/register', relay.httpUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hostId, ...otherProof }),
    });
    assert.equal(squatRes.status, 403);

    // Connect host and an online device to verify token rotation does NOT broadcast spurious `reason: 'revoked'`.
    const wsHost = new WebSocket(relay.wsUrl, { headers: { authorization: `Bearer ${token1}` } });
    await new Promise<void>((resolve, reject) => {
      wsHost.once('message', () => resolve());
      wsHost.once('error', reject);
    });
    const observerToken = formatSelfRoutingToken('device', hostId, 'observer_device_token_123456');
    await fetch(new URL('/v1/peers/admit-batch', relay.httpUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token1}` },
      body: JSON.stringify({ peers: [{ deviceId: 'dev-observer', tokenHash: sha256Hex(observerToken) }] }),
    });
    const wsObserver = new WebSocket(`${relay.wsUrl}?token=${encodeURIComponent(observerToken)}`);
    const observerMessages: Array<{ kind?: string; payload?: Record<string, unknown> }> = [];
    await new Promise<void>((resolve, reject) => {
      wsObserver.on('message', (raw) => {
        const parsed = JSON.parse(raw.toString('utf8')) as { kind?: string; payload?: Record<string, unknown> };
        observerMessages.push(parsed);
        if (parsed.kind === 'registered') resolve();
      });
      wsObserver.once('error', reject);
    });

    // Same key with strictly newer ts recovers & rotates hostToken cleanly without broadcasting `revoked`.
    const hostClosedCode = new Promise<number>((resolve) => wsHost.once('close', (code) => resolve(code)));
    const proof2 = signHostRegistration(nodeCryptoProvider, seed, { hostId, hostPubKey, ts: baseTs + 1_000 });
    const recoverRes = await fetch(new URL('/v1/hosts/register', relay.httpUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hostId, ...proof2 }),
    });
    assert.equal(recoverRes.status, 200);
    const recovered = (await recoverRes.json()) as { hostToken: string; rotated?: boolean };
    assert.equal(recovered.rotated, true);
    assert.notEqual(recovered.hostToken, token1);
    assert.equal(await hostClosedCode, 4409);
    await new Promise((r) => setTimeout(r, 30));
    const spuriousRevoked = observerMessages.filter(
      (m) => m.kind === 'presence' && m.payload?.peerId === hostId && m.payload?.reason === 'revoked',
    );
    assert.equal(spuriousRevoked.length, 0, 'host token rotation must not broadcast revoked presence');
    wsObserver.close();

    // Legacy unsigned host (no pubKeyHash) cannot rotate via signed proof.
    const legacyHostId = 'host-node-legacy-01';
    const legacyReg = await fetch(new URL('/v1/hosts/register', relay.httpUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hostId: legacyHostId }),
    });
    assert.equal(legacyReg.status, 201);
    const legacyProof = signHostRegistration(nodeCryptoProvider, seed, {
      hostId: legacyHostId,
      hostPubKey,
      ts: baseTs + 2_000,
    });
    const legacyRotateRes = await fetch(new URL('/v1/hosts/register', relay.httpUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hostId: legacyHostId, ...legacyProof }),
    });
    assert.equal(legacyRotateRes.status, 403);

    // Admit then revoke a device while offline; reconnecting with its revoked token receives WS close 4410.
    const devToken = formatSelfRoutingToken('device', hostId, 'node_offline_revoke_token_1234');
    const admitRes = await fetch(new URL('/v1/peers/admit-batch', relay.httpUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${recovered.hostToken}` },
      body: JSON.stringify({ peers: [{ deviceId: 'dev-revoked-node', tokenHash: sha256Hex(devToken) }] }),
    });
    assert.equal(admitRes.status, 200);

    const revokeRes = await fetch(new URL('/v1/peers/revoke', relay.httpUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${recovered.hostToken}` },
      body: JSON.stringify({ deviceId: 'dev-revoked-node' }),
    });
    assert.equal(revokeRes.status, 200);

    const revokedCloseCode = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`${relay.wsUrl}?token=${encodeURIComponent(devToken)}`);
      ws.once('close', (code) => resolve(code));
      ws.once('error', reject);
    });
    assert.equal(revokedCloseCode, 4410);

    // Raw upgrade followed immediately by an unmasked malformed WebSocket frame must not crash the relay.
    const { connect } = await import('node:net');
    const wsParsed = new URL(`${relay.wsUrl}?token=${encodeURIComponent(devToken)}`);
    await new Promise<void>((resolve) => {
      const rawSocket = connect(Number(wsParsed.port), wsParsed.hostname, () => {
        const reqHead =
          `GET ${wsParsed.pathname}${wsParsed.search} HTTP/1.1\r\n` +
          `Host: ${wsParsed.host}\r\n` +
          `Upgrade: websocket\r\n` +
          `Connection: Upgrade\r\n` +
          `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n` +
          `Sec-WebSocket-Version: 13\r\n\r\n`;
        rawSocket.write(Buffer.concat([Buffer.from(reqHead, 'utf8'), Buffer.from([0x81, 0x02, 0x68, 0x69])]));
      });
      rawSocket.on('error', () => resolve());
      rawSocket.on('close', () => resolve());
      // real-wait: bounded fallback timeout if malformed-frame socket does not close immediately
      setTimeout(() => {
        rawSocket.destroy();
        resolve();
      }, 300);
    });
    const healthAfterMalformed = await fetch(new URL('/v1/health', relay.httpUrl));
    assert.equal(healthAfterMalformed.status, 200);

    // Revoked host cannot be revived with a strictly newer same-key Ed25519 proof.
    relay.store.revokePeer(hostId, hostId);
    const reviveProof = signHostRegistration(nodeCryptoProvider, seed, { hostId, hostPubKey, ts: baseTs + 3_000 });
    const reviveRes = await fetch(new URL('/v1/hosts/register', relay.httpUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hostId, ...reviveProof }),
    });
    assert.equal(reviveRes.status, 403);
  } finally {
    await relay.close();
  }
});
