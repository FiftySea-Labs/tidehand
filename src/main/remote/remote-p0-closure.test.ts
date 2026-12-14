import assert from 'node:assert/strict';
import test from 'node:test';
import { encodeBase64Url, openPushNotification, type SealedPushEnvelope } from '@tidehand/remote-protocol';
import { nodeCryptoProvider } from '@tidehand/remote-protocol/node';
import { createHostRouter } from '../desktop/host-router';
import type { DesktopRemoteClientPool } from '../remote-client';
import { createRemotePushService } from './push';

test('P0-2: remote push onRunSettled routes BOT runs to /bots/.../sessions/... and Task runs to /flows/...?runId=...', async () => {
  const pushSecret = nodeCryptoProvider.randomBytes(32);
  const delivered: Array<{ deepLink: string; kind: string }> = [];
  const items = new Map<string, Record<string, unknown>>();
  const secretMap = new Map<string, string>();

  items.set('runs:run-bot-1', {
    id: 'run-bot-1',
    version: 1,
    request: {
      executor: { kind: 'bot', id: 'bot-alpha' },
      origin: { kind: 'desktop' },
    },
  });
  items.set('runs:run-task-1', {
    id: 'run-task-1',
    version: 1,
    request: {
      executor: { kind: 'flow', id: 'task-daily' },
      origin: { kind: 'desktop' },
    },
  });

  const store = {
    get: <T>(collection: string, id: string) => items.get(`${collection}:${id}`) as T | undefined,
    put: (collection: string, value: { id: string } & Record<string, unknown>) => {
      items.set(`${collection}:${value.id}`, value);
    },
    delete: (collection: string, id: string) => {
      items.delete(`${collection}:${id}`);
    },
    list: <T>(collection: string) =>
      [...items.entries()].filter(([k]) => k.startsWith(`${collection}:`)).map(([, v]) => v as T),
  };

  const secrets = {
    get: async (k: string) => secretMap.get(k) ?? null,
    set: async (k: string, v: string) => {
      secretMap.set(k, v);
    },
    delete: async (k: string) => {
      secretMap.delete(k);
    },
  };

  const push = createRemotePushService({
    store: store as never,
    secrets: secrets as never,
    crypto: nodeCryptoProvider,
    getHostIdentity: async () => ({
      hostId: 'host-mac-1',
      hostName: 'Test Mac',
    }),
    deliverToGateway: async (payload) => {
      const opened = openPushNotification(nodeCryptoProvider, pushSecret, payload.sealedPayload as SealedPushEnvelope);
      delivered.push({ deepLink: opened.deepLink, kind: opened.kind });
      return {};
    },
  });

  await push.register('dev-iphone-1', {
    platform: 'ios',
    pushToken: 'a'.repeat(64),
    pushSealSecret: encodeBase64Url(pushSecret),
  });

  await push.onRunSettled({
    runId: 'run-bot-1',
    sessionId: 'sess-9',
    entityName: 'Researcher',
    status: 'succeeded',
  });
  await push.onRunSettled({
    runId: 'run-task-1',
    entityName: 'Daily Digest',
    status: 'succeeded',
  });

  assert.equal(delivered.length, 2);
  assert.equal(delivered[0]!.deepLink, 'tidehand://host/host-mac-1/bots/bot-alpha/sessions/sess-9');
  assert.equal(delivered[1]!.deepLink, 'tidehand://host/host-mac-1/flows/task-daily?runId=run-task-1');
  push.close();
});

test('P0-3: HostRouter keeps local remote.* management actions on local desktop host even when a remote host is active', async () => {
  const localCalls: string[] = [];
  const fakePool = {
    getActiveHostId: () => 'remote-host-2',
    getActiveRemoteRpc: () => ({
      invoke: async () => {
        throw new Error('should_not_route_remotely');
      },
    }),
    getActiveRemoteCapabilities: () => new Set<string>(['diff-v1']),
  } as unknown as DesktopRemoteClientPool;

  const router = createHostRouter({
    localInvoke: async (action) => {
      localCalls.push(String(action));
      return { ok: true, value: { handledLocally: true } };
    },
    remoteClients: fakePool,
  });

  const localRemoteActions = [
    'remote.setDeviceEnabled',
    'remote.setHostName',
    'remote.setRelayEnv',
    'remote.stopRelayMigrationBridge',
    'remote.probeRelay',
    'remote.startLocalRelay',
    'remote.stopLocalRelay',
    'remote.cancelPairing',
  ];

  for (const action of localRemoteActions) {
    const res = await router.invoke(action, {});
    assert.equal(res.ok, true, `Expected ${action} to route locally`);
  }
  assert.deepEqual(localCalls, localRemoteActions);
});
