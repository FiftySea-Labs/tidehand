import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  botInspectorActivityEntryKey,
  buildBotInspectorActivitySections,
  buildBotModelMetaParts,
  computeContextMeter,
} from './bot-inspector-helpers';
import type { ResolvedMobileModelSelection } from './modelSelection';

describe('bot-inspector-helpers', () => {
  it('clamps context meter percentage and resolves semantic tone thresholds', () => {
    assert.deepEqual(computeContextMeter(undefined), { percent: 0, tone: 'accent' });
    assert.deepEqual(computeContextMeter(-12), { percent: 0, tone: 'accent' });
    assert.deepEqual(computeContextMeter(74.4), { percent: 74, tone: 'accent' });
    assert.deepEqual(computeContextMeter(75), { percent: 75, tone: 'warning' });
    assert.deepEqual(computeContextMeter(89.4), { percent: 89, tone: 'warning' });
    assert.deepEqual(computeContextMeter(90), { percent: 90, tone: 'danger' });
    assert.deepEqual(computeContextMeter(142), { percent: 100, tone: 'danger' });
  });

  it('builds deduplicated model metadata parts including ACP, step-committed, fast, and workspace default tags', () => {
    const model: ResolvedMobileModelSelection = {
      label: 'Claude Opus',
      providerName: 'Anthropic',
      effort: 'high',
      fast: true,
      isAcpPlugin: true,
      streamingMode: 'step-committed',
      source: 'workspace',
      unavailable: false,
    };
    const parts = buildBotModelMetaParts(model, 'en');
    assert.equal(parts[0], 'Anthropic');
    assert.ok(parts.length >= 5);

    const acpNamed: ResolvedMobileModelSelection = {
      ...model,
      providerName: 'Claude ACP Bridge',
      fast: false,
      source: 'bot',
    };
    const acpParts = buildBotModelMetaParts(acpNamed, 'en');
    assert.equal(acpParts.filter((p) => /\bacp\b/iu.test(p)).length, 1);
  });

  it('builds deterministic Activity sections and empty fallback state', () => {
    const emptySections = buildBotInspectorActivitySections({
      language: 'en',
      proactiveSupported: false,
      webhookCount: 0,
      activeWaits: [],
      openFollowUps: [],
      botSchedules: [],
      canCreateSchedule: false,
      hasViewAllSchedules: false,
    });
    assert.equal(emptySections.length, 1);
    assert.equal(emptySections[0]?.key, 'empty');
    assert.equal(botInspectorActivityEntryKey(emptySections[0]!.data[0]!), 'empty-followups');

    const populated = buildBotInspectorActivitySections({
      language: 'en',
      proactiveSupported: true,
      webhookCount: 2,
      activeWaits: [{ id: 'w1', label: 'Wait build', sourceKind: 'webhook' } as never],
      openFollowUps: [{ id: 'f1', title: 'Review PR', status: 'awaiting' } as never],
      botSchedules: [{ id: 's1', name: 'Daily standup', enabled: true } as never],
      canCreateSchedule: true,
      hasViewAllSchedules: true,
    });
    assert.deepEqual(
      populated.map((s) => s.key),
      ['proactive', 'webhooks', 'waits', 'followups', 'schedules'],
    );
    const scheduleEntries = populated[4]!.data;
    assert.equal(scheduleEntries.length, 2);
    assert.equal(botInspectorActivityEntryKey(scheduleEntries[0]!), 'schedule-s1');
    assert.equal(botInspectorActivityEntryKey(scheduleEntries[1]!), 'bot-schedule-actions');
  });
});
