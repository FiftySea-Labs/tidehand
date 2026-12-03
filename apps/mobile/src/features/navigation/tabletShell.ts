import { resolveWindowSizeClass, type WindowSizeClass } from '../../theme/adaptiveLayout';

/**
 * Pure domain logic for the three-tier adaptive tablet shell:
 * - compact (<700): single-pane mobile layout with floating bottom tab bar
 * - medium (700-959): 68pt leading Navigation Rail + single-pane Detail + 320pt slide-over drawer
 * - expanded (>=960): 68pt leading Navigation Rail + collapsible/resizable Master column + Detail stage
 */

export type TabletDomain = 'bots' | 'flows' | 'inbox' | 'library' | 'settings' | 'modal';

export interface TabletRouteContext {
  domain: TabletDomain;
  isDetail: boolean;
  isSubDetail: boolean;
  activeEntityKind: 'bot' | 'group' | 'flow' | null;
  activeEntityId: string | null;
  supportsSplitMaster: boolean;
  hideRail: boolean;
}

export interface TabletShellGeometryInput {
  windowWidth: number;
  leftInset?: number;
  requestedMasterWidth: number;
  userCollapsed: boolean;
  autoCollapseCount: number;
  userOverrideExpanded: boolean;
  routeContext: TabletRouteContext;
}

export interface TabletShellGeometry {
  sizeClass: WindowSizeClass;
  showRail: boolean;
  railWidth: number;
  canDockMaster: boolean;
  effectiveMasterCollapsed: boolean;
  showDockedMaster: boolean;
  masterWidth: number;
  detailPaneWidth: number;
  canUseOverlayDrawer: boolean;
  drawerWidth: number;
  disableDetailRootSwipeBack: boolean;
}

export type TabletAndroidBackAction = 'passthrough' | 'closeDrawer' | 'navigateBots' | 'navigateBotsRoot';
export type MasterSelectNavigationMode = 'dismissAndReplace' | 'replace' | 'push';

export interface PersistedTabletShellPrefs {
  masterWidth: number;
  userCollapsed: boolean;
}

export const TABLET_RAIL_WIDTH = 68;
export const TABLET_MASTER_DEFAULT_WIDTH = 300;
export const TABLET_MASTER_MIN_WIDTH = 260;
export const TABLET_MASTER_MAX_WIDTH = 380;
export const TABLET_DETAIL_MIN_WIDTH = 520;
export const TABLET_DRAWER_WIDTH = 320;

function safeDecodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * Classifies an Expo Router pathname into its active tablet domain, entity selection,
 * and split-pane eligibility.
 */
export function resolveTabletRouteContext(rawPathname: string | null | undefined): TabletRouteContext {
  const normalized = (rawPathname ?? '/').split('?')[0]!.replace(/\/+$/, '') || '/';
  const parts = normalized.split('/').filter(Boolean);
  // Strip optional Expo Router route group segments such as `(tabs)`.
  const segments = parts.filter((seg) => !(seg.startsWith('(') && seg.endsWith(')')));

  if (segments.length === 0) {
    return {
      domain: 'bots',
      isDetail: false,
      isSubDetail: false,
      activeEntityKind: null,
      activeEntityId: null,
      supportsSplitMaster: true,
      hideRail: false,
    };
  }

  const head = segments[0];

  if (head === 'pair' || head === 'incoming-share') {
    return {
      domain: 'modal',
      isDetail: false,
      isSubDetail: false,
      activeEntityKind: null,
      activeEntityId: null,
      supportsSplitMaster: false,
      hideRail: true,
    };
  }

  if (head === 'bots') {
    const botId = segments[1] ? safeDecodeSegment(segments[1]) : null;
    return {
      domain: 'bots',
      isDetail: Boolean(botId),
      isSubDetail: false,
      activeEntityKind: botId ? 'bot' : null,
      activeEntityId: botId,
      supportsSplitMaster: true,
      hideRail: false,
    };
  }

  if (head === 'groups') {
    const groupId = segments[1] ? safeDecodeSegment(segments[1]) : null;
    return {
      domain: 'bots',
      isDetail: Boolean(groupId),
      isSubDetail: false,
      activeEntityKind: groupId ? 'group' : null,
      activeEntityId: groupId,
      supportsSplitMaster: true,
      hideRail: false,
    };
  }

  if (head === 'flows') {
    const flowId = segments[1] ? safeDecodeSegment(segments[1]) : null;
    const isSubDetail = Boolean(flowId && segments[2] === 'runs' && segments[3]);
    return {
      domain: 'flows',
      isDetail: Boolean(flowId),
      isSubDetail,
      activeEntityKind: flowId ? 'flow' : null,
      activeEntityId: flowId,
      supportsSplitMaster: true,
      hideRail: false,
    };
  }

  if (head === 'inbox') {
    return {
      domain: 'inbox',
      isDetail: false,
      isSubDetail: false,
      activeEntityKind: null,
      activeEntityId: null,
      supportsSplitMaster: false,
      hideRail: false,
    };
  }

  if (head === 'library') {
    return {
      domain: 'library',
      isDetail: false,
      isSubDetail: false,
      activeEntityKind: null,
      activeEntityId: null,
      supportsSplitMaster: false,
      hideRail: false,
    };
  }

  if (head === 'settings') {
    return {
      domain: 'settings',
      isDetail: false,
      isSubDetail: false,
      activeEntityKind: null,
      activeEntityId: null,
      supportsSplitMaster: false,
      hideRail: false,
    };
  }

  return {
    domain: 'bots',
    isDetail: false,
    isSubDetail: false,
    activeEntityKind: null,
    activeEntityId: null,
    supportsSplitMaster: true,
    hideRail: false,
  };
}

