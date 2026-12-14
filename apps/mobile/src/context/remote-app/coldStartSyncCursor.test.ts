import assert from 'node:assert/strict';
import Module from 'node:module';
import test from 'node:test';
import type { RemoteRpcClient } from '@tidehand/remote-protocol';
import { buildWorkspaceMetaPatch, projectMetaSnapshotToMobileState } from '../../features/cache/workspaceCacheBridge';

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

test('fetchHostSnapshotOrLegacy passes cached syncCursor to remote.syncSnapshot and takes 304 fast path without legacy RPCs', async () => {
  const { fetchHostSnapshotOrLegacy } = await import('./hydrateHostSnapshot');
  const invoked: Array<{ action: string; params: Record<string, unknown> }> = [];

  const mockRpc = {
    hasNegotiatedCapability: (cap: string) => cap === 'sync-v1',
    subscribe: async () => {},
    invoke: async (action: string, params: Record<string, unknown>) => {
      invoked.push({ action, params });
      if (action === 'remote.syncSnapshot') {
        return { unchanged: true, revision: 42, aclVersion: 7 };
      }
      throw new Error(`Unexpected legacy RPC on 304 unchanged response: ${action}`);
    },
  } as unknown as RemoteRpcClient;

  const syncCursorByHost = new Map<string, { revision: number; aclVersion: number }>([
    ['host-1', { revision: 42, aclVersion: 7 }],
  ]);

  const res = await fetchHostSnapshotOrLegacy({
    hostId: 'host-1',
    rpc: mockRpc,
    chatCtrl: { listBots: async () => [] } as never,
    flowCtrl: { listOverview: async () => ({ flows: [], schedules: [] }) } as never,
    attCtrl: undefined,
    initialTopics: ['host:status'],
    activeRunCursors: new Map(),
    activeHostId: () => 'host-1',
    syncCursorByHost,
  });

  assert.equal(
    invoked.length,
    1,
    `Expected single remote.syncSnapshot RPC on 304 fast path, got: ${invoked.map((i) => i.action).join(', ')}`,
  );
  assert.equal(invoked[0]?.action, 'remote.syncSnapshot');
  assert.deepEqual(invoked[0]?.params, { sinceRevision: 42, sinceAclVersion: 7 });
  assert.equal(res.hasFreshSnapshot, true);
  assert.equal((res as { unchanged?: boolean }).unchanged, true);
});

test('workspaceCacheBridge round-trips syncRevision and syncAclVersion through meta patch and projection', () => {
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
    syncCursor: { revision: 88, aclVersion: 3 },
  } as Parameters<typeof buildWorkspaceMetaPatch>[0] & { syncCursor?: { revision: number; aclVersion: number } });

  const patchWithCursor = patch as { syncRevision?: number; syncAclVersion?: number };
  assert.equal(patchWithCursor.syncRevision, 88);
  assert.equal(patchWithCursor.syncAclVersion, 3);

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
  } as Parameters<typeof projectMetaSnapshotToMobileState>[0] & { syncRevision?: number; syncAclVersion?: number });

  const hydratedWithCursor = hydrated as { syncCursor?: { revision: number; aclVersion: number } | null };
  assert.deepEqual(hydratedWithCursor.syncCursor, { revision: 88, aclVersion: 3 });
});

test('selectReconnectSnapshotTarget skips snapshot fetches for unsubscribed sessions on reconnect', async () => {
  const mod = (await import('./hydrateHostSnapshot')) as Record<string, unknown>;
  assert.equal(
    typeof mod.selectReconnectSnapshotTarget,
    'function',
    'Expected selectReconnectSnapshotTarget helper in hydrateHostSnapshot.ts',
  );
  const selectTarget = mod.selectReconnectSnapshotTarget as (params: {
    botList: readonly { id: string }[] | null;
    subscribedBotSessions: ReadonlyMap<string, string | undefined>;
    isReconnect: boolean;
  }) => Array<{ botId: string; sessionId?: string }>;

  // On reconnect with no active subscribed views, skip fetching any bot session snapshot.
  const skipped = selectTarget({
    botList: [{ id: 'bot-1' }, { id: 'bot-2' }],
    subscribedBotSessions: new Map(),
    isReconnect: true,
  });
  assert.deepEqual(skipped, []);

  // On reconnect with bot-2/sess-9 subscribed, fetch only bot-2/sess-9 (not bot-1).
  const targeted = selectTarget({
    botList: [{ id: 'bot-1' }, { id: 'bot-2' }],
    subscribedBotSessions: new Map([['bot-2', 'sess-9']]),
    isReconnect: true,
  });
  assert.deepEqual(targeted, [{ botId: 'bot-2', sessionId: 'sess-9' }]);

  // On cold start (non-reconnect) without explicit view subscription yet, warm first bot.
  const coldStart = selectTarget({
    botList: [{ id: 'bot-1' }],
    subscribedBotSessions: new Map(),
    isReconnect: false,
  });
  assert.deepEqual(coldStart, [{ botId: 'bot-1', sessionId: undefined }]);
});
