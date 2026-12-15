import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { STORE_TABLES } from '../../shared/store-tables';
import { openWorkspace } from '../storage/sqlite';
import { buildPresetPrincipalPolicy, OWNER_PRINCIPAL_ID, REMOTE_PRINCIPALS_TABLE } from '../remote/acl';
import { createRemoteGateway } from '../remote/gateway';
import {
  collectActiveEntityRuns,
  countUnreadForBotPrincipal,
  enrichBotsList,
  enrichFlowsList,
  enrichGroupChatsList,
} from './entity-list-enrichment';
import { buildFlowSwitchOfferItem, collectGroupAndScheduleRunFailures } from './inbox-group-and-flow-failures';
import type { InboxSourceContext } from './inbox-types';
import type { Item, Run, Store } from '../../shared/host';

function createMemoryStore(): Store {
  const tables = new Map<string, Map<string, Item>>();
  const tableOf = (scope: string) => {
    let map = tables.get(scope);
    if (!map) {
      map = new Map();
      tables.set(scope, map);
    }
    return map;
  };
  return {
    get: <T extends Item>(scope: string, id: string) => tableOf(scope).get(id) as T | undefined,
    list: <T extends Item>(scope: string) => [...tableOf(scope).values()] as T[],
    put: <T extends Item>(scope: string, item: T) => {
      tableOf(scope).set(item.id, item);
      return item;
    },
    delete: (scope: string, id: string) => {
      tableOf(scope).delete(id);
    },
    transaction: <T>(fn: () => T) => fn(),
  } as unknown as Store;
}

