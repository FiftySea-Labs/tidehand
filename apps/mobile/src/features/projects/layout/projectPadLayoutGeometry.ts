import {
  PAD_CONTEXT_RAIL_WIDTH,
  PAD_DEFAULT_SPLIT_PREF_MIN_WIDTH,
  PAD_DOC_STAGE_MIN_FLOOR,
  PAD_DOCKED_RAIL_MIN_WIDTH,
  PAD_DUAL_DOC_DEFAULT_RATIO,
  PAD_DUAL_DOC_MAX_RATIO,
  PAD_DUAL_DOC_MIN_RATIO,
  PAD_DUAL_DOC_MIN_WIDTH,
  PAD_FLOATING_DEFAULT_HEIGHT,
  PAD_FLOATING_DEFAULT_WIDTH,
  PAD_FLOATING_EDGE_SAFE_X,
  PAD_FLOATING_EDGE_SAFE_Y,
  PAD_FLOATING_MAGNETIC_SNAP_DIST,
  PAD_FLOATING_MAX_HEIGHT,
  PAD_FLOATING_MAX_WIDTH,
  PAD_FLOATING_MIN_HEIGHT,
  PAD_FLOATING_MIN_WIDTH,
  PAD_FLOATING_TOP_SAFE_Y,
  PAD_OVERLAY_DRAWER_WIDTH,
  PAD_PDF_NOTES_DEFAULT_WIDTH,
  PAD_PDF_NOTES_MAX_WIDTH,
  PAD_PDF_NOTES_MIN_WIDTH,
  PAD_PRO_WIDE_MIN_WIDTH,
  PAD_RAIL_DEFAULT_WIDTH,
  PAD_RAIL_MAX_WIDTH,
  PAD_RAIL_MIN_WIDTH,
  PAD_SPLIT_CHAT_DEFAULT_WIDTH,
  PAD_SPLIT_CHAT_MAX_WIDTH,
  PAD_SPLIT_CHAT_MIN_WIDTH,
  PAD_SPLIT_CHAT_WIDE_DEFAULT_WIDTH,
  PAD_WORKBENCH_MIN_WIDTH,
  type PersistedProjectPadLayoutPrefs,
  type ProjectFloatingAnchor,
  type ProjectPadChatMode,
  type ProjectPadExpandedChatPref,
  type ProjectPadFloatingRect,
  type ProjectPadTopTab,
  type ProjectPadViewportTier,
} from './projectPadLayoutTypes';

export function createDefaultProjectPadLayoutPrefs(viewportWidth = 1024): PersistedProjectPadLayoutPrefs {
  return {
    railWidth: PAD_RAIL_DEFAULT_WIDTH,
    railCollapsed: false,
    splitChatWidth:
      viewportWidth >= PAD_PRO_WIDE_MIN_WIDTH ? PAD_SPLIT_CHAT_WIDE_DEFAULT_WIDTH : PAD_SPLIT_CHAT_DEFAULT_WIDTH,
    expandedChatMode: undefined,
    floatingRect: {
      anchor: 'bottom-right',
      offsetX: 0,
      offsetY: 0,
      width: PAD_FLOATING_DEFAULT_WIDTH,
      height: PAD_FLOATING_DEFAULT_HEIGHT,
    },
    minimizedCorner: 'bottom-right',
    dualDocRatio: PAD_DUAL_DOC_DEFAULT_RATIO,
    pdfNotesWidth: PAD_PDF_NOTES_DEFAULT_WIDTH,
    contextRailOpen: false,
  };
}

export function resolveProjectPadViewportTier(width: number): ProjectPadViewportTier {
  const safe = Number.isFinite(width) ? width : 390;
  if (safe < PAD_WORKBENCH_MIN_WIDTH) return 'compact';
  if (safe < PAD_DOCKED_RAIL_MIN_WIDTH) return 'medium';
  if (safe < PAD_PRO_WIDE_MIN_WIDTH) return 'regular';
  return 'pro_wide';
}

export function clampProjectRailWidth(requested: number): number {
  if (!Number.isFinite(requested)) return PAD_RAIL_DEFAULT_WIDTH;
  return Math.max(PAD_RAIL_MIN_WIDTH, Math.min(PAD_RAIL_MAX_WIDTH, Math.round(requested)));
}

