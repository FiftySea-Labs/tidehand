import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Item, Run, Store } from '../../shared/host';
import type { OverlayActionableItem } from '../../shared/overlay';
import { STORE_TABLES } from '../../shared/store-tables';
import {
  buildOverlayStatusProjection,
  createOverlayHostBridge,
  projectOverlayAttentionItem,
  projectOverlayStatusFromRecords,
  resolveOverlayAttentionRiskLevel,
  type StoredAttentionRow,
  type StoredRunWithSteps,
} from '../core/overlay-status';
import { openWorkspace } from '../storage/sqlite';
import { PointerForwardingGate } from './pointer-forwarding-gate';
import {
  computeCollapsedIslandHitBounds,
  computeMiniDockBounds,
  computeStatusIslandBounds,
  CrashRebuildLimiter,
  OverlayWindowsController,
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
  assert.equal(collapsedShort.x, Math.round((1512 - 284) / 2));
  assert.equal(collapsedShort.y, 32 + 4);
  assert.equal(collapsedShort.width, 284);
  assert.equal(collapsedShort.height, 48);

  // Display where workArea.y=37 ALREADY includes notch clearance -> do NOT add notchTopInset again!
  const workAreaNotch = { x: 0, y: 37, width: 1512, height: 945 };
  const collapsedNotch = computeStatusIslandBounds(workAreaNotch, false, 32, 0);
  assert.equal(collapsedNotch.y, 37 + 4);

  const expanded = computeStatusIslandBounds(workAreaShortMenu, true, 0, 0);
  assert.equal(expanded.y, 25 + 4);
  assert.equal(expanded.width, 368);
  assert.equal(expanded.height, 408);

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

test('T1-CR2-P1-1: OverlayWindowsController exposes and syncs islandExpanded in OverlayStateSnapshot', () => {
  const controller = new OverlayWindowsController({
    rendererFile: '/tmp/index.html',
    preloadPath: '/tmp/preload.js',
    readStatus: () => ({
      statusIslandEnabled: false,
      activeHostId: 'local',
      activeRunCount: 0,
      activeRunSummaries: [],
      actionableItems: [],
    }),
    invokeActiveHost: async () => ({ ok: true, value: {} }),
    focusMainWindow: () => {},
    hasFocusedPrimaryWindow: () => false,
    sanitizeRoute: (raw) => (typeof raw === 'string' ? raw : undefined),
    isQuitting: () => false,
  });

  assert.equal(controller.getState().islandExpanded, false);

  controller.setInteractive('island', true, true);
  assert.equal(controller.getState().islandExpanded, true);

  controller.focusMain('inbox');
  assert.equal(controller.getState().islandExpanded, false);

  controller.setInteractive('island', true, true);
  assert.equal(controller.getState().islandExpanded, true);

  controller.dismiss('island');
  assert.equal(controller.getState().islandExpanded, false);

  controller.dispose();
});

test('T1-CR2-P2-4: resolveOverlayAttentionRiskLevel fails closed to high for approvals with missing or empty details', () => {
  const missingDetails: StoredAttentionRow = {
    id: 'att-missing',
    kind: 'approval',
    status: 'pending',
  };
  const emptyDetails: StoredAttentionRow = {
    id: 'att-empty',
    kind: 'approval',
    status: 'pending',
    details: {},
  };
  const inputEmpty: StoredAttentionRow = {
    id: 'att-input-empty',
    kind: 'input',
    status: 'pending',
    details: {},
  };

  assert.equal(resolveOverlayAttentionRiskLevel(missingDetails), 'high');
  assert.equal(resolveOverlayAttentionRiskLevel(emptyDetails), 'high');
  assert.equal(resolveOverlayAttentionRiskLevel(inputEmpty), 'medium');

  assert.deepEqual(resolveOverlayQuickDecideGuard([projectOverlayAttentionItem(missingDetails)], 'att-missing'), {
    allowed: false,
    code: 'HIGH_RISK_REQUIRES_MAIN_WINDOW',
    route: 'inbox',
  });
  assert.deepEqual(resolveOverlayQuickDecideGuard([projectOverlayAttentionItem(emptyDetails)], 'att-empty'), {
    allowed: false,
    code: 'HIGH_RISK_REQUIRES_MAIN_WINDOW',
    route: 'inbox',
  });
});

test('T1-CR2-P2-2: projectOverlayStatusFromRecords reads real run.switchOffer and ignores superseded or needsVerification runs', () => {
  const failedWithOffer: StoredRunWithSteps = {
    id: 'run-switch-1',
    status: 'failed',
    lastSeq: 3,
    text: '',
    request: {
      requestId: 'req-1',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 'sess-1' },
      origin: { kind: 'desktop' },
    },
    createdAt: 1_000,
    endedAt: 1_100,
    switchOffer: {
      routeId: 'route-1',
      routeName: 'Primary Route',
      reason: 'Rate limit exceeded',
      candidate: {
        connectionId: 'conn-2',
        connectionName: 'Backup',
        modelId: 'fallback-pro',
        modelName: 'Fallback Pro',
        harness: 'openai',
        selection: { kind: 'direct', connectionId: 'conn-2', modelId: 'fallback-pro' },
        crossConnection: true,
        requiresHandoff: false,
      },
    },
  };
  const supersededFailed: StoredRunWithSteps = {
    ...failedWithOffer,
    id: 'run-old',
    request: { ...failedWithOffer.request, target: { sessionId: 'sess-2' } },
    createdAt: 500,
    endedAt: 600,
  };
  const newerSucceeded: StoredRunWithSteps = {
    id: 'run-new',
    status: 'succeeded',
    lastSeq: 2,
    text: 'Done',
    request: { ...failedWithOffer.request, target: { sessionId: 'sess-2' } },
    createdAt: 900,
    endedAt: 950,
  };
  const unverifiedOffer: StoredRunWithSteps = {
    ...failedWithOffer,
    id: 'run-unverified',
    request: { ...failedWithOffer.request, target: { sessionId: 'sess-3' } },
    needsVerification: true,
  };

  const projected = projectOverlayStatusFromRecords({
    runs: [failedWithOffer, supersededFailed, newerSucceeded, unverifiedOffer],
    attentions: [],
    botNames: new Map([['bot-1', 'Alpha']]),
  });

  assert.equal(projected.actionableItems.length, 1);
  assert.equal(projected.actionableItems[0]?.id, 'switch:run-switch-1');
  assert.equal(projected.actionableItems[0]?.kind, 'model_switch_offer');
  assert.equal(projected.actionableItems[0]?.title, 'Switch to Fallback Pro');
  assert.equal(projected.actionableItems[0]?.subtitle, 'Rate limit exceeded');
  assert.equal(projected.actionableItems[0]?.riskLevel, 'high');
  assert.equal(projected.actionableItems[0]?.botId, 'bot-1');
  assert.equal(projected.actionableItems[0]?.sessionId, 'sess-1');
  assert.equal(projected.actionableItems[0]?.runId, 'run-switch-1');
  assert.equal(projected.actionableItems[0]?.route, 'bots/bot-1/sess-1');
  assert.equal(projected.actionableItems[0]?.entity?.name, 'Alpha');
  assert.equal(projected.actionableItems[0]?.phaseLabel, 'Switch');
});

