import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeAllowlistHash,
  REMOTE_DENIED_DESKTOP_ACTIONS,
  REMOTE_PROTOCOL_VERSION,
  verifyDeviceCert,
  type RemoteMessage,
} from '@tidehand/remote-protocol';
import { nobleCryptoProvider } from '@tidehand/remote-protocol/noble';
import type { Data, HostResponse, Item, Store } from '../../shared/host';
import { createHostIdentityService, createRemoteEventBus, createRemoteGateway } from './index';

function createMemoryStore(): Store {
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
    get<T extends Item = Item>(name: string, id: string) {
      return table(name).get(id) as T | undefined;
    },
    list<T extends Item = Item>(name: string) {
      return [...table(name).values()] as T[];
    },
    put<T extends Item>(name: string, item: T) {
      table(name).set(item.id, item);
      return item;
    },
    remove(name: string, id: string) {
      table(name).delete(id);
    },
    transaction<T>(write: () => T) {
      return write();
    },
  };
}

function createMemoryVault() {
  const data = new Map<string, string>();
  return {
    async get(id: string) {
      return data.get(id);
    },
    async set(id: string, value: string) {
      data.set(id, value);
    },
  };
}

const sampleDevice = {
  deviceId: 'iphone-1',
  deviceName: 'Demo iPhone',
  platform: 'ios',
};

test('AC-M01-1: default-deny allowlist rejects all Tier D desktop actions and unknown actions with zero side effects', async () => {
  const store = createMemoryStore();
  let sideEffects = 0;
  let enabled = true;

  const gateway = createRemoteGateway({
    store,
    hostVersion: '0.1.0',
    getHostIdentity: async () => ({ hostId: 'host-1', hostName: 'Mac' }),
    isEnabled: () => enabled,
    invokeHostAction: async () => {
      sideEffects++;
      return { ok: true, value: {} };
    },
  });

  for (const deniedAction of [...REMOTE_DENIED_DESKTOP_ACTIONS, 'unknown.secretAction', 'shell.exec']) {
    const result = await gateway.dispatchInvoke(sampleDevice, deniedAction, {});
    assert.equal(result.ok, false, `${deniedAction} must be denied`);
    if (!result.ok) {
      assert.equal(result.error.code, 'REMOTE_ACTION_NOT_ALLOWED');
    }
  }
  assert.equal(sideEffects, 0);

  // Master switch off rejects even allowed read actions.
  enabled = false;
  const disabledResult = await gateway.dispatchInvoke(sampleDevice, 'bots.list', {});
  assert.equal(disabledResult.ok, false);
  if (!disabledResult.ok) assert.equal(disabledResult.error.code, 'REMOTE_DISABLED');
  assert.equal(sideEffects, 0);

  gateway.close();
});

