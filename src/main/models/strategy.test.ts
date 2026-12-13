import assert from 'node:assert/strict';
import { test } from 'node:test';
import { quotaRemainingPercentForModel, selectQuotaWindowsForModel, type RouteQuota } from '../../shared/model-routing';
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

test('selectQuotaWindowsForModel and quotaRemainingPercentForModel isolate Antigravity pools and honor explicit models, labels, and expirations', () => {
  const now = 1_797_130_000_000;
  const twoPoolQuota: RouteQuota = {
    observedAt: now - 60_000,
    credits: false,
    blocked: false,
    windows: [
      { remaining: 88.5, minutes: 300, resetsAt: now + 3_600_000, label: 'Gemini 5h', pool: 'gemini' },
      { remaining: 97.3, minutes: 10_080, resetsAt: now + 86_400_000, label: 'Gemini 7d', pool: 'gemini' },
      { remaining: 100, minutes: 300, label: 'Claude/GPT 5h', pool: 'claude_gpt' },
      { remaining: 100, minutes: 10_080, label: 'Claude/GPT 7d', pool: 'claude_gpt' },
    ],
  };

  assert.equal(quotaRemainingPercentForModel(twoPoolQuota, 'claude-opus-5-5', now), 100);
  assert.equal(quotaRemainingPercentForModel(twoPoolQuota, 'antigravity/claude-sonnet-5-5', now), 100);
  assert.equal(quotaRemainingPercentForModel(twoPoolQuota, 'gemini-pro-orchestrator-argon', now), 89);
  assert.equal(quotaRemainingPercentForModel(twoPoolQuota, 'gemini-4-neon', now), 89);
  // Connection-level (no modelId) still computes the overall minimum across all active pools.
  assert.equal(quotaRemainingPercentForModel(twoPoolQuota, undefined, now), 89);

  // Legacy label-only windows (without explicit `pool` field) still isolate cleanly.
  const labelOnlyQuota: RouteQuota = {
    observedAt: now,
    credits: false,
    windows: [
      { remaining: 42.2, minutes: 300, label: 'Gemini 5h' },
      { remaining: 93.4, minutes: 300, label: 'Claude/GPT 5h' },
    ],
  };
  assert.equal(quotaRemainingPercentForModel(labelOnlyQuota, 'claude-opus-5-5', now), 93);
  assert.equal(quotaRemainingPercentForModel(labelOnlyQuota, 'gemini-pro-orchestrator', now), 42);

  // Explicit `window.models` takes precedence and keeps unscoped connection-wide windows.
  const explicitModelsQuota: RouteQuota = {
    observedAt: now,
    credits: false,
    windows: [
      { remaining: 70, label: 'Flash', models: ['google/gemini-2.5-flash'] },
      { remaining: 20, label: 'Pro', models: ['gemini-2.5-pro'] },
      { remaining: 85, label: 'Account' },
    ],
  };
  assert.deepEqual(
    selectQuotaWindowsForModel(explicitModelsQuota.windows, 'antigravity/gemini-2.5-flash-preview').map((w) => w.label),
    ['Flash', 'Account'],
  );
  assert.equal(quotaRemainingPercentForModel(explicitModelsQuota, 'gemini-2.5-flash-preview', now), 70);
  assert.equal(quotaRemainingPercentForModel(explicitModelsQuota, 'gemini-2.5-pro', now), 20);
  // Models-only windows without a pool/label hint must NOT bleed into unrelated models on Stage 2 fallback.
  assert.deepEqual(
    selectQuotaWindowsForModel(explicitModelsQuota.windows, 'claude-opus-5-5').map((w) => w.label),
    ['Account'],
  );
  assert.equal(quotaRemainingPercentForModel(explicitModelsQuota, 'claude-opus-5-5', now), 85);
  assert.equal(quotaRemainingPercentForModel(explicitModelsQuota, 'gemini-3-flash', now), 85);

  // Exact match takes precedence over hyphen-delimited prefix matching to avoid sibling collisions.
  const siblingModelsQuota: RouteQuota = {
    observedAt: now,
    credits: false,
    windows: [
      { remaining: 40, label: 'Argon', models: ['gemini-pro-orchestrator-argon'] },
      { remaining: 95, label: 'Carbon', models: ['gemini-pro-orchestrator'] },
    ],
  };
  assert.deepEqual(
    selectQuotaWindowsForModel(siblingModelsQuota.windows, 'gemini-pro-orchestrator').map((w) => w.label),
    ['Carbon'],
  );
  assert.equal(quotaRemainingPercentForModel(siblingModelsQuota, 'gemini-pro-orchestrator', now), 95);
  assert.equal(quotaRemainingPercentForModel(siblingModelsQuota, 'gemini-pro-orchestrator-argon', now), 40);

  // Defensive guards for malformed `windows`, non-finite values, and out-of-range clamping (0..100).
  assert.equal(
    quotaRemainingPercentForModel({ observedAt: now, credits: false } as RouteQuota, 'claude-opus-5-5', now),
    undefined,
  );
  assert.equal(
    quotaRemainingPercentForModel(
      { observedAt: now, credits: false, windows: [{ remaining: Number.NaN }, { remaining: 120 }] },
      'claude-opus-5-5',
      now,
    ),
    100,
  );
  assert.equal(
    quotaRemainingPercentForModel(
      { observedAt: now, credits: false, windows: [{ remaining: -5 }] },
      'claude-opus-5-5',
      now,
    ),
    0,
  );
  assert.equal(
    quotaRemainingPercentForModel(
      { observedAt: now, credits: false, windows: [{ remaining: Number.NaN }] },
      'claude-opus-5-5',
      now,
    ),
    undefined,
  );

  // Partial-pool snapshot never leaks Gemini quota onto Claude models.
  const geminiOnlyQuota: RouteQuota = {
    observedAt: now,
    credits: false,
    windows: [{ remaining: 55, label: 'Gemini 5h', pool: 'gemini' }],
  };
  assert.equal(quotaRemainingPercentForModel(geminiOnlyQuota, 'claude-opus-5-5', now), undefined);
  assert.equal(quotaRemainingPercentForModel(geminiOnlyQuota, 'gemini-4-carbon', now), 55);

  // Expired windows are excluded before computing the minimum.
  const expiredGemini5h: RouteQuota = {
    observedAt: now - 7_200_000,
    credits: false,
    windows: [
      { remaining: 10, minutes: 300, resetsAt: now - 1_000, label: 'Gemini 5h', pool: 'gemini' },
      { remaining: 97.3, minutes: 10_080, resetsAt: now + 86_400_000, label: 'Gemini 7d', pool: 'gemini' },
    ],
  };
  assert.equal(quotaRemainingPercentForModel(expiredGemini5h, 'gemini-pro-orchestrator', now), 97);

  // Unscoped single-pool providers remain unaffected.
  const codexSinglePool: RouteQuota = {
    observedAt: now,
    credits: false,
    windows: [
      { remaining: 64.4, minutes: 300, resetsAt: now + 3_600_000 },
      { remaining: 81.9, minutes: 10_080, resetsAt: now + 86_400_000 },
    ],
  };
  assert.equal(quotaRemainingPercentForModel(codexSinglePool, 'gpt-5.4', now), 64);
});
