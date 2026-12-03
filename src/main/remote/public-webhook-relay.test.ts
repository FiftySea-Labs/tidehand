import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startRelayServer } from '@tidehand/remote-relay';
import type { Item, Store } from '../../shared/host';
import {
  createInboundWebhooks,
  signStandardWebhookPayload,
  signWebhookPayload,
  type InboundWebhookPublic,
} from '../domains/webhooks';
import { verifyInboundWebhookRequest } from '../domains/webhook-verifiers';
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