test('AC-M01-2: projector strips absolute host paths and redacts secrets across bots.list, models.list, and attention.list', async () => {
  const store = createMemoryStore();
  const gateway = createRemoteGateway({
    store,
    hostVersion: '0.1.0',
    getHostIdentity: async () => ({ hostId: 'host-1', hostName: 'Mac' }),
    isEnabled: () => true,
    invokeHostAction: async (action): Promise<HostResponse> => {
      if (action === 'bots.list') {
        return {
          ok: true,
          value: [
            {
              id: 'bot-1',
              name: 'Research Bot',
              workspacePath: '/Users/alice/Documents/secret-proj',
              permissionPolicy: 'ask',
              nativeSessionId: 'internal-123',
            },
          ],
        };
      }
      if (action === 'models.list') {
        return {
          ok: true,
          value: {
            connections: [
              {
                id: 'conn-1',
                name: 'OpenAI',
                kind: 'pi',
                providerKey: 'openai',
                enabled: true,
                status: 'ready',
                secretId: 'model-secret-1',
                apiKey: 'sk-live1234567890abcdefghij',
                headers: { Authorization: 'Bearer super-secret-token-value' },
                executable: '/usr/local/bin/pi',
              },
            ],
            models: [{ id: 'gpt-5', connectionId: 'conn-1', name: 'GPT-5' }],
            routes: [],
            selection: { kind: 'direct', connectionId: 'conn-1', modelId: 'gpt-5' },
            botSelection: { kind: 'direct', connectionId: 'conn-1', modelId: 'gpt-5' },
            botInheritsFlow: true,
          },
        };
      }
      if (action === 'attention.list') {
        return {
          ok: true,
          value: [
            {
              id: 'att-1',
              kind: 'approval',
              status: 'pending',
              details: {
                tool: 'read_file',
                path: '/Users/alice/Documents/secret-proj/.env',
                summary: 'Failed with Bearer mysecrettoken123456 and sk-proj1234567890abcdef',
              },
            },
          ],
        };
      }
      return { ok: false, error: { code: 'ACTION_UNAVAILABLE' } };
    },
  });

  const botsRes = await gateway.dispatchInvoke(sampleDevice, 'bots.list');
  assert.equal(botsRes.ok, true);
  const botsJson = JSON.stringify(botsRes.ok ? botsRes.value : null);
  assert.equal(botsJson.includes('/Users/'), false);
  assert.equal(botsJson.includes('nativeSessionId'), false);
  assert.equal(botsJson.includes('"workspaceLabel":"secret-proj"'), true);
  assert.equal(botsJson.includes('"hasWorkspace":true'), true);

  const modelsRes = await gateway.dispatchInvoke(sampleDevice, 'models.list');
  assert.equal(modelsRes.ok, true);
  const modelsJson = JSON.stringify(modelsRes.ok ? modelsRes.value : null);
  assert.equal(modelsJson.includes('sk-live'), false);
  assert.equal(modelsJson.includes('Bearer'), false);
  assert.equal(modelsJson.includes('secretId'), false);
  assert.equal(modelsJson.includes('/usr/local/bin'), false);

  const attRes = await gateway.dispatchInvoke(sampleDevice, 'attention.list');
  assert.equal(attRes.ok, true);
  const attJson = JSON.stringify(attRes.ok ? attRes.value : null);
  assert.equal(attJson.includes('/Users/'), false);
  assert.equal(attJson.includes('mysecrettoken'), false);
  assert.equal(attJson.includes('sk-proj'), false);
  assert.equal(attJson.includes('[REDACTED]'), true);

  gateway.close();
});

test('AC-M01-3: incremental topic event bus batches run.delta, preserves order before settled, and cleans up on disconnect', async () => {
  const bus = createRemoteEventBus();
  const received: Array<Extract<RemoteMessage, { kind: 'topic.event' }>> = [];

  bus.subscribe('iphone-1', (ev) => received.push(ev), ['run:run-1', 'attention:inbox']);

  // Emit 3 rapid deltas then an immediate settled event; deltas must batch and flush BEFORE settled.
  bus.emitRunEvent('run-1', 1, 'delta', { text: 'Hello ' });
  bus.emitRunEvent('run-1', 2, 'delta', { text: 'TideHand' });
  bus.emitRunEvent('run-1', 3, 'delta', { text: '!' });
  assert.equal(received.length, 0);

  bus.emitRunEvent('run-1', 4, 'settled', { status: 'succeeded' });
  assert.equal(received.length, 2);
  assert.equal(received[0]!.type, 'run.delta');
  assert.equal(received[0]!.seq, 3);
  assert.equal(received[0]!.payload.text, 'Hello TideHand!');
  assert.equal(received[1]!.type, 'run.settled');
  assert.equal(received[1]!.seq, 4);

  // Attention events deliver immediately without batching.
  bus.emitAttention('attention.created', { id: 'att-9', status: 'pending', details: { tool: 'write_file' } });
  assert.equal(received.length, 3);
  assert.equal(received[2]!.topic, 'attention:inbox');
  assert.equal(received[2]!.type, 'attention.created');

  // Disconnecting drops subscriptions and stops delivery.
  bus.disconnectDevice('iphone-1');
  assert.equal(bus.subscriberCount(), 0);
  bus.emitRunEvent('run-1', 5, 'settled', { status: 'cancelled' });
  assert.equal(received.length, 3);

  bus.close();
});

