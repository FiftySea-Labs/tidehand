import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildPublicWebhookUrl,
  decodeStandardBase64,
  encodeBase64Url,
  encodeStandardBase64,
  filterWebhookHeaders,
  filterWebhookQuery,
  formatSelfRoutingWebhookToken,
  openWebhookEnvelope,
  parseSelfRoutingWebhookToken,
  RELAY_PROTOCOL_CAPABILITIES,
  sealWebhookEnvelope,
  sealWebhookEnvelopeWebCrypto,
  signWebhookSealKeyRegistration,
  validateWebhookSyncReply,
  verifyWebhookSealKeyRegistration,
} from './index';
import { nodeCryptoProvider } from './crypto/node';

test('self-routing webhook token round-trip and URL builder', () => {
  const hostId = '11111111-2222-4333-8444-555555555555';
  const secret = encodeBase64Url(nodeCryptoProvider.randomBytes(24));
  const token = formatSelfRoutingWebhookToken(hostId, secret);
  assert.match(token, /^th_wh1_[0-9a-f]+_[A-Za-z0-9_-]{32}$/);
  assert.ok(!token.includes('.'));

  const parsed = parseSelfRoutingWebhookToken(token);
  assert.deepEqual(parsed, { hostId, secret });

  const url = buildPublicWebhookUrl('https://relay.tidehand.app/', token);
  assert.equal(url, `https://relay.tidehand.app/v1/wh/${token}`);

  assert.equal(parseSelfRoutingWebhookToken('th_wh1_zzzz_short'), null);
  assert.equal(parseSelfRoutingWebhookToken('invalid-token'), null);
  assert.ok(RELAY_PROTOCOL_CAPABILITIES.includes('webhook-ingress-v1'));
});

test('webhook seal-key registration proof verifies and rejects tampering', () => {
  const hostId = 'host-seal-test-01';
  const hostSeed = nodeCryptoProvider.randomBytes(32);
  const hostPubKey = encodeBase64Url(nodeCryptoProvider.ed25519PublicKey(hostSeed));
  const sealPriv = nodeCryptoProvider.randomBytes(32);
  const sealPubKey = encodeBase64Url(nodeCryptoProvider.x25519PublicKey(sealPriv));
  const keyId = encodeBase64Url(nodeCryptoProvider.sha256(nodeCryptoProvider.x25519PublicKey(sealPriv))).slice(0, 12);
  const now = 1_750_000_000_000;

  const proof = signWebhookSealKeyRegistration(nodeCryptoProvider, hostSeed, {
    hostId,
    hostPubKey,
    sealPubKey,
    keyId,
    ts: now,
  });

  const verified = verifyWebhookSealKeyRegistration(nodeCryptoProvider, hostId, proof, now + 10_000);
  assert.deepEqual(verified, { sealPubKey, keyId, hostPubKey, ts: now });

  // Wrong hostId fails verification.
  assert.equal(verifyWebhookSealKeyRegistration(nodeCryptoProvider, 'other-host', proof, now), null);
  // Stale timestamp fails verification.
  assert.equal(verifyWebhookSealKeyRegistration(nodeCryptoProvider, hostId, proof, now + 10 * 60_000), null);
  // Tampered keyId fails verification.
  assert.equal(
    verifyWebhookSealKeyRegistration(nodeCryptoProvider, hostId, { ...proof, keyId: 'tampered1234' }, now),
    null,
  );
});

