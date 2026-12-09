import { SELF } from 'cloudflare:test';
import {
  encodeBase64Url,
  formatSelfRoutingToken,
  hostRegisterSigningBytes,
  MAX_FRAME_BYTES,
  parseSelfRoutingRequestId,
  parseSelfRoutingToken,
  RELAY_CLOSE_DEVICE_REMOVED,
  RELAY_CLOSE_REPLACED,
  RELAY_PING_FRAME,
  RELAY_PONG_FRAME,
  type RelayEnvelope,
} from '@tidehand/remote-protocol';
import { describe, expect, it } from 'vitest';
import { sha256Hex } from './auth';
import relayWorker from './index';
import type { Env } from './types';

async function openWorkerWs(pathAndQuery: string, bearerToken?: string): Promise<WebSocket> {
  const headers: Record<string, string> = { Upgrade: 'websocket' };
  if (bearerToken) headers.authorization = `Bearer ${bearerToken}`;
  const res = await SELF.fetch(`https://relay-staging.tidehand.app${pathAndQuery}`, { headers });
  expect(res.status).toBe(101);
  const ws = res.webSocket;
  expect(ws).toBeDefined();
  ws!.accept();
  return ws!;
}

function nextMessage(ws: WebSocket, predicate?: (raw: string) => boolean, timeoutMs = 3_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.removeEventListener('message', onMsg);
      reject(new Error('WS_MESSAGE_TIMEOUT'));
    }, timeoutMs);
    const onMsg = (ev: MessageEvent) => {
      const text = typeof ev.data === 'string' ? ev.data : new TextDecoder().decode(ev.data as ArrayBuffer);
      if (!predicate || predicate(text)) {
        clearTimeout(timer);
        ws.removeEventListener('message', onMsg);
        resolve(text);
      }
    };
    ws.addEventListener('message', onMsg);
  });
}

function nextEnvelope(ws: WebSocket, predicate?: (env: RelayEnvelope) => boolean): Promise<RelayEnvelope> {
  return nextMessage(ws, (raw) => {
    const env = JSON.parse(raw) as RelayEnvelope;
    return !predicate || predicate(env);
  }).then((raw) => JSON.parse(raw) as RelayEnvelope);
}

function waitClose(ws: WebSocket, timeoutMs = 3_000): Promise<number> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WS_CLOSE_TIMEOUT')), timeoutMs);
    ws.addEventListener(
      'close',
      (ev: CloseEvent) => {
        clearTimeout(timer);
        resolve(ev.code);
      },
      { once: true },
    );
  });
}

async function createEd25519HostProof(hostId: string) {
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const rawPub = new Uint8Array((await crypto.subtle.exportKey('raw', pair.publicKey)) as ArrayBuffer);
  const hostPubKey = encodeBase64Url(rawPub);
  const ts = Date.now();
  const sigBuf = await crypto.subtle.sign('Ed25519', pair.privateKey, hostRegisterSigningBytes(hostId, hostPubKey, ts));
  return {
    hostId,
    hostPubKey,
    ts,
    sig: encodeBase64Url(new Uint8Array(sigBuf)),
  };
}

