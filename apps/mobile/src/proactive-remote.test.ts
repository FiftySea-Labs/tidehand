import assert from 'node:assert/strict';
import test from 'node:test';
import {
  cadenceToRhythm,
  computeNextRhythmWakeMs,
  isInQuietHours,
  nextDayActiveWindowMs,
  nextQuietWindowEndMs,
  PROACTIVE_PRESENCE_CAPABILITY,
  REMOTE_ACTION_CONTRACTS,
  resolveLocalClockMinutes,
  rhythmToCadence,
  stepDownRhythm,
  unwrapQuietHoursResponse,
} from '@tidehand/remote-protocol';
import { tMobile } from './i18n';
import { interceptIncomingDeepLink } from './transport/pairIntentStore';

test('Mobile Proactive: unwraps host { quietHours, version } RPC envelope cleanly', () => {
  const fromEnvelope = unwrapQuietHoursResponse({
    quietHours: { enabled: true, start: '22:30', end: '08:00', allowUrgent: true },
    version: 2,
  });
  assert.ok(fromEnvelope);
  assert.equal(fromEnvelope.version, 2);
  assert.equal(fromEnvelope.quietHours.enabled, true);
  assert.equal(fromEnvelope.quietHours.start, '22:30');
  assert.equal(fromEnvelope.quietHours.end, '08:00');
  assert.equal(fromEnvelope.quietHours.allowUrgent, true);

  const fromBare = unwrapQuietHoursResponse({
    enabled: false,
    start: '23:00',
    end: '07:00',
    allowUrgent: false,
  });
  assert.ok(fromBare);
  assert.equal(fromBare.version, undefined);
  assert.equal(fromBare.quietHours.start, '23:00');
  assert.equal(fromBare.quietHours.end, '07:00');

  assert.equal(unwrapQuietHoursResponse(null), null);
  assert.equal(unwrapQuietHoursResponse({}), null);
});

test('Mobile Proactive: parses multi-host group chat notification deep links', () => {
  const withSession = interceptIncomingDeepLink('tidehand://host/host-1/groups/grp-42/sess-99');
  assert.equal(withSession, '/groups/grp-42?sessionId=sess-99');

  const withoutSession = interceptIncomingDeepLink('tidehand://host/host-1/groups/grp-42');
  assert.equal(withoutSession, '/groups/grp-42');
});

test('Mobile Initiative: rhythm helpers map cadences, step down cleanly, and respect Quiet Hours', () => {
  assert.equal(cadenceToRhythm('1h'), 'frequent');
  assert.equal(cadenceToRhythm('2h'), 'frequent');
  assert.equal(cadenceToRhythm('4h'), 'balanced');
  assert.equal(cadenceToRhythm('twice_daily'), 'light');

  assert.equal(rhythmToCadence('frequent'), '2h');
  assert.equal(rhythmToCadence('balanced'), '4h');
  assert.equal(rhythmToCadence('light'), 'twice_daily');

  assert.equal(stepDownRhythm('frequent'), 'balanced');
  assert.equal(stepDownRhythm('balanced'), 'light');
  assert.equal(stepDownRhythm('light'), 'light');

  const qh = { enabled: true, start: '22:30', end: '08:00', timeZone: 'UTC', allowUrgent: true };
  const wake = computeNextRhythmWakeMs({
    nowMs: Date.parse('2026-12-08T23:15:00Z'),
    rhythm: 'balanced',
    quietHours: qh,
    jitterSeed: 12,
  });
  assert.equal(isInQuietHours(wake, qh), false);
});

test('Mobile Initiative: bilingual zh-CN and en strings cover full parity controls and 7-day log outcomes', () => {
  assert.equal(tMobile('zh-CN', 'mobile.bots.proactiveCheckin'), '主动留心');
  assert.equal(tMobile('en', 'mobile.bots.proactiveCheckin'), 'Initiative');
  assert.equal(tMobile('zh-CN', 'mobile.bots.proactiveAuditLogs'), '留心记录（近 7 天）');
  assert.equal(tMobile('en', 'mobile.bots.proactiveAuditLogs'), 'Initiative log (7d)');
  assert.equal(tMobile('zh-CN', 'mobile.bots.proactiveFocusItems'), '它现在惦记的事');
  assert.equal(tMobile('zh-CN', 'mobile.bots.proactiveOpenLoops'), '近期挂念');
  assert.equal(tMobile('zh-CN', 'mobile.bots.proactivePromoteLoop'), '转为固定');
  assert.equal(tMobile('zh-CN', 'mobile.bots.proactiveAuditBootstrapped'), '初次梳理');
  assert.equal(tMobile('zh-CN', 'mobile.bots.proactiveAuditQueuedBriefing'), '攒进简报');
});

test('Mobile Initiative: nextDayActiveWindowMs defers to tomorrow and presence actions require proactive-presence-v1', () => {
  const qh = { enabled: true, start: '22:30', end: '08:00', timeZone: 'UTC', allowUrgent: true };
  const now = Date.parse('2026-12-08T10:30:00Z');
  const tomorrow = nextDayActiveWindowMs(now, qh);
  assert.ok(tomorrow > Date.parse('2026-12-09T08:00:00Z'));
  assert.equal(isInQuietHours(tomorrow, qh), false);

  // Overdue open loop must not pull next wake into a 5-minute loop
  const nextWake = computeNextRhythmWakeMs({
    nowMs: now,
    rhythm: 'balanced',
    quietHours: qh,
    earliestLoopRevisitAt: now - 60_000,
    jitterSeed: 5,
  });
  assert.ok(nextWake >= now + 60 * 60_000);

  // Capability gating protects older hosts
  assert.equal(REMOTE_ACTION_CONTRACTS['proactive.bootstrapNow']?.capability, PROACTIVE_PRESENCE_CAPABILITY);
  assert.equal(REMOTE_ACTION_CONTRACTS['proactive.manageLoop']?.capability, PROACTIVE_PRESENCE_CAPABILITY);
  assert.equal(REMOTE_ACTION_CONTRACTS['proactive.getConfig']?.capability, 'proactive-v1');

  // DST Fall-Back & Spring-Forward exit Quiet Hours accurately at 08:00 local time
  const nyQh = { enabled: true, start: '22:30', end: '08:00', timeZone: 'America/New_York', allowUrgent: true };
  const fbEnd = nextQuietWindowEndMs(Date.parse('2026-11-01T03:00:00Z'), nyQh);
  assert.equal(isInQuietHours(fbEnd, nyQh), false);
  assert.equal(resolveLocalClockMinutes(fbEnd, nyQh.timeZone).minutes, 8 * 60);
  const sfEnd = nextQuietWindowEndMs(Date.parse('2026-03-08T05:30:00Z'), nyQh);
  assert.equal(isInQuietHours(sfEnd, nyQh), false);
  assert.equal(resolveLocalClockMinutes(sfEnd, nyQh.timeZone).minutes, 8 * 60);
});
