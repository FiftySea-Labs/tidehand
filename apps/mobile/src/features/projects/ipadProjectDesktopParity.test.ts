import assert from 'node:assert/strict';
import test from 'node:test';

import {
  readMobileDefaultMarkdownDocMode,
  resolveInitialMobileMarkdownDocMode,
  writeMobileDefaultMarkdownDocMode,
} from './editor/mobileDocModePref';
import {
  clampDualDocRatio,
  clampPdfNotesWidth,
  clampProjectRailWidth,
  clampProjectSplitChatWidth,
  computeMaxSplitChatWidth,
  createDefaultProjectPadLayoutPrefs,
  resolveFloatingWindowPosition,
  resolvePreferredExpandedChatMode,
  resolveProjectPadViewportTier,
  resolveProjectPadWorkbenchGeometry,
  resolveReadingChatModeTransition,
  settleFloatingDragRect,
} from './layout/projectPadLayoutGeometry';
import {
  buildMobileProjectHostPrincipalScope,
  clearMobileProjectPadWorkbenchForHost,
  clearMobileProjectPersistedTabsForHost,
  isMobileProjectAutoResumeSuppressed,
  isSafeProjectRelPath,
  markMobileProjectRemovedForAutoResume,
  patchProjectPadLayoutPrefs,
  readLastActiveMobileProjectId,
  readPersistedProjectTabs,
  readProjectPadLayoutPrefs,
  suppressMobileProjectAutoResume,
  writeLastActiveMobileProjectId,
  writePersistedProjectTabs,
} from './layout/projectPadLayoutStore';
import {
  PAD_CONTEXT_RAIL_WIDTH,
  PAD_DOC_STAGE_MIN_FLOOR,
  PAD_DUAL_DOC_MAX_RATIO,
  PAD_DUAL_DOC_MIN_RATIO,
  PAD_FLOATING_EDGE_SAFE_X,
  PAD_FLOATING_EDGE_SAFE_Y,
  PAD_FLOATING_TOP_SAFE_Y,
  PAD_RAIL_DEFAULT_WIDTH,
  PAD_RAIL_MAX_WIDTH,
  PAD_RAIL_MIN_WIDTH,
} from './layout/projectPadLayoutTypes';
import { buildMobileProjectTabOptions, resolvePadProjectGeometry } from './projectLayoutAndAcl';
import {
  buildMobileProjectPinScopeKey,
  clearMobilePinnedProjectDirsForHost,
  readMobilePinnedProjectDirs,
  toggleMobilePinnedProjectDir,
} from './tree/projectPinnedDirsStore';

test('4-tier Pad viewport breakpoints activate Pad workbench from 700pt upward', () => {
  assert.equal(resolveProjectPadViewportTier(390), 'compact');
  assert.equal(resolvePadProjectGeometry(390).useWideSplit, false);

  // 11-inch portrait (834pt) and Stage Manager 50/50 Split View (760pt) retain Pad workbench
  assert.equal(resolveProjectPadViewportTier(700), 'medium');
  assert.equal(resolveProjectPadViewportTier(834), 'medium');
  assert.equal(resolvePadProjectGeometry(700).useWideSplit, true);
  assert.equal(resolvePadProjectGeometry(834).useWideSplit, true);

  assert.equal(resolveProjectPadViewportTier(900), 'regular');
  assert.equal(resolveProjectPadViewportTier(1112), 'regular');
  assert.equal(resolveProjectPadViewportTier(1180), 'pro_wide');
  assert.equal(resolveProjectPadViewportTier(1366), 'pro_wide');
});

