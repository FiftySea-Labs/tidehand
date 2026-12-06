import assert from 'node:assert/strict';
import test from 'node:test';
import { HostError, type Item, type Run, type Store } from '../../../shared/host';
import { deleteBotCascade, previewBotDeletion, type BotDeletionDeps } from './bot-deletion';
import { SCHEDULE_DIGESTS_TABLE } from './schedule-digests';
import type { Bot, Message, Session } from './types';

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
    get<T extends Item>(table: string, id: string) {
      return ensure(table).get(id) as T | undefined;
    },
    put<T extends Item>(table: string, item: T) {
      ensure(table).set(item.id, item);
      return item;
    },
    remove(table: string, id: string) {
      return ensure(table).delete(id);
    },
    list<T extends Item>(table: string) {
      return [...ensure(table).values()] as T[];
    },
    transaction<T>(fn: () => T) {
      return fn();
    },
  } as unknown as Store;
}

function createDeps(store: Store, overrides: Partial<BotDeletionDeps> = {}): BotDeletionDeps {
  return {
    store,
    getBot: (botId) => {
      const bot = store.get<Bot>('bots', botId);
      if (!bot) throw new HostError('BOT_NOT_FOUND');
      return bot;
    },
    ...overrides,
  };
}

function seedBot(store: Store, botId = 'bot-del') {
  store.put<Bot>('bots', {
    id: botId,
    version: 2,
    name: 'Cleanup Target',
    role: 'Temporary helper',
    archived: false,
    historyEpoch: 1,
    createdAt: 1000,
    updatedAt: 1000,
  });
  store.put<Session>('bot_sessions', {
    id: 'sess-del',
    version: 1,
    botId,
    title: 'Chat',
    purpose: 'chat',
    archived: false,
    createdAt: 1000,
    updatedAt: 1000,
    nextSeq: 2,
    completedSeq: 1,
  });
  store.put<Message>('messages', {
    id: 'msg-del',
    botId,
    sessionId: 'sess-del',
    seq: 1,
    role: 'user',
    text: 'hello',
    createdAt: 1001,
  });
  store.put(SCHEDULE_DIGESTS_TABLE, {
    id: 'sdig:run-del',
    botId,
    title: 'Daily digest',
    summary: 'All clear',
    runId: 'run-del',
    createdAt: 1002,
  });
  store.put(SCHEDULE_DIGESTS_TABLE, {
    id: 'sdig:run-keep',
    botId: 'bot-other',
    title: 'Other bot digest',
    summary: 'Keep me',
    runId: 'run-keep',
    createdAt: 1002,
  });
}

test('deleteBotCascade rejects active runs with BOT_BUSY and previews active count', () => {
  const store = createMemoryStore();
  seedBot(store);
  store.put<Run>('runs', {
    id: 'run-active',
    status: 'running',
    request: { executor: { kind: 'bot', id: 'bot-del' }, trigger: 'chat', target: {} },
  } as unknown as Run);

  const preview = previewBotDeletion(createDeps(store), { botId: 'bot-del' });
  assert.equal(preview.activeRunCount, 1);
  assert.equal(preview.sessionCount, 1);
  assert.equal(preview.messageCount, 1);

  assert.throws(
    () => deleteBotCascade(createDeps(store), { botId: 'bot-del', expectedVersion: 2 }),
    (err: unknown) => err instanceof HostError && err.code === 'BOT_BUSY',
  );
  assert.ok(store.get('bots', 'bot-del'));
});

test('deleteBotCascade purges bot-owned rows including schedule_digests and re-homes BOT-owned Flow schedules', () => {
  const store = createMemoryStore();
  seedBot(store);
  store.put('schedules', {
    id: 'sched-bot',
    mode: 'bot',
    targetId: 'bot-del',
    owner: { kind: 'bot', id: 'bot-del' },
    version: 1,
  });
  store.put('schedules', {
    id: 'sched-flow-legacy',
    mode: 'flow',
    targetId: 'flow-9',
    owner: { kind: 'bot', id: 'bot-del' },
    version: 3,
  });

  const deletedBots: string[] = [];
  const changedSchedules: string[] = [];
  deleteBotCascade(
    createDeps(store, {
      onBotDeleted: (id) => deletedBots.push(id),
      onScheduleChanged: (id) => changedSchedules.push(id),
    }),
    { botId: 'bot-del', expectedVersion: 2 },
  );

  assert.equal(store.get('bots', 'bot-del'), undefined);
  assert.equal(store.get('bot_sessions', 'sess-del'), undefined);
  assert.equal(store.get('messages', 'msg-del'), undefined);
  assert.equal(store.get(SCHEDULE_DIGESTS_TABLE, 'sdig:run-del'), undefined);
  assert.ok(store.get(SCHEDULE_DIGESTS_TABLE, 'sdig:run-keep'));
  assert.equal(store.get('schedules', 'sched-bot'), undefined);

  const rehomed = store.get<Item & { owner?: { kind: string; id: string }; version?: number }>(
    'schedules',
    'sched-flow-legacy',
  );
  assert.ok(rehomed);
  assert.deepEqual(rehomed.owner, { kind: 'flow', id: 'flow-9' });
  assert.equal(rehomed.version, 4);
  assert.deepEqual(deletedBots, ['bot-del']);
  assert.deepEqual(changedSchedules, ['sched-bot']);
});
