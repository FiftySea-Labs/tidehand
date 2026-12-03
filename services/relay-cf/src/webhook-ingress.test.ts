import { SELF } from 'cloudflare:test';
import {
  buildWebhookSealAad,
  decodeBase64Url,
  decodeStandardBase64,
  encodeBase64Url,
  formatSelfRoutingWebhookToken,
  hostRegisterSigningBytes,
  WEBHOOK_SEAL_INFO,
  webhookSealKeySigningBytes,
  type RelayEnvelope,
  type SealedWebhookEnvelope,
  type SealedWebhookPlaintext,
} from '@tidehand/remote-protocol';
import { describe, expect, it } from 'vitest';
import { randomBase64Url, sha256Hex } from './auth';

async function openWorkerWs(pathAndQuery: string, bearerToken?: string): Promise<WebSocket> {
  const headers: Record<string, string> = { Upgrade: 'websocket' };
  if (bearerToken) headers.authorization = `Bearer ${bearerToken}`;
  const res = await SELF.fetch(`https://relay-staging.tidehand.app${pathAndQuery}`, { headers });
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  ws.accept();
  return ws;
}

function nextEnvelope(
  ws: WebSocket,
  predicate?: (env: RelayEnvelope) => boolean,
  timeoutMs = 4_000,
): Promise<RelayEnvelope> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.removeEventListener('message', onMsg);
      reject(new Error('WS_MESSAGE_TIMEOUT'));
    }, timeoutMs);
    const onMsg = (ev: MessageEvent) => {
      const text = typeof ev.data === 'string' ? ev.data : new TextDecoder().decode(ev.data as ArrayBuffer);
      const env = JSON.parse(text) as RelayEnvelope;
      if (!predicate || predicate(env)) {
        clearTimeout(timer);
        ws.removeEventListener('message', onMsg);
        resolve(env);
      }
    };
    ws.addEventListener('message', onMsg);
  });
}

async function openSealedWebCrypto(
  sealPrivKey: CryptoKey,
  aadFields: { hostId: string; endpointId: string; deliveryId: string; relayReceivedAt: number; keyId: string },
  envelope: SealedWebhookEnvelope,
): Promise<SealedWebhookPlaintext> {
  const epkRaw = decodeBase64Url(envelope.epk)!;
  const salt = decodeBase64Url(envelope.salt)!;
  const iv = decodeBase64Url(envelope.iv)!;
  const ct = decodeBase64Url(envelope.ct)!;
  const epk = await crypto.subtle.importKey('raw', epkRaw, { name: 'X25519' }, false, []);
  const shared = await crypto.subtle.deriveBits(
    { name: 'X25519', public: epk } as unknown as SubtleCryptoDeriveKeyAlgorithm,
    sealPrivKey,
    256,
  );
  const hkdfKey = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  const aesKey = await crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: WEBHOOK_SEAL_INFO },
    hkdfKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt'],
  );
  const plainBuf = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv, additionalData: buildWebhookSealAad(aadFields), tagLength: 128 },
    aesKey,
    ct,
  );
  return JSON.parse(new TextDecoder().decode(plainBuf)) as SealedWebhookPlaintext;
}

