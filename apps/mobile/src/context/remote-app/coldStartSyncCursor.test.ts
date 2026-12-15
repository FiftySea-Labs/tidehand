import assert from 'node:assert/strict';
import Module from 'node:module';
import test, { after } from 'node:test';
import type { RemoteRpcClient } from '@tidehand/remote-protocol';
import {
  buildWorkspaceMetaPatch,
  projectMetaSnapshotToMobileState,
  type PersistedSyncCursor,
} from '../../features/cache/workspaceCacheBridge';

// Stub native-only modules before dynamically loading hydrateHostSnapshot in pure Node.
type ModuleLoadFn = (request: string, parent: unknown, isMain: boolean) => unknown;
const moduleRuntime = Module as unknown as { _load: ModuleLoadFn };
const originalLoad = moduleRuntime._load;
moduleRuntime._load = function patchedLoad(request: string, parent: unknown, isMain: boolean) {
  if (request === 'expo-modules-core') {
    return { requireOptionalNativeModule: () => null };
  }
  if (request === 'react-native') {
    return {
      Platform: { OS: 'ios' },
      NativeModules: {},
      AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
    };
  }
  if (request === 'expo-constants') {
    return { default: { expoConfig: { version: '0.1.0' } } };
  }
  return originalLoad.call(this, request, parent, isMain);
};

after(() => {
  moduleRuntime._load = originalLoad;
});

test('fetchHostSnapshotOrLegacy passes cached syncCursor + syncEpoch and applies attentions and activeEntityRuns on 304', async () => {
  const { fetchHostSnapshotOrLegacy } = await import('./hydrateHostSnapshot');
  const invoked: Array<{ action: string; params: Record<string, unknown> }> = [];
  const hydratedAttentions: unknown[] = [];

  const mockRpc = {
    hasNegotiatedCapability: (cap: string) => cap === 'sync-v1',
    subscribe: async () => {},
    invoke: async (action: string, params: Record<string, unknown>) => {
      invoked.push({ action, params });
      if (action === 'remote.syncSnapshot') {
        return {
          unchanged: true,
          revision: 42,
          aclVersion: 7,
          syncEpoch: 'epoch-1',
          attentions: [{ id: 'att-live-1', status: 'pending', title: 'Approve command' }],
          activeEntityRuns: [{ entityKind: 'bot', entityId: 'bot-1', runId: 'run-live-9', status: 'running' }],
        };
      }
      throw new Error(`Unexpected legacy RPC on 304 unchanged response: ${action}`);
    },
  } as unknown as RemoteRpcClient;

  const syncCursorByHost = new Map<string, PersistedSyncCursor>([
    ['host-1', { revision: 42, aclVersion: 7, syncEpoch: 'epoch-1' }],
  ]);

  const res = await fetchHostSnapshotOrLegacy({
    hostId: 'host-1',
    rpc: mockRpc,
    chatCtrl: { listBots: async () => [] } as never,
    flowCtrl: { listOverview: async () => ({ flows: [], schedules: [] }) } as never,
    attCtrl: {
      hydrate: (items: unknown[]) => {
        hydratedAttentions.push(...items);
        return items;
      },
    } as never,
    initialTopics: ['host:status'],
    activeRunCursors: new Map(),
    activeHostId: () => 'host-1',
    syncCursorByHost,
    hasLocalWorkspaceState: true,
  });

  assert.equal(invoked.length, 1);
  assert.equal(invoked[0]?.action, 'remote.syncSnapshot');
  assert.deepEqual(invoked[0]?.params, { sinceRevision: 42, sinceAclVersion: 7, sinceEpoch: 'epoch-1' });
  assert.equal(res.hasFreshSnapshot, true);
  assert.equal(res.unchanged, true);
  assert.equal(res.attList?.length, 1);
  assert.equal(hydratedAttentions.length, 1);
  assert.deepEqual([...(res.activeRunIds ?? [])], ['run-live-9']);
});

test('fetchHostSnapshotOrLegacy forces sinceRevision 0 when offline cache is empty or syncEpoch is absent', async () => {
  const { fetchHostSnapshotOrLegacy } = await import('./hydrateHostSnapshot');
  const calls: Array<Record<string, unknown>> = [];

  const mockRpc = {
    hasNegotiatedCapability: (cap: string) => cap === 'sync-v1',
    subscribe: async () => {},
    invoke: async (_action: string, params: Record<string, unknown>) => {
      calls.push(params);
      return {
        unchanged: false,
        revision: 1,
        aclVersion: 0,
        syncEpoch: 'epoch-fresh',
        bots: [{ id: 'bot-1', name: 'Helper' }],
        flows: [],
        schedules: [],
        attentions: [],
        activeEntityRuns: [],
      };
    },
  } as unknown as RemoteRpcClient;

  // Case 1: Empty local workspace state must NEVER send a persisted cursor.
  await fetchHostSnapshotOrLegacy({
    hostId: 'host-empty',
    rpc: mockRpc,
    chatCtrl: { listBots: async () => [] } as never,
    flowCtrl: { listOverview: async () => ({ flows: [], schedules: [] }) } as never,
    attCtrl: undefined,
    initialTopics: ['host:status'],
    activeRunCursors: new Map(),
    activeHostId: () => 'host-empty',
    syncCursorByHost: new Map([['host-empty', { revision: 9, aclVersion: 2, syncEpoch: 'epoch-old' }]]),
    hasLocalWorkspaceState: false,
  });
  assert.deepEqual(calls[0], { sinceRevision: 0, sinceAclVersion: -1 });

  // Case 2: Legacy host cursor without syncEpoch must NEVER request cold-start 304.
  await fetchHostSnapshotOrLegacy({
    hostId: 'host-legacy',
    rpc: mockRpc,
    chatCtrl: { listBots: async () => [] } as never,
    flowCtrl: { listOverview: async () => ({ flows: [], schedules: [] }) } as never,
    attCtrl: undefined,
    initialTopics: ['host:status'],
    activeRunCursors: new Map(),
    activeHostId: () => 'host-legacy',
    syncCursorByHost: new Map([['host-legacy', { revision: 12, aclVersion: 1 }]]),
    hasLocalWorkspaceState: true,
  });
  assert.deepEqual(calls[1], { sinceRevision: 0, sinceAclVersion: -1 });
});

