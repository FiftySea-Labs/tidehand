import assert from 'node:assert/strict';
import { createCipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  getRemoteActionKind,
  validateWebhookSyncReply,
  type WebhookDeliveryLogPublic,
} from '@tidehand/remote-protocol';
import { startRelayServer } from '@tidehand/remote-relay';
import type { Item, Runs, Store } from '../../shared/host';
import {
  createInboundWebhooks,
  signStandardWebhookPayload,
  signWebhookPayload,
  type InboundWebhookPublic,
} from '../domains/webhooks';
import { matchesWebhookJsonFilters, parseWebhookJsonFilters, resolveJsonPointer } from '../domains/webhook-filters';
import { verifyInboundWebhookRequest } from '../domains/webhook-verifiers';
import { createLocalAgentApi } from '../local-agent';
import { buildPresetPrincipalPolicy, createRemoteAclEnforcer, createRemoteAclStore } from './acl';
import { createRemoteGateway } from './gateway';
import { createHostIdentityService } from './identity';
import { createRemoteService } from './service';

function makeMemoryStore(): Store {
  const tables = new Map<string, Map<string, Item>>();
  const table = (name: string) => {
    let map = tables.get(name);
    if (!map) {
      map = new Map();
      tables.set(name, map);
    }
    return map;
  };
  return {
    get<T extends Item>(name: string, id: string): T | undefined {
      return table(name).get(id) as T | undefined;
    },
    list<T extends Item>(name: string): T[] {
      return [...table(name).values()] as T[];
    },
    put<T extends Item>(name: string, item: T): T {
      table(name).set(item.id, item);
      return item;
    },
    remove(name: string, id: string): void {
      table(name).delete(id);
    },
    transaction<T>(fn: () => T): T {
      return fn();
    },
  };
}

function createMemorySecrets() {
  const map = new Map<string, string>();
  return {
    async get(key: string) {
      return map.get(key);
    },
    async set(key: string, value: string) {
      map.set(key, value);
    },
    async remove(key: string) {
      map.delete(key);
    },
  };
}

async function waitUntil(cond: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(cond(), 'waitUntil timed out');
}

test('verifyInboundWebhookRequest supports GitHub, Standard Webhooks (svix + Composio fallback), Header Token, and offline relayReceivedAt anchor', () => {
  const nowMs = 1_750_000_000_000;
  const rawBody = '{"event":"deploy.done","ok":true}';

  // 1. GitHub HMAC-SHA256 + ping short-circuit
  const ghSecret = 'gh-super-secret';
  const ghSig = `sha256=${createHmac('sha256', ghSecret).update(rawBody).digest('hex')}`;
  const ghPing = verifyInboundWebhookRequest({
    preset: 'github',
    rawBody,
    headers: { 'x-hub-signature-256': ghSig, 'x-github-event': 'ping', 'x-github-delivery': 'gh-1' },
    secret: ghSecret,
    nowMs,
  });
  assert.equal(ghPing.valid, true);
  assert.equal(ghPing.isPing, true);
  assert.equal(ghPing.deliveryId, 'gh-1');

  // 2. Standard Webhooks (svix-* headers) offline-buffered 6 hours ago -> verified against relayReceivedAt!
  const whSecret = `whsec_${Buffer.from('0123456789abcdef0123456789abcdef').toString('base64')}`;
  const sixHoursAgoMs = nowMs - 6 * 60 * 60 * 1000;
  const sixHoursAgoSec = Math.floor(sixHoursAgoMs / 1000);
  const stdSig = signStandardWebhookPayload(rawBody, whSecret, 'msg_svix_1', sixHoursAgoSec);

  // Live check MUST fail (6h > 5m skew)
  const liveExpired = verifyInboundWebhookRequest({
    preset: 'standard_webhooks',
    rawBody,
    headers: {
      'svix-id': 'msg_svix_1',
      'svix-timestamp': String(sixHoursAgoSec),
      'svix-signature': stdSig,
    },
    secret: whSecret,
    nowMs,
    deliverySource: 'relay_live',
  });
  assert.equal(liveExpired.valid, false);
  assert.equal(liveExpired.reason, 'TIMESTAMP_OUT_OF_WINDOW');

  // Offline-buffered check with authenticated relayReceivedAt MUST pass!
  const bufferedValid = verifyInboundWebhookRequest({
    preset: 'standard_webhooks',
    rawBody,
    headers: {
      'svix-id': 'msg_svix_1',
      'svix-timestamp': String(sixHoursAgoSec),
      'svix-signature': stdSig,
    },
    secret: whSecret,
    nowMs,
    deliverySource: 'relay_buffered',
    relayReceivedAt: sixHoursAgoMs + 2_000,
  });
  assert.equal(bufferedValid.valid, true);
  assert.equal(bufferedValid.deliveryId, 'msg_svix_1');

  // 3. Header Token (GitLab legacy & Bearer)
  const tokenOk = verifyInboundWebhookRequest({
    preset: 'header_token',
    rawBody,
    headers: { authorization: 'Bearer my-bearer-tok' },
    secret: 'my-bearer-tok',
    customHeaderName: 'authorization',
    nowMs,
  });
  assert.equal(tokenOk.valid, true);
});

