import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { MOBILE_BRAND_COLORS } from './theme/tokens';
import {
  clampMasterWidth,
  computeTabletShellGeometry,
  isCrossDomainDetailPush,
  parseTabletShellPrefs,
  resolveMasterSelectNavigationMode,
  resolveTabletAndroidBackAction,
  resolveTabletRouteContext,
  serializeTabletShellPrefs,
  TABLET_DETAIL_MIN_WIDTH,
  TABLET_MASTER_DEFAULT_WIDTH,
  TABLET_MASTER_MAX_WIDTH,
  TABLET_MASTER_MIN_WIDTH,
  TABLET_RAIL_WIDTH,
} from './features/navigation/tabletShell';

const mobileRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

test('Pad Phase 2 (AC-P2-1): resolveTabletRouteContext classifies every mobile route and entity selection', () => {
  const root = resolveTabletRouteContext('/');
  assert.equal(root.domain, 'bots');
  assert.equal(root.isDetail, false);
  assert.equal(root.supportsSplitMaster, true);
  assert.equal(root.hideRail, false);

  const botDetail = resolveTabletRouteContext('/bots/bot%20alpha?sessionId=s1');
  assert.equal(botDetail.domain, 'bots');
  assert.equal(botDetail.isDetail, true);
  assert.equal(botDetail.isSubDetail, false);
  assert.equal(botDetail.activeEntityKind, 'bot');
  assert.equal(botDetail.activeEntityId, 'bot alpha');

  const groupDetail = resolveTabletRouteContext('/groups/grp-1');
  assert.equal(groupDetail.domain, 'bots');
  assert.equal(groupDetail.isDetail, true);
  assert.equal(groupDetail.activeEntityKind, 'group');
  assert.equal(groupDetail.activeEntityId, 'grp-1');

  const flowDetail = resolveTabletRouteContext('/flows/flow-42');
  assert.equal(flowDetail.domain, 'flows');
  assert.equal(flowDetail.isDetail, true);
  assert.equal(flowDetail.isSubDetail, false);
  assert.equal(flowDetail.activeEntityKind, 'flow');
  assert.equal(flowDetail.activeEntityId, 'flow-42');

  const runSubDetail = resolveTabletRouteContext('/flows/flow-42/runs/run-99');
  assert.equal(runSubDetail.domain, 'flows');
  assert.equal(runSubDetail.isDetail, true);
  assert.equal(runSubDetail.isSubDetail, true);
  assert.equal(runSubDetail.activeEntityId, 'flow-42');

  for (const singleCanvasPath of ['/inbox', '/(tabs)/projects', '/library', '/(tabs)/settings']) {
    const ctx = resolveTabletRouteContext(singleCanvasPath);
    assert.equal(ctx.supportsSplitMaster, false);
    assert.equal(ctx.hideRail, false);
  }

  for (const modalPath of ['/pair', '/incoming-share']) {
    const ctx = resolveTabletRouteContext(modalPath);
    assert.equal(ctx.domain, 'modal');
    assert.equal(ctx.hideRail, true);
    assert.equal(ctx.supportsSplitMaster, false);
  }
});

