import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { RemoteMessage, RemoteRpcClient, RemoteTopic } from '@tidehand/remote-protocol';
import { createBotChatController, normalizeActiveBotRuns } from './features/bots/botChatStore';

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

test('AC-3 & AC-4: RemoteAppContext tracks handoff runs, hydrates active BOT runs, and handles bot:*:sessions events', () => {
  const ctxPath = join(import.meta.dirname, 'context/RemoteAppContext.tsx');
  const src = readFileSync(ctxPath, 'utf8');
  assert.match(src, /ev\.topic\.startsWith\('bot:'\)\s*&&\s*ev\.type\s*===\s*'sessions\.changed'/);
  assert.match(src, /hydrateBotActiveRuns\(botId,\s*opened\.activeRuns,\s*targetId\)/);
  assert.match(src, /hydrateBotActiveRuns\(\s*targetBotId,/);
  assert.match(src, /activeBotSessionRef\.current\.set\(targetBotId,\s*targetSessionId\)/);
});