describe('TideHand Cloudflare Workers + DO Hibernation Relay', () => {
  it('exposes /v1/info and /v1/health with protocol version and capabilities', async () => {
    const res = await SELF.fetch('https://relay-staging.tidehand.app/v1/info');
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.product).toBe('TideHand-Relay');
    expect(body.runtime).toBe('cloudflare-workers-do');
    expect(body.protocolVersion).toBe(1);
    expect(body.capabilities).toEqual([
      'static-ping-v1',
      'admit-batch-v1',
      'register-proof-v1',
      'push-sealed-v1',
      'desktop-peer-v1',
      'webhook-ingress-v1',
    ]);
  });

  it('verifies Ed25519 registration proof, prevents hostId squatting, and mints self-routing hostToken', async () => {
    const hostId = `host-reg-${crypto.randomUUID()}`;
    const badProof = await createEd25519HostProof(hostId);
    const badRes = await SELF.fetch('https://relay-staging.tidehand.app/v1/hosts/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...badProof, sig: 'A'.repeat(86) }),
    });
    expect(badRes.status).toBe(400);

    const goodProof = await createEd25519HostProof(hostId);
    const okRes = await SELF.fetch('https://relay-staging.tidehand.app/v1/hosts/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(goodProof),
    });
    expect(okRes.status).toBe(201);
    const created = (await okRes.json()) as { hostId: string; hostToken: string };
    expect(created.hostId).toBe(hostId);
    expect(parseSelfRoutingToken(created.hostToken)).toEqual({ role: 'host', hostId });

    // Unauthenticated re-register must be rejected with 403 FORBIDDEN.
    const squatRes = await SELF.fetch('https://relay-staging.tidehand.app/v1/hosts/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hostId }),
    });
    expect(squatRes.status).toBe(403);
  });

  it('answers static keepalive pings via edge setWebSocketAutoResponse with ZERO webSocketMessage wakeups (AC-CF-2)', async () => {
    const hostId = `host-hib-${crypto.randomUUID()}`;
    const regRes = await SELF.fetch('https://relay-staging.tidehand.app/v1/hosts/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(await createEd25519HostProof(hostId)),
    });
    const { hostToken } = (await regRes.json()) as { hostToken: string };

    const deviceId = 'mob-hib-1';
    const deviceToken = formatSelfRoutingToken('device', hostId, 'hibernation_secret_token_123456');
    const admitRes = await SELF.fetch('https://relay-staging.tidehand.app/v1/peers/admit-batch', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${hostToken}`,
      },
      body: JSON.stringify({
        peers: [{ deviceId, tokenHash: await sha256Hex(deviceToken) }],
      }),
    });
    expect(admitRes.status).toBe(200);
    expect(await admitRes.json()).toEqual({ admitted: 1, updated: 1 });

    // Second identical admit-batch must skip SQLite writes (`updated: 0`).
    const admitRes2 = await SELF.fetch('https://relay-staging.tidehand.app/v1/peers/admit-batch', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${hostToken}`,
      },
      body: JSON.stringify({
        peers: [{ deviceId, tokenHash: await sha256Hex(deviceToken) }],
      }),
    });
    expect(await admitRes2.json()).toEqual({ admitted: 1, updated: 0 });

    const wsHost = await openWorkerWs('/v1/ws', hostToken);
    const hostReg = await nextEnvelope(wsHost, (e) => e.kind === 'registered');
    expect(hostReg.payload?.hostId).toBe(hostId);

    const wsMob = await openWorkerWs(
      `/v1/ws?token=${encodeURIComponent(deviceToken)}&hostId=${encodeURIComponent(hostId)}`,
    );
    const mobReg = await nextEnvelope(wsMob, (e) => e.kind === 'registered');
    expect(mobReg.payload?.hostOnline).toBe(true);

    // Send 5 static pings from BOTH sockets -> edge auto-response must answer every single one.
    for (let i = 0; i < 5; i++) {
      const hostPong = nextMessage(wsHost, (raw) => raw === RELAY_PONG_FRAME);
      wsHost.send(RELAY_PING_FRAME);
      expect(await hostPong).toBe(RELAY_PONG_FRAME);

      const mobPong = nextMessage(wsMob, (raw) => raw === RELAY_PONG_FRAME);
      wsMob.send(RELAY_PING_FRAME);
      expect(await mobPong).toBe(RELAY_PONG_FRAME);
    }

    // Verify DO `webSocketMessage` was NEVER invoked for any of the 10 static pings!
    const diagRes = await SELF.fetch(
      `https://relay-staging.tidehand.app/v1/_diag/hibernation?hostId=${encodeURIComponent(hostId)}`,
    );
    expect(diagRes.status).toBe(200);
    const diag = (await diagRes.json()) as {
      activeSockets: number;
      messageHandledCount: number;
      autoResponseTimestamps: Array<{ peerId: string; lastAutoResponseAt: number | null }>;
    };
    expect(diag.activeSockets).toBe(2);
    expect(diag.messageHandledCount).toBe(0);
    expect(diag.autoResponseTimestamps.every((t) => typeof t.lastAutoResponseAt === 'number')).toBe(true);

    // Legacy ping with msgId still works via `webSocketMessage` fallback.
    const legacyPong = nextEnvelope(wsMob, (e) => e.kind === 'pong');
    wsMob.send(JSON.stringify({ v: 1, kind: 'ping', msgId: 'legacy-1' }));
    expect((await legacyPong).msgId).toBe('legacy-1');

    const diagAfter = (await (
      await SELF.fetch(`https://relay-staging.tidehand.app/v1/_diag/hibernation?hostId=${encodeURIComponent(hostId)}`)
    ).json()) as { messageHandledCount: number };
    expect(diagAfter.messageHandledCount).toBe(1);

    wsMob.close(1000, 'done');
    wsHost.close(1000, 'done');
  });

  it('enforces same-host isolation, overwrites from, handles 4409 replacement without spurious offline, 4410 revoke, and PAYLOAD_TOO_LARGE', async () => {
    const hostAId = `host-iso-a-${crypto.randomUUID()}`;
    const hostBId = `host-iso-b-${crypto.randomUUID()}`;

    const { hostToken: tokenA } = (await (
      await SELF.fetch('https://relay-staging.tidehand.app/v1/hosts/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(await createEd25519HostProof(hostAId)),
      })
    ).json()) as { hostToken: string };

    const { hostToken: tokenB } = (await (
      await SELF.fetch('https://relay-staging.tidehand.app/v1/hosts/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(await createEd25519HostProof(hostBId)),
      })
    ).json()) as { hostToken: string };

    const devAToken = formatSelfRoutingToken('device', hostAId, 'dev_a_secret_token_987654321');
    await SELF.fetch('https://relay-staging.tidehand.app/v1/peers/admit', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${tokenA}` },
      body: JSON.stringify({ deviceId: 'dev-A', tokenHash: await sha256Hex(devAToken) }),
    });

    const wsHostA = await openWorkerWs('/v1/ws', tokenA);
    await nextEnvelope(wsHostA, (e) => e.kind === 'registered');

    const wsHostB = await openWorkerWs('/v1/ws', tokenB);
    await nextEnvelope(wsHostB, (e) => e.kind === 'registered');

    const wsDevA1 = await openWorkerWs(`/v1/ws?token=${encodeURIComponent(devAToken)}`);
    await nextEnvelope(wsDevA1, (e) => e.kind === 'registered');

    // Track any presence events seen by Host A during replacement.
    const hostAPresences: RelayEnvelope[] = [];
    wsHostA.addEventListener('message', (ev) => {
      const env = JSON.parse(String(ev.data)) as RelayEnvelope;
      if (env.kind === 'presence') hostAPresences.push(env);
    });

    // 1. Forward overwrites spoofed `from` and delivers opaque ciphertext verbatim.
    const hostRecv = nextEnvelope(wsHostA, (e) => e.kind === 'forward');
    wsDevA1.send(
      JSON.stringify({
        v: 1,
        kind: 'forward',
        from: 'spoofed-attacker',
        to: hostAId,
        lane: 'control',
        ciphertext: 'opaque-ciphertext-payload',
      }),
    );
    const delivered = await hostRecv;
    expect(delivered.from).toBe('dev-A');
    expect(delivered.ciphertext).toBe('opaque-ciphertext-payload');

    // 2. Cross-host forward (dev-A -> host-B) is rejected as PEER_OFFLINE.
    const crossErr = nextEnvelope(wsDevA1, (e) => e.kind === 'error');
    wsDevA1.send(
      JSON.stringify({
        v: 1,
        kind: 'forward',
        to: hostBId,
        ciphertext: 'forbidden-cross-host',
      }),
    );
    expect((await crossErr).payload?.code).toBe('PEER_OFFLINE');

    // 3. Oversized frame (> 1 MiB) returns PAYLOAD_TOO_LARGE without disconnecting.
    const oversizeErr = nextEnvelope(wsDevA1, (e) => e.kind === 'error');
    wsDevA1.send(
      JSON.stringify({
        v: 1,
        kind: 'forward',
        to: hostAId,
        ciphertext: 'x'.repeat(MAX_FRAME_BYTES + 1024),
      }),
    );
    expect((await oversizeErr).payload?.code).toBe('PAYLOAD_TOO_LARGE');

    // 4. Duplicate connection replaces old socket with 4409 and MUST NOT send false offline presence.
    hostAPresences.length = 0;
    const oldClosed = waitClose(wsDevA1);
    const wsDevA2 = await openWorkerWs(`/v1/ws?token=${encodeURIComponent(devAToken)}`);
    await nextEnvelope(wsDevA2, (e) => e.kind === 'registered');
    expect(await oldClosed).toBe(RELAY_CLOSE_REPLACED);

    // Give close callbacks a beat to settle, then verify zero offline presence for dev-A.
    await new Promise((r) => setTimeout(r, 50));
    const spuriousOffline = hostAPresences.filter((e) => e.payload?.peerId === 'dev-A' && e.payload?.online === false);
    expect(spuriousOffline).toHaveLength(0);

    // 5. Revoke disconnects active device with 4410.
    const revokedClose = waitClose(wsDevA2);
    const revokeRes = await SELF.fetch('https://relay-staging.tidehand.app/v1/peers/revoke', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${tokenA}` },
      body: JSON.stringify({ deviceId: 'dev-A' }),
    });
    expect(revokeRes.status).toBe(200);
    expect(await revokedClose).toBe(RELAY_CLOSE_DEVICE_REMOVED);

    wsHostA.close(1000, 'done');
    wsHostB.close(1000, 'done');
  });

  it('completes zero-knowledge pairing exchange via DO SQLite + self-routing requestId and enforces push privacy guard', async () => {
    const hostId = `host-pair-${crypto.randomUUID()}`;
    const { hostToken } = (await (
      await SELF.fetch('https://relay-staging.tidehand.app/v1/hosts/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(await createEd25519HostProof(hostId)),
      })
    ).json()) as { hostToken: string };

    const wsHost = await openWorkerWs('/v1/ws', hostToken);
    await nextEnvelope(wsHost, (e) => e.kind === 'registered');

    const joinCode = 'one_shot_join_code_12345678901234567890';
    const createRes = await SELF.fetch('https://relay-staging.tidehand.app/v1/pair/create', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${hostToken}` },
      body: JSON.stringify({ joinCodeHash: await sha256Hex(joinCode), ttlMs: 120_000 }),
    });
    expect(createRes.status).toBe(200);

    const pairNotice = nextEnvelope(wsHost, (e) => e.kind === 'presence' && e.payload?.event === 'pair.submitted');
    const submitRes = await SELF.fetch('https://relay-staging.tidehand.app/v1/pair/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        hostId,
        joinCode,
        deviceId: 'mob-pair-1',
        deviceName: 'iPhone 17 Pro',
        platform: 'ios',
        devicePubKey: 'A'.repeat(43),
        proof: 'B'.repeat(43),
      }),
    });
    expect(submitRes.status).toBe(202);
    const submitted = (await submitRes.json()) as { requestId: string; pollToken: string };
    expect(parseSelfRoutingRequestId(submitted.requestId)).toBe(hostId);
    expect(((await pairNotice).payload?.request as { requestId: string } | undefined)?.requestId).toBe(
      submitted.requestId,
    );

    // Start long-poll concurrently, then approve from host.
    const pollPromise = SELF.fetch(
      `https://relay-staging.tidehand.app/v1/pair/poll/${submitted.requestId}?waitMs=4000`,
      { headers: { 'x-tidehand-poll-token': submitted.pollToken } },
    );

    const issuedRelayToken = formatSelfRoutingToken('device', hostId, 'paired_token_secret_987654');
    const decideRes = await SELF.fetch('https://relay-staging.tidehand.app/v1/pair/decide', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${hostToken}` },
      body: JSON.stringify({
        requestId: submitted.requestId,
        approve: true,
        cert: {
          v: 1,
          hostId,
          deviceId: 'mob-pair-1',
          devicePubKey: 'A'.repeat(43),
          authEpoch: 1,
          issuedAt: Date.now(),
          sig: 'C'.repeat(86),
        },
        relayToken: issuedRelayToken,
      }),
    });
    expect(decideRes.status).toBe(200);

    const pollRes = await pollPromise;
    expect(pollRes.status).toBe(200);
    const polled = (await pollRes.json()) as { status: string; relayToken?: string; deviceId?: string };
    expect(polled.status).toBe('approved');
    expect(polled.relayToken).toBe(issuedRelayToken);
    expect(polled.deviceId).toBe('mob-pair-1');

    // One-time retrieval: second poll must return expired.
    const secondPoll = (await (
      await SELF.fetch(`https://relay-staging.tidehand.app/v1/pair/poll/${submitted.requestId}`, {
        headers: { 'x-tidehand-poll-token': submitted.pollToken },
      })
    ).json()) as { status: string };
    expect(secondPoll.status).toBe('expired');

    // Push dispatch privacy guard: plaintext rejected, sealed accepted.
    const plaintextPush = await SELF.fetch('https://relay-staging.tidehand.app/v1/push/dispatch', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${hostToken}` },
      body: JSON.stringify({
        deviceId: 'mob-pair-1',
        platform: 'ios',
        pushToken: 'apns-token-1',
        collapseId: 'th:1',
        title: 'LEAKED',
        sealedPayload: { v: 1, salt: 's', iv: 'i', ct: 'c' },
      }),
    });
    expect(plaintextPush.status).toBe(400);

    const sealedPush = await SELF.fetch('https://relay-staging.tidehand.app/v1/push/dispatch', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${hostToken}` },
      body: JSON.stringify({
        deviceId: 'mob-pair-1',
        platform: 'ios',
        pushToken: 'apns-token-1',
        collapseId: 'th:1',
        sealedPayload: { v: 1, salt: 'salt123', iv: 'iv123', ct: 'ciphertext123' },
      }),
    });
    expect(sealedPush.status).toBe(202);
    expect(await sealedPush.json()).toEqual({ accepted: true, forwarded: false, outcome: 'unconfigured' });

    wsHost.close(1000, 'done');
  });

  it('keeps offline-host standby client hibernated with ZERO wakeups on static pings and pushes presence online when host arrives (AC-CF-GOV-1)', async () => {
    const hostId = `host-standby-${crypto.randomUUID()}`;
    const regRes = await SELF.fetch('https://relay-staging.tidehand.app/v1/hosts/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(await createEd25519HostProof(hostId)),
    });
    const { hostToken } = (await regRes.json()) as { hostToken: string };

    const deviceId = 'mob-standby-1';
    const deviceToken = formatSelfRoutingToken('device', hostId, 'standby_secret_token_987654321');
    await SELF.fetch('https://relay-staging.tidehand.app/v1/peers/admit', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${hostToken}` },
      body: JSON.stringify({ deviceId, tokenHash: await sha256Hex(deviceToken) }),
    });

    // Mobile connects while host is offline -> receives hostOnline: false and stays in hibernated standby.
    const wsMob = await openWorkerWs(
      `/v1/ws?token=${encodeURIComponent(deviceToken)}&hostId=${encodeURIComponent(hostId)}`,
    );
    const mobReg = await nextEnvelope(wsMob, (e) => e.kind === 'registered');
    expect(mobReg.payload?.hostOnline).toBe(false);

    // Static pings during standby are answered by edge auto-response with 0 webSocketMessage wakeups.
    for (let i = 0; i < 3; i++) {
      const pong = nextMessage(wsMob, (raw) => raw === RELAY_PONG_FRAME);
      wsMob.send(RELAY_PING_FRAME);
      expect(await pong).toBe(RELAY_PONG_FRAME);
    }

    const diag = (await (
      await SELF.fetch(`https://relay-staging.tidehand.app/v1/_diag/hibernation?hostId=${encodeURIComponent(hostId)}`)
    ).json()) as { activeSockets: number; messageHandledCount: number };
    expect(diag.activeSockets).toBe(1);
    expect(diag.messageHandledCount).toBe(0);

    // Host comes online -> standby mobile immediately receives presence { peerId: hostId, online: true }.
    const hostOnlineNotice = nextEnvelope(
      wsMob,
      (e) => e.kind === 'presence' && e.payload?.peerId === hostId && e.payload?.online === true,
    );
    const wsHost = await openWorkerWs('/v1/ws', hostToken);
    await nextEnvelope(wsHost, (e) => e.kind === 'registered');
    const notice = await hostOnlineNotice;
    expect(notice.payload?.online).toBe(true);

    wsMob.close(1000, 'done');
    wsHost.close(1000, 'done');
  });

  it('blocks flooded /v1/pair/poll, /v1/peers/admit-batch, and /v1/push/dispatch at the Worker edge before waking DO (AC-CF-GOV-3)', async () => {
    let doFetchCalls = 0;
    const fakeHub = {
      idFromName: (name: string) => name as unknown as DurableObjectId,
      get: () => ({
        fetch: async () => {
          doFetchCalls++;
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
      }),
    } as unknown as DurableObjectNamespace;

    const counts = new Map<string, number>();
    const makeLimiter = (limit: number): RateLimit => ({
      async limit({ key }) {
        const next = (counts.get(key) ?? 0) + 1;
        counts.set(key, next);
        return { success: next <= limit };
      },
    });

    const env: Env = {
      RELAY_HUB: fakeHub,
      RL_PAIR_POLL: makeLimiter(1),
      RL_HOST_CONTROL: makeLimiter(1),
      RL_PUSH_DISPATCH: makeLimiter(1),
    };

    const hostId = 'host-rate-test-1';
    const fakeHostToken = formatSelfRoutingToken('host', hostId, 'forged_secret_token_1234567890');
    const fakeReqId = `r1_${Array.from(new TextEncoder().encode(hostId), (b) => b.toString(16).padStart(2, '0')).join('')}_0123456789abcdef`;

    // 1. /v1/pair/poll/:requestId rate-limited at edge on 2nd call without hitting DO.
    const poll1 = await relayWorker.fetch(
      new Request(`https://relay.tidehand.app/v1/pair/poll/${fakeReqId}`, {
        headers: { 'cf-connecting-ip': '198.51.100.1' },
      }),
      env,
    );
    expect(poll1.status).toBe(200);
    expect(doFetchCalls).toBe(1);

    const poll2 = await relayWorker.fetch(
      new Request(`https://relay.tidehand.app/v1/pair/poll/${fakeReqId}`, {
        headers: { 'cf-connecting-ip': '198.51.100.1' },
      }),
      env,
    );
    expect(poll2.status).toBe(429);
    expect(poll2.headers.get('retry-after')).toBe('15');
    expect(doFetchCalls).toBe(1);

    // 2. /v1/peers/admit-batch rate-limited at edge before touching DO even with forged self-routing token.
    const ctl1 = await relayWorker.fetch(
      new Request('https://relay.tidehand.app/v1/peers/admit-batch', {
        method: 'POST',
        headers: {
          'cf-connecting-ip': '198.51.100.2',
          authorization: `Bearer ${fakeHostToken}`,
        },
        body: '{}',
      }),
      env,
    );
    expect(ctl1.status).toBe(200);
    expect(doFetchCalls).toBe(2);

    const ctl2 = await relayWorker.fetch(
      new Request('https://relay.tidehand.app/v1/peers/admit-batch', {
        method: 'POST',
        headers: {
          'cf-connecting-ip': '198.51.100.2',
          authorization: `Bearer ${fakeHostToken}`,
        },
        body: '{}',
      }),
      env,
    );
    expect(ctl2.status).toBe(429);
    expect(ctl2.headers.get('retry-after')).toBe('30');
    expect(doFetchCalls).toBe(2);

    // 3. /v1/push/dispatch IP rate-limited before DO lookup even when attacker rotates hostIds.
    const push1 = await relayWorker.fetch(
      new Request('https://relay.tidehand.app/v1/push/dispatch', {
        method: 'POST',
        headers: {
          'cf-connecting-ip': '198.51.100.3',
          authorization: `Bearer ${formatSelfRoutingToken('host', 'host-rand-a', 'forged_secret_token_1234567890')}`,
        },
        body: '{}',
      }),
      env,
    );
    expect(push1.status).toBe(200);
    expect(doFetchCalls).toBe(3);

    const push2 = await relayWorker.fetch(
      new Request('https://relay.tidehand.app/v1/push/dispatch', {
        method: 'POST',
        headers: {
          'cf-connecting-ip': '198.51.100.3',
          authorization: `Bearer ${formatSelfRoutingToken('host', 'host-rand-b', 'forged_secret_token_1234567890')}`,
        },
        body: '{}',
      }),
      env,
    );
    expect(push2.status).toBe(429);
    expect(push2.headers.get('retry-after')).toBe('30');
    expect(doFetchCalls).toBe(3);
  });

  it('supports short pairing code registration, sharded resolve with max-hits cap, reveal, and poll wakeup', async () => {
    const hostId = `host-short-${crypto.randomUUID()}`;
    const regRes = await SELF.fetch('https://relay-staging.tidehand.app/v1/hosts/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(await createEd25519HostProof(hostId)),
    });
    expect(regRes.status).toBe(201);
    const { hostToken } = (await regRes.json()) as { hostToken: string };

    const joinCode = 'short-join-secret-1';
    const joinCodeHash = await sha256Hex(joinCode);
    const lookupHash = await sha256Hex('short-lookup-hash-1');
    const shardKey = 'K';
    const sealedOffer = encodeBase64Url(new TextEncoder().encode('sealed-offer-payload'));

    const createRes = await SELF.fetch('https://relay-staging.tidehand.app/v1/pair/create', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${hostToken}` },
      body: JSON.stringify({
        joinCodeHash,
        ttlMs: 120_000,
        shortCodeShardKey: shardKey,
        shortCodeLookupHash: lookupHash,
        sealedOffer,
      }),
    });
    expect(createRes.status).toBe(200);

    // Resolve returns sealedOffer up to max hits (3) then expires with 400.
    for (let i = 0; i < 3; i++) {
      const resolveRes = await SELF.fetch('https://relay-staging.tidehand.app/v1/pair/short/resolve', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ shardKey, lookupHash }),
      });
      expect(resolveRes.status).toBe(200);
      const body = (await resolveRes.json()) as { sealedOffer: typeof sealedOffer };
      expect(body.sealedOffer).toEqual(sealedOffer);
    }

    const fourthRes = await SELF.fetch('https://relay-staging.tidehand.app/v1/pair/short/resolve', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ shardKey, lookupHash }),
    });
    expect(fourthRes.status).toBe(400);

    // Submit short-code pairing request and verify reveal + poll wakeup.
    const submitRes = await SELF.fetch('https://relay-staging.tidehand.app/v1/pair/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        hostId,
        joinCode,
        deviceId: 'mob-short-1',
        deviceName: 'Test iPhone',
        platform: 'ios',
        devicePubKey: encodeBase64Url(new Uint8Array(32).fill(1)),
        proof: encodeBase64Url(new Uint8Array(32).fill(2)),
        mode: 'short_code',
        deviceNonce: encodeBase64Url(new Uint8Array(32).fill(3)),
      }),
    });
    expect(submitRes.status).toBe(202);
    const { requestId, pollToken } = (await submitRes.json()) as { requestId: string; pollToken: string };
    expect(parseSelfRoutingRequestId(requestId)).toBe(hostId);

    const hostNonce = encodeBase64Url(new Uint8Array(32).fill(9));
    const revealRes = await SELF.fetch('https://relay-staging.tidehand.app/v1/pair/reveal', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${hostToken}` },
      body: JSON.stringify({ requestId, hostNonce }),
    });
    expect(revealRes.status).toBe(200);

    const pollRes = await SELF.fetch(
      `https://relay-staging.tidehand.app/v1/pair/poll/${encodeURIComponent(requestId)}?waitMs=200`,
      { headers: { 'x-tidehand-poll-token': pollToken } },
    );
    expect(pollRes.status).toBe(200);
    const polled = (await pollRes.json()) as { status: string; hostNonce?: string };
    expect(polled.status).toBe('pending');
    expect(polled.hostNonce).toBe(hostNonce);
  });

  it('prevents cross-host short-code overwrite, emits nosniff, and supports /v1/pair/cancel', async () => {
    const hostA = `host-short-a-${crypto.randomUUID()}`;
    const hostB = `host-short-b-${crypto.randomUUID()}`;
    const regA = await SELF.fetch('https://relay-staging.tidehand.app/v1/hosts/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(await createEd25519HostProof(hostA)),
    });
    const { hostToken: tokenA } = (await regA.json()) as { hostToken: string };
    const regB = await SELF.fetch('https://relay-staging.tidehand.app/v1/hosts/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(await createEd25519HostProof(hostB)),
    });
    const { hostToken: tokenB } = (await regB.json()) as { hostToken: string };

    const joinHashA = await sha256Hex('join-code-a');
    const joinHashB = await sha256Hex('join-code-b');
    const lookupHash = await sha256Hex(`shared-short-lookup-${crypto.randomUUID()}`);
    const shardKey = 'M';
    const offerA = encodeBase64Url(new TextEncoder().encode('sealed-offer-host-a'));
    const offerB = encodeBase64Url(new TextEncoder().encode('sealed-offer-host-b'));

    const createA = await SELF.fetch('https://relay-staging.tidehand.app/v1/pair/create', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${tokenA}` },
      body: JSON.stringify({
        joinCodeHash: joinHashA,
        ttlMs: 120_000,
        shortCodeShardKey: shardKey,
        shortCodeLookupHash: lookupHash,
        sealedOffer: offerA,
      }),
    });
    expect(createA.status).toBe(200);

    // Host B must be rejected with 409 SHORT_CODE_CONFLICT and cannot overwrite Host A's offer.
    const createB = await SELF.fetch('https://relay-staging.tidehand.app/v1/pair/create', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${tokenB}` },
      body: JSON.stringify({
        joinCodeHash: joinHashB,
        ttlMs: 120_000,
        shortCodeShardKey: shardKey,
        shortCodeLookupHash: lookupHash,
        sealedOffer: offerB,
      }),
    });
    expect(createB.status).toBe(409);

    const resolveRes = await SELF.fetch('https://relay-staging.tidehand.app/v1/pair/short/resolve', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ shardKey, lookupHash }),
    });
    expect(resolveRes.status).toBe(200);
    expect(resolveRes.headers.get('x-content-type-options')).toBe('nosniff');
    const resolvedBody = (await resolveRes.json()) as { sealedOffer: string };
    expect(resolvedBody.sealedOffer).toBe(offerA);

    // Host A cancels its pairing code, deleting the short code from the index shard.
    const cancelA = await SELF.fetch('https://relay-staging.tidehand.app/v1/pair/cancel', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${tokenA}` },
      body: JSON.stringify({ joinCodeHash: joinHashA }),
    });
    expect(cancelA.status).toBe(200);

    const resolveAfterCancel = await SELF.fetch('https://relay-staging.tidehand.app/v1/pair/short/resolve', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ shardKey, lookupHash }),
    });
    expect(resolveAfterCancel.status).toBe(400);
  });

  it('recovers lost hostToken via same-key Ed25519 proof, blocks replay/mismatched/unsigned/revoked squatting, and closes offline-revoked devices with 4410 (AC-RTR-1..3)', async () => {
    const hostId = `host-recover-${crypto.randomUUID()}`;
    const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
    const rawPub = new Uint8Array((await crypto.subtle.exportKey('raw', pair.publicKey)) as ArrayBuffer);
    const hostPubKey = encodeBase64Url(rawPub);
    const signProof = async (targetHostId: string, ts: number) => {
      const sigBuf = await crypto.subtle.sign(
        'Ed25519',
        pair.privateKey,
        hostRegisterSigningBytes(targetHostId, hostPubKey, ts),
      );
      return { hostId: targetHostId, hostPubKey, ts, sig: encodeBase64Url(new Uint8Array(sigBuf)) };
    };

    const baseTs = Date.now() - 5_000;
    const proof1 = await signProof(hostId, baseTs);

    // 1. Initial registration mints hostToken1.
    const reg1 = await SELF.fetch('https://relay-staging.tidehand.app/v1/hosts/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(proof1),
    });
    expect(reg1.status).toBe(201);
    const { hostToken: token1 } = (await reg1.json()) as { hostToken: string };
    const wsOldHost = await openWorkerWs('/v1/ws', token1);
    await nextEnvelope(wsOldHost, (e) => e.kind === 'registered');

    // 2. Replaying the exact same proof, unsigned re-register, or different Ed25519 key must be rejected with 403.
    const replayRes = await SELF.fetch('https://relay-staging.tidehand.app/v1/hosts/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(proof1),
    });
    expect(replayRes.status).toBe(403);

    const unsignedRes = await SELF.fetch('https://relay-staging.tidehand.app/v1/hosts/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hostId }),
    });
    expect(unsignedRes.status).toBe(403);

    const attackerProof = await createEd25519HostProof(hostId);
    const attackerRes = await SELF.fetch('https://relay-staging.tidehand.app/v1/hosts/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(attackerProof),
    });
    expect(attackerRes.status).toBe(403);

    // 3. Same Ed25519 key with strictly newer ts rotates hostToken, closes old socket with 4409, and invalidates token1.
    const oldHostClosed = waitClose(wsOldHost);
    const proof2 = await signProof(hostId, baseTs + 1_000);
    const recoverRes = await SELF.fetch('https://relay-staging.tidehand.app/v1/hosts/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(proof2),
    });
    expect(recoverRes.status).toBe(200);
    const recovered = (await recoverRes.json()) as { hostId: string; hostToken: string; rotated?: boolean };
    expect(recovered.hostId).toBe(hostId);
    expect(recovered.rotated).toBe(true);
    expect(recovered.hostToken).not.toBe(token1);
    expect(await oldHostClosed).toBe(RELAY_CLOSE_REPLACED);

    // Replaying proof2 again must also be rejected with 403.
    const replay2Res = await SELF.fetch('https://relay-staging.tidehand.app/v1/hosts/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(proof2),
    });
    expect(replay2Res.status).toBe(403);

    // Old token is now unauthorized; new token opens /v1/ws cleanly.
    const oldWsAttempt = await SELF.fetch('https://relay-staging.tidehand.app/v1/ws', {
      headers: { Upgrade: 'websocket', authorization: `Bearer ${token1}` },
    });
    expect(oldWsAttempt.status).toBe(401);

    const wsNewHost = await openWorkerWs('/v1/ws', recovered.hostToken);
    await nextEnvelope(wsNewHost, (e) => e.kind === 'registered');

    // 4. Legacy unsigned host (pubKeyHash == null) cannot be rotated without Bearer token.
    const legacyHostId = `host-legacy-${crypto.randomUUID()}`;
    const legacyReg = await SELF.fetch('https://relay-staging.tidehand.app/v1/hosts/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hostId: legacyHostId }),
    });
    expect(legacyReg.status).toBe(201);
    const legacyRotateAttempt = await SELF.fetch('https://relay-staging.tidehand.app/v1/hosts/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(await signProof(legacyHostId, baseTs + 2_000)),
    });
    expect(legacyRotateAttempt.status).toBe(403);

    // 5. Offline-revoked device receives 4410 DEVICE_REVOKED on /v1/ws, while unknown token gets HTTP 401.
    const deviceToken = formatSelfRoutingToken('device', hostId, 'offline_revoke_secret_token_1234');
    const admitRes = await SELF.fetch('https://relay-staging.tidehand.app/v1/peers/admit-batch', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${recovered.hostToken}` },
      body: JSON.stringify({ peers: [{ deviceId: 'mob-revoked-1', tokenHash: await sha256Hex(deviceToken) }] }),
    });
    expect(admitRes.status).toBe(200);

    const revokeRes = await SELF.fetch('https://relay-staging.tidehand.app/v1/peers/revoke', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${recovered.hostToken}` },
      body: JSON.stringify({ deviceId: 'mob-revoked-1' }),
    });
    expect(revokeRes.status).toBe(200);

    const wsRevoked = await openWorkerWs(`/v1/ws?token=${encodeURIComponent(deviceToken)}`);
    expect(await waitClose(wsRevoked)).toBe(RELAY_CLOSE_DEVICE_REMOVED);

    const unknownToken = formatSelfRoutingToken('device', hostId, 'never_admitted_unknown_token_999');
    const unknownRes = await SELF.fetch(
      `https://relay-staging.tidehand.app/v1/ws?token=${encodeURIComponent(unknownToken)}`,
      { headers: { Upgrade: 'websocket' } },
    );
    expect(unknownRes.status).toBe(401);

    // 6. Revoked host cannot be revived even with a strictly newer same-key Ed25519 proof.
    const revokeHostRes = await SELF.fetch('https://relay-staging.tidehand.app/v1/peers/revoke', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${recovered.hostToken}` },
      body: JSON.stringify({ deviceId: hostId }),
    });
    expect(revokeHostRes.status).toBe(200);

    const reviveRes = await SELF.fetch('https://relay-staging.tidehand.app/v1/hosts/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(await signProof(hostId, baseTs + 3_000)),
    });
    expect(reviveRes.status).toBe(403);

    wsNewHost.close(1000, 'done');
  });
});