test('Pad Phase 2 (AC-P2-1b): computeTabletShellGeometry enforces 3-tier widths, clamping, and auto-collapse', () => {
  const botDetail = resolveTabletRouteContext('/bots/b-1');
  const runDetail = resolveTabletRouteContext('/flows/f-1/runs/r-1');
  const libraryCtx = resolveTabletRouteContext('/library');
  const pairCtx = resolveTabletRouteContext('/pair');

  // Compact phone: zero extra chrome, full swipe-back preserved.
  const phone = computeTabletShellGeometry({
    windowWidth: 390,
    leftInset: 0,
    requestedMasterWidth: TABLET_MASTER_DEFAULT_WIDTH,
    userCollapsed: false,
    autoCollapseCount: 0,
    userOverrideExpanded: false,
    routeContext: botDetail,
  });
  assert.equal(phone.sizeClass, 'compact');
  assert.equal(phone.showRail, false);
  assert.equal(phone.showDockedMaster, false);
  assert.equal(phone.canUseOverlayDrawer, false);
  assert.equal(phone.detailPaneWidth, 390);
  assert.equal(phone.disableDetailRootSwipeBack, false);

  // Medium tablet portrait (820pt): Rail + single-pane Detail + overlay drawer eligibility.
  const medium = computeTabletShellGeometry({
    windowWidth: 820,
    leftInset: 0,
    requestedMasterWidth: TABLET_MASTER_DEFAULT_WIDTH,
    userCollapsed: false,
    autoCollapseCount: 0,
    userOverrideExpanded: false,
    routeContext: botDetail,
  });
  assert.equal(medium.sizeClass, 'medium');
  assert.equal(medium.showRail, true);
  assert.equal(medium.railWidth, TABLET_RAIL_WIDTH);
  assert.equal(medium.showDockedMaster, false);
  assert.equal(medium.canUseOverlayDrawer, true);
  assert.equal(medium.detailPaneWidth, 820 - TABLET_RAIL_WIDTH);
  assert.equal(medium.disableDetailRootSwipeBack, true);

  // Expanded landscape (1180pt): Rail + 300pt Master + Detail stage.
  const expanded = computeTabletShellGeometry({
    windowWidth: 1180,
    leftInset: 0,
    requestedMasterWidth: TABLET_MASTER_DEFAULT_WIDTH,
    userCollapsed: false,
    autoCollapseCount: 0,
    userOverrideExpanded: false,
    routeContext: botDetail,
  });
  assert.equal(expanded.sizeClass, 'expanded');
  assert.equal(expanded.showRail, true);
  assert.equal(expanded.showDockedMaster, true);
  assert.equal(expanded.masterWidth, TABLET_MASTER_DEFAULT_WIDTH);
  assert.equal(expanded.detailPaneWidth, 1180 - TABLET_RAIL_WIDTH - TABLET_MASTER_DEFAULT_WIDTH);
  assert.equal(expanded.disableDetailRootSwipeBack, true);

  // Sub-detail (/flows/:id/runs/:runId) keeps swipe-back enabled so users can return to Flow detail.
  const subDetail = computeTabletShellGeometry({
    windowWidth: 1180,
    leftInset: 0,
    requestedMasterWidth: TABLET_MASTER_DEFAULT_WIDTH,
    userCollapsed: false,
    autoCollapseCount: 0,
    userOverrideExpanded: false,
    routeContext: runDetail,
  });
  assert.equal(subDetail.showDockedMaster, true);
  assert.equal(subDetail.disableDetailRootSwipeBack, false);

  // Auto-collapse (e.g., Flow DAG canvas) folds docked Master and yields full width until overridden.
  const autoCollapsed = computeTabletShellGeometry({
    windowWidth: 1180,
    leftInset: 0,
    requestedMasterWidth: TABLET_MASTER_DEFAULT_WIDTH,
    userCollapsed: false,
    autoCollapseCount: 1,
    userOverrideExpanded: false,
    routeContext: botDetail,
  });
  assert.equal(autoCollapsed.showDockedMaster, false);
  assert.equal(autoCollapsed.detailPaneWidth, 1180 - TABLET_RAIL_WIDTH);

  const userOverridden = computeTabletShellGeometry({
    windowWidth: 1180,
    leftInset: 0,
    requestedMasterWidth: TABLET_MASTER_DEFAULT_WIDTH,
    userCollapsed: false,
    autoCollapseCount: 1,
    userOverrideExpanded: true,
    routeContext: botDetail,
  });
  assert.equal(userOverridden.showDockedMaster, true);

  // Single-canvas Library gets full width beside Rail; Pairing hides Rail completely.
  const libraryGeom = computeTabletShellGeometry({
    windowWidth: 1180,
    requestedMasterWidth: TABLET_MASTER_DEFAULT_WIDTH,
    userCollapsed: false,
    autoCollapseCount: 0,
    userOverrideExpanded: false,
    routeContext: libraryCtx,
  });
  assert.equal(libraryGeom.showRail, true);
  assert.equal(libraryGeom.showDockedMaster, false);

  const pairGeom = computeTabletShellGeometry({
    windowWidth: 1180,
    requestedMasterWidth: TABLET_MASTER_DEFAULT_WIDTH,
    userCollapsed: false,
    autoCollapseCount: 0,
    userOverrideExpanded: false,
    routeContext: pairCtx,
  });
  assert.equal(pairGeom.showRail, false);
  assert.equal(pairGeom.detailPaneWidth, 1180);

  // Master width clamping honors 260..380pt AND detailPaneWidth >= 520pt floor at 960pt.
  assert.equal(clampMasterWidth(120, 1000), TABLET_MASTER_MIN_WIDTH);
  assert.equal(clampMasterWidth(500, 1200), TABLET_MASTER_MAX_WIDTH);
  const at960Remaining = 960 - TABLET_RAIL_WIDTH; // 892
  const clampedAt960 = clampMasterWidth(TABLET_MASTER_MAX_WIDTH, at960Remaining);
  assert.equal(clampedAt960, at960Remaining - TABLET_DETAIL_MIN_WIDTH);
  assert.ok(at960Remaining - clampedAt960 >= TABLET_DETAIL_MIN_WIDTH);

  // Navigation mode: dismissAndReplace from sub-detail, replace on peer detail switches, push from tab root.
  assert.equal(resolveMasterSelectNavigationMode(runDetail), 'dismissAndReplace');
  assert.equal(resolveMasterSelectNavigationMode(botDetail), 'replace');
  assert.equal(resolveMasterSelectNavigationMode(resolveTabletRouteContext('/(tabs)/bots')), 'push');

  // Persisted sidebar width & collapse prefs round-trip and clamp out-of-range widths.
  const serialized = serializeTabletShellPrefs({ masterWidth: 344, userCollapsed: true });
  assert.deepEqual(parseTabletShellPrefs(serialized), { masterWidth: 344, userCollapsed: true });
  assert.deepEqual(parseTabletShellPrefs(JSON.stringify({ masterWidth: 999, userCollapsed: false })), {
    masterWidth: TABLET_MASTER_MAX_WIDTH,
    userCollapsed: false,
  });
  assert.deepEqual(parseTabletShellPrefs(JSON.stringify({ masterWidth: 100, userCollapsed: false })), {
    masterWidth: TABLET_MASTER_MIN_WIDTH,
    userCollapsed: false,
  });
  assert.equal(parseTabletShellPrefs('not-json'), null);
});