test('End-to-end Public Webhook Relay: GitHub online ping/push, offline 6h sleep + Standard Webhooks drain, URL rotation, and M17 zero-leak', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-e2e-wh-'));
  const relayDir = join(dir, 'relay');
  let clockMs = Date.now();
  const now = () => clockMs;

  const relay = await startRelayServer({
    host: '127.0.0.1',
    port: 0,
    dataDir: relayDir,
    now,
    webhookLimits: { syncTimeoutMs: 2_500 },
  });

  const store = makeMemoryStore();
  const secrets = createMemorySecrets();
  const identityService = createHostIdentityService(store, secrets);
  const gateway = createRemoteGateway({
    store,
    hostVersion: '0.1.0-test',
    getHostIdentity: async () => {
      const id = await identityService.ensure();
      return { hostId: id.hostId, hostName: id.hostName };
    },
    isEnabled: () => true,
    invokeHostAction: async () => ({ ok: true, value: {} }),
  });

  const triggered: Array<{ webhookId: string; rawBody: string; eventType?: string }> = [];
  let remoteService!: ReturnType<typeof createRemoteService>;

  const webhooks = createInboundWebhooks(store, secrets, {
    dataRoot: dir,
    debounceMs: 0,
    now,
    getHostId: async () => (await identityService.ensure()).hostId,
    getPublicRelayStatus: () => remoteService.getPublicWebhookRelayStatus(),
    onPublicEndpointsChanged: () => {
      void remoteService.syncPublicWebhooks();
    },
    onPublicEndpointDeleted: (endpointId) => {
      void remoteService.deletePublicWebhook(endpointId);
    },
    onWebhookTriggered: ({ webhook, rawBody, eventType }) => {
      triggered.push({ webhookId: webhook.id, rawBody, eventType });
      return { runId: `run-${triggered.length}` };
    },
  });

  remoteService = createRemoteService({
    store,
    secrets,
    getIdentity: () => identityService.ensure(),
    gateway,
    lanHost: '127.0.0.1',
    lanPort: 0,
    advertiseMdns: false,
    defaultRelayUrl: relay.httpUrl,
    listPublicWebhookEndpoints: () => webhooks.listPublicEndpointSyncEntries(),
    dispatchWebhook: (input) =>
      webhooks.handlers['webhooks.dispatchInbound'](input) as Promise<Record<string, unknown>>,
    now,
  });

  try {
    await remoteService.handlers['remote.setEnabled']({ enabled: true });
    await waitUntil(() => remoteService.getPublicWebhookRelayStatus().relayConnected);
    await waitUntil(() => remoteService.getPublicWebhookRelayStatus().relaySupportsWebhooks);

    // 1. Create a public GitHub webhook (TideHand-generated secret).
    const ghCreated = (await webhooks.handlers['webhooks.create']({
      name: 'GitHub Repo Events',
      target: { kind: 'bot', id: 'bot-1' },
      accessMode: 'public_relay',
      providerPreset: 'github',
      cooldownSeconds: 0,
    })) as { webhook: InboundWebhookPublic; signingSecret: string };

    assert.equal(ghCreated.webhook.accessMode, 'public_relay');
    assert.equal(ghCreated.webhook.providerPreset, 'github');
    assert.ok(ghCreated.webhook.publicUrl?.startsWith(`${relay.httpUrl}/v1/wh/th_wh1_`));
    await remoteService.syncPublicWebhooks();

    // 1a. GitHub `ping` returns 200 without triggering BOT.
    const pingBody = JSON.stringify({ zen: 'Keep it logically awesome.' });
    const pingRes = await fetch(ghCreated.webhook.publicUrl!, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'ping',
        'x-github-delivery': 'gh-ping-1',
        'x-hub-signature-256': signWebhookPayload(pingBody, ghCreated.signingSecret),
      },
      body: pingBody,
    });
    assert.equal(pingRes.status, 200);
    assert.equal(triggered.length, 0);

    // 1b. Invalid signature returns 401 synchronously while online.
    const badRes = await fetch(ghCreated.webhook.publicUrl!, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'push',
        'x-hub-signature-256': 'sha256=0000000000000000000000000000000000000000000000000000000000000000',
      },
      body: '{"ref":"refs/heads/main"}',
    });
    assert.equal(badRes.status, 401);
    assert.equal(triggered.length, 0);

    // 1c. Valid GitHub `push` returns 202 and triggers BOT immediately.
    const pushBody = JSON.stringify({ ref: 'refs/heads/main', commits: [{ id: 'abc123' }] });
    const pushRes = await fetch(ghCreated.webhook.publicUrl!, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'push',
        'x-github-delivery': 'gh-push-1',
        'x-hub-signature-256': signWebhookPayload(pushBody, ghCreated.signingSecret),
      },
      body: pushBody,
    });
    assert.equal(pushRes.status, 202);
    assert.equal(triggered.length, 1);
    assert.equal(triggered[0]!.eventType, 'push');

    // 2. Create a Standard Webhooks endpoint with sender-provided secret (e.g. Svix/Resend).
    const senderSecret = `whsec_${Buffer.from('fedcba9876543210fedcba9876543210').toString('base64')}`;
    const stdCreated = (await webhooks.handlers['webhooks.create']({
      name: 'Svix Alerts',
      target: { kind: 'bot', id: 'bot-1' },
      accessMode: 'public_relay',
      providerPreset: 'standard_webhooks',
      signingSecret: senderSecret,
      cooldownSeconds: 0,
    })) as { webhook: InboundWebhookPublic; signingSecret?: string; secretSource: string };
    assert.equal(stdCreated.secretSource, 'provided');
    assert.equal(stdCreated.signingSecret, undefined);
    await remoteService.syncPublicWebhooks();

    // 3. Put Mac to sleep (offline), send a Standard Webhooks event, verify zero plaintext on relay disk.
    await remoteService.pause();
    const overnightSentinel = 'OVERNIGHT_PRIVATE_ALERT_PAYLOAD_999';
    const overnightBody = JSON.stringify({ type: 'incident.opened', detail: overnightSentinel });
    const sentAtSec = Math.floor(clockMs / 1000);
    const stdSig = signStandardWebhookPayload(overnightBody, senderSecret, 'msg_overnight_1', sentAtSec);

    const offlineRes = await fetch(stdCreated.webhook.publicUrl!, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'webhook-id': 'msg_overnight_1',
        'webhook-timestamp': String(sentAtSec),
        'webhook-signature': stdSig,
      },
      body: overnightBody,
    });
    assert.equal(offlineRes.status, 202);

    const relayPersisted = readFileSync(join(relayDir, 'webhooks.json'), 'utf8');
    assert.equal(relayPersisted.includes(overnightSentinel), false, 'Relay disk storage must NEVER contain plaintext');

    // 4. Advance clock 6 hours (far beyond 5m Standard Webhooks window!) and wake Mac up.
    clockMs += 6 * 60 * 60 * 1000;
    await remoteService.resume();
    await waitUntil(() => triggered.length === 2, 5_000);
    assert.equal(triggered[1]!.eventType, 'incident.opened');
    assert.ok(triggered[1]!.rawBody.includes(overnightSentinel));

    // 5. Rotate public URL: old URL immediately returns 404, new URL works with existing signing secret.
    const oldUrl = ghCreated.webhook.publicUrl!;
    const rotated = (await webhooks.handlers['webhooks.rotateUrl']({ id: ghCreated.webhook.id })) as {
      webhook: InboundWebhookPublic;
    };
    const newUrl = rotated.webhook.publicUrl!;
    assert.notEqual(newUrl, oldUrl);
    await remoteService.syncPublicWebhooks();

    const oldRes = await fetch(oldUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'push',
        'x-github-delivery': 'gh-push-old',
        'x-hub-signature-256': signWebhookPayload(pushBody, ghCreated.signingSecret),
      },
      body: pushBody,
    });
    assert.equal(oldRes.status, 404);

    const newRes = await fetch(newUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'push',
        'x-github-delivery': 'gh-push-new',
        'x-hub-signature-256': signWebhookPayload(pushBody, ghCreated.signingSecret),
      },
      body: pushBody,
    });
    assert.equal(newRes.status, 202);
    assert.equal(triggered.length, 3);

    // 6. Test local dry-run delivery (`webhooks.testDelivery`).
    const testRes = (await webhooks.handlers['webhooks.testDelivery']({ id: ghCreated.webhook.id })) as {
      accepted: boolean;
    };
    assert.equal(testRes.accepted, true);
    assert.equal(triggered.length, 4);

    // 7. M17 Zero-Leak Invariant: switching to `lan_only` hides relay origin and stops syncing to relay.
    await remoteService.handlers['remote.setRelayMode']({ relayMode: 'lan_only' });
    const lanStatus = remoteService.getPublicWebhookRelayStatus();
    assert.equal(lanStatus.relayMode, 'lan_only');
    assert.equal(lanStatus.relayOrigin, undefined);
    const listedInLan = webhooks.handlers['webhooks.list']({}) as InboundWebhookPublic[];
    for (const item of listedInLan) {
      assert.equal(item.publicUrl, undefined);
    }
  } finally {
    webhooks.close();
    await remoteService.close();
    await relay.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function encryptFeishuPayload(plaintextJson: string, encryptKey: string): string {
  const key = createHash('sha256').update(encryptKey, 'utf8').digest();
  const iv = randomBytes(16);
  const cipher = createCipheriv('aes-256-cbc', key, iv);
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(plaintextJson, 'utf8')), cipher.final()]);
  return Buffer.concat([iv, ciphertext]).toString('base64');
}