/**
 * Clamps the resizable Master column width so it stays within 260-380pt
 * while guaranteeing at least 520pt for the right-hand Detail stage.
 */
export function clampMasterWidth(requestedWidth: number, remainingAfterRail: number): number {
  const safeRequested = Number.isFinite(requestedWidth) ? requestedWidth : TABLET_MASTER_DEFAULT_WIDTH;
  const maxByDetailFloor = Math.max(TABLET_MASTER_MIN_WIDTH, Math.floor(remainingAfterRail - TABLET_DETAIL_MIN_WIDTH));
  const upperBound = Math.min(TABLET_MASTER_MAX_WIDTH, maxByDetailFloor);
  return Math.max(TABLET_MASTER_MIN_WIDTH, Math.min(upperBound, Math.round(safeRequested)));
}

/**
 * Computes exact Rail, Master, and Detail dimensions across compact/medium/expanded viewports.
 */
export function computeTabletShellGeometry(input: TabletShellGeometryInput): TabletShellGeometry {
  const safeWidth = Number.isFinite(input.windowWidth) && input.windowWidth > 0 ? input.windowWidth : 390;
  const safeLeftInset = Number.isFinite(input.leftInset) && (input.leftInset ?? 0) > 0 ? input.leftInset! : 0;
  const sizeClass = resolveWindowSizeClass(safeWidth);
  const { routeContext } = input;

  const showRail = sizeClass !== 'compact' && !routeContext.hideRail;
  const railWidth = showRail ? Math.round(TABLET_RAIL_WIDTH + safeLeftInset) : 0;

  const canDockMaster = sizeClass === 'expanded' && routeContext.supportsSplitMaster && !routeContext.hideRail;
  const autoCollapsed = input.autoCollapseCount > 0 && !input.userOverrideExpanded;
  const effectiveMasterCollapsed = input.userCollapsed || autoCollapsed;
  const showDockedMaster = canDockMaster && !effectiveMasterCollapsed;

  const remainingAfterRail = Math.max(320, safeWidth - railWidth);
  const masterWidth = showDockedMaster ? clampMasterWidth(input.requestedMasterWidth, remainingAfterRail) : 0;
  const detailPaneWidth = Math.max(320, Math.round(safeWidth - railWidth - masterWidth));

  const canUseOverlayDrawer = sizeClass === 'medium' && routeContext.supportsSplitMaster && !routeContext.hideRail;
  const drawerWidth = Math.min(TABLET_DRAWER_WIDTH, Math.max(260, Math.round(remainingAfterRail * 0.82)));
  const disableDetailRootSwipeBack = showRail && routeContext.isDetail && !routeContext.isSubDetail;

  return {
    sizeClass,
    showRail,
    railWidth,
    canDockMaster,
    effectiveMasterCollapsed,
    showDockedMaster,
    masterWidth,
    detailPaneWidth,
    canUseOverlayDrawer,
    drawerWidth,
    disableDetailRootSwipeBack,
  };
}

/**
 * Chooses how Master-Detail selection navigates without stranding stale screens:
 * - `dismissAndReplace` from a sub-detail (`/flows/:id/runs/:runId`) so the old parent Flow is dismissed first
 * - `replace` between peer detail screens so browsing never bloats the back stack
 * - `push` from a tab root so shrinking to compact still leaves a valid back target
 */
export function resolveMasterSelectNavigationMode(routeContext: TabletRouteContext): MasterSelectNavigationMode {
  if (routeContext.isSubDetail) return 'dismissAndReplace';
  return routeContext.isDetail ? 'replace' : 'push';
}

/**
 * Parses persisted tablet sidebar width and collapse preferences safely,
 * clamping width into the canonical `260..380pt` range.
 */
export function parseTabletShellPrefs(raw: string | null | undefined): PersistedTabletShellPrefs | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<PersistedTabletShellPrefs>;
    const rawWidth =
      typeof parsed.masterWidth === 'number' && Number.isFinite(parsed.masterWidth)
        ? parsed.masterWidth
        : TABLET_MASTER_DEFAULT_WIDTH;
    const masterWidth = Math.max(TABLET_MASTER_MIN_WIDTH, Math.min(TABLET_MASTER_MAX_WIDTH, Math.round(rawWidth)));
    const userCollapsed = Boolean(parsed.userCollapsed);
    return { masterWidth, userCollapsed };
  } catch {
    return null;
  }
}

export function serializeTabletShellPrefs(prefs: PersistedTabletShellPrefs): string {
  const masterWidth = Math.max(
    TABLET_MASTER_MIN_WIDTH,
    Math.min(TABLET_MASTER_MAX_WIDTH, Math.round(prefs.masterWidth)),
  );
  return JSON.stringify({
    masterWidth,
    userCollapsed: Boolean(prefs.userCollapsed),
  });
}

/**
 * Deterministic Android hardware/gesture Back arbitration for Tablet Shell.
 */
export function resolveTabletAndroidBackAction(input: {
  showRail: boolean;
  hasModalScope: boolean;
  overlayDrawerOpen: boolean;
  routeContext: TabletRouteContext;
  showDockedMaster: boolean;
}): TabletAndroidBackAction {
  if (!input.showRail || input.hasModalScope) return 'passthrough';
  if (input.overlayDrawerOpen) return 'closeDrawer';
  if (input.routeContext.isSubDetail) return 'passthrough';
  if (input.routeContext.domain !== 'bots') return 'navigateBots';
  if (input.routeContext.isDetail && !input.showDockedMaster) return 'navigateBotsRoot';
  return 'passthrough';
}
