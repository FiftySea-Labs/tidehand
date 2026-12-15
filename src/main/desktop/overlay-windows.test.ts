import assert from 'node:assert/strict';
import test from 'node:test';
import type { Item, Run, Store } from '../../shared/host';
import type { OverlayActionableItem } from '../../shared/overlay';
import { STORE_TABLES } from '../../shared/store-tables';
import {
  createOverlayHostBridge,
  projectOverlayAttentionItem,
  resolveOverlayAttentionRiskLevel,
  type StoredAttentionRow,
} from '../core/overlay-status';
import { PointerForwardingGate } from './pointer-forwarding-gate';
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

test('computeStatusIslandBounds and computeMiniDockBounds position cleanly without double-insetting notch workArea', () => {
  // Display where workArea.y=25 is smaller than notchTopInset=32 (bounds.y=0) -> clears notch + 4px.
  const workAreaShortMenu = { x: 0, y: 25, width: 1512, height: 957 };
  const collapsedShort = computeStatusIslandBounds(workAreaShortMenu, false, 32, 0);
  assert.equal(collapsedShort.x, Math.round((1512 - 340) / 2));
  assert.equal(collapsedShort.y, 32 + 4);
  assert.equal(collapsedShort.width, 340);
  assert.equal(collapsedShort.height, 48);

  // Display where workArea.y=37 ALREADY includes notch clearance -> do NOT add notchTopInset again!
  const workAreaNotch = { x: 0, y: 37, width: 1512, height: 945 };
  const collapsedNotch = computeStatusIslandBounds(workAreaNotch, false, 32, 0);
  assert.equal(collapsedNotch.y, 37 + 4);

  const expanded = computeStatusIslandBounds(workAreaShortMenu, true, 0, 0);
  assert.equal(expanded.y, 25 + 4);
  assert.equal(expanded.width, 384);
  assert.equal(expanded.height, 340);

  const dockDefault = computeMiniDockBounds(workAreaShortMenu);
  assert.equal(dockDefault.width, 480);
  assert.equal(dockDefault.height, 520);
  assert.equal(dockDefault.x, Math.round((1512 - 480) / 2));

  const dockRemembered = computeMiniDockBounds(workAreaShortMenu, { rx: 1, ry: 1 });
  assert.equal(dockRemembered.x, workAreaShortMenu.x + workAreaShortMenu.width - 480 - 8);
  assert.equal(dockRemembered.y, workAreaShortMenu.y + workAreaShortMenu.height - 520 - 8);
});

test('T1-P0-5: resolveOverlayAttentionRiskLevel uses authoritative isHighRiskAttentionDetails and blocks destructive/outsideWorkspace/canQuickApprove=false', () => {
  const destructiveMedium: StoredAttentionRow = {
    id: 'att-destr',
    kind: 'approval',
    status: 'pending',
    details: { destructive: true, riskLevel: 'medium', title: 'Drop table' },
  };
  assert.equal(resolveOverlayAttentionRiskLevel(destructiveMedium), 'high');
  assert.deepEqual(resolveOverlayQuickDecideGuard([projectOverlayAttentionItem(destructiveMedium)], 'att-destr'), {
    allowed: false,
    code: 'HIGH_RISK_REQUIRES_MAIN_WINDOW',
    route: 'inbox',
  });

  const outsideWorkspace: StoredAttentionRow = {
    id: 'att-out',
    kind: 'approval',
    status: 'pending',
    details: { outsideWorkspace: true, riskLevel: 'low', title: 'Edit /etc/hosts' },
  };
  assert.equal(resolveOverlayAttentionRiskLevel(outsideWorkspace), 'high');
  assert.deepEqual(resolveOverlayQuickDecideGuard([projectOverlayAttentionItem(outsideWorkspace)], 'att-out'), {
    allowed: false,
    code: 'HIGH_RISK_REQUIRES_MAIN_WINDOW',
    route: 'inbox',
  });

  const presBlocked: StoredAttentionRow = {
    id: 'att-pres',
    kind: 'approval',
    status: 'pending',
    details: {
      riskLevel: 'medium',
      presentation: {
        schemaVersion: 1,
        category: 'shell',
        icon: 'terminal',
        intentTitle: { key: 'k', fallback: 'Run script' },
        risk: { level: 'medium', destructive: true, reasons: [] },
        preview: { kind: 'shell', command: 'rm -rf dist', allowNetwork: false },
        technical: { toolName: 'run_shell', truncated: false },
        capabilities: { requireStrongConfirm: true },
        notification: {
          title: { key: 'k', fallback: 'Run script' },
          body: { key: 'k', fallback: 'rm -rf dist' },
          canQuickApprove: false,
        },
      },
    },
  };
  assert.equal(resolveOverlayAttentionRiskLevel(presBlocked), 'high');
  assert.equal(resolveOverlayQuickDecideGuard([projectOverlayAttentionItem(presBlocked)], 'att-pres').allowed, false);

  const safeLow: StoredAttentionRow = {
    id: 'att-safe',
    kind: 'approval',
    status: 'pending',
    details: { riskLevel: 'low', toolName: 'read_file', title: 'Read README' },
  };
  assert.equal(resolveOverlayAttentionRiskLevel(safeLow), 'low');
  assert.equal(resolveOverlayQuickDecideGuard([projectOverlayAttentionItem(safeLow)], 'att-safe').allowed, true);
});