test('draggable pane geometry enforces bounds and 400pt reading stage floor while converging split->floating on narrow or dual-doc viewports', () => {
  assert.equal(clampProjectRailWidth(120), PAD_RAIL_MIN_WIDTH);
  assert.equal(clampProjectRailWidth(520), PAD_RAIL_MAX_WIDTH);
  assert.equal(clampDualDocRatio(0.1), PAD_DUAL_DOC_MIN_RATIO);
  assert.equal(clampDualDocRatio(0.95), PAD_DUAL_DOC_MAX_RATIO);
  assert.equal(clampPdfNotesWidth(180), 260);
  assert.equal(clampPdfNotesWidth(720, 900), 460);
  assert.equal(clampPdfNotesWidth(720, 700), Math.floor(700 * 0.52));

  // At 920pt with a 248pt rail, remaining stage is 672pt -> max split chat is min(580, floor(672*0.46)=309, 272) = 272 < 320pt min
  const maxAt920 = computeMaxSplitChatWidth(920, 248);
  assert.ok(920 - 248 - Math.max(0, maxAt920) >= PAD_DOC_STAGE_MIN_FLOOR);

  // At 1112pt with a 248pt rail, remaining stage is 864pt -> max split chat is min(580, floor(864*0.46)=397, 464) = 397
  const clampedAt1112 = clampProjectSplitChatWidth(540, 1112, 248);
  assert.equal(clampedAt1112, 397);
  assert.ok(1112 - 248 - clampedAt1112 >= PAD_DOC_STAGE_MIN_FLOOR);

  const prefs = createDefaultProjectPadLayoutPrefs(1024);

  // 834pt medium viewport uses overlay rail drawer and converges requested split chat to floating
  const mediumGeo = resolveProjectPadWorkbenchGeometry({
    viewportWidth: 834,
    topTab: 'home',
    zenMode: false,
    hasActiveStageTarget: true,
    hasSecondaryDoc: false,
    requestedChatMode: 'split',
    prefs,
    contextRailRequested: true,
  });
  assert.equal(mediumGeo.canDockRail, false);
  assert.equal(mediumGeo.canUseRailDrawer, true);
  assert.equal(mediumGeo.canSplitChat, false);
  assert.equal(mediumGeo.displayedChatMode, 'floating');
  assert.equal(mediumGeo.showDockedContextRail, false);
  assert.equal(mediumGeo.showContextAsSheet, true);

  // Dual-document comparison on 1366pt automatically converges split chat to floating so 2 docs aren't crushed
  const dualDocGeo = resolveProjectPadWorkbenchGeometry({
    viewportWidth: 1366,
    topTab: 'home',
    zenMode: false,
    hasActiveStageTarget: true,
    hasSecondaryDoc: true,
    requestedChatMode: 'split',
    prefs,
    contextRailRequested: false,
  });
  assert.equal(dualDocGeo.canDualDocSplit, true);
  assert.equal(dualDocGeo.canSplitChat, false);
  assert.equal(dualDocGeo.displayedChatMode, 'floating');

  // Context Rail auto-suspends docked display on 1024pt (< 1180pt) while split chat is open, but docks on 1366pt
  const regularSplitContext = resolveProjectPadWorkbenchGeometry({
    viewportWidth: 1024,
    topTab: 'home',
    zenMode: false,
    hasActiveStageTarget: true,
    hasSecondaryDoc: false,
    requestedChatMode: 'split',
    prefs: { ...prefs, contextRailOpen: true },
    contextRailRequested: true,
  });
  assert.equal(regularSplitContext.displayedChatMode, 'split');
  assert.equal(regularSplitContext.showDockedContextRail, false);
  assert.equal(regularSplitContext.showContextAsSheet, true);

  const proWideAllColumns = resolveProjectPadWorkbenchGeometry({
    viewportWidth: 1366,
    topTab: 'home',
    zenMode: false,
    hasActiveStageTarget: true,
    hasSecondaryDoc: false,
    requestedChatMode: 'split',
    prefs: { ...prefs, contextRailOpen: true },
    contextRailRequested: true,
  });
  assert.equal(proWideAllColumns.displayedChatMode, 'split');
  assert.equal(proWideAllColumns.showDockedContextRail, true);
  assert.equal(proWideAllColumns.effectiveContextRailWidth, PAD_CONTEXT_RAIL_WIDTH);

  // Zen Mode hides left/context rails and settles active reading chat to minimized
  const zenGeo = resolveProjectPadWorkbenchGeometry({
    viewportWidth: 1366,
    topTab: 'home',
    zenMode: true,
    hasActiveStageTarget: true,
    hasSecondaryDoc: false,
    requestedChatMode: 'split',
    prefs: { ...prefs, contextRailOpen: true },
    contextRailRequested: true,
  });
  assert.equal(zenGeo.showDockedRail, false);
  assert.equal(zenGeo.showDockedContextRail, false);
  assert.equal(zenGeo.displayedChatMode, 'minimized');

  // Live view_only / offline downgrade (canChatInProject=false) disables split chat and unmounts reading chat pane
  const viewOnlyGeo = resolveProjectPadWorkbenchGeometry({
    viewportWidth: 1366,
    topTab: 'home',
    zenMode: false,
    canChatInProject: false,
    hasActiveStageTarget: true,
    hasSecondaryDoc: false,
    requestedChatMode: 'split',
    prefs,
    contextRailRequested: false,
  });
  assert.equal(viewOnlyGeo.canSplitChat, false);
  assert.equal(viewOnlyGeo.displayedChatMode, 'minimized');
  assert.equal(viewOnlyGeo.effectiveSplitChatWidth, 0);
});

