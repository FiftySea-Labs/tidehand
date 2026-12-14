import assert from 'node:assert/strict';
import test from 'node:test';
import { createRendererCrashRecoveryTracker, extractRouteFromRendererUrl } from './renderer-crash-recovery';

test('extractRouteFromRendererUrl extracts sanitized hash route paths', () => {
  assert.equal(extractRouteFromRendererUrl('file:///app/index.html#/bots/b1/s1'), 'bots/b1/s1');
  assert.equal(extractRouteFromRendererUrl('http://localhost:5173/#groups/g1'), 'groups/g1');
  assert.equal(extractRouteFromRendererUrl('file:///app/index.html'), undefined);
  assert.equal(extractRouteFromRendererUrl('file:///app/index.html#/'), undefined);
  assert.equal(extractRouteFromRendererUrl('not-a-url'), undefined);
});

test('createRendererCrashRecoveryTracker ignores clean-exit, quitting, and destroyed windows', () => {
  const tracker = createRendererCrashRecoveryTracker();
  assert.equal(
    tracker.record({ reason: 'clean-exit', quitting: false, destroyed: false, now: 1_000 }).action,
    'ignore',
  );
  assert.equal(tracker.record({ reason: 'crashed', quitting: true, destroyed: false, now: 2_000 }).action, 'ignore');
  assert.equal(tracker.record({ reason: 'crashed', quitting: false, destroyed: true, now: 3_000 }).action, 'ignore');
});

test('createRendererCrashRecoveryTracker auto-reloads up to limit within window, then prompts', () => {
  const tracker = createRendererCrashRecoveryTracker({ windowMs: 60_000, maxAutoReloads: 2 });

  const first = tracker.record({ reason: 'crashed', quitting: false, destroyed: false, now: 10_000 });
  assert.deepEqual(first, { action: 'auto_reload', recentCount: 1, maxAutoReloads: 2 });

  const second = tracker.record({ reason: 'oom', quitting: false, destroyed: false, now: 25_000 });
  assert.deepEqual(second, { action: 'auto_reload', recentCount: 2, maxAutoReloads: 2 });

  const third = tracker.record({ reason: 'crashed', quitting: false, destroyed: false, now: 40_000 });
  assert.deepEqual(third, { action: 'prompt', recentCount: 3, maxAutoReloads: 2 });

  // Once timestamps expire outside the sliding window, auto-reload resumes cleanly.
  const afterWindow = tracker.record({ reason: 'crashed', quitting: false, destroyed: false, now: 120_000 });
  assert.deepEqual(afterWindow, { action: 'auto_reload', recentCount: 1, maxAutoReloads: 2 });

  // Explicit reset clears history immediately.
  tracker.reset();
  const afterReset = tracker.record({ reason: 'crashed', quitting: false, destroyed: false, now: 121_000 });
  assert.deepEqual(afterReset, { action: 'auto_reload', recentCount: 1, maxAutoReloads: 2 });
});