test('Node sealWebhookEnvelope and WebCrypto sealWebhookEnvelopeWebCrypto both open cleanly with nodeCryptoProvider', async () => {
  const sealPriv = nodeCryptoProvider.randomBytes(32);
  const sealPub = nodeCryptoProvider.x25519PublicKey(sealPriv);
  const keyId = encodeBase64Url(nodeCryptoProvider.sha256(sealPub)).slice(0, 12);
  const rawBody = new TextEncoder().encode('{"action":"opened","number":42,"unicode":"你好🚀"}');
  const aad = {
    hostId: 'host-interop-01',
    endpointId: 'ep-github-1',
    deliveryId: 'deliv-001',
    relayReceivedAt: 1_750_000_123_456,
    keyId,
  };
  const payload = {
    method: 'POST' as const,
    query: { waitId: 'wait-99' },
    headers: {
      'content-type': 'application/json',
      'x-github-event': 'pull_request',
      'x-hub-signature-256': 'sha256=deadbeef',
    },
    rawBodyB64: encodeStandardBase64(rawBody),
    contentType: 'application/json',
  };

  // 1. Node -> Node
  const nodeSealed = sealWebhookEnvelope(nodeCryptoProvider, sealPub, aad, payload);
  const nodeOpened = openWebhookEnvelope(nodeCryptoProvider, sealPriv, aad, nodeSealed);
  assert.deepEqual(decodeStandardBase64(nodeOpened.rawBodyB64), rawBody);
  assert.equal(nodeOpened.headers['x-github-event'], 'pull_request');
  assert.equal(nodeOpened.query.waitId, 'wait-99');

  // 2. WebCrypto -> Node (Cloudflare Workers -> Mac Host interop)
  const webSealed = await sealWebhookEnvelopeWebCrypto(sealPub, aad, payload);
  const webOpened = openWebhookEnvelope(nodeCryptoProvider, sealPriv, aad, webSealed);
  assert.deepEqual(decodeStandardBase64(webOpened.rawBodyB64), rawBody);
  assert.equal(webOpened.headers['x-hub-signature-256'], 'sha256=deadbeef');

  // 3. AAD tampering MUST fail GCM authentication (prevents cross-endpoint or timestamp spoofing).
  assert.throws(() => {
    openWebhookEnvelope(nodeCryptoProvider, sealPriv, { ...aad, relayReceivedAt: aad.relayReceivedAt + 1 }, webSealed);
  });
  assert.throws(() => {
    openWebhookEnvelope(nodeCryptoProvider, sealPriv, { ...aad, endpointId: 'ep-other' }, webSealed);
  });
  assert.throws(() => {
    openWebhookEnvelope(nodeCryptoProvider, sealPriv, { ...aad, deliveryId: 'deliv-002' }, webSealed);
  });
});

test('filterWebhookHeaders strips cookies, proxy headers, and default authorization; respects allowlist', () => {
  const filteredDefault = filterWebhookHeaders({
    'Content-Type': 'application/json',
    'X-Hub-Signature-256': 'sha256=abc',
    Authorization: 'Bearer secret-should-strip',
    Cookie: 'session=leak',
    'CF-Connecting-IP': '1.2.3.4',
    'X-Custom-Token': 'custom-val',
  });
  assert.deepEqual(filteredDefault, {
    'content-type': 'application/json',
    'x-hub-signature-256': 'sha256=abc',
  });

  const filteredWithOptIn = filterWebhookHeaders(
    {
      Authorization: 'Bearer ok-token',
      'X-Custom-Token': 'custom-val',
      'Not-X-Header': 'blocked',
    },
    { allowAuthorization: true, extraHeaders: ['x-custom-token', 'not-x-header'] },
  );
  assert.deepEqual(filteredWithOptIn, {
    authorization: 'Bearer ok-token',
    'x-custom-token': 'custom-val',
  });

  const query = filterWebhookQuery(new URLSearchParams('waitId=wait-1&secret=drop&foo=bar'));
  assert.deepEqual(query, { waitId: 'wait-1' });
});

test('validateWebhookSyncReply enforces status allowlist and 4 KiB cap', () => {
  assert.deepEqual(
    validateWebhookSyncReply({
      deliveryId: 'd-1',
      status: 200,
      contentType: 'application/json',
      body: '{"challenge":"ok"}',
    }),
    {
      deliveryId: 'd-1',
      status: 200,
      contentType: 'application/json',
      body: '{"challenge":"ok"}',
    },
  );
  assert.equal(validateWebhookSyncReply({ deliveryId: 'd-1', status: 500 }), null);
  assert.equal(validateWebhookSyncReply({ deliveryId: 'd-1', status: 200, body: 'a'.repeat(5000) }), null);
  assert.equal(
    validateWebhookSyncReply({ deliveryId: 'd-1', status: 200, contentType: 'text/plain\r\nX-Inject: 1' }),
    null,
  );
  // Prevent same-origin XSS on relay domain via arbitrary contentType.
  assert.equal(
    validateWebhookSyncReply({
      deliveryId: 'd-1',
      status: 200,
      contentType: 'text/html; charset=utf-8',
      body: '<script>alert(1)</script>',
    }),
    null,
  );
  assert.equal(
    validateWebhookSyncReply({ deliveryId: 'd-1', status: 200, contentType: 'image/svg+xml', body: '<svg/>' }),
    null,
  );
  assert.deepEqual(
    validateWebhookSyncReply({
      deliveryId: 'd-1',
      status: 200,
      contentType: 'text/plain; charset=utf-8',
      body: 'ok',
    }),
    {
      deliveryId: 'd-1',
      status: 200,
      contentType: 'text/plain; charset=utf-8',
      body: 'ok',
    },
  );
});
