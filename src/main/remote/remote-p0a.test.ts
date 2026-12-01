import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import WebSocket from 'ws';
import {
  encodeBase64Url,
  formatPairUri,
  parsePairUri,
  RemoteProtocolError,
  WorkspaceFrameCache,
  type KeyValueStorage,
} from '@tidehand/remote-protocol';
import { startRelayServer } from '@tidehand/remote-relay';
import { openWorkspace } from '../storage/sqlite';
import { createHostIdentityService } from './identity';
import { createRemoteGateway } from './gateway';
import { createRemoteService } from './service';
import { createBotChatController } from '../../../apps/mobile/src/features/bots/botChatStore';
import { createMobileHostManager } from '../../../apps/mobile/src/features/security/hostManager';
import { connectPairedHost } from '../../../apps/mobile/src/transport/connectHost';
import { createMobileSessionController } from '../../../apps/mobile/src/transport/mobileSession';
import { executePairingSubmission } from '../../../apps/mobile/src/transport/pairingClient';
import type { WebSocketFactory, WebSocketLike } from '../../../apps/mobile/src/transport/relayLink';

function createMemoryVault() {
  const map = new Map<string, string>();
  return {
    map,
    get: async (id: string) => map.get(id),
    set: async (id: string, value: string) => {
      map.set(id, value);
    },
  };
}

function createMemoryKv(): KeyValueStorage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

function createNodeWsFactory(): WebSocketFactory {
  return (url: string): WebSocketLike => {
    const raw = new WebSocket(url);
    const wrapper: WebSocketLike = {
      get readyState() {
        return raw.readyState;
      },
      get bufferedAmount() {
        return raw.bufferedAmount;
      },
      onopen: null,
      onmessage: null,
      onerror: null,
      onclose: null,
      send(data: string) {
        raw.send(data);
      },
      close(code?: number, reason?: string) {
        raw.close(code, reason);
      },
    };
    raw.on('open', () => wrapper.onopen?.());
    raw.on('message', (data) => wrapper.onmessage?.({ data }));
    raw.on('error', (err) => wrapper.onerror?.(err));
    raw.on('close', (code, reason) => wrapper.onclose?.({ code, reason: reason.toString('utf8') }));
    return wrapper;
  };
}