test('4-state reading BOT lifecycle preserves floating/split/minimized across sibling file switches', () => {
  assert.equal(
    resolveReadingChatModeTransition({ currentMode: 'floating', hasActiveTarget: false, hadPreviousTarget: true }),
    'full',
  );
  // First document opened from full home stage collapses to calm minimized pill
  assert.equal(
    resolveReadingChatModeTransition({ currentMode: 'full', hasActiveTarget: true, hadPreviousTarget: false }),
    'minimized',
  );
  // Switching from doc A to doc B keeps user's floating or split window open
  assert.equal(
    resolveReadingChatModeTransition({ currentMode: 'floating', hasActiveTarget: true, hadPreviousTarget: true }),
    'floating',
  );
  assert.equal(
    resolveReadingChatModeTransition({ currentMode: 'split', hasActiveTarget: true, hadPreviousTarget: true }),
    'split',
  );

  // Preferred expansion defaults to floating below 1100pt and split at >= 1100pt unless user chose otherwise
  assert.equal(
    resolvePreferredExpandedChatMode({
      storedPref: undefined,
      viewportWidth: 1024,
      canSplitChat: true,
      hasSecondaryDoc: false,
    }),
    'floating',
  );
  assert.equal(
    resolvePreferredExpandedChatMode({
      storedPref: undefined,
      viewportWidth: 1194,
      canSplitChat: true,
      hasSecondaryDoc: false,
    }),
    'split',
  );
  assert.equal(
    resolvePreferredExpandedChatMode({
      storedPref: 'floating',
      viewportWidth: 1366,
      canSplitChat: true,
      hasSecondaryDoc: false,
    }),
    'floating',
  );
});

test('floating assistant window snaps to 4 magnetic corners below tab/breadcrumb toolbar, avoids docked Context Rail, and lifts above software keyboard', () => {
  // Release near top-left corner -> snaps cleanly below multi-tab + breadcrumb toolbar (`PAD_FLOATING_TOP_SAFE_Y = 84pt`)
  const snappedTopLeft = settleFloatingDragRect({
    rawX: PAD_FLOATING_EDGE_SAFE_X + 18,
    rawY: PAD_FLOATING_TOP_SAFE_Y + 12,
    velocityX: -40,
    velocityY: -30,
    winWidth: 388,
    winHeight: 492,
    stageWidth: 1080,
    stageHeight: 760,
  });
  assert.equal(snappedTopLeft.anchor, 'top-left');
  assert.equal(snappedTopLeft.offsetX, 0);
  assert.equal(snappedTopLeft.offsetY, 0);
  const topLeftPos = resolveFloatingWindowPosition({
    rect: snappedTopLeft,
    stageWidth: 1080,
    stageHeight: 760,
  });
  assert.equal(topLeftPos.y, PAD_FLOATING_TOP_SAFE_Y);

  // Docked Context Rail (272pt) shifts bottom-right floating window left so backlinks/outline stay visible
  const posWithContextRail = resolveFloatingWindowPosition({
    rect: { anchor: 'bottom-right', offsetX: 0, offsetY: 0, width: 388, height: 492 },
    stageWidth: 1080,
    stageHeight: 760,
    contextRailWidth: 272,
    keyboardHeight: 0,
  });
  assert.equal(posWithContextRail.x, 1080 - 388 - PAD_FLOATING_EDGE_SAFE_X - 272);
  assert.equal(posWithContextRail.y, 760 - 492 - PAD_FLOATING_EDGE_SAFE_Y);

  // Software keyboard (320pt) lifts bottom-right window upward above keyboard top edge
  const posWithKeyboard = resolveFloatingWindowPosition({
    rect: { anchor: 'bottom-right', offsetX: 0, offsetY: 0, width: 388, height: 492 },
    stageWidth: 1080,
    stageHeight: 760,
    contextRailWidth: 0,
    keyboardHeight: 320,
  });
  assert.ok(posWithKeyboard.y + posWithKeyboard.height <= 760 - 320 - 12);
  assert.ok(posWithKeyboard.y >= PAD_FLOATING_EDGE_SAFE_Y);
});

