import assert from 'node:assert/strict';
import test from 'node:test';
import { buildLegacyInboxSnapshot } from '@tidehand/remote-protocol';
import { normalizeMobileFailedRunSummary, type MobileChatMessage } from './botChatStore';
import {
  canRegenerateMobileAssistantMessage,
  deriveLiveFailedRunTriggerFields,
  isScheduleFailedTurn,
  mobileFailedTurnPresentation,
  resolveMobileFailedTurnEditableUserMessage,
} from './failedTurnRecovery';
import { resetAllRemoteStores, useAttentionStore, useRunStreamStore } from '../../stores/remoteStores';

function makeMsg(overrides: Partial<MobileChatMessage>): MobileChatMessage {
  return {
    id: 'msg-1',
    seq: 1,
    role: 'user',
    text: 'Hello',
    createdAt: 1_000,
    ...overrides,
  };
}

test('dismissal survives late live events, applies only to the unanswered tail and can be restored across devices', () => {
  resetAllRemoteStores();
  const { setSessionFailedRun, dismissSessionFailedRun } = useRunStreamStore.getState();
  const { syncUnifiedInbox } = useAttentionStore.getState();
  const failed = { runId: 'r1', status: 'failed', error: 'MODEL_PROTOCOL_TIMEOUT', source: 'live' } as const;
  const user = makeMsg({ text: '', runId: 'r1' });
  const current = () => useRunStreamStore.getState().failedRunBySession.s1;
  const display = () => mobileFailedTurnPresentation(current(), user, false);
  setSessionFailedRun('s1', failed);
  assert.equal(display(), 'card');
  dismissSessionFailedRun('s1', 'r1');
  assert.equal(display(), 'compact');
  setSessionFailedRun('s1', failed);
  assert.equal(display(), 'compact');
  assert.equal(mobileFailedTurnPresentation(current(), user, true), 'hidden');
  assert.equal(mobileFailedTurnPresentation(current(), { ...user, runId: 'r2' }, false), 'hidden');
  assert.equal(mobileFailedTurnPresentation(current(), { ...user, role: 'assistant' }, false), 'hidden');
  assert.equal(
    mobileFailedTurnPresentation({ ...failed, errorDismissed: true, triggerKind: 'schedule' }, user, false),
    'hidden',
  );

  const item = {
    id: 'failed_bot_turn:s1',
    kind: 'failed_bot_turn',
    ref: 's1',
    title: 'Timeout',
    entity: { kind: 'bot', id: 'b1', name: 'BOT', sessionId: 's1', runId: 'r1' },
  } as const;
  const restored = buildLegacyInboxSnapshot({ attentions: [] });
  restored.items.push({
    ...item,
    summary: '',
    group: 'fix',
    createdAt: 1,
    updatedAt: 2,
    fingerprint: 'run:r1:failed',
    availability: 'all',
    blocking: false,
    batchActions: ['dismiss'],
    payload: {},
  });
  syncUnifiedInbox('other', restored, 'active');
  assert.equal(display(), 'compact');
  syncUnifiedInbox('active', restored, 'active');
  assert.equal(display(), 'card');
  const dismissed = buildLegacyInboxSnapshot({ attentions: [] });
  dismissed.resolved.push({ ...item, status: 'dismissed', resolvedAt: 3, restorable: true });
  syncUnifiedInbox('active', dismissed, 'active');
  assert.equal(display(), 'compact');
  setSessionFailedRun('s1', { ...failed, runId: 'r2', status: 'interrupted' });
  syncUnifiedInbox('active', dismissed, 'active');
  assert.equal(current()?.runId, 'r2');
  assert.equal(display(), 'card');
  setSessionFailedRun('s1', null);
  assert.equal(display(), 'hidden');
});

test('deriveLiveFailedRunTriggerFields marks automated triggers non-retryable and preserves scheduleId', () => {
  assert.deepEqual(deriveLiveFailedRunTriggerFields(undefined), { retryable: true });

  assert.deepEqual(
    deriveLiveFailedRunTriggerFields({ kind: 'schedule', label: 'Daily poem', sourceId: 'sched-poem' }),
    {
      retryable: false,
      trigger: { kind: 'schedule', label: 'Daily poem', sourceId: 'sched-poem' },
      triggerKind: 'schedule',
      scheduleId: 'sched-poem',
    },
  );

  assert.deepEqual(
    deriveLiveFailedRunTriggerFields({ kind: 'schedule_trial', label: 'Daily poem', sourceId: 'sched-poem' }),
    {
      retryable: false,
      trigger: { kind: 'schedule_trial', label: 'Daily poem', sourceId: 'sched-poem' },
      triggerKind: 'schedule_trial',
      scheduleId: 'sched-poem',
    },
  );

  assert.deepEqual(
    deriveLiveFailedRunTriggerFields({ kind: 'proactive_watcher', label: 'Check-in', sourceId: 'loop-1' }),
    {
      retryable: false,
      trigger: { kind: 'proactive_watcher', label: 'Check-in', sourceId: 'loop-1' },
      triggerKind: 'proactive_watcher',
    },
  );
});

