import assert from 'node:assert/strict';
import test from 'node:test';
import type { Item, Store } from '../../../shared/host';
import {
  createScheduleDigestStore,
  SCHEDULE_DIGEST_MAX_ENTRY_CHARS,
  SCHEDULE_DIGEST_MAX_UNREAD_BYTES,
} from './schedule-digests';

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

test('createScheduleDigestStore redacts secrets, enforces deterministic FIFO 6KB cap, isolates BOTs, and marks consumed', () => {
  const store = createMemoryStore();
  let clock = 1_000;
  const digests = createScheduleDigestStore(store, () => (clock += 10));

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
  // Unrelated BOT digest must stay isolated from bot-1 eviction and listing
  digests.appendScheduleDigest({
    botId: 'bot-2',
    title: 'Other bot digest',
    summary: 'Isolated summary',
    runId: 'run-bot2',
  });

  const first = digests.listUnreadScheduleDigests('bot-1');
  assert.equal(first.length, 1);
  assert.equal(first[0]!.summary.includes('sk-1234567890'), false);

  // Append large summaries exceeding 6 KB rolling cap so oldest unread digests are evicted deterministically.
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
  assert.deepEqual(
    unread.map((row) => row.runId),
    ['run-4', 'run-5', 'run-6', 'run-7'],
  );
  assert.equal(digests.listUnreadScheduleDigests('bot-2').length, 1);

  digests.markScheduleDigestsConsumed(unread.map((row) => row.id));
  assert.equal(digests.listUnreadScheduleDigests('bot-1').length, 0);
  assert.equal(digests.listUnreadScheduleDigests('bot-2').length, 1);
});

test('createScheduleDigestStore enforces 1500-char entry cap, CJK UTF-8 byte budget, and 8-item list tail', () => {
  const store = createMemoryStore();
  let clock = 10_000;
  const digests = createScheduleDigestStore(store, () => (clock += 5));

  // Verify 1,500-char truncation & CJK 3-byte UTF-8 budget (1500 chars = 4500 bytes, 2 entries = 9000 > 6144 -> evicts older)
  digests.appendScheduleDigest({
    botId: 'bot-cjk',
    title: 'T'.repeat(200),
    summary: '中'.repeat(2_000),
    runId: 'cjk-1',
  });
  const afterFirst = digests.listUnreadScheduleDigests('bot-cjk');
  assert.equal(afterFirst.length, 1);
  assert.equal(afterFirst[0]!.title.length, 120);
  assert.equal(afterFirst[0]!.summary.length, SCHEDULE_DIGEST_MAX_ENTRY_CHARS);

  digests.appendScheduleDigest({
    botId: 'bot-cjk',
    title: 'CJK 2',
    summary: '文'.repeat(1_500),
    runId: 'cjk-2',
  });
  const afterSecond = digests.listUnreadScheduleDigests('bot-cjk');
  assert.deepEqual(
    afterSecond.map((row) => row.runId),
    ['cjk-2'],
  );

  // Verify listUnreadScheduleDigests caps at the 8 most recent unread items
  for (let i = 1; i <= 10; i++) {
    digests.appendScheduleDigest({
      botId: 'bot-many',
      title: `Short ${i}`,
      summary: `Entry #${i}`,
      runId: `many-${i}`,
    });
  }
  const latestEight = digests.listUnreadScheduleDigests('bot-many');
  assert.deepEqual(
    latestEight.map((row) => row.runId),
    ['many-3', 'many-4', 'many-5', 'many-6', 'many-7', 'many-8', 'many-9', 'many-10'],
  );
});
