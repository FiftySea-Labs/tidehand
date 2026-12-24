import assert from 'node:assert/strict';
import test from 'node:test';
import type { Run } from '../../../shared/host';
import {
  isDesktopBotMessageRetryable,
  resolveDesktopFailedTurnEditableUserMessage,
  resolveDesktopFailedTurnScheduleId,
} from './failedTurnRecovery';

function makeRun(overrides: Omit<Partial<Run>, 'request'> & { request?: Partial<Run['request']> } = {}): Run {
  const { request: reqOverrides, ...rest } = overrides;
  return {
    id: 'run-1',
    version: 1,
    status: 'interrupted',
    error: 'EXECUTION_UNKNOWN',
    lastSeq: 1,
    createdAt: 1_000,
    request: {
      requestId: 'req-1',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 'sess-1' },
      input: {},
      ...reqOverrides,
    },
    ...rest,
  } as Run;
}

test('resolveDesktopFailedTurnEditableUserMessage returns null for non-bot_message triggers even with prior user messages', () => {
  const transcript = [
    { id: 'u-old', role: 'user', text: 'Earlier unrelated question', runId: 'run-old' },
    { id: 'a-old', role: 'assistant', text: 'Earlier answer', runId: 'run-old' },
  ];

  const scheduleRun = makeRun({
    id: 'run-sched-1',
    request: {
      trigger: 'schedule',
      origin: { scheduleId: 'sched-1' },
      input: { instruction: 'Read a poem every morning' },
    },
  });
  const trialRun = makeRun({
    id: 'run-trial-1',
    request: {
      trigger: 'schedule_trial',
      origin: { scheduleId: 'sched-1' },
      input: { instruction: 'Read a poem every morning' },
    },
  });
  const proactiveRun = makeRun({
    id: 'run-proactive-1',
    request: { trigger: 'proactive' },
  });

  assert.equal(resolveDesktopFailedTurnEditableUserMessage(scheduleRun, transcript), null);
  assert.equal(resolveDesktopFailedTurnEditableUserMessage(trialRun, transcript), null);
  assert.equal(resolveDesktopFailedTurnEditableUserMessage(proactiveRun, transcript), null);
});

test('resolveDesktopFailedTurnEditableUserMessage fails closed when run trigger is missing, undefined, or empty', () => {
  const transcript = [{ id: 'u-1', role: 'user', text: 'Latest user message', runId: 'run-missing-trigger' }];

  const undefinedTriggerRun = makeRun({
    id: 'run-missing-trigger',
    request: { trigger: undefined as unknown as Run['request']['trigger'] },
  });
  const emptyTriggerRun = makeRun({
    id: 'run-missing-trigger',
    request: { trigger: '' as unknown as Run['request']['trigger'], input: { messageId: 'u-1' } },
  });
  const missingTriggerRun = makeRun({
    id: 'run-missing-trigger',
    request: { input: { messageId: 'u-1' } },
  });
  delete (missingTriggerRun.request as { trigger?: unknown }).trigger;

  assert.equal(resolveDesktopFailedTurnEditableUserMessage(undefinedTriggerRun, transcript), null);
  assert.equal(resolveDesktopFailedTurnEditableUserMessage(emptyTriggerRun, transcript), null);
  assert.equal(resolveDesktopFailedTurnEditableUserMessage(missingTriggerRun, transcript), null);
});

test('resolveDesktopFailedTurnEditableUserMessage matches exact userMessageId and refuses unrelated fallback', () => {
  const transcript = [
    { id: 'u-1', role: 'user', text: 'First prompt', runId: 'run-0' },
    { id: 'a-1', role: 'assistant', text: 'First reply', runId: 'run-0' },
    { id: 'u-2', role: 'user', text: 'Target prompt', runId: 'run-2' },
    { id: 'u-empty', role: 'user', text: '   ', runId: 'run-3' },
  ];

  const matched = resolveDesktopFailedTurnEditableUserMessage(
    makeRun({ id: 'run-2', request: { trigger: 'bot_message', input: { messageId: 'u-2' } } }),
    transcript,
  );
  assert.equal(matched?.id, 'u-2');
  assert.equal(matched?.text, 'Target prompt');

  // Empty-text (attachment-only) target must return null instead of falling back to u-1.
  const emptyTarget = resolveDesktopFailedTurnEditableUserMessage(
    makeRun({ id: 'run-3', request: { trigger: 'bot_message', input: { messageId: 'u-empty' } } }),
    transcript,
  );
  assert.equal(emptyTarget, null);

  // Deleted/unloaded target must return null instead of falling back to an unrelated user message.
  const missingTarget = resolveDesktopFailedTurnEditableUserMessage(
    makeRun({ id: 'run-4', request: { trigger: 'bot_message', input: { messageId: 'u-deleted' } } }),
    transcript,
  );
  assert.equal(missingTarget, null);
});

