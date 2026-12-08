import assert from 'node:assert/strict';
import test from 'node:test';
import {
  deriveMessageTriggerMeta,
  formatCompactTurnTime,
  isSameMessageTriggerMeta,
  normalizeMessageTriggerMeta,
  resolveAssistantTurnBoundary,
} from './message-trigger';

test('deriveMessageTriggerMeta maps all automated trigger kinds and ignores standard user turns', () => {
  assert.deepEqual(
    deriveMessageTriggerMeta({
      trigger: 'schedule',
      origin: { scheduleId: 'sched-1', sourceLabel: 'Daily Holdings Sync', scheduledForUtc: 1700000000000 },
    }),
    {
      kind: 'schedule',
      label: 'Daily Holdings Sync',
      sourceId: 'sched-1',
      scheduledAt: 1700000000000,
    },
  );

  assert.deepEqual(
    deriveMessageTriggerMeta({
      trigger: 'schedule_trial',
      origin: { scheduleId: 'sched-2', sourceLabel: 'Morning Digest' },
    }),
    {
      kind: 'schedule_trial',
      label: 'Morning Digest',
      sourceId: 'sched-2',
    },
  );

  assert.deepEqual(
    deriveMessageTriggerMeta({
      trigger: 'proactive',
      origin: { kind: 'heartbeat', sourceLabel: 'Proactive check-in' },
    }),
    { kind: 'proactive_heartbeat' },
  );

  assert.deepEqual(
    deriveMessageTriggerMeta({
      trigger: 'proactive',
      origin: { kind: 'watcher', watcherId: 'watch-1', sourceLabel: 'Watch docs/' },
    }),
    {
      kind: 'proactive_watcher',
      label: 'Watch docs/',
      sourceId: 'watch-1',
    },
  );

  assert.deepEqual(
    deriveMessageTriggerMeta({
      trigger: 'follow_up',
      origin: { followUpId: 'fu-1', sourceLabel: 'Check deploy status' },
    }),
    {
      kind: 'follow_up',
      label: 'Check deploy status',
      sourceId: 'fu-1',
    },
  );

  // Legacy follow-up run without origin.sourceLabel extracts title from instruction.
  assert.deepEqual(
    deriveMessageTriggerMeta({
      trigger: 'follow_up',
      origin: { followUpId: 'fu-legacy' },
      input: { instruction: 'Follow up on: Verify PR checks\nReason: CI was pending' },
    }),
    {
      kind: 'follow_up',
      label: 'Verify PR checks',
      sourceId: 'fu-legacy',
    },
  );

  assert.deepEqual(
    deriveMessageTriggerMeta({
      trigger: 'bot_message',
      origin: { delegationWakeup: true, targetBotName: 'Researcher', childRunId: 'run-child-9' },
    }),
    {
      kind: 'delegation_wakeup',
      label: 'Researcher',
      sourceId: 'run-child-9',
    },
  );

  // Non-positive scheduledForUtc is omitted consistently with normalizeMessageTriggerMeta.
  assert.deepEqual(
    deriveMessageTriggerMeta({
      trigger: 'schedule',
      origin: { scheduleId: 'sched-zero', sourceLabel: 'Zero ts', scheduledForUtc: 0 },
    }),
    { kind: 'schedule', label: 'Zero ts', sourceId: 'sched-zero' },
  );

  assert.equal(isSameMessageTriggerMeta(undefined, undefined), true);
  assert.equal(
    isSameMessageTriggerMeta(
      { kind: 'schedule', label: 'A', sourceId: 's1' },
      { kind: 'schedule', label: 'A', sourceId: 's1' },
    ),
    true,
  );
  assert.equal(isSameMessageTriggerMeta({ kind: 'schedule', label: 'A' }, { kind: 'schedule', label: 'B' }), false);
  assert.equal(isSameMessageTriggerMeta(undefined, { kind: 'schedule' }), false);

  // Regular interactive user turn returns undefined.
  assert.equal(deriveMessageTriggerMeta({ trigger: 'bot_message', origin: { kind: 'remote_mobile' } }), undefined);
  assert.equal(deriveMessageTriggerMeta(null), undefined);
});

