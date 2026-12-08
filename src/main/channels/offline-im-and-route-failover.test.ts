import assert from 'node:assert/strict';
import test from 'node:test';
import { HostError, type Item, type Run, type Runs, type Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { resolve, TABLE as MODEL_TABLE } from '../models/routes';
import type { Connection, Model, OwnedSession, Route } from '../models/types';
import { createRemoteDeviceStore, REMOTE_DEVICES_TABLE } from '../remote/devices';
import { createRemoteGateway, type RemoteDeviceContext } from '../remote/gateway';
import { createAccessRevisionTracker } from '../remote/peer-access-revision';
import { createChannels } from './index';
import { classifyImFailure, extractImErrorCode, formatImFailureNotice } from './offline-error-helpers';
import type { ChannelDriver, ChannelDriverCallbacks, ChannelRecord } from './types';

function createMemoryStore(): Store {
  let records = new Map<string, Map<string, Item>>();
  return {
    get<T extends Item>(scope: string, id: string) {
      return structuredClone(records.get(scope)?.get(id)) as T | undefined;
    },
    list<T extends Item>(scope: string) {
      return structuredClone([...(records.get(scope)?.values() ?? [])]) as T[];
    },
    put<T extends Item>(scope: string, item: T) {
      const rows = records.get(scope) ?? new Map();
      rows.set(item.id, structuredClone(item));
      records.set(scope, rows);
      return item;
    },
    remove(scope, id) {
      records.get(scope)?.delete(id);
    },
    transaction<T>(write: () => T) {
      const backup = structuredClone(records);
      try {
        return write();
      } catch (err) {
        records = backup;
        throw err;
      }
    },
  };
}

function seedConnectionAndModel(
  store: Store,
  params: {
    id: string;
    name: string;
    kind?: Connection['kind'];
    enabled?: boolean;
    disconnected?: boolean;
    modelId: string;
    modelKey?: string;
  },
): { connection: Connection; model: Model } {
  const connection: Connection = {
    id: params.id,
    version: 1,
    name: params.name,
    kind: params.kind ?? 'pi',
    enabled: params.enabled ?? true,
    disconnected: params.disconnected ?? false,
    identityEpoch: 1,
    configStatus: 'passed',
    catalogStatus: 'passed',
    authStatus: 'passed',
  };
  const model: Model = {
    id: `${params.id}:${params.modelId}`,
    connectionId: params.id,
    identityEpoch: 1,
    modelId: params.modelId,
    modelKey: params.modelKey ?? `provider/${params.modelId}`,
    name: params.modelId,
    source: 'catalog',
    available: true,
    verified: true,
    tools: true,
    efforts: [],
  };
  store.put(MODEL_TABLE.connection, connection);
  store.put(MODEL_TABLE.model, model);
  return { connection, model };
}

test('formatImFailureNotice translates raw technical error codes into concise localized EN and zh-CN IM copy', () => {
  const codes = [
    'HOST_OFFLINE',
    'MODEL_PROVIDER_FAILED',
    'MODEL_UNAVAILABLE',
    'CONNECTION_DISABLED',
    'CONNECTION_AUTH_REQUIRED',
    'MODEL_RATE_LIMITED',
    'MODEL_PROTOCOL_TIMEOUT',
    'MODEL_ACCESS_REVOKED',
    'UNEXPECTED_INTERNAL_TRACE_999',
  ];

  for (const code of codes) {
    const enNotice = formatImFailureNotice({ error: code, locale: 'en' });
    const zhNotice = formatImFailureNotice({ error: code, locale: 'zh-CN' });
    assert.ok(enNotice.length > 10, `EN notice should be non-empty for ${code}`);
    assert.ok(zhNotice.length > 8, `zh-CN notice should be non-empty for ${code}`);
    // Never expose raw internal SCREAMING_SNAKE_CASE error codes to IM users.
    assert.equal(enNotice.includes(code), false, `EN notice must not leak raw code ${code}`);
    assert.equal(zhNotice.includes(code), false, `zh-CN notice must not leak raw code ${code}`);
  }

  assert.equal(extractImErrorCode(new HostError('HOST_OFFLINE')), 'HOST_OFFLINE');
  assert.equal(extractImErrorCode('[MODEL_PROTOCOL_TIMEOUT] upstream timed out'), 'MODEL_PROTOCOL_TIMEOUT');
  assert.equal(extractImErrorCode('ERROR: HOST_OFFLINE'), 'HOST_OFFLINE');
  assert.equal(extractImErrorCode('HTTP 503 [MODEL_PROVIDER_FAILED]'), 'MODEL_PROVIDER_FAILED');
  assert.equal(extractImErrorCode('GATEWAY_WRAPPER caused MODEL_RATE_LIMITED'), 'MODEL_RATE_LIMITED');
  assert.equal(extractImErrorCode({ error: { code: 'CONNECTION_AUTH_REQUIRED' } }), 'CONNECTION_AUTH_REQUIRED');
  assert.equal(classifyImFailure('ERROR: HOST_OFFLINE'), 'host_offline');
  assert.equal(classifyImFailure('HTTP 503 [MODEL_PROVIDER_FAILED]'), 'provider_failed');
  assert.equal(classifyImFailure({ error: { code: 'CONNECTION_AUTH_REQUIRED' } }), 'auth_required');
  assert.equal(classifyImFailure('MODEL_RATE_LIMITED'), 'rate_limited');
  assert.equal(classifyImFailure('CONNECTION_AUTH_REQUIRED'), 'auth_required');
  assert.equal(classifyImFailure('CONNECTION_DISABLED'), 'connection_disabled');
  assert.match(formatImFailureNotice({ error: 'HOST_OFFLINE', locale: 'en' }), /offline/i);
  assert.match(formatImFailureNotice({ error: 'HOST_OFFLINE', locale: 'zh-CN' }), /离线/);
  assert.match(formatImFailureNotice({ error: 'MODEL_RATE_LIMITED', locale: 'zh-CN' }), /额度|频率/);
});

test('createChannels replies with localized EN and zh-CN offline/provider notices on start and run failures', async () => {
  const store = createMemoryStore();
  store.put(STORE_TABLES.settings, { id: 'desktop', language: 'zh-CN' });
  const secretBox = new Map<string, string>([['sec-ch-1', JSON.stringify({ botToken: 'token-12345678' })]]);
  const secrets = {
    async get(key: string) {
      return secretBox.get(key);
    },
    async set(key: string, value: string) {
      secretBox.set(key, value);
    },
    async remove(key: string) {
      secretBox.delete(key);
    },
  };

  let callbacks: ChannelDriverCallbacks | undefined;
  const sentTexts: string[] = [];
  const driver: ChannelDriver = {
    async start(_creds, _opts, cb) {
      callbacks = cb;
      return {};
    },
    async stop() {},
    async sendText(_chatId, body) {
      sentTexts.push(body);
      return { messageId: `out-${sentTexts.length}` };
    },
    async sendApprovalCard() {
      return {};
    },
  };

  const settledRuns = new Map<string, Run>();
  const runs = {
    get: (id: string) => settledRuns.get(id),
    wait: async (id: string) => settledRuns.get(id)!,
    cancel: () => {},
  } as unknown as Runs;

  let startMode: 'throw_offline' | 'run_failed' = 'throw_offline';
  const channels = createChannels(
    store,
    runs,
    secrets,
    {
      submitBotMessage() {
        if (startMode === 'throw_offline') {
          throw new HostError('HOST_OFFLINE');
        }
        const failedRun: Run = {
          id: 'run-fail-1',
          status: 'failed',
          error: 'MODEL_PROVIDER_FAILED',
          text: '',
          createdAt: Date.now(),
          request: {
            executor: { kind: 'bot', id: 'bot-1' },
            target: { sessionId: 'sess-1' },
            origin: { kind: 'channel', channelId: 'ch-1', chatId: 'chat-1' },
          },
        } as unknown as Run;
        settledRuns.set(failedRun.id, failedRun);
        return { runId: failedRun.id, sessionId: 'sess-1', messageId: 'msg-1' };
      },
      respondAttention: () => {},
      getAttention: () => undefined,
    },
    () => driver,
  );

  const channel: ChannelRecord = {
    id: 'ch-1',
    version: 1,
    name: 'Test Telegram',
    platform: 'telegram',
    enabled: true,
    status: 'idle',
    secretRef: 'sec-ch-1',
    defaultBotId: 'bot-1',
    ownerUserId: 'u-1',
    ownerDmChatId: 'chat-1',
    allowedUsers: [],
    groupPolicy: 'disabled',
    groupBotOverrides: {},
    pushSchedules: false,
    pushFollowUps: false,
    secretNames: ['botToken'],
    bindingEpoch: '1',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  store.put(STORE_TABLES.channels, channel);
  await channels.startAll();
  assert.ok(callbacks);

  // 1. Start-phase failure with zh-CN host locale -> localized offline notice (no raw code).
  await callbacks!.onMessage({
    channelId: 'ch-1',
    platform: 'telegram',
    chatType: 'dm',
    chatId: 'chat-1',
    messageId: 'in-1',
    senderId: 'u-1',
    mentionedBot: false,
    text: 'Check server status',
  });
  assert.equal(sentTexts.length, 1);
  assert.match(sentTexts[0]!, /离线/);
  assert.equal(sentTexts[0]!.includes('HOST_OFFLINE'), false);

  // 2. Switch host locale to EN and simulate settled run failure -> localized provider notice.
  store.put(STORE_TABLES.settings, { id: 'desktop', language: 'en' });
  startMode = 'run_failed';
  await callbacks!.onMessage({
    channelId: 'ch-1',
    platform: 'telegram',
    chatType: 'dm',
    chatId: 'chat-1',
    messageId: 'in-2',
    senderId: 'u-1',
    mentionedBot: false,
    text: 'Summarize today',
  });
  // Flush settled run promise chain.
  await new Promise((resolveTick) => setTimeout(resolveTick, 20));
  assert.equal(sentTexts.length, 2);
  assert.match(sentTexts[1]!, /temporarily unavailable/i);
  assert.equal(sentTexts[1]!.includes('MODEL_PROVIDER_FAILED'), false);
});

test('smart routes skip offline/revoked/disabled candidates and fail over while pinned direct connections stay fail-closed', () => {
  const store = createMemoryStore();
  seedConnectionAndModel(store, {
    id: 'conn-primary',
    name: 'Primary Host',
    kind: 'codex',
    modelId: 'gpt-5',
    modelKey: 'openai/gpt-5',
  });
  seedConnectionAndModel(store, {
    id: 'conn-backup',
    name: 'Backup Host',
    kind: 'claude',
    modelId: 'claude-sonnet',
    modelKey: 'openai/gpt-5',
  });

  const smartModelRoute: Route = {
    id: 'route-smart',
    version: 1,
    name: 'Smart Route',
    kind: 'modelRoute',
    strategy: 'order',
    enabled: true,
    autoFallback: true,
    candidates: [
      { connectionId: 'conn-primary', modelId: 'gpt-5', enabled: true },
      { connectionId: 'conn-backup', modelId: 'claude-sonnet', enabled: true },
    ],
  };
  const providerPoolRoute: Route = {
    id: 'route-provider',
    version: 1,
    name: 'Provider Pool',
    kind: 'providerRoute',
    strategy: 'order',
    enabled: true,
    autoFallback: true,
    candidates: [
      { connectionId: 'conn-primary', enabled: true },
      { connectionId: 'conn-backup', enabled: true },
    ],
  };
  store.put(MODEL_TABLE.route, smartModelRoute);
  store.put(MODEL_TABLE.route, providerPoolRoute);

  // 1. Smart modelRoute automatically fails over to healthy backup when primary is offline.
  const offlineRes = resolve(
    store,
    { kind: 'modelRoute', routeId: 'route-smart' },
    { unavailableConnectionIds: new Set(['conn-primary']) },
  );
  assert.equal(offlineRes.picked, JSON.stringify(['conn-backup', 'claude-sonnet']));
  const pickedBackup = offlineRes.candidates.find((c) => c.connectionId === 'conn-backup');
  const skippedPrimary = offlineRes.candidates.find((c) => c.connectionId === 'conn-primary');
  assert.equal(pickedBackup?.status, 'eligible');
  assert.equal(skippedPrimary?.status, 'ineligible');
  assert.equal(skippedPrimary?.reason, 'HOST_OFFLINE');

  // 2. Smart providerRoute skips revoked primary and fails over even when previous session was on primary.
  const previous: OwnedSession = {
    id: 'hs-1',
    connectionId: 'conn-primary',
    identityEpoch: 1,
    modelId: 'gpt-5',
    fingerprint: 'fp',
    handle: 'h1',
  };
  const revokedRes = resolve(
    store,
    { kind: 'providerRoute', routeId: 'route-provider', modelKey: 'openai/gpt-5' },
    { previous, preferPrevious: true, revokedConnectionIds: new Set(['conn-primary']) },
  );
  assert.equal(revokedRes.picked, JSON.stringify(['conn-backup', null]));
  assert.equal(revokedRes.candidates.find((c) => c.connectionId === 'conn-primary')?.reason, 'MODEL_ACCESS_REVOKED');

  // 3. Single explicitly pinned direct connection stays strictly FAIL-CLOSED when offline or revoked!
  const pinnedOffline = resolve(
    store,
    { kind: 'direct', connectionId: 'conn-primary', modelId: 'gpt-5' },
    { unavailableConnectionIds: new Set(['conn-primary']) },
  );
  assert.equal(pinnedOffline.picked, undefined);
  assert.equal(pinnedOffline.candidates.length, 1);
  assert.equal(pinnedOffline.candidates[0]!.connectionId, 'conn-primary');
  assert.equal(pinnedOffline.candidates[0]!.status, 'ineligible');
  assert.equal(pinnedOffline.candidates[0]!.reason, 'HOST_OFFLINE');

  const pinnedRevoked = resolve(
    store,
    { kind: 'direct', connectionId: 'conn-primary', modelId: 'gpt-5' },
    { revokedConnectionIds: new Set(['conn-primary']) },
  );
  assert.equal(pinnedRevoked.picked, undefined);
  assert.equal(pinnedRevoked.candidates[0]!.reason, 'MODEL_ACCESS_REVOKED');

  // 4. strict_always_ask and allowFreshRoute: false MUST NEVER be bypassed when primary is unavailable!
  const strictOfflineRes = resolve(
    store,
    { kind: 'modelRoute', routeId: 'route-smart' },
    { unavailableConnectionIds: new Set(['conn-primary']), handoffPolicy: 'strict_always_ask' },
  );
  assert.equal(strictOfflineRes.candidates.find((c) => c.connectionId === 'conn-backup')?.status, 'needs_handoff');

  const disallowFreshRes = resolve(
    store,
    { kind: 'modelRoute', routeId: 'route-smart' },
    { unavailableConnectionIds: new Set(['conn-primary']), allowFreshRoute: false },
  );
  assert.equal(disallowFreshRes.candidates.find((c) => c.connectionId === 'conn-backup')?.status, 'needs_handoff');
});

test('AccessRevisionTracker invalidates cache and discards stale in-flight models.list on peer revocation', async () => {
  const store = createMemoryStore();
  const accessRevisions = createAccessRevisionTracker();
  const devices = createRemoteDeviceStore(store, Date.now, accessRevisions);

  devices.admitDevice({
    deviceId: 'peer-1',
    name: 'Peer Phone',
    platform: 'ios',
    publicKey: 'pk-peer-1',
  });

  // Partitioned cache returns value while revision matches, then invalidates immediately on disable/revoke.
  const catalogCache = accessRevisions.createPartitionedCache<{ models: string[] }>();
  const initialRev = accessRevisions.getRevision('peer-1');
  assert.equal(catalogCache.set('peer-1', { models: ['gpt-5'] }, initialRev), true);
  assert.deepEqual(catalogCache.get('peer-1'), { models: ['gpt-5'] });

  // Test runGuardedRead discards slow in-flight read when peer is revoked mid-flight.
  let releaseGuardedRead!: (v: string[]) => void;
  const guardedPromise = accessRevisions.runGuardedRead(
    'peer-1',
    () =>
      new Promise<string[]>((resolveRead) => {
        releaseGuardedRead = resolveRead;
      }),
  );
  accessRevisions.markDisabled('peer-1');
  assert.equal(catalogCache.get('peer-1'), undefined);
  releaseGuardedRead(['stale-model']);
  const guardedOutcome = await guardedPromise;
  assert.equal(guardedOutcome.fresh, false);
  assert.equal(guardedOutcome.value, undefined);

  // Re-enable peer and verify gateway discards slow in-flight `models.list` on revocation!
  devices.setDeviceEnabled('peer-1', true);
  let invokeCount = 0;
  let releaseModelsList!: () => void;
  const gateway = createRemoteGateway({
    store,
    hostVersion: '0.1.0',
    getHostIdentity: async () => ({ hostId: 'host-local', hostName: 'Local Mac' }),
    isEnabled: () => true,
    accessRevisions,
    invokeHostAction: async (action) => {
      invokeCount += 1;
      if (action === 'models.list') {
        await new Promise<void>((resolveWait) => {
          releaseModelsList = resolveWait;
        });
        return {
          ok: true,
          value: {
            connections: [{ id: 'c1', name: 'Primary', enabled: true }],
            models: [{ id: 'm1', modelId: 'gpt-5', connectionId: 'c1', available: true }],
            routes: [],
          },
        };
      }
      return { ok: true, value: {} };
    },
  });

  const peerDevice: RemoteDeviceContext = {
    deviceId: 'peer-1',
    deviceName: 'Peer Phone',
    platform: 'ios',
    clientKind: 'mobile',
    transportMode: 'lan',
  };

  // Start `models.list` while peer-1 is active.
  const inflight = gateway.dispatchInvoke(peerDevice, 'models.list', {});
  await Promise.resolve();
  // Revoke peer-1 while `models.list` is still in flight!
  devices.revokeDevice('peer-1');
  assert.equal(store.get<{ id: string; status: string }>(REMOTE_DEVICES_TABLE, 'peer-1')?.status, 'revoked');
  assert.equal(accessRevisions.isPeerRevoked('peer-1'), true);

  // Slow host response arrives AFTER revocation -> gateway MUST discard it with DEVICE_REVOKED!
  releaseModelsList();
  const staleRes = await inflight;
  assert.equal(staleRes.ok, false);
  if (!staleRes.ok) {
    assert.equal(staleRes.error.code, 'DEVICE_REVOKED');
  }

  // Any subsequent `models.list` call is rejected immediately before touching host actions.
  const countBefore = invokeCount;
  const afterRes = await gateway.dispatchInvoke(peerDevice, 'models.list', {});
  assert.equal(afterRes.ok, false);
  if (!afterRes.ok) {
    assert.equal(afterRes.error.code, 'DEVICE_REVOKED');
  }
  assert.equal(invokeCount, countBefore);

  // Revoking Peer B must NOT invalidate Peer A's unrelated in-flight RPC, while global ACL/disconnectAll DOES.
  devices.admitDevice({ deviceId: 'peer-a', name: 'Phone A', platform: 'ios', publicKey: 'pk-a' });
  devices.admitDevice({ deviceId: 'peer-b', name: 'Phone B', platform: 'ios', publicKey: 'pk-b' });
  const revABefore = accessRevisions.getRevision('peer-a');
  devices.revokeDevice('peer-b');
  assert.equal(accessRevisions.getRevision('peer-a'), revABefore);
  assert.equal(accessRevisions.isCurrent('peer-a', revABefore), true);

  // Global ACL change (`notifyAclChanged`) or `disconnectAllDevices` bumps globalAclRevision and invalidates Peer A.
  gateway.notifyAclChanged('member-deleted');
  assert.equal(accessRevisions.isCurrent('peer-a', revABefore), false);
  const revAAfterAcl = accessRevisions.getRevision('peer-a');
  gateway.disconnectAllDevices();
  assert.equal(accessRevisions.isCurrent('peer-a', revAAfterAcl), false);
});