test('Pad Phase 2 (AC-P2-5): resolveTabletAndroidBackAction enforces deterministic back priority', () => {
  const botsRoot = resolveTabletRouteContext('/(tabs)/bots');
  const botDetail = resolveTabletRouteContext('/bots/b-1');
  const flowDetail = resolveTabletRouteContext('/flows/f-1');
  const runDetail = resolveTabletRouteContext('/flows/f-1/runs/r-1');
  const libraryCtx = resolveTabletRouteContext('/library');

  // Compact mode or open modal yields immediately.
  assert.equal(
    resolveTabletAndroidBackAction({
      showRail: false,
      hasModalScope: false,
      overlayDrawerOpen: false,
      routeContext: flowDetail,
      showDockedMaster: false,
    }),
    'passthrough',
  );
  assert.equal(
    resolveTabletAndroidBackAction({
      showRail: true,
      hasModalScope: true,
      overlayDrawerOpen: true,
      routeContext: flowDetail,
      showDockedMaster: false,
    }),
    'passthrough',
  );

  // Overlay drawer closes before navigating away.
  assert.equal(
    resolveTabletAndroidBackAction({
      showRail: true,
      hasModalScope: false,
      overlayDrawerOpen: true,
      routeContext: botDetail,
      showDockedMaster: false,
    }),
    'closeDrawer',
  );

  // Sub-detail pops back to parent Flow detail.
  assert.equal(
    resolveTabletAndroidBackAction({
      showRail: true,
      hasModalScope: false,
      overlayDrawerOpen: false,
      routeContext: runDetail,
      showDockedMaster: true,
    }),
    'passthrough',
  );

  // Non-bots top-level roots return to BOTs instead of exiting the app abruptly;
  // non-BOT detail screens (flows, schedules, runs, projects) pass through to native stack.
  assert.equal(
    resolveTabletAndroidBackAction({
      showRail: true,
      hasModalScope: false,
      overlayDrawerOpen: false,
      routeContext: libraryCtx,
      showDockedMaster: false,
    }),
    'navigateBots',
  );
  for (const detailCtx of [
    flowDetail,
    resolveTabletRouteContext('/schedules/sched-1'),
    resolveTabletRouteContext('/runs/run-1'),
  ]) {
    for (const showDockedMaster of [false, true]) {
      assert.equal(
        resolveTabletAndroidBackAction({
          showRail: true,
          hasModalScope: false,
          overlayDrawerOpen: false,
          routeContext: detailCtx,
          showDockedMaster,
        }),
        'passthrough',
      );
    }
  }

  // Medium BOT detail returns to BOTs root; BOTs root hands back to Android OS.
  assert.equal(
    resolveTabletAndroidBackAction({
      showRail: true,
      hasModalScope: false,
      overlayDrawerOpen: false,
      routeContext: botDetail,
      showDockedMaster: false,
    }),
    'navigateBotsRoot',
  );
  assert.equal(
    resolveTabletAndroidBackAction({
      showRail: true,
      hasModalScope: false,
      overlayDrawerOpen: false,
      routeContext: botsRoot,
      showDockedMaster: true,
    }),
    'passthrough',
  );

  // Inline offline preview closes before drawer or navigation.
  assert.equal(
    resolveTabletAndroidBackAction({
      showRail: true,
      hasModalScope: false,
      offlinePreviewOpen: true,
      overlayDrawerOpen: true,
      routeContext: botsRoot,
      showDockedMaster: true,
    }),
    'closeOfflinePreview',
  );

  // Full-canvas project detail, project file sub-detail, and cross-domain pushes pass through to stack.
  const projectDetail = resolveTabletRouteContext('/projects/proj-1');
  const projectFile = resolveTabletRouteContext('/projects/proj-1/file');
  assert.equal(projectFile.isDetail, true);
  assert.equal(projectFile.isSubDetail, true);
  assert.equal(
    resolveTabletAndroidBackAction({
      showRail: true,
      hasModalScope: false,
      overlayDrawerOpen: false,
      routeContext: projectDetail,
      showDockedMaster: false,
    }),
    'passthrough',
  );
  assert.equal(
    resolveTabletAndroidBackAction({
      showRail: true,
      hasModalScope: false,
      overlayDrawerOpen: false,
      routeContext: projectFile,
      showDockedMaster: false,
    }),
    'passthrough',
  );
  assert.equal(
    resolveTabletAndroidBackAction({
      showRail: true,
      hasModalScope: false,
      overlayDrawerOpen: false,
      isCrossDomainPush: true,
      routeContext: resolveTabletRouteContext('/runs/run-1'),
      showDockedMaster: true,
    }),
    'passthrough',
  );

  // Quick capture hides rail on tablets.
  const quickCapture = resolveTabletRouteContext('/quick-capture');
  assert.equal(quickCapture.domain, 'modal');
  assert.equal(quickCapture.hideRail, true);

  // Cross-domain detail push detection distinguishes BOT -> Run/Schedule from same-domain list -> detail.
  assert.equal(
    isCrossDomainDetailPush(
      {
        index: 2,
        routes: [
          { key: 't', name: '(tabs)' },
          { key: 'b', name: 'bots/[botId]/index' },
          { key: 'r', name: 'runs/[runId]' },
        ],
      },
      'runs',
      'r',
    ),
    true,
  );
  assert.equal(
    isCrossDomainDetailPush(
      {
        index: 2,
        routes: [
          { key: 't', name: '(tabs)' },
          { key: 'l', name: 'runs/index' },
          { key: 'r', name: 'runs/[runId]' },
        ],
      },
      'runs',
      'r',
    ),
    false,
  );
  // Multi-layer stack: underlying screen checks its OWN domain (`bots`), not the top screen's pathname (`runs`).
  assert.equal(
    isCrossDomainDetailPush(
      {
        index: 2,
        routes: [
          { key: 't', name: '(tabs)' },
          { key: 'b', name: 'bots/[botId]/index' },
          { key: 'r', name: 'runs/[runId]' },
        ],
      },
      'runs',
      'b',
    ),
    false,
  );
  assert.equal(
    isCrossDomainDetailPush(
      {
        index: 3,
        routes: [
          { key: 't', name: '(tabs)' },
          { key: 'p', name: 'projects/[projectId]/index' },
          { key: 'f', name: 'flows/[flowId]/index' },
          { key: 'r', name: 'runs/[runId]' },
        ],
      },
      'runs',
      'f',
    ),
    true,
  );
});