test('T1-CR2-P1-7: createOverlayHostBridge schedules trailing refresh on rapid runs -> attention_requests burst and re-runs when dirtied in-flight', async () => {
  let clock = 1_000;
  let activeHostId = 'remote-studio';
  const pendingTimer: { current: { fn: () => void; ms: number } | null } = { current: null };
  let timerId = 1;
  let clearedTimers = 0;

  let remoteAttentions: StoredAttentionRow[] = [];
  let releaseFirstFetch: (() => void) | null = null;
  let fetchCount = 0;
  let updateNotifications = 0;

  const emptyStore: Store = {
    get: () => undefined,
    list: () => [],
    put: <T extends Item>(_t: string, item: T) => item,
    remove: () => {},
    search: () => [],
    transaction: <T>(fn: () => T) => fn(),
  };

  const remoteRun: Run = {
    id: 'remote-run-burst',
    status: 'running',
    lastSeq: 1,
    text: 'Running...',
    request: {
      requestId: 'req-b',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'remote-bot-1' },
      target: { sessionId: 'remote-sess-1' },
      origin: { kind: 'desktop' },
    },
    createdAt: 1_000,
  };

  const bridge = createOverlayHostBridge({
    now: () => clock,
    minRefreshMs: 400,
    setTimeoutFn: (fn, ms) => {
      pendingTimer.current = { fn, ms };
      return timerId++ as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeoutFn: () => {
      pendingTimer.current = null;
      clearedTimers += 1;
    },
    getHost: () => ({
      store: emptyStore,
      invoke: async () => ({ ok: true, value: {} }),
      getBehavior: () => ({ statusIslandEnabled: true }),
      getTrayStatus: () => ({ activeRunCount: 0, activeRunSummaries: [], actionableItems: [] }),
    }),
    getHostRouter: () => ({
      invoke: async (action) => {
        if (action === 'runs.list') {
          fetchCount += 1;
          if (fetchCount === 1) {
            await new Promise<void>((resolve) => {
              releaseFirstFetch = resolve;
            });
          }
          return { ok: true, value: [remoteRun] };
        }
        if (action === 'attention.list') {
          return { ok: true, value: [...remoteAttentions] };
        }
        if (action === 'bots.list') return { ok: true, value: [{ id: 'remote-bot-1', name: 'Remote BOT' }] };
        if (action === 'flows.list') return { ok: true, value: [] };
        return { ok: true, value: {} };
      },
    }),
    getRemoteClients: () => ({
      activeHostId,
      getPublicState: () => ({ hosts: [{ hostId: 'remote-studio', name: 'Studio' }] }),
    }),
    onRemoteProjectionUpdated: () => {
      updateNotifications += 1;
    },
  });

  // Case 1: Invalidation arrives while first refresh is in-flight -> marks dirty and re-runs once after completion.
  const firstPromise = bridge.refreshRemoteStatus('remote-studio', false);
  await Promise.resolve();
  remoteAttentions = [
    {
      id: 'att-inflight',
      runId: 'remote-run-burst',
      kind: 'approval',
      status: 'pending',
      version: 1,
      details: { riskLevel: 'low', title: 'Approve during in-flight' },
    },
  ];
  bridge.onSyncRequested();
  releaseFirstFetch!();
  await firstPromise;
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(fetchCount, 2, 'dirty in-flight refresh must trigger one follow-up fetch');
  assert.equal(bridge.readStatus().actionableItems[0]?.approvalId, 'att-inflight');

  // Case 2: Rapid burst inside 400ms throttle window -> schedules single trailing timer, NOT dropped!
  clock += 50;
  remoteAttentions = [
    {
      id: 'att-trailing',
      runId: 'remote-run-burst',
      kind: 'approval',
      status: 'pending',
      version: 2,
      details: { riskLevel: 'low', title: 'Trailing approval' },
    },
  ];
  bridge.onSyncRequested();
  assert.ok(pendingTimer.current, 'trailing timer must be scheduled within 400ms throttle window');
  assert.equal(pendingTimer.current.ms, 350);

  // Another rapid invalidation before timer fires keeps the single timer without double-fetching.
  clock += 50;
  bridge.onSyncRequested();
  assert.equal(fetchCount, 2);

  // Advance clock past 400ms and fire trailing timer -> surfaces att-trailing!
  clock += 350;
  const fire = pendingTimer.current.fn;
  pendingTimer.current = null;
  fire();
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(fetchCount, 3);
  assert.equal(bridge.readStatus().actionableItems[0]?.approvalId, 'att-trailing');
  assert.ok(updateNotifications >= 3);

  // Case 3: Host switch & dispose clear any pending trailing timer cleanly.
  clock += 20;
  bridge.onSyncRequested();
  assert.ok(pendingTimer.current);
  activeHostId = 'local';
  bridge.onHostContextChanged();
  assert.equal(pendingTimer.current, null);
  assert.ok(clearedTimers >= 1);

  bridge.dispose();
});