async function registerHostWithSealKey(hostId: string) {
  const edPair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const hostPubKey = encodeBase64Url(
    new Uint8Array((await crypto.subtle.exportKey('raw', edPair.publicKey)) as ArrayBuffer),
  );
  const ts = Date.now();
  const regSig = encodeBase64Url(
    new Uint8Array(
      await crypto.subtle.sign('Ed25519', edPair.privateKey, hostRegisterSigningBytes(hostId, hostPubKey, ts)),
    ),
  );

  const regRes = await SELF.fetch('https://relay-staging.tidehand.app/v1/hosts/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ hostId, hostPubKey, ts, sig: regSig }),
  });
  expect(regRes.status).toBe(201);
  const { hostToken } = (await regRes.json()) as { hostToken: string };

  const xPair = (await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])) as CryptoKeyPair;
  const sealPubRaw = new Uint8Array((await crypto.subtle.exportKey('raw', xPair.publicKey)) as ArrayBuffer);
  const sealPubKey = encodeBase64Url(sealPubRaw);
  const keyId = (await sha256Hex(sealPubKey)).slice(0, 12);
  const sealSig = encodeBase64Url(
    new Uint8Array(
      await crypto.subtle.sign(
        'Ed25519',
        edPair.privateKey,
        webhookSealKeySigningBytes(hostId, sealPubKey, keyId, hostPubKey, ts),
      ),
    ),
  );

  const keyRes = await SELF.fetch('https://relay-staging.tidehand.app/v1/webhooks/seal-key', {
    method: 'PUT',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${hostToken}` },
    body: JSON.stringify({ sealPubKey, keyId, hostPubKey, ts, sig: sealSig }),
  });
  expect(keyRes.status).toBe(200);

  return { hostId, hostToken, sealPrivKey: xPair.privateKey, sealPubKey, keyId };
}

describe('Cloudflare Relay Public Webhook Ingress (webhook-ingress-v1)', () => {
  it('advertises webhook-ingress-v1 capability and validates methods & unknown tokens at the edge', async () => {
    const info = (await (await SELF.fetch('https://relay-staging.tidehand.app/v1/info')).json()) as {
      capabilities: string[];
    };
    expect(info.capabilities).toContain('webhook-ingress-v1');

    const badMethod = await SELF.fetch(
      'https://relay-staging.tidehand.app/v1/wh/th_wh1_61626364_abcdefghijklmnopqrstuvwxyz123456',
      {
        method: 'GET',
      },
    );
    expect(badMethod.status).toBe(405);

    const unknownToken = await SELF.fetch('https://relay-staging.tidehand.app/v1/wh/not-a-valid-token', {
      method: 'POST',
      body: '{}',
    });
    expect(unknownToken.status).toBe(404);
  });

  it('delivers sealed webhook online via WSS sync window (challenge echo + 0 buffered rows)', async () => {
    const host = await registerHostWithSealKey(`host-wh-online-${crypto.randomUUID().slice(0, 8)}`);
    const token = formatSelfRoutingWebhookToken(host.hostId, randomBase64Url(24));
    const tokenHash = await sha256Hex(token);

    const syncRes = await SELF.fetch('https://relay-staging.tidehand.app/v1/webhooks/endpoints/sync', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${host.hostToken}` },
      body: JSON.stringify({
        endpoints: [
          {
            endpointId: 'wh-ep-1',
            tokenHash,
            enabled: true,
            offlinePolicy: 'buffer_202',
            allowSyncReply: true,
          },
        ],
      }),
    });
    expect(syncRes.status).toBe(200);
    const syncBody = (await syncRes.json()) as { synced: number; updated: number };
    expect(syncBody.synced).toBe(1);
    expect(syncBody.updated).toBe(1);

    // Re-syncing identical endpoints should perform 0 conditional updates.
    const resyncRes = await SELF.fetch('https://relay-staging.tidehand.app/v1/webhooks/endpoints/sync', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${host.hostToken}` },
      body: JSON.stringify({
        endpoints: [
          {
            endpointId: 'wh-ep-1',
            tokenHash,
            enabled: true,
            offlinePolicy: 'buffer_202',
            allowSyncReply: true,
          },
        ],
      }),
    });
    expect(((await resyncRes.json()) as { updated: number }).updated).toBe(0);

    const ws = await openWorkerWs('/v1/ws', host.hostToken);
    const regFrame = await nextEnvelope(ws, (e) => e.kind === 'registered');
    expect(regFrame.payload?.pendingWebhookCount).toBe(0);

    const deliverPromise = nextEnvelope(ws, (e) => e.kind === 'webhook.deliver');
    const rawBody = '{"type":"url_verification","challenge":"feishu-challenge-99"}';
    const postPromise = SELF.fetch(`https://relay-staging.tidehand.app/v1/wh/${token}?waitId=w-42`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-hub-signature-256': 'sha256=abcdef',
        cookie: 'should-be-stripped=1',
      },
      body: rawBody,
    });

    const deliverFrame = await deliverPromise;
    const p = deliverFrame.payload as {
      deliveryId: string;
      endpointId: string;
      relayReceivedAt: number;
      sealed: SealedWebhookEnvelope;
    };
    const opened = await openSealedWebCrypto(
      host.sealPrivKey,
      {
        hostId: host.hostId,
        endpointId: p.endpointId,
        deliveryId: p.deliveryId,
        relayReceivedAt: p.relayReceivedAt,
        keyId: host.keyId,
      },
      p.sealed,
    );
    expect(new TextDecoder().decode(decodeStandardBase64(opened.rawBodyB64))).toBe(rawBody);
    expect(opened.headers['x-hub-signature-256']).toBe('sha256=abcdef');
    expect(opened.headers.cookie).toBeUndefined();
    expect(opened.query.waitId).toBe('w-42');

    // Host sends synchronous challenge reply over WSS.
    ws.send(
      JSON.stringify({
        v: 1,
        kind: 'webhook.reply',
        payload: {
          deliveryId: p.deliveryId,
          status: 200,
          contentType: 'application/json',
          body: '{"challenge":"feishu-challenge-99"}',
        },
      }),
    );

    const httpRes = await postPromise;
    expect(httpRes.status).toBe(200);
    expect(httpRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await httpRes.json()).toEqual({ challenge: 'feishu-challenge-99' });

    // Online hot-path should have buffered 0 rows.
    const pendingRes = await SELF.fetch('https://relay-staging.tidehand.app/v1/webhooks/pending', {
      headers: { authorization: `Bearer ${host.hostToken}` },
    });
    const pendingBody = (await pendingRes.json()) as { items: unknown[]; remaining: number };
    expect(pendingBody.items).toHaveLength(0);
    expect(pendingBody.remaining).toBe(0);

    ws.close(1000, 'done');
  });

  it('buffers edge-sealed ciphertext offline (202), drains on reconnect, and respects reject_503 & URL rotation', async () => {
    const host = await registerHostWithSealKey(`host-wh-offline-${crypto.randomUUID().slice(0, 8)}`);
    const tokenBuf = formatSelfRoutingWebhookToken(host.hostId, randomBase64Url(24));
    const tokenReject = formatSelfRoutingWebhookToken(host.hostId, randomBase64Url(24));

    await SELF.fetch('https://relay-staging.tidehand.app/v1/webhooks/endpoints/sync', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${host.hostToken}` },
      body: JSON.stringify({
        endpoints: [
          {
            endpointId: 'ep-buf',
            tokenHash: await sha256Hex(tokenBuf),
            enabled: true,
            offlinePolicy: 'buffer_202',
          },
          {
            endpointId: 'ep-rej',
            tokenHash: await sha256Hex(tokenReject),
            enabled: true,
            offlinePolicy: 'reject_503',
          },
        ],
      }),
    });

    // Host is offline: reject_503 returns 503 with Retry-After.
    const rejRes = await SELF.fetch(`https://relay-staging.tidehand.app/v1/wh/${tokenReject}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"event":"strict"}',
    });
    expect(rejRes.status).toBe(503);
    expect(rejRes.headers.get('retry-after')).toBe('60');

    // Host is offline: buffer_202 seals ciphertext and returns 202 immediately.
    const payloadStr = '{"action":"opened","pr":7}';
    const bufRes = await SELF.fetch(`https://relay-staging.tidehand.app/v1/wh/${tokenBuf}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-github-event': 'pull_request' },
      body: payloadStr,
    });
    expect(bufRes.status).toBe(202);
    const bufBody = (await bufRes.json()) as { accepted: boolean; queued: boolean; deliveryId: string };
    expect(bufBody.accepted).toBe(true);
    expect(bufBody.queued).toBe(true);

    // Host reconnects: `registered` announces pendingWebhookCount === 1.
    const ws = await openWorkerWs('/v1/ws', host.hostToken);
    const regFrame = await nextEnvelope(ws, (e) => e.kind === 'registered');
    expect(regFrame.payload?.pendingWebhookCount).toBe(1);

    // Drain pending sealed deliveries, decrypt, verify exact raw body, and ACK.
    const pendingRes = await SELF.fetch('https://relay-staging.tidehand.app/v1/webhooks/pending?limit=10', {
      headers: { authorization: `Bearer ${host.hostToken}` },
    });
    expect(pendingRes.status).toBe(200);
    const pending = (await pendingRes.json()) as {
      items: Array<{ deliveryId: string; endpointId: string; relayReceivedAt: number; sealed: SealedWebhookEnvelope }>;
      remaining: number;
    };
    expect(pending.items).toHaveLength(1);
    const item = pending.items[0]!;
    const opened = await openSealedWebCrypto(
      host.sealPrivKey,
      {
        hostId: host.hostId,
        endpointId: item.endpointId,
        deliveryId: item.deliveryId,
        relayReceivedAt: item.relayReceivedAt,
        keyId: host.keyId,
      },
      item.sealed,
    );
    expect(new TextDecoder().decode(decodeStandardBase64(opened.rawBodyB64))).toBe(payloadStr);
    expect(opened.headers['x-github-event']).toBe('pull_request');

    const ackRes = await SELF.fetch('https://relay-staging.tidehand.app/v1/webhooks/ack', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${host.hostToken}` },
      body: JSON.stringify({ deliveryIds: [item.deliveryId] }),
    });
    expect(((await ackRes.json()) as { acked: number }).acked).toBe(1);

    // Delete endpoint immediately invalidates URL (404).
    const delRes = await SELF.fetch('https://relay-staging.tidehand.app/v1/webhooks/endpoints/ep-buf', {
      method: 'DELETE',
      headers: { authorization: `Bearer ${host.hostToken}` },
    });
    expect(((await delRes.json()) as { deleted: boolean }).deleted).toBe(true);

    const afterDel = await SELF.fetch(`https://relay-staging.tidehand.app/v1/wh/${tokenBuf}`, {
      method: 'POST',
      body: '{}',
    });
    expect(afterDel.status).toBe(404);

    // Oversized streamed body without Content-Length must abort streaming and return 413.
    const tokenStream = formatSelfRoutingWebhookToken(host.hostId, randomBase64Url(24));
    await SELF.fetch('https://relay-staging.tidehand.app/v1/webhooks/endpoints/sync', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${host.hostToken}` },
      body: JSON.stringify({
        endpoints: [
          {
            endpointId: 'ep-stream',
            tokenHash: await sha256Hex(tokenStream),
            enabled: true,
            offlinePolicy: 'buffer_202',
            maxBodyBytes: 4096,
          },
        ],
      }),
    });
    const bigStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(3000).fill(65));
        controller.enqueue(new Uint8Array(3000).fill(66));
        controller.close();
      },
    });
    const streamRes = await SELF.fetch(`https://relay-staging.tidehand.app/v1/wh/${tokenStream}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: bigStream,
    });
    expect(streamRes.status).toBe(413);

    ws.close(1000, 'done');
  });
});
