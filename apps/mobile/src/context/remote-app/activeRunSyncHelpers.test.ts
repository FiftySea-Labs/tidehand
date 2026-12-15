import assert from 'node:assert/strict';
import test from 'node:test';
import type { RemoteTopic } from '@tidehand/remote-protocol';
import {
  buildReconnectInitialTopics,
  resolveBotRunFromSwitchOfferResponse,
  resolveTargetContextForAttention,
  shouldSeedOptimisticRun,
  shouldSettleRouteInit,
  trackTriggeredBotRun,
} from './activeRunSyncHelpers';
import type { RunTarget } from './types';

test('buildReconnectInitialTopics includes viewed BOT and Group session topics alongside core and active run topics', () => {
  const topics = buildReconnectInitialTopics({
    activeRunIds: ['run-1', 'run-2', 'run-1'],
    subscribedBotIds: ['bot-cat', 'bot-cat'],
    subscribedGroupIds: ['grp-1'],
  });
  assert.deepEqual(topics, [
    'host:status',
    'attention:inbox',
    'flows:overview',
    'bot:bot-cat:sessions',
    'group:grp-1:sessions',
    'run:run-1',
    'run:run-2',
  ]);
});

test('trackTriggeredBotRun registers target, clears failed run, seeds active run, subscribes topics, and refreshes page', async () => {
  const subscribed: RemoteTopic[][] = [];
  const targets = new Map<string, RunTarget>();
  const cleared: string[] = [];
  const seeded: string[] = [];
  const refreshed: Array<{ botId: string; sessionId: string }> = [];

  trackTriggeredBotRun({
    rpc: {
      subscribe: async (topics) => {
        subscribed.push([...topics]);
        return { topics: [...topics] };
      },
    },
    botId: 'bot-cat',
    sessionId: 'sess-1',
    runId: 'run-act-1',
    registerRunTarget: (runId, target) => targets.set(runId, target),
    clearFailedRun: (sid) => cleared.push(sid),
    seedActiveRun: (runId) => seeded.push(runId),
    refreshSessionPage: async (botId, sessionId) => {
      refreshed.push({ botId, sessionId });
    },
  });

  await Promise.resolve();
  assert.deepEqual(cleared, ['sess-1']);
  assert.deepEqual(targets.get('run-act-1'), { kind: 'bot', botId: 'bot-cat', sessionId: 'sess-1' });
  assert.deepEqual(seeded, ['run-act-1']);
  assert.deepEqual(subscribed, [['bot:bot-cat:sessions', 'run:run-act-1']]);
  assert.deepEqual(refreshed, [{ botId: 'bot-cat', sessionId: 'sess-1' }]);
});

test('resolveTargetContextForAttention resolves BOT and Group contexts from runTargets, details, and conversation fallback', () => {
  const fromDetails = resolveTargetContextForAttention({
    item: {
      id: 'att-1',
      version: 1,
      runId: 'run-desk-1',
      kind: 'approval',
      status: 'pending',
      details: { botId: 'bot-cat', sessionId: 'sess-1' },
      createdAt: 1,
    },
    conversationsByBot: {},
    runTargets: {},
  });
  assert.deepEqual(fromDetails, { botId: 'bot-cat', sessionId: 'sess-1' });

  const fromConversationLookup = resolveTargetContextForAttention({
    item: {
      id: 'att-2',
      version: 1,
      runId: 'run-desk-2',
      kind: 'input',
      status: 'pending',
      details: { sessionId: 'sess-lookup' },
      createdAt: 1,
    },
    conversationsByBot: {
      'bot-found': [{ id: 'sess-lookup', botId: 'bot-found', title: 'Chat' }],
    },
    runTargets: {},
  });
  assert.deepEqual(fromConversationLookup, { botId: 'bot-found', sessionId: 'sess-lookup' });

  const fromGroup = resolveTargetContextForAttention({
    item: {
      id: 'att-3',
      version: 1,
      runId: 'run-grp-1',
      kind: 'approval',
      status: 'pending',
      details: { groupChatId: 'grp-1', groupSessionId: 'gsess-1' },
      createdAt: 1,
    },
    conversationsByBot: {},
    runTargets: {},
  });
  assert.deepEqual(fromGroup, { groupChatId: 'grp-1', groupSessionId: 'gsess-1' });
});

test('resolveBotRunFromSwitchOfferResponse extracts spawned runId and bot/session context', () => {
  const resolved = resolveBotRunFromSwitchOfferResponse({
    response: { runId: 'run-retry-2', sessionId: 'sess-1', messageId: 'msg-1' },
    originalRunId: 'run-failed-1',
    attentions: [],
    conversationsByBot: {
      'bot-cat': [{ id: 'sess-1', botId: 'bot-cat', title: 'Main' }],
    },
    runTargets: {},
  });
  assert.deepEqual(resolved, { runId: 'run-retry-2', botId: 'bot-cat', sessionId: 'sess-1' });
});

test('shouldSettleRouteInit and shouldSeedOptimisticRun guard offline init and active streams', () => {
  assert.equal(shouldSettleRouteInit({ sessionId: 'sess-cached', isOnline: false }), false);
  assert.equal(shouldSettleRouteInit({ sessionId: undefined, isOnline: true }), false);
  assert.equal(shouldSettleRouteInit({ sessionId: 'sess-live', isOnline: true }), true);

  assert.equal(shouldSeedOptimisticRun(undefined), true);
  assert.equal(
    shouldSeedOptimisticRun({
      runId: 'r1',
      status: 'succeeded',
      text: 'done',
      reasoningText: '',
      steps: [],
      lastSeq: 2,
    }),
    true,
  );
  assert.equal(
    shouldSeedOptimisticRun({
      runId: 'r1',
      status: 'running',
      text: 'hello',
      reasoningText: '',
      steps: [],
      lastSeq: 1,
    }),
    false,
  );
});