test('P0-A E2E: host persisted default relay token, LAN-paired phone roaming onto public E2EE relay, Happy-Eyeballs fallback, afterSeq catch-up, and 4410 wipe', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-p0a-e2e-'));
  const relay = await startRelayServer({ host: '127.0.0.1', port: 0 });
  const store = openWorkspace(dir, () => {});
  const vault = createMemoryVault();
  const identitySvc = createHostIdentityService(store, vault);

  const missedEvents = [
    { seq: 1, type: 'delta', payload: { text: 'Hello ' } },
    { seq: 2, type: 'delta', payload: { text: 'across ' } },
    { seq: 3, type: 'delta', payload: { text: '5G relay!' } },
    { seq: 4, type: 'settled', payload: { status: 'succeeded', text: 'Hello across 5G relay!' } },
  ];

  const makeGateway = () =>
    createRemoteGateway({
      store,
      hostVersion: '0.1.0',
      getHostIdentity: async () => {
        const id = await identitySvc.ensure();
        return { hostId: id.hostId, hostName: 'Studio Mac' };
      },
      isEnabled: () =>
        store.get<{ id: string; enabled?: boolean }>('remote_settings', 'remote-mobile')?.enabled === true,
      invokeHostAction: async (action, input) => {
        if (action === 'runs.events') {
          const afterSeq = typeof input?.afterSeq === 'number' ? input.afterSeq : 0;
          return { ok: true, value: missedEvents.filter((e) => e.seq > afterSeq) };
        }
        if (
          action === 'bots.list' ||
          action === 'flows.list' ||
          action === 'schedules.list' ||
          action === 'attention.list'
        ) {
          return { ok: true, value: [] };
        }
        return { ok: true, value: { ok: true } };
      },
    });

  // 1. Host auto-registers against defaultRelayUrl and persists hostToken into SecretVault.
  const gw1 = makeGateway();
  const svc1 = createRemoteService({
    store,
    secrets: vault,
    getIdentity: () => identitySvc.ensure(),
    gateway: gw1,
    lanHost: '127.0.0.1',
    lanPort: 0,
    advertiseMdns: false,
    defaultRelayUrl: relay.httpUrl,
  });

  await svc1.handlers['remote.setEnabled']({ enabled: true });
  await svc1.relayClient!.waitOnline(4_000);
  assert.equal(svc1.relayClient!.status, 'online');
  const persistedTokenKeys = [...vault.map.keys()].filter((k) => k.startsWith('remote-relay-host-token-'));
  assert.equal(persistedTokenKeys.length, 1, 'hostToken must be persisted in SecretVault');

  // Restart host service cleanly; it must reuse persisted token rather than failing with 403.
  await svc1.close();
  gw1.close();

  const gw2 = makeGateway();
  const svc2 = createRemoteService({
    store,
    secrets: vault,
    getIdentity: () => identitySvc.ensure(),
    gateway: gw2,
    lanHost: '127.0.0.1',
    lanPort: 0,
    advertiseMdns: false,
    defaultRelayUrl: relay.httpUrl,
  });

  const wsFactory = createNodeWsFactory();

  try {
    await svc2.startIfEnabled();
    await svc2.relayClient!.waitOnline(4_000);
    assert.equal(svc2.relayClient!.status, 'online');

    // 2. Pair phone over LAN first, approve on Mac, verify Mac syncs peer hash to relay.
    const started = (await svc2.handlers['remote.startPairing']({})) as { pairUri: string };
    const parsedUri = parsePairUri(started.pairUri);
    assert.ok(parsedUri, 'generated pair URI must parse');
    // Force LAN hint to loopback bound port for deterministic LAN pairing.
    const lanPayload = { ...parsedUri, lanHint: `127.0.0.1:${svc2.lanServer!.port}` };

    let sawVerifyCode = '';
    const pairPromise = executePairingSubmission({
      payload: lanPayload,
      deviceName: 'Test iPhone',
      platform: 'ios',
      onPhase: (phase, info) => {
        if (phase === 'awaiting_approval') sawVerifyCode = info.verifyCode;
      },
    });

    // Wait briefly for host to ingest submission, then approve on desktop.
    let pending = svc2.pairing.listPending();
    for (let i = 0; i < 40 && pending.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 25));
      pending = svc2.pairing.listPending();
    }
    assert.equal(pending.length, 1);
    assert.equal(pending[0]!.deviceName, 'Test iPhone');
    assert.equal(pending[0]!.verifyCode, sawVerifyCode, '6-digit verification codes must match');

    await svc2.handlers['remote.decidePairing']({ requestId: pending[0]!.requestId, approve: true });
    const paired = await pairPromise;
    assert.equal(paired.pairedVia, 'lan');
    assert.ok(paired.credential.relayToken, 'approved pairing must issue a relayToken');

    // 3. Roam onto cellular (no LAN): phone connects through zero-knowledge Relay with RelayEnvelope + ?token=.
    const relayConn = await connectPairedHost({
      cred: paired.credential,
      networkKind: 'cellular',
      createSocket: wsFactory,
    });
    assert.equal(relayConn.route, 'relay');
    assert.equal(relayConn.ready.hostName, 'Studio Mac');
    assert.equal(await relayConn.probeAlive(2_000), true, 'relay ping/pong probe must succeed');

    const summary = await relayConn.rpc.invoke<{ botCount: number }>('remote.hostSummary', {});
    assert.equal(summary.botCount, 0);

    // 4. Cursor-based catch-up (`afterSeq`) replays missed stream chunks cleanly.
    const chatCtrl = createBotChatController(relayConn.rpc);
    const caught = await chatCtrl.catchUpRun('run-p0a-1');
    assert.ok(caught);
    assert.equal(caught.text, 'Hello across 5G relay!');
    assert.equal(caught.lastSeq, 4);
    assert.equal(caught.status, 'succeeded');
    chatCtrl.dispose();
    relayConn.close();

    // 5. Happy-Eyeballs Wi-Fi fallback: unreachable LAN port falls back to Relay within ~300ms.
    const fallbackConn = await connectPairedHost({
      cred: { ...paired.credential, lanHint: '127.0.0.1:1' },
      networkKind: 'wifi',
      lanTimeoutMs: 250,
      createSocket: wsFactory,
    });
    assert.equal(fallbackConn.route, 'relay', 'unreachable LAN on Wi-Fi must fall back to E2EE Relay');
    fallbackConn.close();

    // 6. Revocation (4410) stops session controller and atomically wipes WorkspaceFrameCache + credentials.
    const kv = createMemoryKv();
    const secretMap = new Map<string, string>();
    const secretAdapter = {
      getItemAsync: async (k: string) => secretMap.get(k) ?? null,
      setItemAsync: async (k: string, v: string) => {
        secretMap.set(k, v);
      },
      deleteItemAsync: async (k: string) => {
        secretMap.delete(k);
      },
    };
    const cache = new WorkspaceFrameCache(kv);
    const hostMgr = createMobileHostManager({ secrets: secretAdapter, workspaceCache: cache });
    await hostMgr.registerPairedHost(paired.credential);
    await cache.saveSkeleton(paired.credential.hostId, {
      bots: [{ id: 'b1', name: 'Ops Bot' }],
      flows: [],
    });
    assert.ok(await cache.read(paired.credential.hostId));

    let activeConn: Awaited<ReturnType<typeof connectPairedHost>> | null = null;
    let sawRevoked = false;
    const sessionCtrl = createMobileSessionController({
      hostId: paired.credential.hostId,
      cacheStorage: kv,
      connectTransport: async () => {
        const c = await connectPairedHost({
          cred: paired.credential,
          networkKind: 'cellular',
          createSocket: wsFactory,
          onClosed: (code, reason) => sessionCtrl.onTransportClosed(code, reason),
        });
        activeConn = c;
        return { route: c.route };
      },
      disconnectTransport: () => {
        activeConn?.close();
        activeConn = null;
      },
      onRevokedCleanup: async () => {
        await hostMgr.wipeRevokedHost(paired.credential.hostId);
        sawRevoked = true;
      },
    });
    sessionCtrl.start();

    for (let i = 0; i < 40 && sessionCtrl.state.kind !== 'online'; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(sessionCtrl.state.kind, 'online');

    await svc2.handlers['remote.revokeDevice']({ deviceId: paired.credential.deviceId });
    for (let i = 0; i < 40 && !sawRevoked; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(sawRevoked, true);
    assert.equal(sessionCtrl.state.kind, 'revoked');
    assert.equal(await cache.read(paired.credential.hostId), null, 'revoked host cache must be wiped');
    assert.equal(await hostMgr.getActiveHost(), null, 'revoked host credential must be wiped');
    sessionCtrl.stop();
  } finally {
    await svc2.close();
    gw2.close();
    await relay.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AC-M04-2: executePairingSubmission rejects forged DeviceCert with PAIR_HOST_MISMATCH', async () => {
  const pairUri = formatPairUri({
    v: 1,
    hostId: 'host-mitm',
    hostPubKey: encodeBase64Url(new Uint8Array(32).fill(1)),
    relayUrl: 'https://relay.invalid',
    joinCode: encodeBase64Url(new Uint8Array(32).fill(2)),
    pairSecret: encodeBase64Url(new Uint8Array(32).fill(3)),
  });
  const payload = parsePairUri(pairUri)!;

  const fakeFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith('/v1/pair/submit')) {
      return new Response(JSON.stringify({ requestId: 'req-1', pollToken: 'tok-1' }), {
        status: 202,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.includes('/v1/pair/poll/')) {
      return new Response(
        JSON.stringify({
          status: 'approved',
          cert: {
            v: 1,
            hostId: 'host-mitm',
            deviceId: 'forged-device',
            devicePubKey: 'forged-pk',
            authEpoch: 1,
            issuedAt: Date.now(),
            sig: 'forged-sig',
          },
          relayToken: 'th_d_fake',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response('{}', { status: 404 });
  };

  await assert.rejects(
    () =>
      executePairingSubmission({
        payload,
        deviceName: 'iPhone',
        platform: 'ios',
        fetchImpl: fakeFetch,
      }),
    (err: unknown) => err instanceof RemoteProtocolError && err.code === 'PAIR_HOST_MISMATCH',
  );
});