export function clampDualDocRatio(requested: number): number {
  if (!Number.isFinite(requested)) return PAD_DUAL_DOC_DEFAULT_RATIO;
  return Math.max(PAD_DUAL_DOC_MIN_RATIO, Math.min(PAD_DUAL_DOC_MAX_RATIO, Math.round(requested * 1000) / 1000));
}

export function clampPdfNotesWidth(requested: number, containerWidth?: number): number {
  const base = Number.isFinite(requested) ? Math.round(requested) : PAD_PDF_NOTES_DEFAULT_WIDTH;
  const maxByContainer =
    typeof containerWidth === 'number' && containerWidth > 0
      ? Math.max(PAD_PDF_NOTES_MIN_WIDTH, Math.min(PAD_PDF_NOTES_MAX_WIDTH, Math.floor(containerWidth * 0.52)))
      : PAD_PDF_NOTES_MAX_WIDTH;
  return Math.max(PAD_PDF_NOTES_MIN_WIDTH, Math.min(maxByContainer, base));
}

/**
 * Computes the maximum allowed right-hand split chat width so the center reading stage
 * always preserves at least `PAD_DOC_STAGE_MIN_FLOOR` (`400pt`) of readable content width.
 */
export function computeMaxSplitChatWidth(totalWidth: number, effectiveRailWidth: number): number {
  const safeTotal = Math.max(0, Math.round(totalWidth));
  const remaining = Math.max(0, safeTotal - Math.max(0, Math.round(effectiveRailWidth)));
  return Math.min(PAD_SPLIT_CHAT_MAX_WIDTH, Math.floor(remaining * 0.46), remaining - PAD_DOC_STAGE_MIN_FLOOR);
}

export function clampProjectSplitChatWidth(requested: number, totalWidth: number, effectiveRailWidth: number): number {
  const maxAllowed = computeMaxSplitChatWidth(totalWidth, effectiveRailWidth);
  const ceiling = Math.max(PAD_SPLIT_CHAT_MIN_WIDTH, maxAllowed);
  const fallback =
    totalWidth >= PAD_PRO_WIDE_MIN_WIDTH ? PAD_SPLIT_CHAT_WIDE_DEFAULT_WIDTH : PAD_SPLIT_CHAT_DEFAULT_WIDTH;
  const raw = Number.isFinite(requested) ? Math.round(requested) : fallback;
  return Math.max(PAD_SPLIT_CHAT_MIN_WIDTH, Math.min(ceiling, raw));
}

/**
 * Mirrors Desktop `readingChatMode` (`src/renderer/features/projects/project-reading.ts`):
 * - No active stage target (`!hasActiveTarget`) -> `'full'`
 * - Opening the first document or folder board from `'full'` -> `'minimized'`
 * - Switching between documents or folder boards during an active reading session -> preserves
 *   the user's explicit `'minimized' | 'floating' | 'split'` layout.
 */
export function resolveReadingChatModeTransition(params: {
  currentMode: ProjectPadChatMode;
  hasActiveTarget: boolean;
  hadPreviousTarget: boolean;
}): ProjectPadChatMode {
  if (!params.hasActiveTarget) return 'full';
  if (!params.hadPreviousTarget || params.currentMode === 'full') return 'minimized';
  return params.currentMode;
}

/**
 * Resolves which expanded chat layout (`'floating'` or `'split'`) should open when the user
 * taps the minimized assistant pill, quotes a selection, or triggers an assistant prompt.
 *
 * - Below `1100pt` (e.g. 11-inch portrait `834pt` or Split View `760pt`) or whenever side-by-side
 *   dual documents are open, defaults to `'floating'` so the reading canvas is never crushed.
 * - Respects the user's manual `'floating' | 'split'` preference whenever `canSplitChat` is true.
 */
export function resolvePreferredExpandedChatMode(params: {
  storedPref?: ProjectPadExpandedChatPref;
  viewportWidth: number;
  canSplitChat: boolean;
  hasSecondaryDoc: boolean;
}): ProjectPadExpandedChatPref {
  if (!params.canSplitChat || params.hasSecondaryDoc) return 'floating';
  if (params.storedPref === 'floating' || params.storedPref === 'split') {
    return params.storedPref;
  }
  return params.viewportWidth >= PAD_DEFAULT_SPLIT_PREF_MIN_WIDTH ? 'split' : 'floating';
}