test('AC-M01-4: protocol version mismatch, allowlist skew, single-flight coalescing, and write origin/guardrails', async () => {
  const store = createMemoryStore();
  store.put('bots', {
    id: 'bot-1',
    version: 3,
    name: 'Dev Bot',
    role: 'Help with code',
    workspacePath: '/Users/alice/repo',
    permissionPolicy: 'ask',
  });

  let botsListCalls = 0;
  let lastForwardedInput: Data | undefined;

  const gateway = createRemoteGateway({
    store,
    hostVersion: '0.1.0',
    minClientVersion: '0.1.0',
    getHostIdentity: async () => ({ hostId: 'host-1', hostName: 'Mac' }),
    isEnabled: () => true,
    invokeHostAction: async (action, input): Promise<HostResponse> => {
      lastForwardedInput = input;
      if (action === 'bots.list') {
        botsListCalls++;
        await new Promise((r) => setTimeout(r, 20));
        return { ok: true, value: store.list('bots') };
      }
      return { ok: true, value: { action, echoed: input } };
    },
  });

  // 1. Incompatible protocol version rejected.
  const replies: RemoteMessage[] = [];
  await gateway.handleMessage(
    sampleDevice,
    {
      kind: 'session.hello',
      protocolVersion: REMOTE_PROTOCOL_VERSION + 99,
      appVersion: '9.0.0',
      allowlistHash: '00000000',
      capabilities: [],
    },
    (m) => replies.push(m),
  );
  assert.equal(replies.length, 1);
  assert.equal(replies[0]!.kind, 'rpc.result');
  if (replies[0]!.kind === 'rpc.result' && !replies[0]!.ok) {
    assert.equal(replies[0]!.error.code, 'PROTOCOL_VERSION_MISMATCH');
  }

  // 2. Compatible protocol version with different allowlistHash still succeeds and flags allowlistMatched: false.
  const readyReplies: RemoteMessage[] = [];
  await gateway.handleMessage(
    sampleDevice,
    {
      kind: 'session.hello',
      protocolVersion: REMOTE_PROTOCOL_VERSION,
      appVersion: '0.1.0',
      allowlistHash: 'deadbeef',
      capabilities: [],
    },
    (m) => readyReplies.push(m),
  );
  assert.equal(readyReplies[0]!.kind, 'session.ready');
  if (readyReplies[0]!.kind === 'session.ready') {
    assert.equal(readyReplies[0]!.allowlistHash, computeAllowlistHash(new Set()));
    assert.equal(readyReplies[0]!.allowlistMatched, false);
  }

  // 3. Concurrent bots.list reads from same device coalesce into a single host call.
  const [r1, r2] = await Promise.all([
    gateway.dispatchInvoke(sampleDevice, 'bots.list'),
    gateway.dispatchInvoke(sampleDevice, 'bots.list'),
  ]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(botsListCalls, 1);

  // 4. Write action injects remote_mobile origin and blocks privilege escalation fields.
  const writeRes = await gateway.dispatchInvoke(sampleDevice, 'conversations.send', {
    botId: 'bot-1',
    text: 'hello',
    requestId: 'req-1',
  });
  assert.equal(writeRes.ok, true);
  assert.deepEqual(lastForwardedInput?.origin, {
    kind: 'remote_mobile',
    deviceId: 'iphone-1',
    deviceName: 'Demo iPhone',
    platform: 'ios',
    principalId: 'owner',
    aclVersion: 1,
  });

  const escalateRes = await gateway.dispatchInvoke(sampleDevice, 'remote.botSelectModel', {
    botId: 'bot-1',
    selection: { kind: 'direct', connectionId: 'c1', modelId: 'm1' },
    permissionPolicy: 'trusted',
  });
  assert.equal(escalateRes.ok, false);
  if (!escalateRes.ok) assert.equal(escalateRes.error.code, 'REMOTE_PRIVILEGE_REQUIRED');

  // 5. Host identity service persists keypair and signs certificates verifiable by mobile @noble.
  const vault = createMemoryVault();
  const idService = createHostIdentityService(store, vault);
  const id1 = await idService.ensure();
  const id2 = await idService.ensure();
  assert.equal(id1.hostId, id2.hostId);
  assert.equal(id1.hostPubKeyB64u, id2.hostPubKeyB64u);
  const mobileSeed = nobleCryptoProvider.randomBytes(32);
  const mobilePub = nobleCryptoProvider.ed25519PublicKey(mobileSeed);
  const cert = await id1.signCertificate('iphone-1', Buffer.from(mobilePub).toString('base64url'), 1);
  assert.ok(verifyDeviceCert(nobleCryptoProvider, id1.hostPubKey, id1.hostId, cert));

  gateway.close();
});