test('normalizeMobileFailedRunSummary and store merge preserve triggerKind and scheduleId for scheduled failures', () => {
  resetAllRemoteStores();
  const hydrated = normalizeMobileFailedRunSummary({
    id: 'run-sched-fail',
    status: 'interrupted',
    error: 'EXECUTION_UNKNOWN',
    startedAt: 1_700_000_000_000,
    request: {
      trigger: 'schedule',
      origin: { scheduleId: 'sched-9am', sourceLabel: 'Morning Reading' },
      input: { instruction: 'Read one classical poem' },
    },
  });
  assert.ok(hydrated);
  assert.equal(hydrated.retryable, false);
  assert.equal(hydrated.triggerKind, 'schedule');
  assert.equal(hydrated.scheduleId, 'sched-9am');
  assert.equal(hydrated.startedAt, 1_700_000_000_000);
  assert.deepEqual(hydrated.trigger, { kind: 'schedule', label: 'Morning Reading', sourceId: 'sched-9am' });
  assert.equal(isScheduleFailedTurn(hydrated), true);

  // Sparse live failure followed by hydration must keep live source while enriching trigger/startedAt/scheduleId/retryable=false.
  useRunStreamStore.getState().setSessionFailedRun('sess-sched', {
    runId: 'run-sched-fail',
    status: 'interrupted',
    error: 'EXECUTION_UNKNOWN',
    retryable: true,
    source: 'live',
  });
  useRunStreamStore.getState().setSessionFailedRun('sess-sched', hydrated);
  const merged = useRunStreamStore.getState().failedRunBySession['sess-sched'];
  assert.equal(merged?.source, 'live');
  assert.equal(merged?.retryable, false);
  assert.equal(merged?.triggerKind, 'schedule');
  assert.equal(merged?.scheduleId, 'sched-9am');
  assert.equal(merged?.startedAt, 1_700_000_000_000);
  assert.deepEqual(merged?.trigger, { kind: 'schedule', label: 'Morning Reading', sourceId: 'sched-9am' });

  resetAllRemoteStores();
});

test('resolveMobileFailedTurnEditableUserMessage blocks non-bot_message triggers and targets exact userMessageId', () => {
  const mixedMessages: MobileChatMessage[] = [
    makeMsg({ id: 'u-old', seq: 1, role: 'user', text: 'Old manual prompt', runId: 'run-old' }),
    makeMsg({ id: 'a-old', seq: 2, role: 'assistant', text: 'Old reply', runId: 'run-old' }),
  ];

  // Scheduled failure in mixed session must NOT grab u-old (which would risk truncating history on editAndResend).
  assert.equal(
    resolveMobileFailedTurnEditableUserMessage(
      { runId: 'run-sched-1', retryable: false, triggerKind: 'schedule' },
      mixedMessages,
    ),
    null,
  );

  // Dedicated schedule session with zero user messages also resolves to null.
  const scheduleOnlyMessages: MobileChatMessage[] = [
    makeMsg({ id: 'a-1', seq: 1, role: 'assistant', text: 'Previous scheduled poem', runId: 'run-prev' }),
  ];
  assert.equal(
    resolveMobileFailedTurnEditableUserMessage(
      { runId: 'run-sched-2', retryable: false, triggerKind: 'schedule' },
      scheduleOnlyMessages,
    ),
    null,
  );

  // Standard bot_message failure with explicit userMessageId targets that exact user message.
  const chatMessages: MobileChatMessage[] = [
    ...mixedMessages,
    makeMsg({ id: 'u-cur', seq: 3, role: 'user', text: 'Explain this poem', runId: 'run-cur' }),
    makeMsg({ id: 'u-img-only', seq: 4, role: 'user', text: '   ', runId: 'run-img' }),
  ];
  assert.equal(
    resolveMobileFailedTurnEditableUserMessage(
      { runId: 'run-cur', retryable: true, triggerKind: 'bot_message', userMessageId: 'u-cur' },
      chatMessages,
    )?.id,
    'u-cur',
  );

  // Attachment-only empty-text user message must not expose a no-op Edit & resend button.
  assert.equal(
    resolveMobileFailedTurnEditableUserMessage(
      { runId: 'run-img', retryable: true, triggerKind: 'bot_message', userMessageId: 'u-img-only' },
      chatMessages,
    ),
    null,
  );

  // Live bot_message failure without userMessageId still matches the trailing turn (skipping partial reply of same runId).
  const liveMessages: MobileChatMessage[] = [
    ...mixedMessages,
    makeMsg({ id: 'u-live', seq: 3, role: 'user', text: 'Live prompt', runId: 'run-live' }),
    makeMsg({ id: 'a-live-partial', seq: 4, role: 'assistant', text: 'Partial...', runId: 'run-live' }),
  ];
  assert.equal(
    resolveMobileFailedTurnEditableUserMessage({ runId: 'run-live', retryable: true }, liveMessages)?.id,
    'u-live',
  );

  // Live failure after an unrelated settled assistant turn must not reach back to u-old.
  assert.equal(
    resolveMobileFailedTurnEditableUserMessage({ runId: 'run-wakeup', retryable: true }, mixedMessages),
    null,
  );
});

test('canRegenerateMobileAssistantMessage requires an interactive assistant message with runId', () => {
  assert.equal(canRegenerateMobileAssistantMessage(makeMsg({ role: 'assistant', runId: 'run-chat-1' })), true);
  assert.equal(canRegenerateMobileAssistantMessage(makeMsg({ role: 'assistant', runId: undefined })), false);
  assert.equal(canRegenerateMobileAssistantMessage(makeMsg({ role: 'user', runId: 'run-chat-1' })), false);
  assert.equal(
    canRegenerateMobileAssistantMessage(
      makeMsg({
        role: 'assistant',
        runId: 'run-trial-1',
        trigger: { kind: 'schedule_trial', sourceId: 'sched-1', label: 'Daily poem' },
      }),
    ),
    false,
  );
  assert.equal(
    canRegenerateMobileAssistantMessage(
      makeMsg({ role: 'assistant', runId: 'run-proactive-1', trigger: { kind: 'proactive_heartbeat' } }),
    ),
    false,
  );
});