test('scope-fenced Pad workbench store persists layout, open/closed tabs, and auto-resume while wiping cleanly on host revocation', () => {
  clearMobileProjectPadWorkbenchForHost();

  const scopeA = buildMobileProjectPinScopeKey({
    hostId: 'host-alpha',
    fenceKey: 'host-alpha:owner:1',
    projectId: 'proj-research',
  });
  const scopeB = buildMobileProjectPinScopeKey({
    hostId: 'host-beta',
    fenceKey: 'host-beta:owner:1',
    projectId: 'proj-research',
  });

  patchProjectPadLayoutPrefs(scopeA, {
    railWidth: 296,
    railCollapsed: true,
    expandedChatMode: 'floating',
    minimizedCorner: 'bottom-left',
    contextRailOpen: true,
  });
  writePersistedProjectTabs(scopeA, {
    tabs: ['notes/thesis.md', 'notes/2026..2027-roadmap.md', '../secret.md', 'papers/attention.pdf'],
    closedTabs: ['notes/draft.md', 'notes/thesis.md', 'notes\\bad.md'],
    activeRelPath: 'notes/thesis.md',
    secondaryRelPath: 'papers/attention.pdf',
  });
  assert.equal(isSafeProjectRelPath('notes/2026..2027-roadmap.md'), 'notes/2026..2027-roadmap.md');
  assert.equal(isSafeProjectRelPath('../secret.md'), null);
  assert.equal(isSafeProjectRelPath('notes/../../secret.md'), null);
  assert.equal(isSafeProjectRelPath('notes\\win.md'), null);
  toggleMobilePinnedProjectDir(scopeA, 'notes');
  toggleMobilePinnedProjectDir(scopeB, 'docs');
  patchProjectPadLayoutPrefs(scopeB, { railWidth: 312 });

  const readA = readProjectPadLayoutPrefs(scopeA);
  assert.equal(readA.railWidth, 296);
  assert.equal(readA.railCollapsed, true);
  assert.equal(readA.expandedChatMode, 'floating');
  assert.equal(readA.minimizedCorner, 'bottom-left');
  assert.equal(readA.contextRailOpen, true);

  const tabsA = readPersistedProjectTabs(scopeA);
  assert.deepEqual(tabsA?.tabs, ['notes/thesis.md', 'notes/2026..2027-roadmap.md', 'papers/attention.pdf']);
  assert.deepEqual(tabsA?.closedTabs, ['notes/draft.md']);
  assert.equal(tabsA?.activeRelPath, 'notes/thesis.md');
  assert.equal(tabsA?.secondaryRelPath, 'papers/attention.pdf');

  // Bumping aclVersion preserves dragged layout widths while acl.updated wipes persisted tab file paths
  const scopeANextAcl = buildMobileProjectPinScopeKey({
    hostId: 'host-alpha',
    fenceKey: 'host-alpha:owner:2',
    projectId: 'proj-research',
  });
  assert.equal(readProjectPadLayoutPrefs(scopeANextAcl).railWidth, 296);
  clearMobileProjectPersistedTabsForHost('host-alpha');
  assert.equal(readPersistedProjectTabs(scopeA), null);
  assert.equal(readProjectPadLayoutPrefs(scopeANextAcl).railWidth, 296);

  // Auto-resume remembers last active project per host:principal, honors overview suppression, and evicts archived/deleted projects
  const hostScopeAlpha = buildMobileProjectHostPrincipalScope({ hostId: 'host-alpha', principalId: 'owner' });
  const hostScopeBeta = buildMobileProjectHostPrincipalScope({ hostId: 'host-beta', principalId: 'owner' });
  writeLastActiveMobileProjectId(hostScopeAlpha, 'proj-research');
  writeLastActiveMobileProjectId(hostScopeBeta, 'proj-other');
  assert.equal(readLastActiveMobileProjectId(hostScopeAlpha), 'proj-research');
  assert.equal(isMobileProjectAutoResumeSuppressed(hostScopeAlpha), false);

  suppressMobileProjectAutoResume(hostScopeAlpha);
  assert.equal(isMobileProjectAutoResumeSuppressed(hostScopeAlpha), true);
  // Explicit project open clears overview suppression
  writeLastActiveMobileProjectId(hostScopeAlpha, 'proj-research');
  assert.equal(isMobileProjectAutoResumeSuppressed(hostScopeAlpha), false);

  markMobileProjectRemovedForAutoResume(hostScopeAlpha, 'proj-research');
  assert.equal(readLastActiveMobileProjectId(hostScopeAlpha), null);
  assert.equal(isMobileProjectAutoResumeSuppressed(hostScopeAlpha), true);

  // Host unpair/revocation wipes pinned dirs, layout prefs, persisted tabs, and last-active project for host-alpha only
  writeLastActiveMobileProjectId(hostScopeAlpha, 'proj-2');
  clearMobilePinnedProjectDirsForHost('host-alpha');

  assert.deepEqual(readMobilePinnedProjectDirs(scopeA), []);
  assert.equal(readProjectPadLayoutPrefs(scopeA).railWidth, PAD_RAIL_DEFAULT_WIDTH);
  assert.equal(readPersistedProjectTabs(scopeA), null);
  assert.equal(readLastActiveMobileProjectId(hostScopeAlpha), null);

  // Sibling host-beta remains intact
  assert.deepEqual(readMobilePinnedProjectDirs(scopeB), ['docs']);
  assert.equal(readProjectPadLayoutPrefs(scopeB).railWidth, 312);
  assert.equal(readLastActiveMobileProjectId(hostScopeBeta), 'proj-other');

  clearMobileProjectPadWorkbenchForHost();
});