export interface ResolvedProjectPadWorkbenchGeometry {
  tier: ProjectPadViewportTier;
  isPadWorkbench: boolean;
  canDockRail: boolean;
  showDockedRail: boolean;
  canUseRailDrawer: boolean;
  drawerWidth: number;
  effectiveRailWidth: number;
  canSplitChat: boolean;
  canDualDocSplit: boolean;
  displayedChatMode: ProjectPadChatMode;
  effectiveSplitChatWidth: number;
  showDockedContextRail: boolean;
  showContextAsSheet: boolean;
  effectiveContextRailWidth: number;
}

export function resolveProjectPadWorkbenchGeometry(params: {
  viewportWidth: number;
  topTab: ProjectPadTopTab;
  zenMode: boolean;
  canChatInProject?: boolean;
  hasActiveStageTarget: boolean;
  hasSecondaryDoc: boolean;
  requestedChatMode: ProjectPadChatMode;
  prefs: PersistedProjectPadLayoutPrefs;
  contextRailRequested: boolean;
}): ResolvedProjectPadWorkbenchGeometry {
  const tier = resolveProjectPadViewportTier(params.viewportWidth);
  const isPadWorkbench = tier !== 'compact';
  const allowChat = params.canChatInProject !== false;
  const onHome = params.topTab === 'home';
  const canDockRail = isPadWorkbench && params.viewportWidth >= PAD_DOCKED_RAIL_MIN_WIDTH && onHome && !params.zenMode;
  const showDockedRail = canDockRail && !params.prefs.railCollapsed;
  const canUseRailDrawer = isPadWorkbench && !canDockRail && onHome && !params.zenMode;
  const effectiveRailWidth = showDockedRail ? clampProjectRailWidth(params.prefs.railWidth) : 0;
  const drawerWidth = Math.min(PAD_OVERLAY_DRAWER_WIDTH, Math.max(240, Math.round(params.viewportWidth * 0.76)));

  const canDualDocSplit = isPadWorkbench && params.viewportWidth >= PAD_DUAL_DOC_MIN_WIDTH && !params.zenMode;
  const effectiveSecondaryDoc = params.hasSecondaryDoc && canDualDocSplit;

  const maxSplit = computeMaxSplitChatWidth(params.viewportWidth, effectiveRailWidth);
  const canSplitChat =
    isPadWorkbench &&
    allowChat &&
    params.viewportWidth >= PAD_DOCKED_RAIL_MIN_WIDTH &&
    !effectiveSecondaryDoc &&
    !params.zenMode &&
    maxSplit >= PAD_SPLIT_CHAT_MIN_WIDTH;

  let displayedChatMode: ProjectPadChatMode = params.requestedChatMode;
  if (!allowChat && params.hasActiveStageTarget) {
    displayedChatMode = 'minimized';
  } else if (params.zenMode && params.hasActiveStageTarget) {
    displayedChatMode = 'minimized';
  } else if (!params.hasActiveStageTarget) {
    displayedChatMode = 'full';
  } else if (displayedChatMode === 'split' && !canSplitChat) {
    // Smoothly converge docked split chat into a floating window when the viewport narrows or dual-doc opens.
    displayedChatMode = 'floating';
  }

  const effectiveSplitChatWidth =
    displayedChatMode === 'split'
      ? clampProjectSplitChatWidth(params.prefs.splitChatWidth, params.viewportWidth, effectiveRailWidth)
      : 0;

  // Auto-suspend docked right Context Rail on narrow windows (< 1180pt) while split chat is open, matching Desktop.
  const remainingForDocWithContext =
    params.viewportWidth - effectiveRailWidth - effectiveSplitChatWidth - PAD_CONTEXT_RAIL_WIDTH;
  const canDockContextRail =
    isPadWorkbench &&
    !params.zenMode &&
    params.hasActiveStageTarget &&
    !effectiveSecondaryDoc &&
    params.viewportWidth >= 960 &&
    !(displayedChatMode === 'split' && params.viewportWidth < PAD_PRO_WIDE_MIN_WIDTH) &&
    remainingForDocWithContext >= 380;

  const showDockedContextRail = Boolean(params.contextRailRequested && canDockContextRail);
  const showContextAsSheet = Boolean(params.contextRailRequested && !canDockContextRail);
  const effectiveContextRailWidth = showDockedContextRail ? PAD_CONTEXT_RAIL_WIDTH : 0;

  return {
    tier,
    isPadWorkbench,
    canDockRail,
    showDockedRail,
    canUseRailDrawer,
    drawerWidth,
    effectiveRailWidth,
    canSplitChat,
    canDualDocSplit,
    displayedChatMode,
    effectiveSplitChatWidth,
    showDockedContextRail,
    showContextAsSheet,
    effectiveContextRailWidth,
  };
}