test('normalizeMessageTriggerMeta validates kind and sanitizes label length', () => {
  assert.equal(normalizeMessageTriggerMeta({ kind: 'unknown' }), undefined);
  assert.equal(normalizeMessageTriggerMeta(undefined), undefined);

  const longLabel = 'A'.repeat(200);
  const normalized = normalizeMessageTriggerMeta({
    kind: 'schedule',
    label: `  ${longLabel}  `,
    sourceId: 'sched-9',
    scheduledAt: 1700000000000,
  });
  assert.equal(normalized?.kind, 'schedule');
  assert.equal(normalized?.sourceId, 'sched-9');
  assert.equal(normalized?.scheduledAt, 1700000000000);
  assert.ok(normalized?.label && normalized.label.length <= 120 && normalized.label.endsWith('…'));
});

test('resolveAssistantTurnBoundary separates automated turns and consecutive assistant replies while leaving user->assistant clean', () => {
  // Standard user -> assistant turn: no extra chrome.
  assert.deepEqual(
    resolveAssistantTurnBoundary({
      prevMessage: { role: 'user' },
      trigger: undefined,
      hasPrecedingMessage: true,
    }),
    { showBoundary: false, showDivider: false, isConsecutiveAssistant: false },
  );

  // First message (non-automated): no boundary.
  assert.deepEqual(resolveAssistantTurnBoundary({ prevMessage: undefined, trigger: undefined }), {
    showBoundary: false,
    showDivider: false,
    isConsecutiveAssistant: false,
  });

  // First message (automated): show attribution header, no top divider.
  const trigger = { kind: 'schedule' as const, label: 'Daily sync', sourceId: 's1' };
  assert.deepEqual(
    resolveAssistantTurnBoundary({
      prevMessage: undefined,
      trigger,
      hasPrecedingMessage: false,
    }),
    { showBoundary: true, showDivider: false, trigger, isConsecutiveAssistant: false },
  );

  // Automated turn after an assistant reply: show both top divider and attribution header.
  assert.deepEqual(
    resolveAssistantTurnBoundary({
      prevMessage: { role: 'assistant' },
      trigger,
      hasPrecedingMessage: true,
    }),
    { showBoundary: true, showDivider: true, trigger, isConsecutiveAssistant: true },
  );

  // Consecutive assistant reply without trigger metadata (e.g., legacy host or deleted user prompt): fallback divider.
  assert.deepEqual(
    resolveAssistantTurnBoundary({
      prevMessage: { role: 'assistant' },
      trigger: undefined,
      hasPrecedingMessage: true,
    }),
    { showBoundary: true, showDivider: true, isConsecutiveAssistant: true },
  );

  // System compaction marker before assistant does not trigger consecutive-assistant fallback.
  assert.deepEqual(
    resolveAssistantTurnBoundary({
      prevMessage: { role: 'system', kind: 'compaction' },
      trigger: undefined,
      hasPrecedingMessage: true,
    }),
    { showBoundary: false, showDivider: false, isConsecutiveAssistant: false },
  );
});

test('formatCompactTurnTime formats same-day HH:mm and cross-day MM/DD HH:mm', () => {
  const now = new Date(2026, 11, 8, 16, 30, 0).getTime();
  const sameDay = new Date(2026, 11, 8, 9, 5, 0).getTime();
  const prevDay = new Date(2026, 11, 7, 2, 0, 0).getTime();

  assert.equal(formatCompactTurnTime(sameDay, now), '09:05');
  assert.equal(formatCompactTurnTime(prevDay, now), '12/07 02:00');
  assert.equal(formatCompactTurnTime(undefined, now), undefined);
  assert.equal(formatCompactTurnTime(0, now), undefined);
});
