import assert from 'node:assert/strict';
import test from 'node:test';
import type { RemoteRpcClient } from '@tidehand/remote-protocol';
import { createBotChatController, normalizeActiveBotRuns } from './botChatStore';
import { isRunStatusActive } from '../../stores/remoteStores';

type TopicHandler = (event: { topic: string; seq: number; type: string; payload: Record<string, unknown> }) => void;

function createMockRpc(responder: (action: string, input?: Record<string, unknown>) => Promise<unknown>) {
  const listeners = new Set<TopicHandler>();
  const calls: Array<{ action: string; input?: Record<string, unknown> }> = [];
  const client = {
    invoke: async <T = unknown>(action: string, input?: Record<string, unknown>): Promise<T> => {
      calls.push({ action, input });
      return (await responder(action, input)) as T;
    },
    onTopicEvent: (fn: TopicHandler) => {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    subscribe: async () => {},
    hasNegotiatedCapability: () => true,
  } as unknown as RemoteRpcClient;

  return {
    client,
    calls,
    emit(topic: string, seq: number, type: string, payload: Record<string, unknown>) {
      for (const fn of listeners) fn({ topic, seq, type, payload });
    },
  };
}

test('mobile botChatStore aligns steerCapability, lockQueuedEdit, reorderQueued, and editAndResend outbox idempotency', async () => {
  let editFailOnce = true;
  let seqId = 0;
  const mock = createMockRpc(async (action, input) => {
    if (action === 'runs.steerCapability') {
      // Simulate host returning `{ mode: 'native' }` without `supported` (strict schema check).
      return { mode: 'native' };
    }
    if (action === 'runs.steerActive') {
      return { delivery: 'steered', runId: 'run-active-1' };
    }
    if (action === 'runs.lockQueuedEdit') {
      return { runId: input?.runId, locked: input?.locked };
    }
    if (action === 'runs.reorderQueued') {
      return { runIds: input?.runIds };
    }
    if (action === 'conversations.editAndResend') {
      if (editFailOnce) {
        editFailOnce = false;
        throw new Error('NETWORK_DROPPED');
      }
      return { runId: 'run-edited-1' };
    }
    return {};
  });

  const ctrl = createBotChatController(mock.client, () => `id-${++seqId}`);
  try {
    // 1. steerCapability `{ mode: 'native' }` routes to `runs.steerActive` (not `conversations.send`).
    const steered = await ctrl.steerOrQueue({ botId: 'bot-1', sessionId: 'sess-1', text: 'Pivot now' });
    assert.equal(steered.delivery, 'steered');
    const steerCall = mock.calls.find((c) => c.action === 'runs.steerActive');
    assert.ok(steerCall, 'must invoke runs.steerActive when mode is native');
    assert.equal(steerCall.input?.botId, 'bot-1');
    assert.equal(steerCall.input?.sessionId, 'sess-1');
    assert.equal(typeof steerCall.input?.requestId, 'string');

    // 2. lockQueuedEdit sends `{ runId, locked }` (never `{ lock }`).
    await ctrl.lockQueuedEdit('run-q1', true);
    const lockCall = mock.calls.find((c) => c.action === 'runs.lockQueuedEdit');
    assert.deepEqual(lockCall?.input, { runId: 'run-q1', locked: true });

    // 3. reorderQueued sends `{ botId, sessionId, runIds }`.
    await ctrl.reorderQueued('bot-1', 'sess-1', ['run-q2', 'run-q1']);
    const reorderCall = mock.calls.find((c) => c.action === 'runs.reorderQueued');
    assert.deepEqual(reorderCall?.input, { botId: 'bot-1', sessionId: 'sess-1', runIds: ['run-q2', 'run-q1'] });

    // 4. editAndResend reuses identical requestId across network failure retry, then clears outbox after success.
    await assert.rejects(() => ctrl.editAndResend('bot-1', 'sess-1', 'msg-1', 'Fixed prompt'), /NETWORK_DROPPED/);
    const retried = await ctrl.editAndResend('bot-1', 'sess-1', 'msg-1', 'Fixed prompt');
    assert.equal(retried.runId, 'run-edited-1');
    const editCalls = mock.calls.filter((c) => c.action === 'conversations.editAndResend');
    assert.equal(editCalls.length, 2);
    assert.equal(editCalls[0]?.input?.requestId, editCalls[1]?.input?.requestId);
  } finally {
    ctrl.dispose();
  }
});

test('mobile botChatStore merges tool_start/tool_end and run.step by stepId/label/error and tracks dispatching/cancelling statuses', async () => {
  const mock = createMockRpc(async (action) => {
    if (action === 'runs.events') {
      // Simulate raw host events replayed during reconnect catch-up.
      return [
        { seq: 1, type: 'attempt_phase', payload: { phase: 'send_intent', runStatus: 'dispatching' } },
        { seq: 2, type: 'tool_start', payload: { stepId: 'st-1', label: 'Read config.json', status: 'running' } },
        {
          seq: 3,
          type: 'tool_end',
          payload: { stepId: 'st-1', label: 'Read config.json', status: 'failed', error: 'ENOENT' },
        },
      ];
    }
    if (action === 'runs.get') {
      return { id: 'run-sync-1', status: 'running', text: 'Checking...', lastSeq: 3 };
    }
    return {};
  });

  const ctrl = createBotChatController(mock.client);
  try {
    // Active run status checks include both dispatching and cancelling (B-16).
    assert.equal(isRunStatusActive('dispatching'), true);
    assert.equal(isRunStatusActive('cancelling'), true);
    const hydrated = normalizeActiveBotRuns([
      { id: 'run-disp', status: 'dispatching', request: { target: { sessionId: 's1' } } },
      { id: 'run-canc', status: 'cancelling', request: { target: { sessionId: 's1' } } },
    ]);
    assert.deepEqual(
      hydrated.map((r) => `${r.runId}:${r.status}`),
      ['run-disp:dispatching', 'run-canc:cancelling'],
    );

    // Real-time `run.status` and `run.step` with Host payload field names (`stepId`, `label`, `error`).
    mock.emit('run:run-live-1', 1, 'run.status', { runId: 'run-live-1', status: 'dispatching' });
    assert.equal(ctrl.getActiveRun('run-live-1')?.status, 'dispatching');

    mock.emit('run:run-live-1', 2, 'run.step', {
      runId: 'run-live-1',
      stepId: 'tool-42',
      label: 'Run unit tests',
      status: 'running',
    });
    mock.emit('run:run-live-1', 3, 'run.step', {
      runId: 'run-live-1',
      stepId: 'tool-42',
      label: 'Run unit tests',
      status: 'confirmed',
    });
    // Invalid status on run.status (e.g., stray 'confirmed') must never corrupt run status.
    mock.emit('run:run-live-1', 4, 'run.status', { runId: 'run-live-1', status: 'confirmed' });

    const live = ctrl.getActiveRun('run-live-1');
    assert.equal(live?.status, 'dispatching');
    assert.equal(live?.steps.length, 1, 'tool_start and tool_end with same stepId must merge into one step');
    assert.deepEqual(live?.steps[0], {
      id: 'tool-42',
      title: 'Run unit tests',
      status: 'confirmed',
    });

    // Catch-up replay of raw host `runs.events` (`tool_start`, `tool_end`, `attempt_phase`) also merges cleanly.
    const caughtUp = await ctrl.catchUpRun('run-sync-1');
    assert.equal(caughtUp?.steps.length, 1);
    assert.deepEqual(caughtUp?.steps[0], {
      id: 'st-1',
      title: 'Read config.json',
      status: 'failed',
      error: 'ENOENT',
    });
  } finally {
    ctrl.dispose();
  }
});

test('mobile botChatStore steerOrQueue subscribes to run topic on fallback when delta-sync-v1 is not negotiated', async () => {
  const subscribed: string[][] = [];
  const client = {
    invoke: async <T = unknown>(action: string): Promise<T> => {
      if (action === 'runs.steerCapability') return { mode: 'native', supported: true } as T;
      if (action === 'runs.steerActive') {
        return { delivery: 'queued', runId: 'run-fallback-sub-1', reason: 'NO_ACTIVE_TURN' } as T;
      }
      return {} as T;
    },
    onTopicEvent: () => () => {},
    subscribe: async (topics: string[]) => {
      subscribed.push(topics);
    },
    hasNegotiatedCapability: () => false,
  } as unknown as RemoteRpcClient;

  const ctrl = createBotChatController(client, () => 'req-steer-sub-1');
  try {
    const res = await ctrl.steerOrQueue({
      botId: 'bot-1',
      sessionId: 'sess-1',
      text: 'Follow up',
    });
    assert.equal(res.delivery, 'queued');
    assert.equal(res.runId, 'run-fallback-sub-1');
    assert.deepEqual(subscribed, [['run:run-fallback-sub-1']]);
  } finally {
    ctrl.dispose();
  }
});

test('mobile botChatStore composite bot loader forwards ifNoneMatch/ifNoneMatchSessionId and handles pageUnchanged 304', async () => {
  const mock = createMockRpc(async (action, input) => {
    if (action === 'conversations.openBot') {
      if (input?.ifNoneMatch === 'etag-s1' && input?.ifNoneMatchSessionId === 'sess-1') {
        return {
          sessions: [{ id: 'sess-1', botId: 'bot-1', title: 'Main', updatedAt: 100 }],
          activeSessionId: 'sess-1',
          page: null,
          pageUnchanged: true,
          etag: 'etag-s1',
          activeRuns: [],
          latestFailedRun: null,
        };
      }
      return {
        sessions: [{ id: 'sess-1', botId: 'bot-1', title: 'Main', updatedAt: 100 }],
        activeSessionId: 'sess-1',
        etag: 'etag-s1',
        page: {
          items: [{ id: 'm1', seq: 1, role: 'user', text: 'hello', createdAt: 100 }],
          hasMore: false,
        },
        activeRuns: [],
        latestFailedRun: null,
      };
    }
    return {};
  });

  const ctrl = createBotChatController(mock.client);
  try {
    const first = await ctrl.openBot('bot-1');
    assert.equal(first.pageUnchanged, undefined);
    assert.equal(first.page?.messages.length, 1);
    assert.equal(first.page?.etag, 'etag-s1');

    const second = await ctrl.openBot('bot-1', undefined, 30, {
      ifNoneMatch: 'etag-s1',
      ifNoneMatchSessionId: 'sess-1',
    });
    assert.equal(second.pageUnchanged, true);
    assert.equal(second.page, undefined);
    assert.equal(second.etag, 'etag-s1');
    assert.equal(second.activeSessionId, 'sess-1');
    const secondCall = mock.calls.at(-1);
    assert.equal(secondCall?.input?.ifNoneMatch, 'etag-s1');
    assert.equal(secondCall?.input?.ifNoneMatchSessionId, 'sess-1');
  } finally {
    ctrl.dispose();
  }
});

test('mobile botChatStore steerOrQueue preserves steerOutbox requestId across transient errors and returns messageId', async () => {
  let failOnce = true;
  let seqId = 0;
  const mock = createMockRpc(async (action) => {
    if (action === 'runs.steerCapability') return { mode: 'native', supported: true };
    if (action === 'runs.steerActive') {
      if (failOnce) {
        failOnce = false;
        throw new Error('TRANSIENT_SOCKET_DROP');
      }
      return {
        delivery: 'queued',
        runId: 'run-steer-retry-1',
        messageId: 'msg-steer-retry-1',
        reason: 'ACTIVE_TURN_SETTLED',
      };
    }
    return {};
  });

  const ctrl = createBotChatController(mock.client, () => `steer-id-${++seqId}`);
  try {
    await assert.rejects(
      () => ctrl.steerOrQueue({ botId: 'bot-1', sessionId: 'sess-1', text: 'Retry steer safely' }),
      /TRANSIENT_SOCKET_DROP/,
    );
    const retried = await ctrl.steerOrQueue({ botId: 'bot-1', sessionId: 'sess-1', text: 'Retry steer safely' });
    const steerCalls = mock.calls.filter((c) => c.action === 'runs.steerActive');
    assert.equal(steerCalls.length, 2);
    assert.equal(
      steerCalls[0]?.input?.requestId,
      steerCalls[1]?.input?.requestId,
      'retry after transient steerActive failure must reuse the same steerOutbox requestId',
    );
    assert.equal(retried.delivery, 'queued');
    assert.equal(retried.runId, 'run-steer-retry-1');
    assert.equal((retried as { messageId?: string }).messageId, 'msg-steer-retry-1');

    // After success, steerOutbox entry is cleared so a later identical message gets a fresh requestId.
    await ctrl.steerOrQueue({ botId: 'bot-1', sessionId: 'sess-1', text: 'Retry steer safely' });
    const allSteerCalls = mock.calls.filter((c) => c.action === 'runs.steerActive');
    assert.equal(allSteerCalls.length, 3);
    assert.notEqual(allSteerCalls[2]?.input?.requestId, allSteerCalls[1]?.input?.requestId);
  } finally {
    ctrl.dispose();
  }
});

test('mobile botChatStore steerOrQueue preserves messageId on queue-only conversations.send path', async () => {
  const mock = createMockRpc(async (action) => {
    if (action === 'runs.steerCapability') return { mode: 'queue-only', supported: false };
    if (action === 'conversations.send') {
      return { runId: 'run-queue-only-1', messageId: 'msg-queue-only-1' };
    }
    return {};
  });

  const ctrl = createBotChatController(mock.client, () => 'req-qonly-1');
  try {
    const res = await ctrl.steerOrQueue({
      botId: 'bot-1',
      sessionId: 'sess-1',
      text: 'Queue while active',
    });
    assert.equal(res.delivery, 'queued');
    assert.equal(res.runId, 'run-queue-only-1');
    assert.equal(res.messageId, 'msg-queue-only-1');
  } finally {
    ctrl.dispose();
  }
});