test('buildOverlayStatusProjection uses SQLite indexed queries without scanning runs or attention_requests', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-overlay-idx-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const realStore = openWorkspace(dir);
  t.after(() => realStore.close());

  realStore.put(STORE_TABLES.bots, { id: 'bot-a', name: 'Harbor', version: 1, archived: false, updatedAt: 1_000 });
  realStore.put(STORE_TABLES.flows, { id: 'flow-a', name: 'Digest', version: 1, archived: false, updatedAt: 1_000 });

  // Active BOT run
  realStore.put(STORE_TABLES.runs, {
    id: 'run-active',
    status: 'running',
    text: '',
    lastSeq: 1,
    createdAt: 5_000,
    startedAt: 5_010,
    request: {
      requestId: 'r-active',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-a' },
      target: { sessionId: 'sess-active' },
      input: {},
    },
  });
  // Active switchOffer on latest run in sess-offer
  realStore.put(STORE_TABLES.runs, {
    id: 'run-offer-live',
    status: 'failed',
    text: '',
    lastSeq: 1,
    createdAt: 4_000,
    endedAt: 4_100,
    switchOffer: { candidate: { modelName: 'Pro Model' }, reason: 'Quota reached' },
    request: {
      requestId: 'r-offer-live',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-a' },
      target: { sessionId: 'sess-offer' },
      input: {},
    },
  });
  // Superseded switchOffer in sess-superseded (older than run-newer)
  realStore.put(STORE_TABLES.runs, {
    id: 'run-offer-stale',
    status: 'failed',
    text: '',
    lastSeq: 1,
    createdAt: 2_000,
    endedAt: 2_100,
    switchOffer: { candidate: { modelName: 'Old Model' }, reason: 'Old quota' },
    request: {
      requestId: 'r-offer-stale',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-a' },
      target: { sessionId: 'sess-superseded' },
      input: {},
    },
  });
  realStore.put(STORE_TABLES.runs, {
    id: 'run-newer',
    status: 'succeeded',
    text: 'Done',
    lastSeq: 1,
    createdAt: 3_000,
    endedAt: 3_100,
    request: {
      requestId: 'r-newer',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-a' },
      target: { sessionId: 'sess-superseded' },
      input: {},
    },
  });
  // Sessionless BOT switchOffer (e.g. schedule/proactive run with no sessionId) must NOT be suppressed
  // by a newer chat-session run for the same BOT.
  realStore.put(STORE_TABLES.runs, {
    id: 'run-nosess-offer',
    status: 'failed',
    text: '',
    lastSeq: 1,
    createdAt: 2_500,
    endedAt: 2_600,
    switchOffer: { candidate: { modelName: 'Fallback Model' }, reason: 'Schedule quota reached' },
    request: {
      requestId: 'r-nosess-offer',
      trigger: 'schedule',
      executor: { kind: 'bot', id: 'bot-a' },
      target: {},
      input: {},
    },
  });
  // Group chat switchOffer (latest in group:grp-1:gsess-1)
  realStore.put(STORE_TABLES.runs, {
    id: 'run-group-offer',
    status: 'failed',
    text: '',
    lastSeq: 1,
    createdAt: 4_500,
    endedAt: 4_600,
    switchOffer: { candidate: { modelName: 'Group Model' }, reason: 'Group quota reached' },
    request: {
      requestId: 'r-group-offer',
      trigger: 'group_message',
      executor: { kind: 'bot', id: 'bot-a' },
      target: { groupChatId: 'grp-1', groupSessionId: 'gsess-1' },
      input: {},
    },
  });
  // Pending attention linked to run-active
  realStore.put(STORE_TABLES.attention_requests, {
    id: 'att-pending-1',
    version: 1,
    runId: 'run-active',
    kind: 'approval',
    status: 'pending',
    createdAt: 5_050,
    details: { riskLevel: 'low', title: 'Read workspace file' },
  });

  // Wrap store to fail immediately if `store.list('runs')` or `store.list('attention_requests')` is ever called.
  const guardedStore: Store = Object.assign(Object.create(Object.getPrototypeOf(realStore)), realStore, {
    list<T extends Item>(scope: string): T[] {
      if (scope === STORE_TABLES.runs || scope === STORE_TABLES.attention_requests) {
        throw new Error(`Unexpected full-table scan via store.list('${scope}')`);
      }
      return realStore.list<T>(scope);
    },
  });

  const projected = buildOverlayStatusProjection(guardedStore, { nowMs: 6_000 });
  assert.equal(projected.activeRunSummaries.length, 1);
  assert.equal(projected.activeRunSummaries[0]?.runId, 'run-active');
  assert.equal(projected.activeRunSummaries[0]?.executorName, 'Harbor');

  const ids = projected.actionableItems.map((item) => item.id);
  assert.ok(ids.includes('att:att-pending-1'), 'pending attention must be included');
  assert.ok(ids.includes('switch:run-offer-live'), 'latest-in-scope switchOffer must be included');
  assert.ok(ids.includes('switch:run-nosess-offer'), 'sessionless switchOffer must NOT be swallowed by chat runs');
  assert.ok(ids.includes('switch:run-group-offer'), 'group switchOffer must be included');
  assert.ok(!ids.includes('switch:run-offer-stale'), 'superseded switchOffer must be excluded');

  // Verify SQLite query planner hits partial expression indexes (zero primary-key full scan / TEMP B-TREE).
  assert.ok(realStore.db, 'SQLite store must expose db handle');
  const switchPlan = (
    realStore.db
      .prepare(
        `EXPLAIN QUERY PLAN SELECT body FROM records
         WHERE scope = 'runs' AND json_type(body, '$.switchOffer') = 'object'
         ORDER BY json_extract(body, '$.createdAt') DESC`,
      )
      .all() as Array<{ detail: string }>
  )
    .map((row) => row.detail)
    .join(' | ');
  assert.match(switchPlan, /USING INDEX idx_records_runs_switch_offer/);

  const groupPlan = (
    realStore.db
      .prepare(
        `EXPLAIN QUERY PLAN SELECT body FROM records
         WHERE scope = 'runs'
           AND json_extract(body, '$.request.trigger') = 'group_message'
           AND json_extract(body, '$.request.target.groupChatId') = ?
           AND json_extract(body, '$.request.target.groupSessionId') = ?
         ORDER BY json_extract(body, '$.createdAt') DESC
         LIMIT 5`,
      )
      .all('grp-1', 'gsess-1') as Array<{ detail: string }>
  )
    .map((row) => row.detail)
    .join(' | ');
  assert.match(groupPlan, /USING INDEX idx_records_runs_group_created/);
  assert.doesNotMatch(groupPlan, /TEMP B-TREE/);

  const botSessionPlan = (
    realStore.db
      .prepare(
        `EXPLAIN QUERY PLAN SELECT body FROM records
         WHERE scope = 'runs' AND json_extract(body, '$.request.target.sessionId') = ?
         ORDER BY json_extract(body, '$.createdAt') DESC
         LIMIT 5`,
      )
      .all('sess-offer') as Array<{ detail: string }>
  )
    .map((row) => row.detail)
    .join(' | ');
  assert.match(botSessionPlan, /USING INDEX idx_records_runs_session_created/);
  assert.doesNotMatch(botSessionPlan, /TEMP B-TREE/);
});