test('T1-P0-4 & T1-P0-5: createOverlayHostBridge isolates remote host status from local store and verifies live attention on target host', async () => {
  const tables = new Map<string, Map<string, Item>>();
  const ensure = (t: string) => {
    let m = tables.get(t);
    if (!m) {
      m = new Map();
      tables.set(t, m);
    }
    return m;
  };
  const localStore: Store = {
    get: <T extends Item>(t: string, id: string) => ensure(t).get(id) as T | undefined,
    list: <T extends Item>(t: string) => [...ensure(t).values()] as T[],
    put: <T extends Item>(t: string, item: T) => {
      ensure(t).set(item.id, item);
      return item;
    },
    remove: (t: string, id: string) => ensure(t).delete(id),
    search: () => [],
    transaction: <T>(fn: () => T) => fn(),
  };

  // Seed 10 local pending approvals so the 10th sits past the 8-item projection cap.
  for (let i = 1; i <= 10; i += 1) {
    localStore.put(STORE_TABLES.attention_requests, {
      id: `local-att-${i}`,
      kind: 'approval',
      status: 'pending',
      version: 1,
      createdAt: 1_000 + i,
      details: { riskLevel: 'low', title: `Local approval ${i}` },
    });
  }

  let activeHostId = 'remote-studio';
  const localInvocations: Array<{ action: string; input?: Record<string, unknown> }> = [];
  const remoteInvocations: Array<{ action: string; input?: unknown }> = [];
  let projectionUpdates = 0;

  const remoteRun: Run = {
    id: 'remote-run-1',
    status: 'running',
    lastSeq: 1,
    text: 'Working on remote',
    request: {
      requestId: 'r-1',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'remote-bot-1' },
      target: { sessionId: 'remote-sess-1' },
      origin: { kind: 'desktop' },
    },
    createdAt: 2_000,
    updatedAt: 2_000,
  };

  const bridge = createOverlayHostBridge({
    getHost: () => ({
      store: localStore,
      invoke: async (action, input) => {
        localInvocations.push({ action, input });
        return { ok: true, value: { ok: true } };
      },
      getBehavior: () => ({ statusIslandEnabled: true }),
      getTrayStatus: () => ({
        activeRunCount: 99,
        activeRunSummaries: [],
        actionableItems: [
          {
            id: 'att:local-att-1',
            kind: 'attention_approval',
            title: 'Local approval 1',
            riskLevel: 'low',
            approvalId: 'local-att-1',
            route: 'inbox',
          },
        ],
      }),
    }),
    getHostRouter: () => ({
      invoke: async (action, input) => {
        remoteInvocations.push({ action, input });
        if (action === 'runs.list') return { ok: true, value: [remoteRun] };
        if (action === 'attention.list') {
          return {
            ok: true,
            value: [
              {
                id: 'remote-att-1',
                runId: 'remote-run-1',
                kind: 'approval',
                status: 'pending',
                version: 3,
                details: { riskLevel: 'low', title: 'Remote read' },
              },
            ],
          };
        }
        if (action === 'bots.list') return { ok: true, value: [{ id: 'remote-bot-1', name: 'Studio BOT' }] };
        if (action === 'flows.list') return { ok: true, value: [] };
        return { ok: true, value: { ok: true } };
      },
    }),
    getRemoteClients: () => ({
      activeHostId,
      getPublicState: () => ({ hosts: [{ hostId: 'remote-studio', name: 'Studio Mac' }] }),
    }),
    onRemoteProjectionUpdated: () => {
      projectionUpdates += 1;
    },
  });

  // Initial read in remote mode MUST NOT leak local tray status (activeRunCount=99 / local-att-1).
  const initialRemote = bridge.readStatus();
  assert.equal(initialRemote.activeHostId, 'remote-studio');
  assert.equal(initialRemote.activeHostName, 'Studio Mac');
  assert.equal(initialRemote.activeRunCount, 0);
  assert.deepEqual(initialRemote.actionableItems, []);

  // Refresh remote projection -> surfaces remote run & remote attention cleanly.
  await bridge.refreshRemoteStatus('remote-studio', true);
  assert.ok(projectionUpdates >= 1);
  const populatedRemote = bridge.readStatus();
  assert.equal(populatedRemote.activeRunCount, 1);
  assert.equal(populatedRemote.activeRunSummaries[0]?.executorName, 'Studio BOT');
  assert.equal(populatedRemote.actionableItems.length, 1);
  assert.equal(populatedRemote.actionableItems[0]?.approvalId, 'remote-att-1');

  // Local approval ID must NOT resolve on remote host!
  const missingOnRemote = await bridge.resolveLiveAttentionItem('local-att-1', 'remote-studio');
  assert.equal(missingOnRemote, null);

  // Remote approval resolves live on remote host.
  const liveRemote = await bridge.resolveLiveAttentionItem('remote-att-1', 'remote-studio');
  assert.equal(liveRemote?.approvalId, 'remote-att-1');
  assert.equal(liveRemote?.riskLevel, 'low');

  // Local approval beyond the 8-item cap resolves live from local store and invokes local host ONLY.
  const liveLocalTenth = await bridge.resolveLiveAttentionItem('local-att-10', 'local');
  assert.equal(liveLocalTenth?.approvalId, 'local-att-10');
  const localDispatch = await bridge.invokeForHost('local', 'attention.respond', { attentionId: 'local-att-10' });
  assert.equal(localDispatch.ok, true);
  assert.equal(localInvocations.length, 1);
  assert.ok(!remoteInvocations.some((c) => c.action === 'attention.respond'));

  // Switching active host away from remote-studio blocks stale remote dispatch with HOST_CONTEXT_CHANGED.
  activeHostId = 'local';
  const staleRemoteDispatch = await bridge.invokeForHost('remote-studio', 'attention.respond', {
    attentionId: 'remote-att-1',
  });
  assert.equal(staleRemoteDispatch.ok, false);
  if (!staleRemoteDispatch.ok) {
    assert.equal(staleRemoteDispatch.error.code, 'HOST_CONTEXT_CHANGED');
  }
});

