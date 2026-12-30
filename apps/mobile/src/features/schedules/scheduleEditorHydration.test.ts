import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildInitialScheduleEditorDraft,
  parseLocalEndAtInput,
  parseValidatedStopConditions,
  resolveMobileScheduleEnabledOnSave,
} from './scheduleEditorHydration';

test('resolveMobileScheduleEnabledOnSave re-enables archived and terminalIssue rules on reschedule', () => {
  assert.equal(resolveMobileScheduleEnabledOnSave(null), true);
  assert.equal(resolveMobileScheduleEnabledOnSave({ enabled: false, archived: true }), true);
  assert.equal(
    resolveMobileScheduleEnabledOnSave({
      enabled: false,
      archived: false,
      terminalIssue: { kind: 'failed', occurredAt: Date.now() },
    }),
    true,
  );
  assert.equal(resolveMobileScheduleEnabledOnSave({ enabled: false, archived: false }), false);
  assert.equal(resolveMobileScheduleEnabledOnSave({ enabled: true, archived: false }), true);
});

test('parseLocalEndAtInput parses local dates and date-times without UTC shift and rejects invalid dates', () => {
  const dateOnly = parseLocalEndAtInput('2026-12-31');
  assert.ok(dateOnly !== null);
  const d1 = new Date(dateOnly);
  assert.equal(d1.getFullYear(), 2026);
  assert.equal(d1.getMonth(), 11);
  assert.equal(d1.getDate(), 31);
  assert.equal(d1.getHours(), 23);
  assert.equal(d1.getMinutes(), 59);

  const slashDateTime = parseLocalEndAtInput('2026/12/31 18:30');
  assert.ok(slashDateTime !== null);
  const d2 = new Date(slashDateTime);
  assert.equal(d2.getFullYear(), 2026);
  assert.equal(d2.getMonth(), 11);
  assert.equal(d2.getDate(), 31);
  assert.equal(d2.getHours(), 18);
  assert.equal(d2.getMinutes(), 30);

  assert.equal(parseLocalEndAtInput('2026-02-31 10:00'), null);
  assert.equal(parseLocalEndAtInput('not-a-date'), null);
});

test('parseValidatedStopConditions validates endAt, maxRuns, and clears removed values', () => {
  const ok = parseValidatedStopConditions({
    frequency: 'weekdays',
    endAtText: '2026-12-31 20:00',
    maxRunsText: '12',
    language: 'zh-CN',
  });
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(typeof ok.endAt, 'number');
    assert.equal(ok.maxRuns, 12);
  }

  const cleared = parseValidatedStopConditions({
    frequency: 'weekdays',
    endAtText: '',
    maxRunsText: '',
    existingEndAt: Date.now() + 3_600_000,
    existingMaxRuns: 5,
    language: 'en',
  });
  assert.equal(cleared.ok, true);
  if (cleared.ok) {
    assert.equal(cleared.endAt, null);
    assert.equal(cleared.maxRuns, null);
  }

  const badRuns = parseValidatedStopConditions({
    frequency: 'daily',
    endAtText: '',
    maxRunsText: '0',
    language: 'en',
  });
  assert.equal(badRuns.ok, false);
});

test('buildInitialScheduleEditorDraft preserves modelOverride and uses local tomorrow date on duplicate', () => {
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  const expectedTomorrow = `${tomorrow.getFullYear()}-${String(tomorrow.getMonth() + 1).padStart(2, '0')}-${String(tomorrow.getDate()).padStart(2, '0')}`;

  const draft = buildInitialScheduleEditorDraft({
    duplicateFrom: {
      id: 'sched-1',
      version: 2,
      name: 'Release check',
      mode: 'bot',
      owner: { kind: 'bot', id: 'bot-1' },
      targetId: 'bot-1',
      instruction: 'Check release items',
      frequency: 'once',
      date: '2026-12-20',
      time: '09:30',
      timeZone: 'Asia/Shanghai',
      enabled: false,
      archived: true,
      modelOverride: { kind: 'direct', connectionId: 'conn-1', modelId: 'm-1' },
    },
    flows: [],
    creatableBots: [{ id: 'bot-1', name: 'Alpha', version: 1, archived: false } as never],
    creatableFlows: [],
    fallbackTimeZone: 'Asia/Shanghai',
    language: 'en',
  });

  assert.equal(draft.date, expectedTomorrow);
  assert.deepEqual(draft.modelOverride, { kind: 'direct', connectionId: 'conn-1', modelId: 'm-1' });
  assert.equal(draft.endAtText, '');
});

test('schedule deadlines use the rule zone, preserve old instants and reject skipped local times', () => {
  const base = { frequency: 'weekdays', timeZone: 'America/Los_Angeles', language: 'zh-CN' as const, maxRunsText: '' };
  const deadline = (endAtText: string, existingEndAt?: number) =>
    parseValidatedStopConditions({ ...base, endAtText, existingEndAt });
  const parsed = deadline('2026-12-31 10:00');
  assert.ok(parsed.ok);
  assert.equal(parsed.endAt, Date.parse('2026-12-31T18:00Z'));
  const inclusive = deadline('2026/12/31');
  assert.ok(inclusive.ok);
  assert.equal(inclusive.endAt, Date.parse('2027-01-01T07:59Z'));
  assert.equal(deadline('2026-03-08 02:30').ok, false);
  const original = Date.parse('2026-11-01T09:30:37.001Z');
  const unchanged = deadline('2026-11-01 01:30', original);
  assert.ok(unchanged.ok);
  assert.equal(unchanged.endAt, original);
  const repeated = deadline('2026-11-01 01:30');
  assert.ok(repeated.ok);
  assert.equal(repeated.endAt, Date.parse('2026-11-01T08:30Z'));
  for (const maxRunsText of ['', '0', '1', '1.5', '1000', '1001', 'abc']) {
    const check = parseValidatedStopConditions({ ...base, endAtText: '', maxRunsText });
    assert.equal(check.ok, ['', '1', '1000'].includes(maxRunsText));
  }
});
