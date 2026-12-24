import assert from 'node:assert/strict';
import test from 'node:test';
import {
  deriveLiveFailedRunTriggerFields,
  isInteractiveAssistantMessageRetryable,
  isScheduleFailedTurn,
  isScheduleTriggerKind,
  resolveFailedTurnEditableUserMessage,
} from './failed-turn-recovery';

test('isScheduleTriggerKind and isScheduleFailedTurn match schedule and schedule_trial strictly', () => {
  assert.equal(isScheduleTriggerKind('schedule'), true);
  assert.equal(isScheduleTriggerKind('schedule_trial'), true);
  assert.equal(isScheduleTriggerKind('bot_message'), false);
  assert.equal(isScheduleFailedTurn({ triggerKind: 'schedule', scheduleId: 'sched-1' }), true);
  assert.equal(isScheduleFailedTurn({ triggerKind: 'schedule', scheduleId: '   ' }), false);
  assert.equal(isScheduleFailedTurn({ triggerKind: 'bot_message', scheduleId: 'sched-1' }), false);
});

test('deriveLiveFailedRunTriggerFields marks automated turns non-retryable and preserves scheduleId', () => {
  assert.deepEqual(deriveLiveFailedRunTriggerFields(undefined), { retryable: true });
  assert.deepEqual(deriveLiveFailedRunTriggerFields({ kind: 'schedule', label: 'Daily Sync', sourceId: 'sched-42' }), {
    retryable: false,
    trigger: { kind: 'schedule', label: 'Daily Sync', sourceId: 'sched-42' },
    triggerKind: 'schedule',
    scheduleId: 'sched-42',
  });
  assert.deepEqual(
    deriveLiveFailedRunTriggerFields({ kind: 'proactive_heartbeat', label: 'Check-in', sourceId: 'loop-1' }),
    {
      retryable: false,
      trigger: { kind: 'proactive_heartbeat', label: 'Check-in', sourceId: 'loop-1' },
      triggerKind: 'proactive_heartbeat',
    },
  );
});

test('isInteractiveAssistantMessageRetryable excludes automated turns and delegation wakeups', () => {
  assert.equal(isInteractiveAssistantMessageRetryable({ role: 'assistant', runId: 'run-1' }), true);
  assert.equal(isInteractiveAssistantMessageRetryable({ role: 'user', runId: 'run-1' }), false);
  assert.equal(isInteractiveAssistantMessageRetryable({ role: 'assistant', runId: '   ' }), false);
  assert.equal(
    isInteractiveAssistantMessageRetryable({ role: 'assistant', runId: 'run-1', trigger: { kind: 'schedule' } }),
    false,
  );
  assert.equal(
    isInteractiveAssistantMessageRetryable(
      { role: 'assistant', runId: 'run-1' },
      { trigger: 'bot_message', origin: { delegationWakeup: true } },
    ),
    false,
  );
});

test('resolveFailedTurnEditableUserMessage resolves exact messageId or trailing turn without crossing settled replies', () => {
  const transcript = [
    { id: 'u1', role: 'user', text: 'Earlier prompt', runId: 'run-old' },
    { id: 'a1', role: 'assistant', text: 'Earlier reply', runId: 'run-old' },
    { id: 'u2', role: 'user', text: 'Current prompt', runId: 'run-cur' },
    { id: 'a2', role: 'assistant', text: 'Partial output', runId: 'run-cur' },
  ];

  assert.equal(
    resolveFailedTurnEditableUserMessage(
      { runId: 'run-cur', triggerKind: 'bot_message', userMessageId: 'u2' },
      transcript,
    )?.id,
    'u2',
  );
  assert.equal(resolveFailedTurnEditableUserMessage({ runId: 'run-cur', retryable: true }, transcript)?.id, 'u2');
  assert.equal(resolveFailedTurnEditableUserMessage({ runId: 'run-other', retryable: true }, transcript), null);
  assert.equal(resolveFailedTurnEditableUserMessage({ runId: 'run-cur', triggerKind: 'schedule' }, transcript), null);
});
