import assert from 'node:assert/strict';
import test from 'node:test';
import type { MobileActiveRunStream, MobileChatMessage } from './features/bots/botChatStore';
import { projectStreamMessages } from './features/bots/streamProjection';
import { appendOptimisticSteeredMessage, deriveRunIndexes, type RemoteRunTarget } from './stores/remoteStores';

function makeStream(
  runId: string,
  status: string,
  overrides: Partial<MobileActiveRunStream> = {},
): MobileActiveRunStream {
  return {
    runId,
    status,
    text: '',
    reasoningText: '',
    steps: [],
    lastSeq: 1,
    ...overrides,
  };
}

test('deriveRunIndexes prioritizes executing runs over queued and terminal runs for both sessions and flows', () => {
  const executingStatuses = ['running', 'waiting_approval', 'waiting_input', 'dispatching', 'preparing', 'cancelling'];

  for (const execStatus of executingStatuses) {
    // Queued inserted AFTER executing run must never overwrite the actively executing run.
    const runsExecFirst: Record<string, MobileActiveRunStream> = {
      'run-exec': makeStream('run-exec', execStatus, { text: 'Streaming...', startedAt: 200 }),
      'run-queued': makeStream('run-queued', 'queued', { text: '', startedAt: 100 }),
    };
    const targetsExecFirst: Record<string, RemoteRunTarget> = {
      'run-exec': { kind: 'bot', botId: 'bot-1', sessionId: 'sess-1' },
      'run-queued': { kind: 'bot', botId: 'bot-1', sessionId: 'sess-1' },
    };
    const idx1 = deriveRunIndexes(runsExecFirst, targetsExecFirst);
    assert.equal(
      idx1.activeRunsBySession['sess-1']?.runId,
      'run-exec',
      `${execStatus} must take precedence over queued regardless of entry order`,
    );
    assert.equal(idx1.activeBotIds.has('bot-1'), true);

    // Executing inserted AFTER queued must still win for both bot sessions and flows.
    const targetsQueuedFirst: Record<string, RemoteRunTarget> = {
      'run-queued': { kind: 'flow', flowId: 'flow-1' },
      'run-exec': { kind: 'flow', flowId: 'flow-1' },
    };
    const idx2 = deriveRunIndexes(runsExecFirst, targetsQueuedFirst);
    assert.equal(idx2.activeRunByFlow['flow-1']?.runId, 'run-exec', `flow ${execStatus} must beat queued run`);
  }

  // Queued run takes precedence over terminal runs in both orders.
  const queuedVsTerminal: Record<string, MobileActiveRunStream> = {
    'run-done': makeStream('run-done', 'succeeded', { text: 'Done', startedAt: 50 }),
    'run-q': makeStream('run-q', 'queued', { text: '', startedAt: 300 }),
    'run-failed': makeStream('run-failed', 'failed', { text: '', startedAt: 400 }),
  };
  const targetsQT: Record<string, RemoteRunTarget> = {
    'run-done': { kind: 'bot', botId: 'bot-2', sessionId: 'sess-2' },
    'run-q': { kind: 'bot', botId: 'bot-2', sessionId: 'sess-2' },
    'run-failed': { kind: 'bot', botId: 'bot-2', sessionId: 'sess-2' },
  };
  const idxQT = deriveRunIndexes(queuedVsTerminal, targetsQT);
  assert.equal(idxQT.activeRunsBySession['sess-2']?.runId, 'run-q');

  // Same-priority tie-break keeps the earlier-started run stable regardless of iteration order.
  const sameRankRuns: Record<string, MobileActiveRunStream> = {
    'run-later': makeStream('run-later', 'running', { startedAt: 500 }),
    'run-earlier': makeStream('run-earlier', 'running', { startedAt: 200 }),
  };
  const sameRankTargets: Record<string, RemoteRunTarget> = {
    'run-later': { kind: 'bot', botId: 'bot-3', sessionId: 'sess-3' },
    'run-earlier': { kind: 'bot', botId: 'bot-3', sessionId: 'sess-3' },
  };
  const idxTie = deriveRunIndexes(sameRankRuns, sameRankTargets);
  assert.equal(idxTie.activeRunsBySession['sess-3']?.runId, 'run-earlier');

  // Same-priority without startedAt keeps the existing entry stable.
  const noStartRuns: Record<string, MobileActiveRunStream> = {
    'run-first': makeStream('run-first', 'queued'),
    'run-second': makeStream('run-second', 'queued'),
  };
  const noStartTargets: Record<string, RemoteRunTarget> = {
    'run-first': { kind: 'flow', flowId: 'flow-2' },
    'run-second': { kind: 'flow', flowId: 'flow-2' },
  };
  const idxNoStart = deriveRunIndexes(noStartRuns, noStartTargets);
  assert.equal(idxNoStart.activeRunByFlow['flow-2']?.runId, 'run-first');
});

test('appendOptimisticSteeredMessage makes steered user turns immediately visible, deduplicates, and reconciles cleanly', () => {
  const initial: MobileChatMessage[] = [{ id: 'm-1', seq: 1, role: 'user', text: 'Analyze logs', createdAt: 100 }];

  // 1. Live steer inserts visible user message immediately without pending flag.
  const afterSteer = appendOptimisticSteeredMessage(initial, {
    messageId: 'm-steer-2',
    requestId: 'req-steer-1',
    text: 'Focus on errors only',
    runId: 'run-1',
    createdAt: 200,
  });
  assert.equal(afterSteer.length, 2);
  assert.equal(afterSteer[1]?.id, 'm-steer-2');
  assert.equal(afterSteer[1]?.role, 'user');
  assert.equal(afterSteer[1]?.text, 'Focus on errors only');
  assert.equal(afterSteer[1]?.runId, 'run-1');
  assert.equal(afterSteer[1]?.pending, undefined);

  // 2. Duplicate insert with same requestId or messageId is a no-op returning the same reference.
  const dupByReq = appendOptimisticSteeredMessage(afterSteer, {
    requestId: 'req-steer-1',
    text: 'Focus on errors only',
    runId: 'run-1',
  });
  assert.equal(dupByReq, afterSteer);

  const dupById = appendOptimisticSteeredMessage(afterSteer, {
    messageId: 'm-steer-2',
    requestId: 'req-steer-other',
    text: 'Focus on errors only',
    runId: 'run-1',
  });
  assert.equal(dupById, afterSteer);

  // 3. Fallback local ID when messageId is omitted still reconciles cleanly when loadPage arrives.
  const withLocalId = appendOptimisticSteeredMessage(initial, {
    requestId: 'req-steer-local',
    text: 'Pivot now',
    runId: 'run-1',
    createdAt: 210,
  });
  assert.equal(withLocalId[1]?.id, 'local-steer-req-steer-local');
  const projected = projectStreamMessages(withLocalId, [
    initial[0]!,
    { id: 'm-server-2', seq: 2, role: 'user', text: 'Pivot now', runId: 'run-1', createdAt: 215 },
  ]);
  assert.equal(projected.length, 2);
  assert.equal(projected[0], initial[0]);
  assert.equal(projected[1]?.id, 'm-server-2');
});
