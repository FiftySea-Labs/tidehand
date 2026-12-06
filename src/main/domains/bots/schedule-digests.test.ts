import assert from 'node:assert/strict';
import test from 'node:test';
import type { Item, Store } from '../../../shared/host';
import { createScheduleDigestStore, SCHEDULE_DIGEST_MAX_UNREAD_BYTES } from './schedule-digests';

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

test('createScheduleDigestStore redacts secrets, enforces 6KB rolling cap, and marks consumed', () => {
  const store = createMemoryStore();
  const digests = createScheduleDigestStore(store);

  digests.appendScheduleDigest({
    botId: 'bot-1',
    scheduleId: 'sched-1',
    title: 'Daily digest',
    summary: 'Completed with token sk-1234567890abcdefghijklmnop in output',
    runId: 'run-1',
  });
  // Idempotent on same runId
  digests.appendScheduleDigest({
    botId: 'bot-1',
    scheduleId: 'sched-1',
    title: 'Daily digest',
    summary: 'Duplicate run',
    runId: 'run-1',
  });

  const first = digests.listUnreadScheduleDigests('bot-1');
  assert.equal(first.length, 1);
  assert.equal(first[0]!.summary.includes('sk-1234567890'), false);

  // Append large summaries exceeding 6 KB rolling cap so oldest unread digests are evicted.
  for (let i = 2; i <= 7; i++) {
    digests.appendScheduleDigest({
      botId: 'bot-1',
      title: `Digest ${i}`,
      summary: `${i}:`.padEnd(1_400, 'x'),
      runId: `run-${i}`,
    });
  }
  const unread = digests.listUnreadScheduleDigests('bot-1');
  const totalBytes = unread.reduce((sum, row) => sum + Buffer.byteLength(row.summary, 'utf8'), 0);
  assert.ok(totalBytes <= SCHEDULE_DIGEST_MAX_UNREAD_BYTES);
  assert.ok(unread.some((row) => row.runId === 'run-7'));

  digests.markScheduleDigestsConsumed(unread.map((row) => row.id));
  assert.equal(digests.listUnreadScheduleDigests('bot-1').length, 0);
});
