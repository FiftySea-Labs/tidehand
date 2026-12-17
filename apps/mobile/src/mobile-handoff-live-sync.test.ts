import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { RemoteMessage, RemoteRpcClient, RemoteTopic } from '@tidehand/remote-protocol';
import { createBotChatController, normalizeActiveBotRuns } from './features/bots/botChatStore';
import { isRunStatusActive } from './stores/remoteStores';

type TopicEventMessage = Extract<RemoteMessage, { kind: 'topic.event' }>;

function createMockRpc(handler: (action: string, input: Record<string, unknown>) => Promise<unknown> | unknown): {
  client: RemoteRpcClient;
  subscribed: RemoteTopic[][];
  emitEvent: (ev: Omit<TopicEventMessage, 'kind'>) => void;
} {
  const listeners = new Set<(ev: TopicEventMessage) => void>();
  const subscribed: RemoteTopic[][] = [];
  const client = {
    async invoke<T>(action: string, input?: Record<string, unknown>): Promise<T> {
      return (await handler(action, input ?? {})) as T;
    },
    async subscribe(topics: RemoteTopic[]): Promise<{ topics: RemoteTopic[] }> {
      subscribed.push([...topics]);
      return { topics: [...topics] };
    },
    async unsubscribe(topics: RemoteTopic[]): Promise<{ topics: RemoteTopic[] }> {
      return { topics: [...topics] };
    },
    onTopicEvent(listener: (ev: TopicEventMessage) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    hasNegotiatedCapability(cap: string) {
      return cap === 'delta-sync-v1';
    },
  } as unknown as RemoteRpcClient;
  return {
    client,
    subscribed,
    emitEvent(ev: Omit<TopicEventMessage, 'kind'>) {
      for (const fn of listeners) fn({ kind: 'topic.event', ...ev });
    },
  };
}

test('AC-2: normalizeActiveBotRuns and composite bot loader hydrate active BOT handoff runs without duplicating deltas', async () => {
  const normalized = normalizeActiveBotRuns([
    {
      id: 'run-live-1',
      status: 'running',
      lastSeq: 3,
      text: 'Checking flow output',
      reasoning: 'Analyzing steps...',
      steps: [{ id: 'st-1', label: 'Read context', status: 'confirmed', summary: 'ok' }],
      request: { executor: { kind: 'bot', id: 'bot-1' }, target: { sessionId: 'sess-handoff-1' } },
    },
    {
      id: 'run-done-old',
      status: 'succeeded',
      lastSeq: 9,
      text: 'Old reply',
      request: { executor: { kind: 'bot', id: 'bot-1' }, target: { sessionId: 'sess-handoff-1' } },
    },
  ]);
  assert.equal(normalized.length, 1);
  assert.equal(normalized[0]?.runId, 'run-live-1');
  assert.equal(normalized[0]?.sessionId, 'sess-handoff-1');
  assert.equal(normalized[0]?.text, 'Checking flow output');
  assert.equal(normalized[0]?.reasoningText, 'Analyzing steps...');
  assert.equal(normalized[0]?.steps.length, 1);
  assert.equal(normalized[0]?.lastSeq, 3);

  const mock = createMockRpc((action) => {
    if (action === 'conversations.openBot') {
      return {
        sessions: [{ id: 'sess-handoff-1', botId: 'bot-1', title: 'Flow · Handoff', updatedAt: 100 }],
        activeSessionId: 'sess-handoff-1',
        etag: 'etag-1',
        page: {
          items: [{ id: 'm1', seq: 1, role: 'user', text: '[Flow Handoff] ...', createdAt: 100 }],
          hasMore: false,
        },
        activeRuns: [
          {
            id: 'run-live-1',
            status: 'running',
            lastSeq: 3,
            text: 'Checking flow output',
            reasoning: 'Analyzing steps...',
            steps: [{ id: 'st-1', label: 'Read context', status: 'confirmed' }],
            request: { executor: { kind: 'bot', id: 'bot-1' }, target: { sessionId: 'sess-handoff-1' } },
          },
        ],
      };
    }
    return {};
  });

  const ctrl = createBotChatController(mock.client);
  const opened = await ctrl.openBot('bot-1', 'sess-handoff-1');
  assert.equal(opened.activeSessionId, 'sess-handoff-1');
  assert.equal(opened.activeRuns?.length, 1);
  assert.equal(opened.activeRuns?.[0]?.runId, 'run-live-1');

  // Seed hydrated run into controller
  const seeded = ctrl.seedActiveRun(opened.activeRuns![0]!);
  assert.equal(seeded.lastSeq, 3);
  assert.equal(seeded.text, 'Checking flow output');

  // Duplicate seq <= 3 must be ignored; seq 4 appends cleanly; settled marks completion
  mock.emitEvent({
    topic: 'run:run-live-1',
    seq: 3,
    type: 'delta',
    payload: { text: 'DUPLICATE_CHUNK' },
  });
  mock.emitEvent({
    topic: 'run:run-live-1',
    seq: 4,
    type: 'delta',
    payload: { text: ' — all clear!' },
  });
  mock.emitEvent({
    topic: 'run:run-live-1',
    seq: 5,
    type: 'settled',
    payload: { status: 'succeeded' },
  });

  const finalSnap = ctrl.getActiveRun('run-live-1');
  assert.equal(finalSnap?.text, 'Checking flow output — all clear!');
  assert.equal(finalSnap?.status, 'succeeded');
  assert.equal(finalSnap?.lastSeq, 5);

  // A late stale snapshot (lastSeq=2) must NOT rewind newer local state (lastSeq=5)
  const afterStaleSeed = ctrl.seedActiveRun({
    runId: 'run-live-1',
    status: 'running',
    text: 'Stale',
    reasoningText: '',
    steps: [],
    lastSeq: 2,
  });
  assert.equal(afterStaleSeed.lastSeq, 5);
  assert.equal(afterStaleSeed.status, 'succeeded');
  assert.equal(afterStaleSeed.text, 'Checking flow output — all clear!');
  ctrl.dispose();
});

test('CR-Blocker-1: fast-settled handoff run is never resurrected by late running seed and does not pin active status', () => {
  const mock = createMockRpc(() => ({}));
  const ctrl = createBotChatController(mock.client);

  // Host auto-subscribed run:run-fast-1 before RPC returned, so settled arrives first
  mock.emitEvent({
    topic: 'run:run-fast-1',
    seq: 2,
    type: 'run.settled',
    payload: { status: 'succeeded', text: 'Quick reply' },
  });

  const merged = ctrl.seedActiveRun({
    runId: 'run-fast-1',
    status: 'running',
    text: '',
    reasoningText: '',
    steps: [],
    lastSeq: 0,
  });

  assert.equal(merged.status, 'succeeded');
  assert.ok(merged.endedAt !== undefined);
  assert.equal(isRunStatusActive(merged.status), false);
  // Active statuses (including preparing & waiting_approval) remain active
  assert.equal(isRunStatusActive('preparing'), true);
  assert.equal(isRunStatusActive('waiting_approval'), true);
  assert.equal(isRunStatusActive('failed'), false);
  ctrl.dispose();
});

test('CR-Blocker-2: overlapping coalesced delta triggers clean catchUpRun without duplicating text or mutating prior snapshots', async () => {
  const replayCalls: Array<{ runId: string; afterSeq: number }> = [];
  const mock = createMockRpc((action, input) => {
    if (action === 'runs.events') {
      replayCalls.push({ runId: String(input.runId), afterSeq: Number(input.afterSeq) });
      return [{ seq: 4, type: 'delta', payload: { text: '!' } }];
    }
    return {};
  });

  const ctrl = createBotChatController(mock.client);
  const caughtUpIds: string[] = [];
  ctrl.subscribe((caughtUpRunId) => {
    if (caughtUpRunId) caughtUpIds.push(caughtUpRunId);
  });

  // Seed hydrated snapshot at lastSeq=3 ("Hello world")
  const seededRef = ctrl.seedActiveRun({
    runId: 'run-coalesce-1',
    status: 'running',
    text: 'Hello world',
    reasoningText: '',
    steps: [{ id: 's1', title: 'Read', status: 'done' }],
    lastSeq: 3,
  });

  // Coalesced frame from host covers seq 2..4 ("Hello world!"), overlapping seeded lastSeq=3
  mock.emitEvent({
    topic: 'run:run-coalesce-1',
    seq: 4,
    type: 'run.delta',
    payload: { text: 'Hello world!', fromSeq: 2 },
  });

  // Wait for async catchUpRun microtask
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(replayCalls.length, 1);
  assert.deepEqual(replayCalls[0], { runId: 'run-coalesce-1', afterSeq: 3 });
  assert.deepEqual(caughtUpIds, ['run-coalesce-1']);

  const updated = ctrl.getActiveRun('run-coalesce-1');
  assert.equal(updated?.text, 'Hello world!');
  assert.equal(updated?.lastSeq, 4);
  // Prior snapshot reference must NEVER be mutated in place
  assert.equal(seededRef.text, 'Hello world');
  assert.equal(seededRef.lastSeq, 3);
  assert.notEqual(updated, seededRef);

  // Subsequent non-overlapping delta also preserves immutability
  mock.emitEvent({
    topic: 'run:run-coalesce-1',
    seq: 5,
    type: 'run.delta',
    payload: { text: ' Done.', fromSeq: 5 },
  });
  const afterNext = ctrl.getActiveRun('run-coalesce-1');
  assert.equal(afterNext?.text, 'Hello world! Done.');
  assert.equal(updated?.text, 'Hello world!');
  ctrl.dispose();
});

test('AC-3, AC-4 & CR hardening: RemoteAppContext enforces fast-settled guard, group stream reuse, topic unsubscribe, and cache parity', () => {
  const src = [
    join(import.meta.dirname, 'context/RemoteAppContext.tsx'),
    join(import.meta.dirname, 'context/remote-app/hostTopicHandlers.ts'),
  ]
    .map((filePath) => readFileSync(filePath, 'utf8'))
    .join('\n');
  assert.match(src, /ev\.topic\.startsWith\('bot:'\)\s*&&\s*ev\.type\s*===\s*'sessions\.changed'/);
  assert.match(src, /hydrateBotActiveRuns\(botId,\s*opened\.activeRuns,\s*targetId\b/);
  assert.match(src, /hydrateBotActiveRuns\(\s*targetBotId,/);
  assert.match(src, /activeBotSessionRef\.current\.set\(targetBotId,\s*targetSessionId\)/);
  // Fast-settled guard & active status check
  assert.match(src, /if\s*\(looksRunning\s*&&\s*!isRunStatusActive\(activeBySession\[sid\]\?\.status\)\)/);
  assert.doesNotMatch(src, /shouldApplyRunSnapshot\(existing,\s*snap\)\s*\|\|\s*snap\.text\.length/);
  // Group handoff reuses registerGroupRunStreams
  assert.match(src, /await\s+registerGroupRunStreams\(rpc,\s*groupChatId,\s*groupSessionId,\s*runIds,\s*roundId\)/);
  // Unsubscribe terminal run topics
  assert.match(src, /rpc\.unsubscribe\(\[`run:\$\{runId\}` as RemoteTopic\]\)/);
  // sessions.changed composite loader syncs latestFailedRun
  assert.match(src, /if\s*\(opened\.latestFailedRun\s*!==\s*undefined\)/);
});
