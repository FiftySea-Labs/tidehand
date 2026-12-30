import assert from 'node:assert/strict';
import test from 'node:test';
import { parseScheduleWallTime, formatScheduleWallTime } from './schedule-wall-time';

test('schedule cutoff is independent of device zone and supports fractional offsets', () => {
  const instant = Date.parse('2026-12-31T18:00Z');
  assert.equal(parseScheduleWallTime('2026-12-31T10:00', 'America/Los_Angeles'), instant);
  assert.equal(formatScheduleWallTime(instant, 'Asia/Shanghai'), '2027-01-01T02:00');
  assert.equal(parseScheduleWallTime('2026-12-31T23:45', 'Asia/Kathmandu'), instant);
});

test('cutoffs reject gaps, invalid dates and zones and select the earlier folded time', () => {
  assert.equal(parseScheduleWallTime('2026-03-08T02:30', 'America/Los_Angeles'), undefined);
  assert.equal(parseScheduleWallTime('2026-02-29T12:00', 'UTC'), undefined);
  assert.equal(parseScheduleWallTime('2026-12-31T12:00', 'Unknown/Zone'), undefined);
  assert.equal(parseScheduleWallTime('2026-11-01T01:30', 'America/Los_Angeles'), Date.parse('2026-11-01T08:30Z'));
});