test('resolveDesktopFailedTurnEditableUserMessage handles missing userMessageId safely without crossing unrelated assistant turns', () => {
  const withPartialReply = [
    { id: 'u-1', role: 'user', text: 'Retry me', runId: 'run-live' },
    { id: 'a-partial', role: 'assistant', text: 'Partial output', runId: 'run-live' },
  ];
  assert.equal(resolveDesktopFailedTurnEditableUserMessage(makeRun({ id: 'run-live' }), withPartialReply)?.id, 'u-1');

  // Delegation wakeup (bot_message without messageId) after an earlier settled turn must not grab u-old.
  const afterSettledTurn = [
    { id: 'u-old', role: 'user', text: 'Old user turn', runId: 'run-old' },
    { id: 'a-old', role: 'assistant', text: 'Old reply', runId: 'run-old' },
  ];
  assert.equal(
    resolveDesktopFailedTurnEditableUserMessage(
      makeRun({ id: 'run-wakeup', request: { trigger: 'bot_message', origin: { delegationWakeup: true } } }),
      afterSettledTurn,
    ),
    null,
  );
});

test('resolveDesktopFailedTurnScheduleId extracts scheduleId strictly for schedule and schedule_trial triggers', () => {
  assert.equal(
    resolveDesktopFailedTurnScheduleId(
      makeRun({ request: { trigger: 'schedule', origin: { scheduleId: 'sched-morning' } } }),
    ),
    'sched-morning',
  );
  assert.equal(
    resolveDesktopFailedTurnScheduleId(
      makeRun({ request: { trigger: 'schedule_trial', origin: { scheduleId: 'sched-trial' } } }),
    ),
    'sched-trial',
  );
  assert.equal(
    resolveDesktopFailedTurnScheduleId(
      makeRun({ request: { trigger: 'bot_message', origin: { scheduleId: 'sched-ignored' } } }),
    ),
    undefined,
  );
  assert.equal(
    resolveDesktopFailedTurnScheduleId(makeRun({ request: { trigger: 'schedule', origin: {} } })),
    undefined,
  );
});

test('isDesktopBotMessageRetryable allows only interactive bot_message assistant turns with runId', () => {
  assert.equal(
    isDesktopBotMessageRetryable({ runId: 'run-chat' }, makeRun({ request: { trigger: 'bot_message' } })),
    true,
  );
  assert.equal(isDesktopBotMessageRetryable({ runId: 'run-chat' }), true);
  assert.equal(isDesktopBotMessageRetryable({ runId: undefined }), false);
  assert.equal(
    isDesktopBotMessageRetryable({ runId: 'run-trial' }, makeRun({ request: { trigger: 'schedule_trial' } })),
    false,
  );
  assert.equal(
    isDesktopBotMessageRetryable({ runId: 'run-sched', trigger: { kind: 'schedule', sourceId: 'sched-1' } }),
    false,
  );
  assert.equal(
    isDesktopBotMessageRetryable({ runId: 'run-proactive', trigger: { kind: 'proactive_heartbeat' } }),
    false,
  );
  // Delegation wakeup turns carry trigger='bot_message' + origin.delegationWakeup=true and must never be retryable.
  const wakeupRun = makeRun({ request: { trigger: 'bot_message', origin: { delegationWakeup: true } } });
  assert.equal(
    isDesktopBotMessageRetryable({ runId: 'run-wakeup', trigger: { kind: 'delegation_wakeup' } }, wakeupRun),
    false,
  );
  assert.equal(isDesktopBotMessageRetryable({ runId: 'run-wakeup' }, wakeupRun), false);
});