export function resolveFloatingTopMinY(stageHeight: number, winHeight: number, keyboardOpen = false): number {
  if (keyboardOpen) return PAD_FLOATING_EDGE_SAFE_Y;
  const maxBottomY = Math.max(PAD_FLOATING_EDGE_SAFE_Y, Math.round(stageHeight - winHeight - PAD_FLOATING_EDGE_SAFE_Y));
  return Math.min(PAD_FLOATING_TOP_SAFE_Y, maxBottomY);
}

export function clampFloatingChatSize(
  requestedWidth: number,
  requestedHeight: number,
  stageWidth: number,
  stageHeight: number,
  topMinY = PAD_FLOATING_EDGE_SAFE_Y,
): { width: number; height: number } {
  const maxW =
    stageWidth > 0
      ? Math.max(280, Math.min(PAD_FLOATING_MAX_WIDTH, Math.floor(stageWidth - PAD_FLOATING_EDGE_SAFE_X * 2)))
      : PAD_FLOATING_MAX_WIDTH;
  const minW = Math.min(PAD_FLOATING_MIN_WIDTH, maxW);
  const maxH =
    stageHeight > 0
      ? Math.max(300, Math.min(PAD_FLOATING_MAX_HEIGHT, Math.floor(stageHeight - topMinY - PAD_FLOATING_EDGE_SAFE_Y)))
      : PAD_FLOATING_MAX_HEIGHT;
  const minH = Math.min(PAD_FLOATING_MIN_HEIGHT, maxH);

  const w = Number.isFinite(requestedWidth) ? Math.round(requestedWidth) : PAD_FLOATING_DEFAULT_WIDTH;
  const h = Number.isFinite(requestedHeight) ? Math.round(requestedHeight) : PAD_FLOATING_DEFAULT_HEIGHT;
  return {
    width: Math.max(minW, Math.min(maxW, w)),
    height: Math.max(minH, Math.min(maxH, h)),
  };
}

export function computeFloatingAnchorOrigin(params: {
  anchor: ProjectFloatingAnchor;
  winWidth: number;
  winHeight: number;
  stageWidth: number;
  stageHeight: number;
  contextRailWidth?: number;
  minY?: number;
}): { x: number; y: number } {
  const rightAvoid = Math.max(0, Math.round(params.contextRailWidth ?? 0));
  const minX = PAD_FLOATING_EDGE_SAFE_X;
  const maxX = Math.max(minX, Math.round(params.stageWidth - params.winWidth - PAD_FLOATING_EDGE_SAFE_X - rightAvoid));
  const minY = params.minY ?? resolveFloatingTopMinY(params.stageHeight, params.winHeight, false);
  const maxY = Math.max(minY, Math.round(params.stageHeight - params.winHeight - PAD_FLOATING_EDGE_SAFE_Y));

  const x = params.anchor === 'bottom-left' || params.anchor === 'top-left' ? minX : maxX;
  const y = params.anchor === 'top-left' || params.anchor === 'top-right' ? minY : maxY;
  return { x, y };
}

export function resolveFloatingWindowPosition(params: {
  rect: ProjectPadFloatingRect;
  stageWidth: number;
  stageHeight: number;
  contextRailWidth?: number;
  keyboardHeight?: number;
}): { x: number; y: number; width: number; height: number } {
  const kb = Math.max(0, Math.round(params.keyboardHeight ?? 0));
  const availableHeight = kb > 0 ? Math.max(260, params.stageHeight - kb - 12) : params.stageHeight;
  const preliminaryMinY = kb > 0 ? PAD_FLOATING_EDGE_SAFE_Y : PAD_FLOATING_TOP_SAFE_Y;
  const size = clampFloatingChatSize(
    params.rect.width,
    params.rect.height,
    params.stageWidth,
    availableHeight,
    preliminaryMinY,
  );
  const minY = resolveFloatingTopMinY(availableHeight, size.height, kb > 0);
  const origin = computeFloatingAnchorOrigin({
    anchor: params.rect.anchor,
    winWidth: size.width,
    winHeight: size.height,
    stageWidth: params.stageWidth,
    stageHeight: availableHeight,
    contextRailWidth: params.contextRailWidth,
    minY,
  });

  const rightAvoid = Math.max(0, Math.round(params.contextRailWidth ?? 0));
  const minX = PAD_FLOATING_EDGE_SAFE_X;
  const maxX = Math.max(minX, Math.round(params.stageWidth - size.width - PAD_FLOATING_EDGE_SAFE_X - rightAvoid));
  const maxY = Math.max(minY, Math.round(availableHeight - size.height - PAD_FLOATING_EDGE_SAFE_Y));

  const clampedX = Math.max(minX, Math.min(maxX, Math.round(origin.x + (params.rect.offsetX || 0))));
  const clampedY = Math.max(minY, Math.min(maxY, Math.round(origin.y + (params.rect.offsetY || 0))));

  return {
    x: clampedX,
    y: clampedY,
    width: size.width,
    height: size.height,
  };
}

