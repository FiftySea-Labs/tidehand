import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  botInspectorActivityEntryKey,
  buildBotInspectorActivitySections,
  buildBotModelMetaParts,
  computeContextMeter,
  resolveMobileContextGauge,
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

  it('resolves mobile context gauge against the effective auto-compact window and computes threshold mark', () => {
    const softCapped = resolveMobileContextGauge({
      usedTokens: 380_000,
      windowTokens: 1_048_576,
      effectiveAutoCompactWindow: 500_000,
      autoCompactAtTokens: 400_000,
      percent: 36,
    });
    assert.equal(softCapped.meterWindowTokens, 500_000);
    assert.equal(softCapped.percent, 76);
    assert.equal(softCapped.tone, 'warning');
    assert.equal(softCapped.thresholdTokens, 400_000);
    assert.equal(softCapped.thresholdPercent, 80);
    assert.equal(softCapped.isSoftCapped, true);
    assert.equal(softCapped.supportsExtendedContext, true);

    const extended = resolveMobileContextGauge({
      usedTokens: 380_000,
      windowTokens: 1_048_576,
      effectiveAutoCompactWindow: 1_048_576,
      autoCompactAtTokens: 838_860,
    });
    assert.equal(extended.meterWindowTokens, 1_048_576);
    assert.equal(extended.percent, 36);
    assert.equal(extended.tone, 'accent');
    assert.equal(extended.thresholdTokens, 838_860);
    assert.ok(extended.thresholdPercent !== null && Math.abs(extended.thresholdPercent - 80) < 0.01);
    assert.equal(extended.isSoftCapped, false);
    assert.equal(extended.supportsExtendedContext, true);

    // Models <= 500K (e.g. 400K) do not show extended-context toggle unless host soft-capped them.
    const standard400k = resolveMobileContextGauge({
      usedTokens: 200_000,
      windowTokens: 400_000,
      effectiveAutoCompactWindow: 400_000,
      autoCompactAtTokens: 320_000,
    });
    assert.equal(standard400k.isSoftCapped, false);
    assert.equal(standard400k.supportsExtendedContext, false);

    // Mixed-version backward compatibility: older host soft-capping a 400K model at 200K still surfaces toggle.
    const legacySoftCapped400k = resolveMobileContextGauge({
      usedTokens: 150_000,
      windowTokens: 400_000,
      effectiveAutoCompactWindow: 200_000,
      autoCompactAtTokens: 160_000,
    });
    assert.equal(legacySoftCapped400k.isSoftCapped, true);
    assert.equal(legacySoftCapped400k.supportsExtendedContext, true);

    // Once toggled ON against an older 200K host, 400K returns effectiveAutoCompactWindow=400K;
    // toggle must remain visible so the user can turn it back OFF without getting stuck.
    const legacyExtended400k = resolveMobileContextGauge({
      usedTokens: 150_000,
      windowTokens: 400_000,
      effectiveAutoCompactWindow: 400_000,
      autoCompactAtTokens: 320_000,
      allowExtendedContextWindow: true,
    });
    assert.equal(legacyExtended400k.isSoftCapped, false);
    assert.equal(legacyExtended400k.supportsExtendedContext, true);

    // Fallback to BOT-level allowExtendedContextWindow when snapshot omits the field.
    const legacyExtended400kFallback = resolveMobileContextGauge(
      {
        usedTokens: 150_000,
        windowTokens: 400_000,
        effectiveAutoCompactWindow: 400_000,
        autoCompactAtTokens: 320_000,
      },
      true,
    );
    assert.equal(legacyExtended400kFallback.supportsExtendedContext, true);

    // A 200K model never triggers legacy or current soft-cap toggles even if the flag is true.
    const standard200k = resolveMobileContextGauge({
      usedTokens: 100_000,
      windowTokens: 200_000,
      effectiveAutoCompactWindow: 200_000,
      autoCompactAtTokens: 160_000,
      allowExtendedContextWindow: true,
    });
    assert.equal(standard200k.supportsExtendedContext, false);

    // Over-cap scenario (700K used after disabling extended context): clamps cleanly to 100% danger.
    const overCap = resolveMobileContextGauge({
      usedTokens: 700_000,
      windowTokens: 1_048_576,
      effectiveAutoCompactWindow: 500_000,
      autoCompactAtTokens: 400_000,
      percent: 67,
    });
    assert.equal(overCap.percent, 100);
    assert.equal(overCap.tone, 'danger');
    assert.equal(overCap.thresholdPercent, 80);
    assert.equal(overCap.isSoftCapped, true);
    assert.equal(overCap.supportsExtendedContext, true);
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