test('Pad editable Markdown defaults to Live Preview and Pad IA separates top tabs from left-rail knowledge tabs', () => {
  writeMobileDefaultMarkdownDocMode('live');
  assert.equal(readMobileDefaultMarkdownDocMode(), 'live');
  assert.equal(
    resolveInitialMobileMarkdownDocMode({
      isPadWorkbench: true,
      isMarkdown: true,
      editable: true,
      canSplitEditor: true,
    }),
    'live',
  );
  // Compact phone or read-only files remain in safe read mode by default
  assert.equal(
    resolveInitialMobileMarkdownDocMode({
      isPadWorkbench: false,
      isMarkdown: true,
      editable: true,
      canSplitEditor: false,
    }),
    'read',
  );
  assert.equal(
    resolveInitialMobileMarkdownDocMode({
      isPadWorkbench: true,
      isMarkdown: true,
      editable: false,
      canSplitEditor: true,
    }),
    'read',
  );

  // Persisted split preference falls back to live when viewport is too narrow for split editor
  writeMobileDefaultMarkdownDocMode('split');
  assert.equal(
    resolveInitialMobileMarkdownDocMode({
      isPadWorkbench: true,
      isMarkdown: true,
      editable: true,
      canSplitEditor: false,
    }),
    'live',
  );
  writeMobileDefaultMarkdownDocMode('live');

  const ia = buildMobileProjectTabOptions('en', 2, true);
  assert.deepEqual(
    ia.padTopTabOptions.map((o) => ({ value: o.value, dot: Boolean(o.dot) })),
    [
      { value: 'home', dot: false },
      { value: 'flows', dot: false },
      { value: 'schedules', dot: true },
    ],
  );
  assert.deepEqual(
    ia.padRailOptions.map((o) => o.value),
    ['files', 'history', 'checklist'],
  );
});
