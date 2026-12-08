import assert from 'node:assert/strict';
import test from 'node:test';
import type { RemoteRpcClient } from '@tidehand/remote-protocol';
import { toCacheableMessages } from '../../context/remote-app/helpers';
import { shouldApplyRunSnapshot } from '../../stores/remoteStores';
import { createBotChatController, normalizeActiveBotRuns, type MobileChatMessage } from './botChatStore';
import { projectStreamMessages } from './streamProjection';

test('normalizeActiveBotRuns extracts automated trigger metadata and startedAt while ignoring regular turns', () => {
  const normalized = normalizeActiveBotRuns([
    {
      id: 'run-sched-1',
      status: 'running',
      startedAt: 1700000005000,
      createdAt: 1700000000000,
      text: 'Syncing positions…',
      steps: [{ id: 's1', label: 'Read Notion', status: 'running' }],
      request: {
        trigger: 'schedule',
        target: { sessionId: 'sess-1' },
        origin: { scheduleId: 'sched-daily', sourceLabel: 'Daily Holdings Sync' },
      },
      lastSeq: 5,
    },
    {
      id: 'run-user-1',
      status: 'running',
      createdAt: 1700000010000,
      text: 'Answering user…',
      request: {
        trigger: 'bot_message',
        target: { sessionId: 'sess-2' },
        origin: { kind: 'remote_mobile' },
      },
      lastSeq: 2,
    },
  ]);

  assert.equal(normalized.length, 2);
  assert.deepEqual(normalized[0]?.trigger, {
    kind: 'schedule',
    label: 'Daily Holdings Sync',
    sourceId: 'sched-daily',
  });
  assert.equal(normalized[0]?.startedAt, 1700000005000);

  assert.equal(normalized[1]?.trigger, undefined);
  assert.equal(normalized[1]?.startedAt, 1700000010000);
});

test('seedActiveRun and reconcileRunSnapshot preserve trigger metadata even when local stream seq is ahead', () => {
  const fakeClient = {
    onTopicEvent: () => () => {},
    invoke: async () => [],
    subscribe: async () => [],
    hasNegotiatedCapability: () => false,
  } as unknown as RemoteRpcClient;

  const ctrl = createBotChatController(fakeClient);
  ctrl.seedActiveRun({
    runId: 'run-auto-1',
    status: 'running',
    text: 'Working on step 1…',
    reasoningText: '',
    steps: [],
    lastSeq: 10,
  });

  // Later snapshot arrives with older seq=4 but richer trigger metadata: must enrich without rewinding.
  const enriched = ctrl.seedActiveRun({
    runId: 'run-auto-1',
    status: 'running',
    text: 'Working',
    reasoningText: '',
    steps: [],
    trigger: { kind: 'proactive_watcher', label: 'Watch repo', sourceId: 'w-1' },
    startedAt: 1700000020000,
    lastSeq: 4,
  });

  assert.equal(enriched.lastSeq, 10);
  assert.equal(enriched.text, 'Working on step 1…');
  assert.deepEqual(enriched.trigger, { kind: 'proactive_watcher', label: 'Watch repo', sourceId: 'w-1' });
  assert.equal(enriched.startedAt, 1700000020000);

  // CR P0-1 regression: shouldApplyRunSnapshot must accept same-seq updates that enrich trigger or startedAt.
  const prevSnapshot = {
    runId: 'run-auto-1',
    status: 'running',
    text: 'Working on step 1…',
    reasoningText: '',
    steps: [],
    lastSeq: 10,
  };
  assert.equal(shouldApplyRunSnapshot(prevSnapshot, enriched), true);
  assert.equal(shouldApplyRunSnapshot(enriched, { ...enriched, trigger: { ...enriched.trigger! } }), false);

  // Reconcile from runs.get derives trigger when missing.
  const reconciled = ctrl.reconcileRunSnapshot('run-auto-2', {
    id: 'run-auto-2',
    status: 'running',
    createdAt: 1700000030000,
    text: 'Following up…',
    lastSeq: 3,
    request: {
      trigger: 'follow_up',
      origin: { followUpId: 'fu-9', sourceLabel: 'Check build' },
    },
  });
  assert.deepEqual(reconciled.trigger, { kind: 'follow_up', label: 'Check build', sourceId: 'fu-9' });
  assert.equal(reconciled.startedAt, 1700000030000);
});

test('toCacheableMessages preserves valid trigger metadata on automated messages and omits it on normal messages', () => {
  const messages: MobileChatMessage[] = [
    { id: 'm1', role: 'user', text: 'Hi', createdAt: 100 },
    { id: 'm2', role: 'assistant', text: 'Hello', createdAt: 200 },
    {
      id: 'm3',
      role: 'assistant',
      text: 'Daily sync result',
      createdAt: 300,
      trigger: { kind: 'schedule', label: 'Daily sync', sourceId: 's1' },
    },
  ];
  const cached = toCacheableMessages(messages);
  assert.deepEqual(cached, [
    { id: 'm1', role: 'user', text: 'Hi', createdAt: 100 },
    { id: 'm2', role: 'assistant', text: 'Hello', createdAt: 200 },
    {
      id: 'm3',
      role: 'assistant',
      text: 'Daily sync result',
      createdAt: 300,
      trigger: { kind: 'schedule', label: 'Daily sync', sourceId: 's1' },
    },
  ]);
});

test('projectStreamMessages updates message references when trigger or runId changes on same seq', () => {
  const prev: MobileChatMessage[] = [{ id: 'm1', seq: 1, role: 'assistant', text: 'Daily report', createdAt: 100 }];
  const enriched: MobileChatMessage[] = [
    {
      id: 'm1',
      seq: 1,
      role: 'assistant',
      text: 'Daily report',
      runId: 'run-1',
      trigger: { kind: 'schedule', label: 'Morning report', sourceId: 's1' },
      createdAt: 100,
    },
  ];
  const projected = projectStreamMessages(prev, enriched);
  assert.notEqual(projected[0], prev[0]);
  assert.deepEqual(projected[0]?.trigger, { kind: 'schedule', label: 'Morning report', sourceId: 's1' });
  assert.equal(projected[0]?.runId, 'run-1');

  // Unchanged trigger & runId preserve exact object reference.
  const sameRef = projectStreamMessages(projected, [{ ...enriched[0]!, trigger: { ...enriched[0]!.trigger! } }]);
  assert.equal(sameRef, projected);
});
