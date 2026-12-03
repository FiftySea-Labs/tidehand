import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  decodeStandardBase64,
  encodeBase64Url,
  formatSelfRoutingWebhookToken,
  openWebhookEnvelope,
  signHostRegistration,
  signWebhookSealKeyRegistration,
  type RelayEnvelope,
  type SealedWebhookEnvelope,
} from '@tidehand/remote-protocol';
import { nodeCryptoProvider } from '@tidehand/remote-protocol/node';
import WebSocket from 'ws';
import { sha256Hex, startRelayServer } from './index';

function waitEnvelope(
  ws: WebSocket,
  predicate?: (env: RelayEnvelope) => boolean,
  timeoutMs = 4_000,
): Promise<RelayEnvelope> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMsg);
      reject(new Error('WS_TIMEOUT'));
    }, timeoutMs);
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

test('Node self-hosted relay: edge-sealed online sync reply, offline ciphertext persistence (zero plaintext on disk), and drain/ack', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tidehand-relay-wh-'));
  const relay = await startRelayServer({
    host: '127.0.0.1',
    port: 0,
    dataDir,
    requireRegisterSignature: true,
    webhookLimits: { dailyQuota: 5, inboxMaxItems: 2, syncTimeoutMs: 2_000 },
  });

  try {
    const hostId = 'host-node-wh-01';
    const hostSeed = nodeCryptoProvider.randomBytes(32);
    const hostPubKey = encodeBase64Url(nodeCryptoProvider.ed25519PublicKey(hostSeed));
    const ts = Date.now();
    const regProof = signHostRegistration(nodeCryptoProvider, hostSeed, { hostId, hostPubKey, ts });

    const regRes = await fetch(`${relay.httpUrl}/v1/hosts/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hostId, ...regProof }),
    });
    assert.equal(regRes.status, 201);
    const { hostToken } = (await regRes.json()) as { hostToken: string };

    const sealPriv = nodeCryptoProvider.randomBytes(32);
    const sealPub = nodeCryptoProvider.x25519PublicKey(sealPriv);
    const sealPubKey = encodeBase64Url(sealPub);
    const keyId = encodeBase64Url(nodeCryptoProvider.sha256(sealPub)).slice(0, 12);
    const sealProof = signWebhookSealKeyRegistration(nodeCryptoProvider, hostSeed, {
      hostId,
      hostPubKey,
      sealPubKey,
      keyId,
      ts,
    });

    const keyRes = await fetch(`${relay.httpUrl}/v1/webhooks/seal-key`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${hostToken}` },
      body: JSON.stringify(sealProof),
    });
    assert.equal(keyRes.status, 200);

    const token = formatSelfRoutingWebhookToken(hostId, encodeBase64Url(nodeCryptoProvider.randomBytes(24)));
    const syncRes = await fetch(`${relay.httpUrl}/v1/webhooks/endpoints/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${hostToken}` },
      body: JSON.stringify({
        endpoints: [
          {
            endpointId: 'ep-1',
            tokenHash: sha256Hex(token),
            enabled: true,
            offlinePolicy: 'buffer_202',
            allowSyncReply: true,
          },
        ],
      }),
    });
    assert.equal(syncRes.status, 200);

    // 1. Offline: POST buffers encrypted ciphertext and never writes plaintext to disk.
    const secretSentinel = 'TOP_SECRET_WEBHOOK_BODY_DO_NOT_PERSIST_IN_PLAINTEXT';
    const offlineBody = JSON.stringify({ event: 'push', detail: secretSentinel });
    const offlineRes = await fetch(`${relay.httpUrl}/v1/wh/${token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-github-event': 'push' },
      body: offlineBody,
    });
    assert.equal(offlineRes.status, 202);

    const persistedRaw = readFileSync(join(dataDir, 'webhooks.json'), 'utf8');
    assert.equal(
      persistedRaw.includes(secretSentinel),
      false,
      'plaintext must NEVER appear in persisted relay storage',
    );

    // 2. Host connects via WSS -> registered announces pendingWebhookCount === 1.
    const ws = new WebSocket(`${relay.wsUrl}?token=${encodeURIComponent(hostToken)}`);
    const regFrame = await waitEnvelope(ws, (e) => e.kind === 'registered');
    assert.equal(regFrame.payload?.pendingWebhookCount, 1);

    // Drain + decrypt + ACK.
    const pendingRes = await fetch(`${relay.httpUrl}/v1/webhooks/pending`, {
      headers: { authorization: `Bearer ${hostToken}` },
    });
    const pending = (await pendingRes.json()) as {
      items: Array<{ deliveryId: string; endpointId: string; relayReceivedAt: number; sealed: SealedWebhookEnvelope }>;
      remaining: number;
    };
    assert.equal(pending.items.length, 1);
    const first = pending.items[0]!;
    const openedOffline = openWebhookEnvelope(
      nodeCryptoProvider,
      sealPriv,
      {
        hostId,
        endpointId: first.endpointId,
        deliveryId: first.deliveryId,
        relayReceivedAt: first.relayReceivedAt,
        keyId,
      },
      first.sealed,
    );
    assert.equal(Buffer.from(decodeStandardBase64(openedOffline.rawBodyB64)).toString('utf8'), offlineBody);

    const ackRes = await fetch(`${relay.httpUrl}/v1/webhooks/ack`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${hostToken}` },
      body: JSON.stringify({ deliveryIds: [first.deliveryId] }),
    });
    assert.equal(((await ackRes.json()) as { acked: number }).acked, 1);

    // 3. Online: POST triggers synchronous WSS delivery and returns host reply verbatim.
    const deliverP = waitEnvelope(ws, (e) => e.kind === 'webhook.deliver');
    const onlineBody = JSON.stringify({ type: 'url_verification', challenge: 'node-sync-ok' });
    const onlineFetchP = fetch(`${relay.httpUrl}/v1/wh/${token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: onlineBody,
    });
    const deliverEnv = await deliverP;
    const payload = deliverEnv.payload as {
      deliveryId: string;
      endpointId: string;
      relayReceivedAt: number;
      sealed: SealedWebhookEnvelope;
    };
    const openedOnline = openWebhookEnvelope(
      nodeCryptoProvider,
      sealPriv,
      {
        hostId,
        endpointId: payload.endpointId,
        deliveryId: payload.deliveryId,
        relayReceivedAt: payload.relayReceivedAt,
        keyId,
      },
      payload.sealed,
    );
    assert.equal(Buffer.from(decodeStandardBase64(openedOnline.rawBodyB64)).toString('utf8'), onlineBody);

    ws.send(
      JSON.stringify({
        v: 1,
        kind: 'webhook.reply',
        payload: {
          deliveryId: payload.deliveryId,
          status: 200,
          contentType: 'application/json',
          body: '{"challenge":"node-sync-ok"}',
        },
      }),
    );

    const onlineRes = await onlineFetchP;
    assert.equal(onlineRes.status, 200);
    assert.deepEqual(await onlineRes.json(), { challenge: 'node-sync-ok' });

    ws.close();
  } finally {
    await relay.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