test('Top Status Island redesign: sanitizes raw JSON shell steps, counts confirmed Flow DAG progress, and formats Chinese attention copy', () => {
  const botRun: StoredRunWithSteps = {
    id: 'run-shell-1',
    status: 'running',
    lastSeq: 4,
    text: '',
    request: {
      requestId: 'req-1',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-adou' },
      target: { sessionId: 'sess-1' },
      origin: { kind: 'desktop' },
    },
    steps: [
      {
        id: 'step-1',
        kind: 'tool',
        name: 'run_shell',
        label: 'run_shell',
        summary: '{"command":"date \\"+%Y-%m-%d %H:%M %Z\\""}',
        status: 'running',
        startedAt: 1_000,
      },
    ],
    createdAt: 1_000,
    startedAt: 1_000,
    updatedAt: 1_500,
  };

  const flowRun: StoredRunWithSteps = {
    id: 'run-flow-1',
    status: 'running',
    lastSeq: 6,
    text: '',
    request: {
      requestId: 'req-2',
      trigger: 'flow_manual',
      executor: { kind: 'flow', id: 'flow-nightly' },
      target: {},
      origin: { kind: 'desktop' },
    },
    result: {
      stepResults: [
        { id: 's1', title: 'Fetch', status: 'confirmed' },
        { id: 's2', title: 'Build', status: 'succeeded' },
        { id: 's3', title: '运行集成测试', status: 'running' },
      ],
    },
    createdAt: 2_000,
    startedAt: 2_000,
    updatedAt: 2_500,
  };

  const shellApproval: StoredAttentionRow = {
    id: 'att-shell',
    runId: 'run-shell-1',
    kind: 'approval',
    status: 'pending',
    details: {
      riskLevel: 'high',
      toolName: 'run_shell',
      command: 'rm -rf /Users/alice/project/dist',
    },
    createdAt: 3_000,
  };

  const projected = projectOverlayStatusFromRecords(
    {
      runs: [botRun, flowRun],
      attentions: [shellApproval],
      bots: new Map([['bot-adou', { id: 'bot-adou', name: '阿斗' }]]),
      flows: new Map([['flow-nightly', { id: 'flow-nightly', name: '夜间发布', stepCount: 5 }]]),
    },
    { locale: 'zh-CN', nowMs: 4_000 },
  );

  assert.equal(projected.activeRunCount, 2);
  const flowSummary = projected.activeRunSummaries.find((r) => r.runId === 'run-flow-1');
  assert.ok(flowSummary);
  assert.equal(flowSummary.progressMode, 'determinate');
  assert.equal(flowSummary.stepCompleted, 2);
  assert.equal(flowSummary.stepTotal, 5);
  assert.equal(flowSummary.detail, '运行集成测试');
  assert.equal(flowSummary.identity?.kind, 'flow');

  const botSummary = projected.activeRunSummaries.find((r) => r.runId === 'run-shell-1');
  assert.ok(botSummary);
  assert.equal(botSummary.progressMode, 'indeterminate');
  assert.equal(botSummary.stepTotal, 0);
  assert.ok(!botSummary.detail?.includes('{'), `must not leak raw JSON: ${botSummary.detail}`);
  assert.ok(!botSummary.detail?.includes('command'), `must not leak raw key: ${botSummary.detail}`);
  assert.match(botSummary.detail ?? '', /系统时间/);

  const attItem = projected.actionableItems[0];
  assert.ok(attItem);
  assert.equal(attItem.entity?.name, '阿斗');
  assert.equal(attItem.title, '请求执行终端命令');
  assert.ok(!attItem.subtitle?.includes('/Users/alice'), `must not leak absolute user path: ${attItem.subtitle}`);
});