test('Phase B verifiers: Stripe, Linear, Slack challenge, Feishu AES-256-CBC + challenge, Custom HMAC, and RFC 6901 JSON Pointer filters', () => {
  const nowMs = 1_750_000_000_000;
  const nowSec = Math.floor(nowMs / 1000);

  // 1. Stripe online + offline 6h buffered
  const stripeSecret = 'whsec_stripe_test_secret_123';
  const stripeBody = JSON.stringify({ id: 'evt_stripe_1', type: 'invoice.paid', data: { object: { paid: true } } });
  const stripeSig = createHmac('sha256', stripeSecret).update(`${nowSec}.${stripeBody}`).digest('hex');
  const stripeOk = verifyInboundWebhookRequest({
    preset: 'stripe',
    rawBody: stripeBody,
    headers: { 'stripe-signature': `t=${nowSec},v1=${stripeSig}` },
    secret: stripeSecret,
    nowMs,
  });
  assert.equal(stripeOk.valid, true);
  assert.equal(stripeOk.eventType, 'invoice.paid');
  assert.equal(stripeOk.deliveryId, 'evt_stripe_1');

  const sixHoursAgoMs = nowMs - 6 * 60 * 60 * 1000;
  const sixHoursAgoSec = Math.floor(sixHoursAgoMs / 1000);
  const stripeOldSig = createHmac('sha256', stripeSecret).update(`${sixHoursAgoSec}.${stripeBody}`).digest('hex');
  const stripeBuffered = verifyInboundWebhookRequest({
    preset: 'stripe',
    rawBody: stripeBody,
    headers: { 'stripe-signature': `t=${sixHoursAgoSec},v1=${stripeOldSig}` },
    secret: stripeSecret,
    nowMs,
    deliverySource: 'relay_buffered',
    relayReceivedAt: sixHoursAgoMs + 1_000,
  });
  assert.equal(stripeBuffered.valid, true);

  // 2. Linear HMAC-SHA256 + webhookTimestamp
  const linearSecret = 'lin_wh_secret_abc';
  const linearBody = JSON.stringify({
    action: 'create',
    type: 'Issue',
    webhookTimestamp: nowMs,
    data: { identifier: 'ENG-42' },
  });
  const linearSig = createHmac('sha256', linearSecret).update(linearBody).digest('hex');
  const linearOk = verifyInboundWebhookRequest({
    preset: 'linear',
    rawBody: linearBody,
    headers: {
      'linear-signature': linearSig,
      'linear-event': 'Issue',
      'linear-delivery': 'lin-deliv-1',
    },
    secret: linearSecret,
    nowMs,
  });
  assert.equal(linearOk.valid, true);
  assert.equal(linearOk.eventType, 'Issue');
  assert.equal(linearOk.deliveryId, 'lin-deliv-1');

  // 3. Slack url_verification challenge handshake
  const slackSecret = 'slack_signing_secret_xyz';
  const slackChallengeBody = JSON.stringify({
    type: 'url_verification',
    challenge: 'slack-challenge-token-987',
    token: 'ignored',
  });
  const slackSig = `v0=${createHmac('sha256', slackSecret).update(`v0:${nowSec}:${slackChallengeBody}`).digest('hex')}`;
  const slackChallenge = verifyInboundWebhookRequest({
    preset: 'slack',
    rawBody: slackChallengeBody,
    headers: {
      'x-slack-request-timestamp': String(nowSec),
      'x-slack-signature': slackSig,
    },
    secret: slackSecret,
    nowMs,
  });
  assert.equal(slackChallenge.valid, true);
  assert.equal(slackChallenge.challengeReply?.status, 200);
  assert.deepEqual(JSON.parse(slackChallenge.challengeReply!.body), { challenge: 'slack-challenge-token-987' });

  // 4. Feishu AES-256-CBC encrypted event + X-Lark-Signature
  const feishuKey = 'feishu_encrypt_key_super_secret';
  const feishuInner = JSON.stringify({
    schema: '2.0',
    header: { event_id: 'fs_evt_1', event_type: 'im.message.receive_v1' },
    event: { message: { text: 'hello' } },
  });
  const feishuOuter = JSON.stringify({ encrypt: encryptFeishuPayload(feishuInner, feishuKey) });
  const feishuNonce = 'nonce12345';
  const feishuSig = createHash('sha256').update(`${nowSec}${feishuNonce}${feishuKey}${feishuOuter}`).digest('hex');
  const feishuOk = verifyInboundWebhookRequest({
    preset: 'feishu',
    rawBody: feishuOuter,
    headers: {
      'x-lark-request-timestamp': String(nowSec),
      'x-lark-request-nonce': feishuNonce,
      'x-lark-signature': feishuSig,
    },
    secret: feishuKey,
    nowMs,
  });
  assert.equal(feishuOk.valid, true);
  assert.equal(feishuOk.eventType, 'im.message.receive_v1');
  assert.equal(feishuOk.deliveryId, 'fs_evt_1');
  assert.equal(feishuOk.decryptedRawBody, feishuInner);

  // 5. Custom HMAC (sha512 + base64 + prefix + eventJsonPointer)
  const customSecret = 'custom-hmac-secret-512';
  const customBody = JSON.stringify({ meta: { kind: 'build.succeeded' }, build: { id: 77 } });
  const customDigest = createHmac('sha512', customSecret).update(customBody).digest('base64');
  const customOk = verifyInboundWebhookRequest({
    preset: 'custom_hmac',
    rawBody: customBody,
    headers: { 'x-my-hmac': `v2=${customDigest}` },
    secret: customSecret,
    customFormat: {
      header: 'x-my-hmac',
      algorithm: 'sha512',
      encoding: 'base64',
      prefix: 'v2=',
      payloadTemplate: '{body}',
      eventJsonPointer: '/meta/kind',
    },
    nowMs,
  });
  assert.equal(customOk.valid, true);
  assert.equal(customOk.eventType, 'build.succeeded');

  // 6. RFC 6901 JSON Pointer filters (escaped slash/tilde + exact primitive type)
  const payload = {
    action: 'opened',
    'a/b': { 'm~n': 42 },
    pull_request: { draft: false },
  };
  assert.deepEqual(resolveJsonPointer(payload, '/a~1b/m~0n'), { found: true, value: 42 });
  assert.deepEqual(resolveJsonPointer(payload, '/__proto__/polluted'), { found: false });
  const filters = parseWebhookJsonFilters([
    { pointer: '/action', value: 'opened' },
    { pointer: '/a~1b/m~0n', value: 42 },
    { pointer: '/pull_request/draft', value: false },
  ]);
  assert.equal(matchesWebhookJsonFilters(payload, filters), true);
  assert.equal(matchesWebhookJsonFilters({ ...payload, action: 'closed' }, filters), false);
  assert.equal(matchesWebhookJsonFilters({ ...payload, 'a/b': { 'm~n': '42' } }, filters), false);
});