/**
 * Resolves the settled `ProjectPadFloatingRect` when the user finishes dragging the floating
 * assistant window: snaps cleanly to the nearest magnetic corner (`offsetX = 0, offsetY = 0`)
 * when within `PAD_FLOATING_MAGNETIC_SNAP_DIST` (`48pt`) after velocity projection, or retains
 * a bounded free offset relative to the closest corner so subsequent viewport resizes stay anchored.
 */
export function settleFloatingDragRect(params: {
  rawX: number;
  rawY: number;
  velocityX?: number;
  velocityY?: number;
  winWidth: number;
  winHeight: number;
  stageWidth: number;
  stageHeight: number;
  contextRailWidth?: number;
  keyboardOpen?: boolean;
}): ProjectPadFloatingRect {
  const rightAvoid = Math.max(0, Math.round(params.contextRailWidth ?? 0));
  const minX = PAD_FLOATING_EDGE_SAFE_X;
  const maxX = Math.max(minX, Math.round(params.stageWidth - params.winWidth - PAD_FLOATING_EDGE_SAFE_X - rightAvoid));
  const minY = resolveFloatingTopMinY(params.stageHeight, params.winHeight, Boolean(params.keyboardOpen));
  const maxY = Math.max(minY, Math.round(params.stageHeight - params.winHeight - PAD_FLOATING_EDGE_SAFE_Y));

  const projectedX = params.rawX + (params.velocityX ?? 0) * 0.11;
  const projectedY = params.rawY + (params.velocityY ?? 0) * 0.11;

  const clampedX = Math.max(minX, Math.min(maxX, Math.round(params.rawX)));
  const clampedY = Math.max(minY, Math.min(maxY, Math.round(params.rawY)));

  const anchors: ProjectFloatingAnchor[] = ['bottom-right', 'bottom-left', 'top-right', 'top-left'];
  let nearestAnchor: ProjectFloatingAnchor = 'bottom-right';
  let nearestOrigin = { x: maxX, y: maxY };
  let bestDist = Number.POSITIVE_INFINITY;

  for (const candidate of anchors) {
    const origin = computeFloatingAnchorOrigin({
      anchor: candidate,
      winWidth: params.winWidth,
      winHeight: params.winHeight,
      stageWidth: params.stageWidth,
      stageHeight: params.stageHeight,
      contextRailWidth: params.contextRailWidth,
      minY,
    });
    const dist = Math.hypot(projectedX - origin.x, projectedY - origin.y);
    if (dist < bestDist) {
      bestDist = dist;
      nearestAnchor = candidate;
      nearestOrigin = origin;
    }
  }

  if (bestDist <= PAD_FLOATING_MAGNETIC_SNAP_DIST) {
    return {
      anchor: nearestAnchor,
      offsetX: 0,
      offsetY: 0,
      width: params.winWidth,
      height: params.winHeight,
    };
  }

  const snapX = Math.abs(clampedX - minX) <= 28 ? minX : Math.abs(clampedX - maxX) <= 28 ? maxX : clampedX;
  const snapY = Math.abs(clampedY - minY) <= 28 ? minY : Math.abs(clampedY - maxY) <= 28 ? maxY : clampedY;

  return {
    anchor: nearestAnchor,
    offsetX: Math.round(snapX - nearestOrigin.x),
    offsetY: Math.round(snapY - nearestOrigin.y),
    width: params.winWidth,
    height: params.winHeight,
  };
}