test('Top Status Island redesign: Smart Quiet Mode suppresses sole active run on focused route and emits 3.5s completion receipt when unfocused', async () => {
  let focused = true;
  let activeRuns = [
    {
      runId: 'run-1',
      executorKind: 'bot' as const,
      executorId: 'bot-1',
      executorName: '阿斗',
      identity: { kind: 'bot' as const, id: 'bot-1', name: '阿斗' },
      sessionId: 'sess-1',
      route: 'bots/bot-1/sess-1',
      phase: 'tool' as const,
      phaseLabel: '执行中',
      detail: '正在查看系统时间',
      progressMode: 'indeterminate' as const,
      stepCompleted: 0,
      stepTotal: 0,
      startedAt: 1_000,
    },
  ];
  let settledRuns = new Map<
    string,
    {
      runId: string;
      status: 'completed' | 'failed';
      identity: { kind: 'bot'; id: string; name: string };
      detail: string;
      route: string;
      endedAt: number;
    }
  >();
  const cancelledRuns: Array<{ hostId: string; action: string; input: Record<string, unknown> }> = [];

  const controller = new OverlayWindowsController({
    rendererFile: '/tmp/index.html',
    preloadPath: '/tmp/preload.cjs',
    readStatus: () => ({
      statusIslandEnabled: true,
      statusIslandQuietOnFocusedRoute: true,
      activeHostId: 'local',
      activeRunCount: activeRuns.length,
      activeRunSummaries: activeRuns,
      actionableItems: [],
      settledRunsById: settledRuns,
    }),
    invokeActiveHost: async () => ({ ok: true, value: {} }),
    invokeForHost: async (hostId, action, input) => {
      cancelledRuns.push({ hostId, action, input });
      return { ok: true, value: { ok: true } };
    },
    focusMainWindow: () => {},
    hasFocusedPrimaryWindow: () => focused,
    sanitizeRoute: (raw) => (typeof raw === 'string' ? raw : undefined),
    isQuitting: () => false,
  });

  // Focused on the exact active BOT session -> quietSuppressed = true!
  controller.reportMainRoute('bots/bot-1/sess-1');
  assert.equal(controller.getState().quietSuppressed, true);

  // Switching to another BOT route -> immediately unsuppressed!
  controller.reportMainRoute('bots/bot-2/sess-9');
  assert.equal(controller.getState().quietSuppressed, false);

  // Back to matching route, then blur primary window (user switched to Chrome) -> unsuppressed!
  controller.reportMainRoute('bots/bot-1/sess-1');
  assert.equal(controller.getState().quietSuppressed, true);
  focused = false;
  controller.syncStatus();
  assert.equal(controller.getState().quietSuppressed, false);

  // Stop run via overlay.stopRun enforces host scope and invokes runs.cancel.
  const wrongHostRes = await controller.handleIpcAction('overlay.stopRun', {
    runId: 'run-1',
    hostId: 'remote-other',
  });
  assert.equal(wrongHostRes?.ok, false);
  const okStopRes = await controller.handleIpcAction('overlay.stopRun', {
    runId: 'run-1',
    hostId: 'local',
  });
  assert.equal(okStopRes?.ok, true);
  assert.equal(cancelledRuns.length, 1);
  assert.equal(cancelledRuns[0]?.action, 'runs.cancel');
  assert.equal(cancelledRuns[0]?.input.runId, 'run-1');

  // When active run settles while user is in another app -> surfaces 3.5s completion receipt!
  activeRuns = [];
  settledRuns = new Map([
    [
      'run-1',
      {
        runId: 'run-1',
        status: 'completed',
        identity: { kind: 'bot', id: 'bot-1', name: '阿斗' },
        detail: '回复已就绪',
        route: 'bots/bot-1/sess-1',
        endedAt: 5_000,
      },
    ],
  ]);
  controller.syncStatus();
  assert.equal(controller.getState().recentCompletion?.status, 'completed');
  assert.equal(controller.getState().recentCompletion?.detail, '回复已就绪');

  controller.dispose();
});

