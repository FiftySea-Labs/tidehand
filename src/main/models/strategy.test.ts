import assert from 'node:assert/strict';
import { test } from 'node:test';
import { codexFastTier, codexQuota } from './codex';
import { pickRoute, type Member } from './strategy';
import { effectiveRoute, matchesWindow, parseWindows } from './time-rules';
import type { Route } from './types';

test('automatic avoids a tight five-hour share and defers credits behind included quota for every strategy', () => {
  const now = 2_000_000_000_000;
  const hour = 3_600_000;
  const member = (key: string, remaining: number, resetsAt: number, running = 0, credits = false): Member => ({
    key,
    weight: 1,
    running,
    quota: { observedAt: now, credits, windows: [{ remaining, resetsAt, minutes: 300 }] },
  });
  const first = member('urgent but tight', 25, now + hour, 1);
  const second = member('open plan', 60, now + 4 * hour);
  const credits = member('credits only', 0, now + hour, 0, true);
  assert.equal(pickRoute([first, second, credits], 'expiring', {}, now).picked, second.key);
  assert.equal(pickRoute([credits, first, second], 'order', {}, now).picked, first.key);
  assert.equal(pickRoute([credits], 'headroom', {}, now).picked, credits.key);
  assert.equal(pickRoute([first, second], 'headroom', {}, now).picked, second.key);
});

test('weights interleave, cheapest uses known prices, and drain keeps its chosen source until unavailable', () => {
  const members = [
    { key: 'A', weight: 3, running: 0, cost: 5 },
    { key: 'B', weight: 1, running: 0, cost: 1 },
  ];
  const picks = [];
  let scores: Record<string, number> = {};
  for (let i = 0; i < 4; i++) {
    const result = pickRoute(members, 'weighted', { scores }, 0);
    picks.push(result.picked);
    scores = Object.fromEntries(
      members.map((member) => [
        member.key,
        (scores[member.key] ?? 0) + member.weight - (member.key === result.picked ? 4 : 0),
      ]),
    );
  }
  assert.deepEqual(picks, ['A', 'A', 'B', 'A']);
  assert.equal(pickRoute(members, 'cheapest', {}, 0).picked, 'B');
  assert.equal(pickRoute(members, 'drain', { last: 'B' }, 0).picked, 'B');
  assert.equal(pickRoute(members.slice(0, 1), 'drain', { last: 'B' }, 0).picked, 'A');
});

test('Codex account snapshots parse percentage, duration, reset and credits', () => {
  const quota = codexQuota(
    {
      primary: { usedPercent: 66, resetsAt: 1000, windowDurationMins: 300 },
      secondary: { usedPercent: -10 },
      credits: { hasCredits: true },
    },
    123,
  );
  assert.deepEqual(quota, {
    windows: [{ remaining: 34, resetsAt: 1_000_000, minutes: 300 }],
    credits: true,
    blocked: false,
    observedAt: 123,
  });
});

test('Fast uses the specific tier declared by the runtime and supports legacy catalogs', () => {
  assert.equal(codexFastTier({ serviceTiers: [{ id: 'priority-fast', name: 'Fast' }] }), 'priority-fast');
  assert.equal(codexFastTier({ additionalSpeedTiers: ['fast'] }), 'fast');
  assert.equal(codexFastTier({ serviceTiers: [{ id: 'unsafe tier', name: 'Fast' }] }), undefined);
  assert.equal(codexFastTier({ serviceTiers: [{ id: 'standard', name: 'Standard' }] }), undefined);
});

test('overnight windows belong to their start day and rule graphs reject cycles', () => {
  const window = { start: 23, end: 8, days: [5], routeId: 'night' };
  assert.equal(matchesWindow(window, new Date(2026, 10, 27, 23, 0)), true);
  assert.equal(matchesWindow(window, new Date(2026, 10, 28, 7, 59)), true);
  assert.equal(matchesWindow(window, new Date(2026, 10, 28, 8, 0)), false);
  assert.equal(matchesWindow(window, new Date(2026, 10, 27, 2, 0)), false);
  const root: Route = {
    id: 'day',
    name: 'Day',
    version: 1,
    kind: 'modelRoute',
    enabled: true,
    autoFallback: true,
    candidates: [],
    strategy: 'order',
    windows: [window],
  };
  const night = { ...root, id: 'night', windows: [] };
  assert.equal(effectiveRoute(root, [root, night], new Date(2026, 10, 28, 7, 59)).id, 'night');
  assert.equal(effectiveRoute(root, [root, { ...night, enabled: false }], new Date(2026, 10, 28, 7, 59)).id, 'day');
  assert.throws(() => parseWindows([{ ...window, routeId: 'day' }], 'night', [root, night]), {
    code: 'MODEL_ROUTE_WINDOW_CYCLE',
  });
});
