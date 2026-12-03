import assert from 'node:assert/strict';
import test from 'node:test';
import { unwrapQuietHoursResponse } from '@tidehand/remote-protocol';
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