test('Top Status Island CR regressions: centered hit bounds, immediate post-receipt hide, real Flow DAG dict + cached count, v1 presentation shell & switchOffer sanitization, and multi-window quiet routing', async () => {
  // P0-2: Collapsed hit bounds stay centered across 368px -> 284px shrink without 42px horizontal drift.
  const staleHitReportedAt368 = { x: 84, y: 6, width: 200, height: 34 };
  const expandedWinBounds = { x: 500, y: 4, width: 368, height: 408 };
  const shrunkWinBounds = { x: 542, y: 4, width: 284, height: 48 };
  assert.deepEqual(computeCollapsedIslandHitBounds(expandedWinBounds, staleHitReportedAt368), {
    x: 584,
    y: 10,
    width: 200,
    height: 34,
  });
  assert.deepEqual(computeCollapsedIslandHitBounds(shrunkWinBounds, staleHitReportedAt368), {
    x: 584,
    y: 10,
    width: 200,
    height: 34,
  });

  // P0-4 & P1-4: Real Record<stepId, FlowStepExecutionState> with cached step + switchOffer sanitization + v1 AttentionPresentation shell.
  const realDagFlowRun: StoredRunWithSteps = {
    id: 'run-flow-dict',
    status: 'running',
    lastSeq: 5,
    text: '',
    request: {
      requestId: 'req-dag',
      trigger: 'flow_manual',
      executor: { kind: 'flow', id: 'flow-ci' },
      target: {},
      origin: { kind: 'desktop' },
    },
    result: {
      stepResults: {
        s1: { status: 'succeeded', required: true },
        s2: { status: 'cached', required: true },
        s3: { status: 'running', required: true },
        s4: { status: 'pending', required: true },
      },
    },
    createdAt: 2_000,
    startedAt: 2_000,
    updatedAt: 2_500,
  };
  const leakySwitchRun: StoredRunWithSteps = {
    id: 'run-switch-leaky',
    status: 'failed',
    lastSeq: 2,
    text: '',
    switchOffer: {
      routeId: 'route-backup',
      routeName: 'Backup Route',
      candidate: {
        connectionId: 'conn-backup',
        connectionName: 'Backup',
        modelId: 'backup-model',
        modelName: 'Backup Model',
        harness: 'openai',
        selection: { kind: 'direct', connectionId: 'conn-backup', modelId: 'backup-model' },
        crossConnection: true,
        requiresHandoff: false,
      },
      reason: 'Auth failed for /Users/alice/secret with sk-1234567890abcdefghijklmnop',
    },
    request: {
      requestId: 'req-sw',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-a' },
      target: { sessionId: 'sess-sw' },
      origin: { kind: 'desktop' },
    },
    createdAt: 1_500,
    endedAt: 1_600,
  };
  const v1ShellAttention: StoredAttentionRow = {
    id: 'att-v1-shell',
    runId: 'run-flow-dict',
    kind: 'approval',
    status: 'pending',
    createdAt: 3_000,
    details: {
      presentation: {
        schemaVersion: 1,
        category: 'shell',
        icon: 'terminal',
        intentTitle: { key: 'x', fallback: 'Run script' },
        risk: { level: 'high', destructive: false, reasons: [] },
        preview: { kind: 'shell', command: 'git status --short', allowNetwork: false },
        technical: { toolName: 'run_shell', truncated: false },
        capabilities: { requireStrongConfirm: true },
        notification: {
          title: { key: 'a', fallback: 'Approval' },
          body: { key: 'b', fallback: 'Run script' },
          canQuickApprove: false,
        },
      },
    },
  };

  const projected = projectOverlayStatusFromRecords(
    {
      runs: [realDagFlowRun, leakySwitchRun],
      attentions: [v1ShellAttention],
      flows: new Map([
        [
          'flow-ci',
          {
            id: 'flow-ci',
            name: '构建发布',
            stepCount: 4,
            stepTitles: new Map([
              ['s1', '拉取代码'],
              ['s2', '安装依赖'],
              ['s3', '执行端到端测试'],
              ['s4', '上传产物'],
            ]),
          },
        ],
      ]),
    },
    { locale: 'zh-CN', nowMs: 4_000 },
  );

  const flowItem = projected.activeRunSummaries.find((r) => r.runId === 'run-flow-dict');
  assert.ok(flowItem);
  assert.equal(flowItem.stepCompleted, 2);
  assert.equal(flowItem.stepTotal, 4);
  assert.equal(flowItem.detail, '执行端到端测试');

  const v1Att = projected.actionableItems.find((item) => item.id === 'att:att-v1-shell');
  assert.ok(v1Att);
  assert.equal(v1Att.title, '请求执行终端命令');
  assert.match(v1Att.subtitle ?? '', /Git/);

  const swItem = projected.actionableItems.find((item) => item.id === 'switch:run-switch-leaky');
  assert.ok(swItem);
  assert.ok(!swItem.subtitle?.includes('/Users/alice'), `must redact user path: ${swItem.subtitle}`);
  assert.ok(!swItem.subtitle?.includes('sk-1234567890'), `must redact secret: ${swItem.subtitle}`);

  // P0-3, P1-2 & P1-5: Multi-window route isolation, receipt preserved across cancelling, and immediate hide after receipt expiry (zero 3s idle flash).
  let focusedWindowId: number | undefined = 10;
  let activeRunCount = 1;
  let activeRuns = [
    {
      runId: 'run-c1',
      executorKind: 'bot' as const,
      executorId: 'bot-1',
      executorName: '阿斗',
      identity: { kind: 'bot' as const, id: 'bot-1', name: '阿斗' },
      sessionId: 'sess-1',
      route: 'bots/bot-1/sess-1',
      phase: 'tool' as const,
      phaseLabel: '执行中',
      detail: '正在检查代码',
      progressMode: 'indeterminate' as const,
      stepCompleted: 0,
      stepTotal: 0,
      startedAt: 1_000,
    },
  ];
  let settledRuns = new Map<
    string,
    {
      runId: string;
      status: 'completed' | 'failed';
      identity: { kind: 'bot'; id: string; name: string };
      detail: string;
      route: string;
      endedAt: number;
    }
  >();

  const controller = new OverlayWindowsController({
    rendererFile: '/tmp/index.html',
    preloadPath: '/tmp/preload.cjs',
    completionReceiptMs: 20,
    readStatus: () => ({
      statusIslandEnabled: true,
      statusIslandQuietOnFocusedRoute: true,
      activeHostId: 'local',
      activeRunCount,
      activeRunSummaries: activeRuns,
      actionableItems: [],
      settledRunsById: settledRuns,
    }),
    invokeActiveHost: async () => ({ ok: true, value: {} }),
    focusMainWindow: () => {},
    hasFocusedPrimaryWindow: () => focusedWindowId !== undefined,
    getFocusedPrimaryWindowWebContentsId: () => focusedWindowId,
    sanitizeRoute: (raw) => (typeof raw === 'string' ? raw : undefined),
    isQuitting: () => false,
  });

  // Focused window 10 views a different BOT while background window 20 views the active BOT -> must NOT quiet-suppress!
  controller.reportMainRoute('bots/bot-other/sess-9', 10);
  controller.reportMainRoute('bots/bot-1/sess-1', 20);
  assert.equal(controller.getState().quietSuppressed, false);

  // Focusing window 20 suppresses; closing window 20 clears its route.
  focusedWindowId = 20;
  controller.syncStatus();
  assert.equal(controller.getState().quietSuppressed, true);
  controller.clearMainWindowRoute(20);
  focusedWindowId = undefined;
  controller.syncStatus();
  assert.equal(controller.getState().quietSuppressed, false);
  assert.equal(controller.isIslandVisible(), true);

  // P1-2: Entering `cancelling` where legacy activeRunCount drops to 0 while activeRunSummaries still holds run-c1 preserves prevActiveRunIds.
  activeRunCount = 0;
  controller.syncStatus();
  assert.equal(controller.getState().activeRunCount, 1);

  // Settling to failed/interrupted emits completion receipt; after receipt expires (20ms), hides immediately with NO 3s idle timer!
  activeRuns = [];
  settledRuns = new Map([
    [
      'run-c1',
      {
        runId: 'run-c1',
        status: 'failed',
        identity: { kind: 'bot', id: 'bot-1', name: '阿斗' },
        detail: '任务已中断',
        route: 'bots/bot-1/sess-1',
        endedAt: 5_000,
      },
    ],
  ]);
  controller.syncStatus();
  assert.equal(controller.getState().recentCompletion?.status, 'failed');
  assert.equal(controller.isIslandVisible(), true);

  // Wait for the 20ms completion receipt expiry timer in test harness.
  await new Promise((resolve) => setTimeout(resolve, 45));
  assert.equal(controller.getState().recentCompletion, undefined);
  assert.equal(controller.isIslandVisible(), false);
  assert.equal(controller.hasPendingIdleHide(), false);

  controller.dispose();
});

