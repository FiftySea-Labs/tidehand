import assert from 'node:assert/strict';
import test from 'node:test';
import type { ControlActionRecord, Data, Item, Run, Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { createControlActions } from './control-actions';
import { applyRpcResultFilter } from '../remote/acl/result-filters';
import { projectRemoteResult } from '../remote/projector';
import type { PrincipalAclPolicy } from '../remote/acl/types';

function createMemoryStore(): Store {
  const tables = new Map<string, Map<string, Item>>();
  const ensure = (table: string) => {
    let map = tables.get(table);
    if (!map) {
      map = new Map();
      tables.set(table, map);
    }
    return map;
  };
  return {
    get<T extends Item = Item>(table: string, id: string): T | undefined {
      return ensure(table).get(id) as T | undefined;
    },
    list<T extends Item = Item>(table: string): T[] {
      return Array.from(ensure(table).values()) as T[];
    },
    put<T extends Item = Item>(table: string, item: T): T {
      ensure(table).set(item.id, item);
      return item;
    },
    remove(table: string, id: string): boolean {
      return ensure(table).delete(id);
    },
    transaction<T>(fn: () => T): T {
      return fn();
    },
  } as unknown as Store;
}

test('controlActions.record persists summaryMeta and ACL filter strips snapshots & unknown meta fields', () => {
  const store = createMemoryStore();
  store.put(STORE_TABLES.bot_sessions, {
    id: 'sess-1',
    version: 1,
    botId: 'bot-1',
    visibility: 'shared',
    ownerPrincipalId: 'owner',
  });
  store.put<Run>(STORE_TABLES.runs, {
    id: 'run-1',
    version: 1,
    status: 'succeeded',
    lastSeq: 1,
    text: 'done',
    createdAt: 1000,
    updatedAt: 1000,
    request: {
      requestId: 'req-1',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 'sess-1' },
    },
  } as unknown as Run);

  const controlActions = createControlActions(store);
  const saved = controlActions.record({
    runId: 'run-1',
    botId: 'bot-1',
    sessionId: 'sess-1',
    kind: 'schedule_create',
    targetId: 'sched-1',
    targetName: 'Morning sync',
    summary: 'Created schedule "Morning sync" (daily 02:00)',
    summaryMeta: {
      op: 'created',
      schedule: { frequency: 'daily', time: '02:00' },
      ...({ secretLeak: 'must-be-dropped' } as Record<string, unknown>),
    },
    beforeSnapshot: { secret: 'before' },
    afterSnapshot: { secret: 'after' },
    afterVersion: 1,
  });

  assert.equal(saved.summaryMeta?.op, 'created');
  assert.equal(saved.summaryMeta?.schedule?.frequency, 'daily');
  assert.equal(saved.summaryMeta?.schedule?.time, '02:00');

  const memberPolicy: PrincipalAclPolicy = {
    id: 'member-1',
    role: 'member',
    displayName: 'Member',
    bots: { defaultMode: 'none', grants: { 'bot-1': 'chat_shared' } },
    flows: { defaultMode: 'none', grants: {}, canToggleSchedules: false },
    groups: { defaultMode: 'none', grants: {} },
    capabilities: {
      workspaceBrowseAndDiff: false,
      workspaceApplyUndo: false,
      canSelectBotModel: false,
      canManageSchedules: false,
      canInspectCapabilities: false,
      canViewUsage: false,
      canManageHostSettings: false,
    },
  } as unknown as PrincipalAclPolicy;

  const projected = applyRpcResultFilter(
    {
      store,
      readBotId: (input: Data) => (typeof input.botId === 'string' ? input.botId : ''),
      readGroupChatId: () => '',
      isScheduleReadable: () => true,
      decorateAttentionForPolicy: (_p, r) => r,
    },
    memberPolicy,
    'controlActions.list',
    { botId: 'bot-1', sessionId: 'sess-1' },
    [saved],
  ) as ControlActionRecord[];

  assert.equal(projected.length, 1);
  assert.equal(projected[0]?.beforeSnapshot, undefined);
  assert.equal(projected[0]?.afterSnapshot, undefined);
  assert.deepEqual(projected[0]?.summaryMeta, {
    op: 'created',
    schedule: { frequency: 'daily', time: '02:00' },
  });

  // Owner remote projection via projector.ts must ALSO strip large beforeSnapshot/afterSnapshot
  // and unknown summaryMeta fields, while preserving allowlisted watchCondition on settings_link.
  const settingsLink = controlActions.record({
    runId: 'run-1',
    botId: 'bot-1',
    sessionId: 'sess-1',
    kind: 'settings_link',
    targetId: 'browser',
    targetName: 'Browser',
    summary: 'Open Settings · Browser',
    summaryMeta: {
      op: 'settings_page',
      fields: ['browser'],
      ...({ extraUnbounded: 'x'.repeat(2000) } as Record<string, unknown>),
    },
    beforeSnapshot: { previousAgentsMd: 'huge-blob' },
    afterSnapshot: {
      scope: 'settings',
      watchCondition: {
        kind: 'capability_ready',
        capabilityId: 'browser',
        executorKind: 'bot',
        executorId: 'bot-1',
        secretExtra: 'drop-me',
      },
      extraBlob: 'drop-me-too',
    },
    afterVersion: 1,
  });

  const ownerProjected = projectRemoteResult('controlActions.list', [saved, settingsLink]) as ControlActionRecord[];
  assert.equal(ownerProjected.length, 2);
  assert.equal(ownerProjected[0]?.beforeSnapshot, undefined);
  assert.equal(ownerProjected[0]?.afterSnapshot, undefined);
  assert.deepEqual(ownerProjected[0]?.summaryMeta, {
    op: 'created',
    schedule: { frequency: 'daily', time: '02:00' },
  });
  assert.equal(ownerProjected[1]?.beforeSnapshot, undefined);
  assert.deepEqual(ownerProjected[1]?.summaryMeta, {
    op: 'settings_page',
    fields: ['browser'],
  });
  assert.deepEqual(ownerProjected[1]?.afterSnapshot, {
    watchCondition: {
      kind: 'capability_ready',
      capabilityId: 'browser',
      executorKind: 'bot',
      executorId: 'bot-1',
    },
  });
});
