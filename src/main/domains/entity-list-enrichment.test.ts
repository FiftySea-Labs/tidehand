import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { STORE_TABLES } from '../../shared/store-tables';
import { OWNER_PRINCIPAL_ID } from '../remote/acl';
import {
  collectActiveEntityRuns,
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
  it('enriches bots.list with principal-scoped unreadCount and strips private session previews', () => {
    const store = createMemoryStore();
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
      lastAssistantMessageAt: 1_500,
      readByPrincipal: { 'member-1': 1_600 },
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

    const ownerView = enrichBotsList(store, [{ id: 'bot-1', updatedAt: 500 }], OWNER_PRINCIPAL_ID);
    assert.equal(ownerView[0]?.unreadCount, 2);
    assert.equal(ownerView[0]?.lastActivityAt, 2_000);
    assert.equal(ownerView[0]?.lastMessagePreview, 'Secret Owner Note Private content here');

    const memberView = enrichBotsList(store, [{ id: 'bot-1', updatedAt: 500 }], 'member-1');
    assert.equal(memberView[0]?.unreadCount, 0);
    assert.equal(memberView[0]?.lastActivityAt, 1_500);
    assert.equal(memberView[0]?.lastMessagePreview, 'Shared update');
  });

  it('enriches flows.list with latestRunStatus, activeStepProgress, and activeEntityRuns', () => {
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
      steps: [
        { id: 'st1', name: 'fetch', status: 'confirmed' },
        { id: 'st2', name: 'publish', status: 'running' },
      ],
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

  it('enriches groupChats.list and collects group/schedule failures & flow switch offers', () => {
    const store = createMemoryStore();
    store.put(STORE_TABLES.group_sessions, {
      id: 'gs-1',
      version: 1,
      groupChatId: 'gc-1',
      title: 'Team',
      lastBotMessageAt: 3_000,
      lastReadAt: 1_000,
      updatedAt: 3_000,
    });
    store.put(STORE_TABLES.group_messages, {
      id: 'gm-1',
      version: 1,
      groupChatId: 'gc-1',
      groupSessionId: 'gs-1',
      sender: { kind: 'bot', displayName: 'Harbor' },
      text: 'Ready to ship',
      createdAt: 3_000,
    });

    const groups = enrichGroupChatsList(store, [{ id: 'gc-1', updatedAt: 1_000, lastActivityAt: 1_000 }]);
    assert.equal(groups[0]?.unreadCount, 1);
    assert.equal(groups[0]?.lastMessagePreview, 'Harbor: Ready to ship');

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
});