test('Phase B E2E: Slack & Feishu synchronous online challenges over Relay WSS, JSON Pointer filter before >32KB spill, Delivery Logs 20-cap, and M18 Owner-only ACL', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-e2e-wh-b-'));
  const relayDir = join(dir, 'relay');
  let clockMs = Date.now();
  const now = () => clockMs;

  const relay = await startRelayServer({
    host: '127.0.0.1',
    port: 0,
    dataDir: relayDir,
    now,
    webhookLimits: { syncTimeoutMs: 2_500 },
  });

  const store = makeMemoryStore();
  const secrets = createMemorySecrets();
  const identityService = createHostIdentityService(store, secrets);
  const gateway = createRemoteGateway({
    store,
    hostVersion: '0.1.0-test',
    getHostIdentity: async () => {
      const id = await identityService.ensure();
      return { hostId: id.hostId, hostName: id.hostName };
    },
    isEnabled: () => true,
    invokeHostAction: async () => ({ ok: true, value: {} }),
  });

  const triggered: Array<{ webhookId: string; rawBody: string; eventType?: string; payloadFilePath?: string }> = [];
  let remoteService!: ReturnType<typeof createRemoteService>;

  const webhooks = createInboundWebhooks(store, secrets, {
    dataRoot: dir,
    debounceMs: 0,
    now,
    getHostId: async () => (await identityService.ensure()).hostId,
    getPublicRelayStatus: () => remoteService.getPublicWebhookRelayStatus(),
    onPublicEndpointsChanged: () => {
      void remoteService.syncPublicWebhooks();
    },
    onPublicEndpointDeleted: (endpointId) => {
      void remoteService.deletePublicWebhook(endpointId);
    },
    onWebhookTriggered: ({ webhook, rawBody, eventType, payloadFilePath }) => {
      triggered.push({ webhookId: webhook.id, rawBody, eventType, payloadFilePath });
      return { runId: `run-${triggered.length}` };
    },
  });

  remoteService = createRemoteService({
    store,
    secrets,
    getIdentity: () => identityService.ensure(),
    gateway,
    lanHost: '127.0.0.1',
    lanPort: 0,
    advertiseMdns: false,
    defaultRelayUrl: relay.httpUrl,
    listPublicWebhookEndpoints: () => webhooks.listPublicEndpointSyncEntries(),
    dispatchWebhook: (input) =>
      webhooks.handlers['webhooks.dispatchInbound'](input) as Promise<Record<string, unknown>>,
    now,
  });

  try {
    await remoteService.handlers['remote.setEnabled']({ enabled: true });
    await waitUntil(() => remoteService.getPublicWebhookRelayStatus().relayConnected);
    await waitUntil(() => remoteService.getPublicWebhookRelayStatus().relaySupportsWebhooks);

    // 1. Slack online synchronous challenge echo over real Relay HTTP -> WSS -> Host -> HTTP!
    const slackSecret = 'slack_live_secret_001';
    const slackCreated = (await webhooks.handlers['webhooks.create']({
      name: 'Slack Events',
      target: { kind: 'bot', id: 'bot-1' },
      accessMode: 'public_relay',
      providerPreset: 'slack',
      signingSecret: slackSecret,
      cooldownSeconds: 0,
    })) as { webhook: InboundWebhookPublic };
    await remoteService.syncPublicWebhooks();

    const tsSec = Math.floor(clockMs / 1000);
    const challengeBody = JSON.stringify({ type: 'url_verification', challenge: 'live-slack-challenge-ok' });
    const slackSig = `v0=${createHmac('sha256', slackSecret).update(`v0:${tsSec}:${challengeBody}`).digest('hex')}`;
    const challengeRes = await fetch(slackCreated.webhook.publicUrl!, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-slack-request-timestamp': String(tsSec),
        'x-slack-signature': slackSig,
      },
      body: challengeBody,
    });
    assert.equal(challengeRes.status, 200);
    assert.equal(challengeRes.headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual(await challengeRes.json(), { challenge: 'live-slack-challenge-ok' });
    assert.equal(triggered.length, 0);

    // 2. Feishu AES-256-CBC encrypted challenge + encrypted event over real Relay WSS!
    const feishuKey = 'feishu_live_encrypt_key_001';
    const feishuCreated = (await webhooks.handlers['webhooks.create']({
      name: 'Feishu Bot Hook',
      target: { kind: 'bot', id: 'bot-1' },
      accessMode: 'public_relay',
      providerPreset: 'feishu',
      signingSecret: feishuKey,
      cooldownSeconds: 0,
    })) as { webhook: InboundWebhookPublic };
    await remoteService.syncPublicWebhooks();

    const fsChallengeOuter = JSON.stringify({
      encrypt: encryptFeishuPayload(
        JSON.stringify({ type: 'url_verification', challenge: 'feishu-live-challenge-ok' }),
        feishuKey,
      ),
    });
    const fsChallengeRes = await fetch(feishuCreated.webhook.publicUrl!, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: fsChallengeOuter,
    });
    assert.equal(fsChallengeRes.status, 200);
    assert.deepEqual(await fsChallengeRes.json(), { challenge: 'feishu-live-challenge-ok' });
    assert.equal(triggered.length, 0);

    const fsEventInner = JSON.stringify({
      schema: '2.0',
      header: { event_id: 'fs_live_evt_1', event_type: 'im.message.receive_v1' },
      event: { message: { content: 'secret-feishu-msg' } },
    });
    const fsEventOuter = JSON.stringify({ encrypt: encryptFeishuPayload(fsEventInner, feishuKey) });
    const fsEventRes = await fetch(feishuCreated.webhook.publicUrl!, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: fsEventOuter,
    });
    assert.equal(fsEventRes.status, 202);
    assert.equal(triggered.length, 1);
    assert.equal(triggered[0]!.eventType, 'im.message.receive_v1');
    assert.ok(triggered[0]!.rawBody.includes('secret-feishu-msg'));

    // 3. Custom HMAC with custom header forwarded via Relay `extraHeaders` + JSON Pointer filter evaluated BEFORE >32KB spill!
    const customSecret = 'custom-e2e-secret';
    const customCreated = (await webhooks.handlers['webhooks.create']({
      name: 'Custom Large Hook',
      target: { kind: 'bot', id: 'bot-1' },
      accessMode: 'public_relay',
      providerPreset: 'custom_hmac',
      signingSecret: customSecret,
      customFormat: {
        header: 'x-custom-sig',
        algorithm: 'sha256',
        encoding: 'hex',
        prefix: 'sig=',
        payloadTemplate: '{body}',
        eventJsonPointer: '/kind',
      },
      jsonFilters: [{ pointer: '/tailMarker/allow', value: true }],
      cooldownSeconds: 0,
    })) as { webhook: InboundWebhookPublic };
    await remoteService.syncPublicWebhooks();

    const padding = 'x'.repeat(40_000); // > 32 KiB spill threshold; /tailMarker appears AFTER 40KB!
    const filteredBody = JSON.stringify({ kind: 'deploy', pad: padding, tailMarker: { allow: false } });
    const filteredSig = `sig=${createHmac('sha256', customSecret).update(filteredBody).digest('hex')}`;
    const filteredRes = await fetch(customCreated.webhook.publicUrl!, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-custom-sig': filteredSig },
      body: filteredBody,
    });
    assert.equal(filteredRes.status, 200);
    assert.equal(triggered.length, 1, 'Filtered >32KB payload must not trigger');

    clockMs += 1000;
    const matchedBody = JSON.stringify({ kind: 'deploy', pad: padding, tailMarker: { allow: true } });
    const matchedSig = `sig=${createHmac('sha256', customSecret).update(matchedBody).digest('hex')}`;
    const matchedRes = await fetch(customCreated.webhook.publicUrl!, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-custom-sig': matchedSig },
      body: matchedBody,
    });
    assert.equal(matchedRes.status, 202);
    assert.equal(triggered.length, 2, 'Matched >32KB payload must trigger with spilled file');
    assert.equal(triggered[1]!.eventType, 'deploy');
    assert.ok(triggered[1]!.payloadFilePath);

    // 4. Recent Delivery History (`webhooks.listDeliveries`): verify recorded outcomes & 20-entry cap, zero secrets.
    const logs = webhooks.handlers['webhooks.listDeliveries']({
      id: customCreated.webhook.id,
    }) as WebhookDeliveryLogPublic[];
    assert.equal(logs.length, 2);
    assert.equal(logs[0]!.outcome, 'accepted');
    assert.equal(logs[1]!.outcome, 'filtered');
    assert.equal(JSON.stringify(logs).includes(customSecret), false);

    // Send 25 test deliveries on slackCreated and verify cap stays at 20.
    for (let i = 0; i < 25; i++) {
      clockMs += 1000;
      await webhooks.handlers['webhooks.testDelivery']({ id: slackCreated.webhook.id });
    }
    const cappedLogs = webhooks.handlers['webhooks.listDeliveries']({
      id: slackCreated.webhook.id,
    }) as WebhookDeliveryLogPublic[];
    assert.equal(cappedLogs.length, 20);
    assert.equal(cappedLogs[0]!.source, 'test');

    // 5. Remote Protocol Allowlist + M18 Owner-Only ACL verification
    const caps = new Set(['proactive-v1', 'webhook-remote-v1']);
    assert.equal(getRemoteActionKind('webhooks.list', caps), 'read');
    assert.equal(getRemoteActionKind('webhooks.getRelayStatus', caps), 'read');
    assert.equal(getRemoteActionKind('webhooks.listDeliveries', caps), 'read');
    assert.equal(getRemoteActionKind('webhooks.setEnabled', caps), 'write');
    assert.equal(getRemoteActionKind('webhooks.rotateUrl', caps), 'write');
    // Desktop-only secret/creation mutations MUST remain denied remotely.
    assert.equal(getRemoteActionKind('webhooks.create', caps), 'denied');
    assert.equal(getRemoteActionKind('webhooks.rotateSecret', caps), 'denied');
    assert.equal(getRemoteActionKind('webhooks.setSecret', caps), 'denied');
    assert.equal(getRemoteActionKind('webhooks.delete', caps), 'denied');

    const aclStore = createRemoteAclStore(store, now);
    const enforcer = createRemoteAclEnforcer({ store, aclStore, now });
    const ownerPolicy = buildPresetPrincipalPolicy('owner', 'owner', 'Owner', clockMs);
    const familyPolicy = buildPresetPrincipalPolicy('family', 'principal-family-1', 'Family', clockMs);
    for (const action of [
      'webhooks.list',
      'webhooks.getRelayStatus',
      'webhooks.listDeliveries',
      'webhooks.setEnabled',
      'webhooks.rotateUrl',
    ]) {
      assert.equal(enforcer.authorizeRpc(ownerPolicy, action, { id: customCreated.webhook.id }).allowed, true);
      const denied = enforcer.authorizeRpc(familyPolicy, action, { id: customCreated.webhook.id });
      assert.equal(denied.allowed, false);
      assert.equal(denied.code, 'ACL_FORBIDDEN');
    }
  } finally {
    webhooks.close();
    await remoteService.close();
    await relay.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CR Regression: local-agent parity, live-timeout->buffered dedup, XSS sync-reply block, custom_hmac separator+prefix, Feishu timestamp replay, and local rotateUrl guard', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-wh-cr-'));
  let clockMs = 1_750_000_000_000;
  const now = () => clockMs;
  const store = makeMemoryStore();
  const secrets = createMemorySecrets();
  const triggered: Array<{ webhookId: string; eventType?: string }> = [];

  const webhooks = createInboundWebhooks(store, secrets, {
    dataRoot: dir,
    debounceMs: 0,
    now,
    getHostId: async () => 'host-cr-test',
    onWebhookTriggered: ({ webhook, eventType }) => {
      triggered.push({ webhookId: webhook.id, eventType });
      return { runId: `run-${triggered.length}` };
    },
  });

  const fakeRuns = { list: () => [], get: () => undefined, start: () => undefined } as unknown as Runs;
  const localApi = createLocalAgentApi(store, fakeRuns, dir, {
    submitBotMessage: () => {
      throw new Error('unused');
    },
    startFlow: () => {
      throw new Error('unused');
    },
    dispatchWebhook: (input) =>
      webhooks.handlers['webhooks.dispatchInbound'](input) as Promise<Record<string, unknown>>,
  });

  try {
    await localApi.handlers['localApi.setEnabled']({ enabled: true });
    const status = localApi.handlers['localApi.status']({}) as { port: number };
    assert.ok(status.port > 0);
    const localOrigin = `http://127.0.0.1:${status.port}`;

    // PoC A: local-agent `/webhooks/:id` supports GitHub ping/push AND Slack synchronous challenge.
    const gh = (await webhooks.handlers['webhooks.create']({
      name: 'Local GitHub',
      target: { kind: 'bot', id: 'bot-1' },
      accessMode: 'local',
      providerPreset: 'github',
      cooldownSeconds: 0,
    })) as { webhook: InboundWebhookPublic; signingSecret: string };

    const ghPingBody = JSON.stringify({ zen: 'local ok' });
    const ghPingRes = await fetch(`${localOrigin}/webhooks/${gh.webhook.id}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'ping',
        'x-hub-signature-256': signWebhookPayload(ghPingBody, gh.signingSecret),
      },
      body: ghPingBody,
    });
    assert.equal(ghPingRes.status, 200);
    assert.equal(ghPingRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(triggered.length, 0);

    const slackSecret = 'local-slack-secret';
    const slack = (await webhooks.handlers['webhooks.create']({
      name: 'Local Slack',
      target: { kind: 'bot', id: 'bot-1' },
      accessMode: 'local',
      providerPreset: 'slack',
      signingSecret: slackSecret,
      cooldownSeconds: 0,
    })) as { webhook: InboundWebhookPublic };
    const tsSec = Math.floor(clockMs / 1000);
    const challengeBody = JSON.stringify({ type: 'url_verification', challenge: 'local-slack-challenge' });
    const slackSig = `v0=${createHmac('sha256', slackSecret).update(`v0:${tsSec}:${challengeBody}`).digest('hex')}`;
    const slackRes = await fetch(`${localOrigin}/webhooks/${slack.webhook.id}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-slack-request-timestamp': String(tsSec),
        'x-slack-signature': slackSig,
      },
      body: challengeBody,
    });
    assert.equal(slackRes.status, 200);
    assert.equal(slackRes.headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual(await slackRes.json(), { challenge: 'local-slack-challenge' });

    // Local webhook MUST reject `webhooks.rotateUrl`.
    await assert.rejects(
      () => Promise.resolve(webhooks.handlers['webhooks.rotateUrl']({ id: gh.webhook.id })),
      (err: { code?: string }) => err?.code === 'INVALID_FIELD',
    );

    // PoC B: relay_live (timed out on relay) followed by relay_buffered with same relayDeliveryId MUST deduplicate!
    const tokHook = (await webhooks.handlers['webhooks.create']({
      name: 'Header Token Hook',
      target: { kind: 'bot', id: 'bot-1' },
      accessMode: 'public_relay',
      providerPreset: 'header_token',
      customHeaderName: 'x-gitlab-token',
      signingSecret: 'gl-tok-123',
      cooldownSeconds: 0,
    })) as { webhook: InboundWebhookPublic };
    const body = JSON.stringify({ event: 'pipeline.ok' });
    const liveRes = (await webhooks.handlers['webhooks.dispatchInbound']({
      id: tokHook.webhook.id,
      rawBody: body,
      headers: { 'x-gitlab-token': 'gl-tok-123' },
      deliverySource: 'relay_live',
      relayDeliveryId: 'whd_timeout_fallback_1',
      relayReceivedAt: clockMs,
      enqueue: false,
    })) as { deduplicated?: boolean };
    assert.notEqual(liveRes.deduplicated, true);
    assert.equal(triggered.length, 1);

    clockMs += 5000;
    const bufferedRes = (await webhooks.handlers['webhooks.dispatchInbound']({
      id: tokHook.webhook.id,
      rawBody: body,
      headers: { 'x-gitlab-token': 'gl-tok-123' },
      deliverySource: 'relay_buffered',
      relayDeliveryId: 'whd_timeout_fallback_1',
      relayReceivedAt: clockMs - 5000,
      enqueue: false,
    })) as { deduplicated?: boolean };
    assert.equal(bufferedRes.deduplicated, true);
    assert.equal(triggered.length, 1);

    // PoC C: XSS contentType blocked by validateWebhookSyncReply.
    assert.equal(
      validateWebhookSyncReply({
        deliveryId: 'd-xss',
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: '<script>alert(1)</script>',
      }),
      null,
    );

    // PoC D: custom_hmac with separator + key + prefix passes testDelivery seamlessly.
    const comboCustom = (await webhooks.handlers['webhooks.create']({
      name: 'Combo Custom HMAC',
      target: { kind: 'bot', id: 'bot-1' },
      accessMode: 'local',
      providerPreset: 'custom_hmac',
      signingSecret: 'combo-secret',
      customFormat: {
        header: 'x-combo-sig',
        algorithm: 'sha256',
        encoding: 'hex',
        prefix: 'sha256=',
        separator: ',',
        key: 'v1',
        timestampParam: 't',
        payloadTemplate: '{timestamp}.{body}',
      },
      cooldownSeconds: 0,
    })) as { webhook: InboundWebhookPublic };
    const comboRes = (await webhooks.handlers['webhooks.testDelivery']({ id: comboCustom.webhook.id })) as {
      accepted: boolean;
    };
    assert.equal(comboRes.accepted, true);
    assert.equal(triggered.length, 2);

    // PoC E: Feishu X-Lark-Signature with ancient timestamp rejected with TIMESTAMP_OUT_OF_WINDOW.
    const oldTs = '1000000000';
    const fsNonce = 'nonce-old';
    const fsKey = 'feishu-replay-key';
    const fsRaw = JSON.stringify({ schema: '2.0', header: { event_type: 'im.message.receive_v1' } });
    const fsSig = createHash('sha256').update(`${oldTs}${fsNonce}${fsKey}${fsRaw}`).digest('hex');
    const fsReplay = verifyInboundWebhookRequest({
      preset: 'feishu',
      rawBody: fsRaw,
      headers: {
        'x-lark-request-timestamp': oldTs,
        'x-lark-request-nonce': fsNonce,
        'x-lark-signature': fsSig,
      },
      secret: fsKey,
      nowMs: clockMs,
    });
    assert.equal(fsReplay.valid, false);
    assert.equal(fsReplay.reason, 'TIMESTAMP_OUT_OF_WINDOW');
  } finally {
    await localApi.close();
    webhooks.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