test('Pad Phase 2 (AC-P2-2/3/4/6): shell tree stability, sidebar toggles, DAG auto-collapse, and tab bar hiding are wired', () => {
  const rootLayout = fs.readFileSync(path.join(mobileRoot, 'app/_layout.tsx'), 'utf8');
  assert.ok(rootLayout.includes('<AdaptiveTabletShell>'));
  assert.ok(rootLayout.includes("animation: (isWide ? 'fade' : 'default')"));

  const shellSrc = fs.readFileSync(path.join(mobileRoot, 'src/components/AdaptiveTabletShell.tsx'), 'utf8');
  assert.ok(shellSrc.includes('key="detail-stage"'));
  assert.ok(shellSrc.includes("useKeyCommand(\n    'toggleSidebar'") || shellSrc.includes("'toggleSidebar'"));
  assert.ok(shellSrc.includes('enterModalKeyScope()'));
  assert.ok(shellSrc.includes('BackHandler.addEventListener'));
  assert.ok(shellSrc.includes('!routeContext.hideRail'));
  assert.ok(shellSrc.includes('SafeAreaInsetsContext.Provider'));
  assert.ok(shellSrc.includes('zIndex: 5'));
  assert.ok(shellSrc.includes("executeDomainNavigation('schedules')"));
  assert.ok(shellSrc.includes('<TabletSchedulesMasterPane'));

  const markSrc = fs.readFileSync(path.join(mobileRoot, 'src/components/ClaspTideMark.tsx'), 'utf8');
  assert.ok(markSrc.includes('MOBILE_BRAND_COLORS.coral'));
  assert.equal(MOBILE_BRAND_COLORS.coral, '#E35A42');
  assert.ok(markSrc.includes('theme.colors.text'));

  const tabBarSrc = fs.readFileSync(path.join(mobileRoot, 'src/components/FloatingGlassTabBar.tsx'), 'utf8');
  assert.ok(tabBarSrc.includes('shell.geometry.showRail'));

  const botScreen = ['app/bots/[botId]/index.tsx', 'src/features/bots/EmbeddedBotChatView.tsx']
    .map((rel) => fs.readFileSync(path.join(mobileRoot, rel), 'utf8'))
    .join('\n');
  assert.ok(botScreen.includes('useSplitDetailRoot()'));
  assert.ok(botScreen.includes("shell.geometry.showRail ? 'sidebar' : 'back'"));

  const groupScreen = [
    'app/groups/[groupId]/index.tsx',
    'src/features/groups/EmbeddedGroupChatView.tsx',
    'src/components/group-chat/GroupChatFloatingHeader.tsx',
  ]
    .map((rel) => fs.readFileSync(path.join(mobileRoot, rel), 'utf8'))
    .join('\n');
  assert.ok(groupScreen.includes('useSplitDetailRoot()'));
  assert.ok(groupScreen.includes("showRail ? 'sidebar' : 'back'"));

  const flowScreen = fs.readFileSync(path.join(mobileRoot, 'app/flows/[flowId]/index.tsx'), 'utf8');
  assert.ok(flowScreen.includes('useSplitDetailRoot()'));
  assert.ok(flowScreen.includes("useTabletAutoCollapse('flow-dag'"));
  assert.ok(flowScreen.includes('showRail={shell.geometry.showRail}'));
});