test('workspaceCacheBridge round-trips syncRevision, syncAclVersion, and syncEpoch and rejects cursor without syncEpoch', () => {
  const patch = buildWorkspaceMetaPatch({
    bots: [{ id: 'bot-1', name: 'Helper' }],
    botGroups: [],
    flowGroups: [],
    sidebarPrefs: null,
    groupChats: [],
    flows: [],
    schedules: [],
    effectiveAcl: null,
    hostCapabilities: new Set(['sync-v1']),
    hostSummary: { botCount: 1, flowCount: 0 },
    inboxSnapshot: null,
    language: 'en',
    syncCursor: { revision: 88, aclVersion: 3, syncEpoch: 'epoch-88' },
  });

  assert.equal(patch.syncRevision, 88);
  assert.equal(patch.syncAclVersion, 3);
  assert.equal(patch.syncEpoch, 'epoch-88');

  const hydrated = projectMetaSnapshotToMobileState({
    hostId: 'host-1',
    savedAt: 1_760_000_000_000,
    bots: [{ id: 'bot-1', name: 'Helper' }],
    botGroups: [],
    flowGroups: [],
    sidebarPrefs: null,
    groupChats: [],
    flows: [],
    schedules: [],
    hostMeta: null,
    inboxSnapshot: null,
    syncRevision: 88,
    syncAclVersion: 3,
    syncEpoch: 'epoch-88',
  });
  assert.deepEqual(hydrated.syncCursor, { revision: 88, aclVersion: 3, syncEpoch: 'epoch-88' });

  // Missing syncEpoch must not produce a cold-start 304 cursor.
  const withoutEpoch = projectMetaSnapshotToMobileState({
    hostId: 'host-1',
    savedAt: 1_760_000_000_000,
    bots: [{ id: 'bot-1', name: 'Helper' }],
    botGroups: [],
    flowGroups: [],
    sidebarPrefs: null,
    groupChats: [],
    flows: [],
    schedules: [],
    hostMeta: null,
    inboxSnapshot: null,
    syncRevision: 88,
    syncAclVersion: 3,
  });
  assert.equal(withoutEpoch.syncCursor, null);
});

test('registerActiveBotViewSession uses per-bot stack so popping an overlay restores the underlying session', async () => {
  const { registerActiveBotViewSession, getSubscribedBotSessionsSnapshot, selectReconnectSnapshotTarget } =
    await import('./hydrateHostSnapshot');

  const releaseA = registerActiveBotViewSession('bot-stack', 'sess-a');
  const releaseB = registerActiveBotViewSession('bot-stack', 'sess-b');

  assert.equal(getSubscribedBotSessionsSnapshot().get('bot-stack'), 'sess-b');

  // Popping the top screen restores sess-a instead of leaving stale sess-b or deleting bot-stack.
  releaseB();
  assert.equal(getSubscribedBotSessionsSnapshot().get('bot-stack'), 'sess-a');

  // Idempotent double-dispose must not remove sess-a.
  releaseB();
  assert.equal(getSubscribedBotSessionsSnapshot().get('bot-stack'), 'sess-a');

  releaseA();
  assert.equal(getSubscribedBotSessionsSnapshot().has('bot-stack'), false);

  // Verify selectReconnectSnapshotTarget behavior.
  assert.deepEqual(
    selectReconnectSnapshotTarget({
      botList: [{ id: 'bot-1' }, { id: 'bot-2' }],
      subscribedBotSessions: new Map(),
      isReconnect: true,
    }),
    [],
  );
  assert.deepEqual(
    selectReconnectSnapshotTarget({
      botList: [{ id: 'bot-1' }, { id: 'bot-2' }],
      subscribedBotSessions: new Map([['bot-2', 'sess-9']]),
      isReconnect: true,
    }),
    [{ botId: 'bot-2', sessionId: 'sess-9' }],
  );
  assert.deepEqual(
    selectReconnectSnapshotTarget({
      botList: [{ id: 'bot-1' }],
      subscribedBotSessions: new Map(),
      isReconnect: false,
    }),
    [{ botId: 'bot-1', sessionId: undefined }],
  );
});

test('registerActiveGroupViewSession maintains per-group LIFO view stacks for reconnect and foreground sync', async () => {
  const { registerActiveGroupViewSession, getSubscribedGroupSessionsSnapshot } = await import('./hydrateHostSnapshot');

  const releaseA = registerActiveGroupViewSession('grp-sync', 'gsess-a');
  assert.equal(getSubscribedGroupSessionsSnapshot().get('grp-sync'), 'gsess-a');

  const releaseB = registerActiveGroupViewSession('grp-sync', 'gsess-b');
  assert.equal(getSubscribedGroupSessionsSnapshot().get('grp-sync'), 'gsess-b');

  releaseB();
  assert.equal(getSubscribedGroupSessionsSnapshot().get('grp-sync'), 'gsess-a');

  releaseB();
  assert.equal(getSubscribedGroupSessionsSnapshot().get('grp-sync'), 'gsess-a');

  releaseA();
  assert.equal(getSubscribedGroupSessionsSnapshot().has('grp-sync'), false);
});