describe('entity-list-enrichment & group/flow inbox failures', () => {
  it('enriches bots.list with M18 principal ACL isolation (owner vs chat_shared vs chat_isolated vs unknown)', () => {
    const store = createMemoryStore();
    const sharedPolicy = {
      ...buildPresetPrincipalPolicy('family', 'member-shared', 'Shared Member', 1_000, 1),
      bots: { defaultMode: 'none' as const, grants: { 'bot-1': 'chat_shared' as const } },
    };
    const isolatedPolicy = {
      ...buildPresetPrincipalPolicy('family', 'member-isolated', 'Isolated Member', 1_000, 1),
      bots: { defaultMode: 'none' as const, grants: { 'bot-1': 'chat_isolated' as const } },
    };
    store.put(REMOTE_PRINCIPALS_TABLE, sharedPolicy);
    store.put(REMOTE_PRINCIPALS_TABLE, isolatedPolicy);

    store.put(STORE_TABLES.bot_sessions, {
      id: 'sess-owner-priv',
      version: 1,
      botId: 'bot-1',
      purpose: 'chat',
      visibility: 'private',
      ownerPrincipalId: OWNER_PRINCIPAL_ID,
      lastAssistantMessageAt: 2_000,
      lastReadAt: 1_000,
      updatedAt: 2_000,
    });
    store.put(STORE_TABLES.messages, {
      id: 'msg-priv',
      version: 1,
      botId: 'bot-1',
      sessionId: 'sess-owner-priv',
      role: 'assistant',
      text: '## Secret Owner Note\nPrivate **content** here',
      createdAt: 2_000,
    });
    store.put(STORE_TABLES.bot_sessions, {
      id: 'sess-shared',
      version: 1,
      botId: 'bot-1',
      purpose: 'chat',
      visibility: 'shared',
      ownerPrincipalId: OWNER_PRINCIPAL_ID,
      lastAssistantMessageAt: 1_500,
      readByPrincipal: { 'member-shared': 1_600 },
      updatedAt: 1_500,
    });
    store.put(STORE_TABLES.messages, {
      id: 'msg-shared',
      version: 1,
      botId: 'bot-1',
      sessionId: 'sess-shared',
      role: 'assistant',
      text: 'Shared [update](https://example.com)',
      createdAt: 1_500,
    });
    store.put(STORE_TABLES.bot_sessions, {
      id: 'sess-iso-own',
      version: 1,
      botId: 'bot-1',
      purpose: 'chat',
      visibility: 'private',
      ownerPrincipalId: 'member-isolated',
      lastAssistantMessageAt: 1_200,
      readByPrincipal: {},
      updatedAt: 1_200,
    });
    store.put(STORE_TABLES.messages, {
      id: 'msg-iso-own',
      version: 1,
      botId: 'bot-1',
      sessionId: 'sess-iso-own',
      role: 'assistant',
      text: 'Own isolated reply',
      createdAt: 1_200,
    });

    const ownerView = enrichBotsList(store, [{ id: 'bot-1', updatedAt: 500 }], OWNER_PRINCIPAL_ID);
    assert.equal(ownerView[0]?.unreadCount, 3);
    assert.equal(ownerView[0]?.lastActivityAt, 2_000);
    assert.equal(ownerView[0]?.lastMessagePreview, 'Secret Owner Note Private content here');

    const sharedView = enrichBotsList(store, [{ id: 'bot-1', updatedAt: 500 }], 'member-shared');
    assert.equal(sharedView[0]?.unreadCount, 0);
    assert.equal(sharedView[0]?.lastActivityAt, 1_500);
    assert.equal(sharedView[0]?.lastMessagePreview, 'Shared update');

    // M18 chat_isolated principal MUST NOT see shared or owner-private sessions, only its own
    const isolatedView = enrichBotsList(store, [{ id: 'bot-1', updatedAt: 500 }], 'member-isolated');
    assert.equal(isolatedView[0]?.unreadCount, 1);
    assert.equal(isolatedView[0]?.lastActivityAt, 1_200);
    assert.equal(isolatedView[0]?.lastMessagePreview, 'Own isolated reply');
    assert.equal(countUnreadForBotPrincipal(store, 'bot-1', 'member-isolated'), 1);

    // Unknown principal fails closed
    const unknownView = enrichBotsList(store, [{ id: 'bot-1', updatedAt: 500 }], 'member-unknown');
    assert.equal(unknownView[0]?.unreadCount, 0);
    assert.equal(unknownView[0]?.lastMessagePreview, undefined);
  });

  it('gateway.dispatchInvoke injects authoritative origin for bots.list, bots.get, and groupChats.list', async () => {
    const store = createMemoryStore();
    const guestPolicy = {
      ...buildPresetPrincipalPolicy('family', 'guest-1', 'Guest', 1_000, 1),
      bots: { defaultMode: 'none' as const, grants: { 'bot-1': 'chat_isolated' as const } },
      groups: { defaultMode: 'none' as const, grants: { 'gc-1': 'chat_isolated' as const } },
    };
    store.put(REMOTE_PRINCIPALS_TABLE, guestPolicy);
    store.put(STORE_TABLES.bot_sessions, {
      id: 'sess-owner',
      version: 1,
      botId: 'bot-1',
      purpose: 'chat',
      visibility: 'private',
      ownerPrincipalId: OWNER_PRINCIPAL_ID,
      lastAssistantMessageAt: 5_000,
      lastReadAt: 1_000,
      updatedAt: 5_000,
    });
    store.put(STORE_TABLES.messages, {
      id: 'm-owner',
      version: 1,
      botId: 'bot-1',
      sessionId: 'sess-owner',
      role: 'assistant',
      text: 'TOP SECRET OWNER MESSAGE',
      createdAt: 5_000,
    });
    store.put(STORE_TABLES.group_sessions, {
      id: 'gs-owner',
      version: 1,
      groupChatId: 'gc-1',
      visibility: 'shared',
      ownerPrincipalId: OWNER_PRINCIPAL_ID,
      lastBotMessageAt: 5_000,
      lastReadAt: 1_000,
      updatedAt: 5_000,
    });
    store.put(STORE_TABLES.group_messages, {
      id: 'gm-owner',
      version: 1,
      groupChatId: 'gc-1',
      groupSessionId: 'gs-owner',
      sender: { kind: 'bot', botId: 'bot-1', displayName: 'Bot' },
      text: 'SHARED GROUP NOTE',
      createdAt: 5_000,
    });

    const observedOrigins: Record<string, unknown> = {};
    const gateway = createRemoteGateway({
      store,
      hostVersion: '0.1.6',
      getHostIdentity: async () => ({ hostId: 'host-test', hostName: 'Test Mac' }),
      isEnabled: () => true,
      invokeHostAction: async (action, input) => {
        observedOrigins[action] = input?.origin;
        const pid = (input?.origin as { principalId?: string } | undefined)?.principalId;
        if (action === 'bots.list') {
          return { ok: true, value: enrichBotsList(store, [{ id: 'bot-1', name: 'Bot', updatedAt: 500 }], pid) };
        }
        if (action === 'groupChats.list') {
          return {
            ok: true,
            value: enrichGroupChatsList(
              store,
              [{ id: 'gc-1', name: 'Grp', memberBotIds: ['bot-1'], updatedAt: 500, lastActivityAt: 500 }],
              pid,
            ),
          };
        }
        return { ok: true, value: {} };
      },
    });

    const guestDevice = {
      deviceId: 'dev-guest',
      deviceName: 'iPhone',
      platform: 'ios',
      principalId: 'guest-1',
      capabilities: new Set(['group-chat-v1', 'bot-groups-v1', 'unified-inbox-v1']),
    };
    const botsRes = await gateway.dispatchInvoke(guestDevice, 'bots.list', {});
    assert.equal(botsRes.ok, true);
    assert.equal((observedOrigins['bots.list'] as { principalId?: string })?.principalId, 'guest-1');
    const botRows = botsRes.ok ? (botsRes.value as Array<{ unreadCount?: number; lastMessagePreview?: string }>) : [];
    assert.equal(botRows[0]?.unreadCount, 0);
    assert.equal(botRows[0]?.lastMessagePreview, undefined);

    const groupsRes = await gateway.dispatchInvoke(guestDevice, 'groupChats.list', {});
    assert.equal(groupsRes.ok, true);
    assert.equal((observedOrigins['groupChats.list'] as { principalId?: string })?.principalId, 'guest-1');
    const groupRows = groupsRes.ok
      ? (groupsRes.value as Array<{ unreadCount?: number; lastMessagePreview?: string }>)
      : [];
    assert.equal(groupRows[0]?.unreadCount, 0);
    assert.equal(groupRows[0]?.lastMessagePreview, undefined);
  });

  it('enriches flows.list with DAG stepResults progress (not tool-call count) and activeEntityRuns', () => {
    const store = createMemoryStore();
    store.put(STORE_TABLES.flows, {
      id: 'flow-1',
      version: 1,
      name: 'Release',
      steps: [{ id: 's1' }, { id: 's2' }, { id: 's3' }],
    });
    const activeRun: Run = {
      id: 'run-1',
      version: 1,
      status: 'running',
      createdAt: 5_000,
      updatedAt: 5_500,
      request: {
        id: 'req-1',
        trigger: 'flow_manual',
        executor: { kind: 'flow', id: 'flow-1' },
        target: {},
      },
      // 4 tool calls inside step 2 must NOT inflate 3-step Flow progress to 3/3
      steps: [
        { id: 't1', name: 'read', status: 'confirmed' },
        { id: 't2', name: 'grep', status: 'confirmed' },
        { id: 't3', name: 'fetch', status: 'confirmed' },
        { id: 't4', name: 'publish', status: 'running' },
      ],
      result: {
        stepResults: {
          s1: { status: 'succeeded' },
          s2: { status: 'running' },
        },
      },
    } as unknown as Run;
    store.put(STORE_TABLES.runs, activeRun);

    const enriched = enrichFlowsList(store, [{ id: 'flow-1', steps: [{}, {}, {}] }]);
    assert.equal(enriched[0]?.latestRunStatus, 'running');
    assert.equal(enriched[0]?.activeRunStatus, 'running');
    assert.equal(enriched[0]?.activeStepProgress, '2/3');
    assert.equal(enriched[0]?.latestRunId, 'run-1');

    const active = collectActiveEntityRuns(store);
    assert.equal(active.length, 1);
    assert.equal(active[0]?.entityKind, 'flow');
    assert.equal(active[0]?.stepIndex, 2);
    assert.equal(active[0]?.stepCount, 3);
    assert.equal(active[0]?.activeToolLabel, 'publish');
  });

  it('enriches groupChats.list with unauthorized-member-bot filtering and collects group/schedule failures & flow switch offers', () => {
    const store = createMemoryStore();
    const mixedPolicy = {
      ...buildPresetPrincipalPolicy('family', 'member-mixed', 'Mixed Member', 1_000, 1),
      bots: { defaultMode: 'none' as const, grants: { 'bot-public': 'chat_shared' as const } },
      groups: { defaultMode: 'none' as const, grants: { 'gc-1': 'chat_shared' as const } },
    };
    store.put(REMOTE_PRINCIPALS_TABLE, mixedPolicy);

    store.put(STORE_TABLES.group_sessions, {
      id: 'gs-1',
      version: 1,
      groupChatId: 'gc-1',
      title: 'Team',
      visibility: 'shared',
      ownerPrincipalId: OWNER_PRINCIPAL_ID,
      lastBotMessageAt: 3_000,
      lastReadAt: 1_000,
      updatedAt: 3_000,
    });
    store.put(STORE_TABLES.group_messages, {
      id: 'gm-1',
      version: 1,
      groupChatId: 'gc-1',
      groupSessionId: 'gs-1',
      sender: { kind: 'bot', botId: 'bot-public', displayName: 'Harbor' },
      text: 'Ready to ship',
      createdAt: 3_000,
    });
    store.put(STORE_TABLES.group_messages, {
      id: 'gm-secret',
      version: 1,
      groupChatId: 'gc-1',
      groupSessionId: 'gs-1',
      sender: { kind: 'bot', botId: 'bot-secret', displayName: 'SecretVault' },
      text: 'CONFIDENTIAL PAYLOAD',
      createdAt: 3_500,
    });

    const ownerGroups = enrichGroupChatsList(
      store,
      [{ id: 'gc-1', updatedAt: 1_000, lastActivityAt: 1_000 }],
      OWNER_PRINCIPAL_ID,
    );
    assert.equal(ownerGroups[0]?.unreadCount, 1);
    assert.equal(ownerGroups[0]?.lastMessagePreview, 'SecretVault: CONFIDENTIAL PAYLOAD');

    // Member without read access to `bot-secret` must NOT see SecretVault's reply in preview
    const memberGroups = enrichGroupChatsList(
      store,
      [{ id: 'gc-1', updatedAt: 1_000, lastActivityAt: 1_000 }],
      'member-mixed',
    );
    assert.equal(memberGroups[0]?.lastMessagePreview, 'Harbor: Ready to ship');

    const ctx: InboxSourceContext = {
      store,
      principalId: OWNER_PRINCIPAL_ID,
      nowMs: 10_000,
      adapters: {},
      botNames: new Map(),
      flowNames: new Map([['flow-1', 'Daily']]),
      groupNames: new Map([['gc-1', 'Team']]),
      activeBotIds: new Set(),
      activeFlowIds: new Set(['flow-1']),
      activeGroupIds: new Set(['gc-1']),
      browserHandoffProfiles: new Set(),
    };
    const groupFailRun = {
      id: 'run-g1',
      version: 1,
      status: 'failed',
      error: 'Provider timeout',
      createdAt: 4_000,
      endedAt: 4_500,
      request: {
        id: 'req-g1',
        trigger: 'group_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { groupChatId: 'gc-1', groupSessionId: 'gs-1' },
      },
    } as unknown as Run;

    const groupFailures = collectGroupAndScheduleRunFailures(ctx, [groupFailRun]);
    assert.equal(groupFailures.length, 1);
    assert.equal(groupFailures[0]?.entity.kind, 'group');
    assert.equal(groupFailures[0]?.entity.id, 'gc-1');

    const flowSwitchRun = {
      id: 'run-f1',
      version: 1,
      status: 'failed',
      createdAt: 5_000,
      endedAt: 5_200,
      switchOffer: { candidate: { modelName: 'Fallback Pro' }, reason: 'Quota reached' },
      request: { id: 'req-f1', trigger: 'flow_manual', executor: { kind: 'flow', id: 'flow-1' }, target: {} },
    } as unknown as Run;
    const sw = buildFlowSwitchOfferItem('flow-1', 'Daily', flowSwitchRun);
    assert.equal(sw?.kind, 'switch_offer');
    assert.equal(sw?.group, 'decide');
    assert.equal(sw?.entity.kind, 'flow');
  });

  it('uses Math.max(lastReadAt, readByPrincipal[owner]) when computing owner unread counts', () => {
    const store = createMemoryStore();
    store.put(STORE_TABLES.bot_sessions, {
      id: 'sess-owner-max',
      version: 1,
      botId: 'bot-1',
      purpose: 'chat',
      lastAssistantMessageAt: 5_000,
      lastReadAt: 6_000,
      readByPrincipal: { [OWNER_PRINCIPAL_ID]: 3_000 },
      updatedAt: 5_000,
    });
    const bots = enrichBotsList(store, [{ id: 'bot-1', updatedAt: 1_000 }], OWNER_PRINCIPAL_ID);
    assert.equal(bots[0]?.unreadCount, 0);
  });

  it('enrichFlowsList uses indexed SQLite queries without scanning all runs', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'tidehand-enrich-flows-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const realStore = openWorkspace(dir);
    t.after(() => realStore.close());

    realStore.put(STORE_TABLES.runs, {
      id: 'run-flow-old',
      status: 'succeeded',
      text: 'Old',
      lastSeq: 1,
      createdAt: 1_000,
      endedAt: 1_100,
      request: {
        requestId: 'rf-old',
        trigger: 'flow_manual',
        executor: { kind: 'flow', id: 'flow-1' },
        target: {},
      },
    });
    realStore.put(STORE_TABLES.runs, {
      id: 'run-flow-latest',
      status: 'failed',
      text: '',
      lastSeq: 1,
      createdAt: 2_000,
      endedAt: 2_200,
      request: {
        requestId: 'rf-latest',
        trigger: 'flow_manual',
        executor: { kind: 'flow', id: 'flow-1' },
        target: {},
      },
    });
    realStore.put(STORE_TABLES.runs, {
      id: 'run-flow-active',
      status: 'running',
      text: '',
      lastSeq: 1,
      createdAt: 3_000,
      result: { stepResults: { s1: { status: 'succeeded' }, s2: { status: 'running' } } },
      request: {
        requestId: 'rf-active',
        trigger: 'flow_manual',
        executor: { kind: 'flow', id: 'flow-2' },
        target: {},
      },
    });

    const guardedStore: Store = Object.assign(Object.create(Object.getPrototypeOf(realStore)), realStore, {
      list<T extends Item>(scope: string): T[] {
        if (scope === STORE_TABLES.runs) {
          throw new Error("Unexpected full-table scan via store.list('runs')");
        }
        return realStore.list<T>(scope);
      },
    });

    const enriched = enrichFlowsList(guardedStore, [
      { id: 'flow-1', steps: [{}] },
      { id: 'flow-2', steps: [{}, {}, {}] },
      { id: 'flow-3', steps: [] },
    ]);
    assert.equal(enriched[0]?.latestRunId, 'run-flow-latest');
    assert.equal(enriched[0]?.latestRunStatus, 'failed');
    assert.equal(enriched[0]?.activeRunStatus, undefined);
    assert.equal(enriched[1]?.latestRunId, 'run-flow-active');
    assert.equal(enriched[1]?.activeRunStatus, 'running');
    assert.equal(enriched[1]?.activeStepProgress, '2/3');
    assert.equal(enriched[2]?.latestRunId, undefined);
  });
});
