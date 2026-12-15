import assert from 'node:assert/strict';
import test from 'node:test';
import type { OverlayActionableItem } from '../../shared/overlay';
import {
  computeMiniDockBounds,
  computeStatusIslandBounds,
  CrashRebuildLimiter,
  resolveOverlayQuickDecideGuard,
  StatusIslandVisibilityController,
} from './overlay-windows';

test('CrashRebuildLimiter enforces at most 3 rebuilds within 60 seconds and recovers after window elapses', () => {
  const limiter = new CrashRebuildLimiter({ maxRebuilds: 3, windowMs: 60_000 });
  assert.equal(limiter.recordAndCanRebuild(1_000), true);
  assert.equal(limiter.recordAndCanRebuild(10_000), true);
  assert.equal(limiter.recordAndCanRebuild(20_000), true);
  // 4th crash inside 60s window is blocked to prevent flicker loops.
  assert.equal(limiter.recordAndCanRebuild(30_000), false);
  assert.equal(limiter.recentCount(30_000), 3);

  // Once the oldest timestamp falls outside the 60s rolling window, rebuild is permitted again.
  assert.equal(limiter.recordAndCanRebuild(62_000), true);
});

test('StatusIslandVisibilityController shows on activity, delays idle hide by 3s, and hides immediately when disabled', () => {
  const visibilityEvents: boolean[] = [];
  const pendingTimer: { current: { fn: () => void; ms: number } | null } = { current: null };
  let timerToken = 1;

  const controller = new StatusIslandVisibilityController({
    idleHideDelayMs: 3_000,
    onVisibilityChange: (visible) => visibilityEvents.push(visible),
    setTimeoutFn: (fn, ms) => {
      pendingTimer.current = { fn, ms };
      return timerToken++ as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeoutFn: () => {
      pendingTimer.current = null;
    },
  });

  // Idle initially stays hidden.
  controller.update({
    statusIslandEnabled: true,
    pinned: false,
    expanded: false,
    activeRunCount: 0,
    actionableCount: 0,
  });
  assert.equal(controller.isVisible(), false);
  assert.deepEqual(visibilityEvents, []);

  // Active run immediately shows island.
  controller.update({
    statusIslandEnabled: true,
    pinned: false,
    expanded: false,
    activeRunCount: 1,
    actionableCount: 0,
  });
  assert.equal(controller.isVisible(), true);
  assert.deepEqual(visibilityEvents, [true]);

  // Returning idle starts 3s timer without hiding immediately.
  controller.update({
    statusIslandEnabled: true,
    pinned: false,
    expanded: false,
    activeRunCount: 0,
    actionableCount: 0,
  });
  assert.equal(controller.isVisible(), true);
  assert.equal(controller.hasPendingIdleHide(), true);
  assert.equal(pendingTimer.current?.ms, 3_000);

  // New actionable item cancels the pending idle hide timer.
  controller.update({
    statusIslandEnabled: true,
    pinned: false,
    expanded: false,
    activeRunCount: 0,
    actionableCount: 1,
  });
  assert.equal(controller.hasPendingIdleHide(), false);
  assert.equal(controller.isVisible(), true);

  // Returning idle again and firing the 3s timer hides the island.
  controller.update({
    statusIslandEnabled: true,
    pinned: false,
    expanded: false,
    activeRunCount: 0,
    actionableCount: 0,
  });
  assert.ok(pendingTimer.current);
  pendingTimer.current.fn();
  assert.equal(controller.isVisible(), false);
  assert.deepEqual(visibilityEvents, [true, false]);

  // Show again, then disable in Settings -> hides immediately with zero delay.
  controller.update({
    statusIslandEnabled: true,
    pinned: false,
    expanded: false,
    activeRunCount: 2,
    actionableCount: 0,
  });
  assert.equal(controller.isVisible(), true);
  controller.update({
    statusIslandEnabled: false,
    pinned: false,
    expanded: false,
    activeRunCount: 2,
    actionableCount: 0,
  });
  assert.equal(controller.isVisible(), false);
  assert.equal(controller.hasPendingIdleHide(), false);

  controller.dispose();
});

test('resolveOverlayQuickDecideGuard permits low/medium approvals and blocks high-risk or non-approval items', () => {
  const items: OverlayActionableItem[] = [
    {
      id: 'att:a-low',
      kind: 'attention_approval',
      title: 'Read workspace file',
      riskLevel: 'low',
      approvalId: 'a-low',
      expectedVersion: 1,
      route: 'bots/bot-1/sess-1',
    },
    {
      id: 'att:a-high',
      kind: 'attention_approval',
      title: 'Delete production database',
      riskLevel: 'high',
      approvalId: 'a-high',
      expectedVersion: 2,
      route: 'bots/bot-1/sess-1',
    },
    {
      id: 'att:i-med',
      kind: 'attention_input',
      title: 'Provide API endpoint',
      riskLevel: 'medium',
      approvalId: 'i-med',
      expectedVersion: 1,
      route: 'bots/bot-2/sess-2',
    },
  ];

  const lowRes = resolveOverlayQuickDecideGuard(items, 'a-low');
  assert.equal(lowRes.allowed, true);

  const highRes = resolveOverlayQuickDecideGuard(items, 'a-high');
  assert.deepEqual(highRes, {
    allowed: false,
    code: 'HIGH_RISK_REQUIRES_MAIN_WINDOW',
    route: 'bots/bot-1/sess-1',
  });

  const inputRes = resolveOverlayQuickDecideGuard(items, 'i-med');
  assert.deepEqual(inputRes, {
    allowed: false,
    code: 'HIGH_RISK_REQUIRES_MAIN_WINDOW',
    route: 'bots/bot-2/sess-2',
  });

  const missingRes = resolveOverlayQuickDecideGuard(items, 'missing');
  assert.deepEqual(missingRes, { allowed: false, code: 'NOT_FOUND' });
});

test('computeStatusIslandBounds and computeMiniDockBounds position cleanly with notch inset and relative persistence', () => {
  const workArea = { x: 0, y: 25, width: 1512, height: 957 };
  const collapsed = computeStatusIslandBounds(workArea, false, 32);
  assert.equal(collapsed.x, Math.round((1512 - 340) / 2));
  assert.equal(collapsed.y, 25 + 36);
  assert.equal(collapsed.width, 340);
  assert.equal(collapsed.height, 48);

  const expanded = computeStatusIslandBounds(workArea, true, 0);
  assert.equal(expanded.y, 25 + 8);
  assert.equal(expanded.width, 384);
  assert.equal(expanded.height, 340);

  const dockDefault = computeMiniDockBounds(workArea);
  assert.equal(dockDefault.width, 480);
  assert.equal(dockDefault.height, 520);
  assert.equal(dockDefault.x, Math.round((1512 - 480) / 2));

  const dockRemembered = computeMiniDockBounds(workArea, { rx: 1, ry: 1 });
  assert.equal(dockRemembered.x, workArea.x + workArea.width - 480 - 8);
  assert.equal(dockRemembered.y, workArea.y + workArea.height - 520 - 8);
});