test('T1-P1-3: PointerForwardingGate resets interactive state before stop so next start resumes click-through', () => {
  const ignoreCalls: Array<{ ignore: boolean; forward?: boolean }> = [];
  const focusCalls: boolean[] = [];
  const gate = new PointerForwardingGate({
    getCursorScreenPoint: () => ({ x: 999, y: 999 }),
    getBounds: () => ({ x: 0, y: 0, width: 340, height: 48 }),
    setIgnoreMouseEvents: (ignore, opts) => ignoreCalls.push({ ignore, forward: opts?.forward }),
    setFocusable: (f) => focusCalls.push(f),
    setTimeoutFn: () => 1 as unknown as ReturnType<typeof setTimeout>,
    clearTimeoutFn: () => {},
  });

  gate.start();
  gate.setInteractive(true, true);
  assert.equal(gate.getState().interactive, true);

  // Mirrors applyIslandWindowVisibility(false): reset interactive BEFORE stop().
  gate.setInteractive(false, false);
  gate.stop();
  assert.equal(gate.getState().interactive, false);

  ignoreCalls.length = 0;
  gate.start();
  assert.equal(gate.getState().interactive, false);
  assert.equal(
    ignoreCalls.some((c) => c.ignore === false),
    false,
  );
  gate.dispose();
});
