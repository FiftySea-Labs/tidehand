import assert from 'node:assert/strict';
import test from 'node:test';
import {
  filterVisibleMemorySourceRefs,
  formatKb,
  formatMemoryTimestamp,
  formatMemoryUntil,
  localTodayIso,
} from './memory-format';

test('formatMemoryTimestamp formats today, yesterday, same-year, and cross-year concisely', () => {
  const now = new Date(2026, 11, 15, 17, 30, 0); // 2026-12-15 17:30 local
  const todayTs = new Date(2026, 11, 15, 16, 35, 0).getTime();
  const yesterdayTs = new Date(2026, 11, 14, 9, 5, 0).getTime();
  const sameYearTs = new Date(2026, 8, 3, 14, 0, 0).getTime();
  const crossYearTs = new Date(2025, 11, 15, 10, 0, 0).getTime();

  const zhLabels = { today: '今天', yesterday: '昨天' };
  assert.equal(formatMemoryTimestamp(todayTs, 'zh-CN', zhLabels, now), '今天 16:35');
  assert.equal(formatMemoryTimestamp(yesterdayTs, 'zh-CN', zhLabels, now), '昨天 09:05');
  assert.match(formatMemoryTimestamp(sameYearTs, 'zh-CN', zhLabels, now), /9.*3/);
  assert.equal(formatMemoryTimestamp(crossYearTs, 'zh-CN', zhLabels, now), '2025/12/15');

  const enLabels = { today: 'Today', yesterday: 'Yesterday' };
  assert.equal(formatMemoryTimestamp(todayTs, 'en', enLabels, now), 'Today 16:35');
  assert.equal(formatMemoryTimestamp(yesterdayTs, 'en', enLabels, now), 'Yesterday 09:05');
  assert.match(formatMemoryTimestamp(sameYearTs, 'en', enLabels, now), /Sep\s+3/);
  assert.match(formatMemoryTimestamp(crossYearTs, 'en', enLabels, now), /Dec\s+15,\s+2025/);

  assert.equal(formatMemoryTimestamp(undefined, 'zh-CN', zhLabels, now), '—');
  assert.equal(formatMemoryTimestamp(Number.NaN, 'en', enLabels, now), '—');
});

test('formatMemoryUntil omits current year and preserves cross-year ISO date', () => {
  const now = new Date(2026, 11, 15, 12, 0, 0);
  assert.equal(formatMemoryUntil('2026-12-31', now), '12-31');
  assert.equal(formatMemoryUntil('2027-01-15', now), '2027-01-15');
  assert.equal(formatMemoryUntil('invalid-date', now), 'invalid-date');
});

test('filterVisibleMemorySourceRefs hides opaque UUIDs and trims whitespace', () => {
  assert.deepEqual(
    filterVisibleMemorySourceRefs(['  docs/game-design.md  ', '550e8400-e29b-41d4-a716-446655440000', '', 'AGENTS.md']),
    ['docs/game-design.md', 'AGENTS.md'],
  );
  assert.deepEqual(filterVisibleMemorySourceRefs(undefined), []);
});

test('formatKb and localTodayIso format expected strings', () => {
  assert.equal(formatKb(1536), '1.5 KB');
  assert.equal(localTodayIso(new Date(2026, 0, 5, 8, 0, 0)), '2026-01-05');
});