test('OverlayWindowsController never touches screen before app ready, attaches idempotently on start(), and detaches on dispose()', () => {
  let ready = false;
  const attached: Array<{ event: string; fn: (...args: unknown[]) => void }> = [];
  const detached: Array<{ event: string; fn: (...args: unknown[]) => void }> = [];

  const screenApi = {
    on(event: string, fn: (...args: unknown[]) => void) {
      if (!ready) {
        throw new Error("The 'screen' module can't be used before the app 'ready' event");
      }
      attached.push({ event, fn });
      return this;
    },
    removeListener(event: string, fn: (...args: unknown[]) => void) {
      if (!ready) {
        throw new Error("The 'screen' module can't be used before the app 'ready' event");
      }
      detached.push({ event, fn });
      return this;
    },
  } as unknown as Pick<Electron.Screen, 'on' | 'removeListener'>;

  // Construction before app.isReady() MUST NOT throw or access screen.
  const controller = new OverlayWindowsController({
    rendererFile: '/tmp/renderer.html',
    preloadPath: '/tmp/preload.cjs',
    readStatus: () => ({
      statusIslandEnabled: true,
      statusIslandQuietOnFocusedRoute: true,
      activeHostId: 'local',
      activeRunCount: 0,
      activeRunSummaries: [],
      actionableItems: [],
    }),
    invokeActiveHost: async () => ({ ok: true, value: {} }),
    focusMainWindow: () => {},
    hasFocusedPrimaryWindow: () => false,
    sanitizeRoute: (raw) => (typeof raw === 'string' ? raw : undefined),
    isQuitting: () => false,
    isAppReady: () => ready,
    screenApi,
  });

  assert.equal(attached.length, 0);

  // Calling start() prior to ready stays safe and defers registration.
  controller.start();
  assert.equal(attached.length, 0);

  // Once app is ready, start() attaches all three display listeners exactly once.
  ready = true;
  controller.start();
  controller.start();
  assert.deepEqual(
    attached.map((item) => item.event),
    ['display-metrics-changed', 'display-added', 'display-removed'],
  );

  controller.dispose();
  assert.deepEqual(
    detached.map((item) => item.event),
    ['display-metrics-changed', 'display-added', 'display-removed'],
  );
  assert.equal(detached[0]?.fn, attached[0]?.fn);
});

test('OverlayWindowsController clears pendingMiniDockIntake immediately when Desktop App Lock engages', () => {
  const controller = new OverlayWindowsController({
    rendererFile: '/tmp/renderer.html',
    preloadPath: '/tmp/preload.cjs',
    readStatus: () => ({
      statusIslandEnabled: true,
      statusIslandQuietOnFocusedRoute: true,
      activeHostId: 'local',
      activeRunCount: 0,
      activeRunSummaries: [],
      actionableItems: [],
    }),
    invokeActiveHost: async () => ({ ok: true, value: {} }),
    focusMainWindow: () => {},
    hasFocusedPrimaryWindow: () => false,
    sanitizeRoute: (raw) => (typeof raw === 'string' ? raw : undefined),
    isQuitting: () => false,
    isAppReady: () => false,
  });

  controller.openMiniDockWithIntake({
    id: 'intake-secret-1',
    kind: 'ask_prefill',
    prompt: 'Sensitive prompt',
    createdAt: Date.now(),
  });
  controller.setLocked(true);
  assert.equal(controller.consumeMiniDockIntake(), null);

  // Subsequent intake while locked is ignored as well.
  controller.openMiniDockWithIntake({
    id: 'intake-secret-2',
    kind: 'ask_prefill',
    prompt: 'Blocked while locked',
    createdAt: Date.now(),
  });
  assert.equal(controller.consumeMiniDockIntake(), null);
  controller.dispose();
});
