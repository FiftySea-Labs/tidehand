import { resolveWindowSizeClass, type WindowSizeClass } from '../../theme/adaptiveLayout';

/**
 * Pure domain logic for the three-tier adaptive tablet shell:
 * - compact (<700): single-pane mobile layout with floating bottom tab bar
 * - medium (700-959): 68pt leading Navigation Rail + single-pane Detail + 320pt slide-over drawer
 * - expanded (>=960): 68pt leading Navigation Rail + collapsible/resizable Master column + Detail stage
 */

export type TabletDomain =
  | 'sessions'
  | 'bots'
  | 'flows'
  | 'projects'
  | 'schedules'
  | 'runs'
  | 'inbox'
  | 'library'
  | 'settings'
  | 'modal';

export interface TabletRouteContext {
  domain: TabletDomain;
  isDetail: boolean;
  isSubDetail: boolean;
  activeEntityKind: 'bot' | 'group' | 'flow' | 'schedule' | 'run' | null;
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

export type TabletAndroidBackAction =
  | 'passthrough'
  | 'closeOfflinePreview'
  | 'closeDrawer'
  | 'navigateBots'
  | 'navigateBotsRoot';
export type MasterSelectNavigationMode = 'dismissAndReplace' | 'replace' | 'push';

export type TabletDomainNavigationPlan =
  | { kind: 'noop' }
  | { kind: 'tabSwitch'; href: string }
  | { kind: 'dismissToTab'; href: string }
  | { kind: 'push'; href: string }
  | { kind: 'replace'; href: string }
  | { kind: 'dismissAndReplace'; href: string };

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

  if (head === 'pair' || head === 'incoming-share' || head === 'quick-capture') {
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

  if (head === 'sessions') {
    return {
      domain: 'sessions',
      isDetail: false,
      isSubDetail: false,
      activeEntityKind: null,
      activeEntityId: null,
      supportsSplitMaster: true,
      hideRail: false,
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

  if (head === 'schedules') {
    const scheduleId = segments[1] ? safeDecodeSegment(segments[1]) : null;
    return {
      domain: 'schedules',
      isDetail: Boolean(scheduleId),
      isSubDetail: false,
      activeEntityKind: scheduleId ? 'schedule' : null,
      activeEntityId: scheduleId,
      supportsSplitMaster: true,
      hideRail: false,
    };
  }

  if (head === 'runs') {
    const runId = segments[1] ? safeDecodeSegment(segments[1]) : null;
    return {
      domain: 'runs',
      isDetail: Boolean(runId),
      isSubDetail: false,
      activeEntityKind: runId ? 'run' : null,
      activeEntityId: runId,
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

  if (head === 'projects') {
    const projectId = segments[1] ? safeDecodeSegment(segments[1]) : null;
    const isSubDetail = Boolean(projectId && segments[2] === 'file');
    return {
      domain: 'projects',
      isDetail: Boolean(projectId),
      isSubDetail,
      activeEntityKind: null,
      activeEntityId: projectId,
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
    const section = segments[1] ? safeDecodeSegment(segments[1]) : null;
    return {
      domain: 'settings',
      isDetail: Boolean(section),
      isSubDetail: false,
      activeEntityKind: null,
      activeEntityId: section,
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
/**
 * Returns true when `routeContext` represents one of the four root screens inside `(tabs)`.
 *
 * When `(tabs)` is already at the top of the root Stack, switching tabs MUST use `NAVIGATE`
 * inside `TabRouter` — never `dismissTo` (`POP_TO`), because `TabRouter` does not handle
 * `POP_TO` and silently drops the action when `router.canDismiss()` is true (for example,
 * if a stale screen remains underneath `(tabs)`).
 */
export function isTabletTabRoot(routeContext: TabletRouteContext): boolean {
  return (
    !routeContext.isDetail &&
    (routeContext.domain === 'sessions' ||
      routeContext.domain === 'bots' ||
      routeContext.domain === 'flows' ||
      routeContext.domain === 'projects' ||
      routeContext.domain === 'settings')
  );
}

/**
 * Returns true only when the Phone floating bottom tab bar is actively visible on screen
 * (compact viewport without the Tablet Navigation Rail AND currently at a `(tabs)` root).
 * Prevents the mounted underlying tab bar from inflating root Toast clearance on pushed
 * standalone routes such as `/inbox` or `/bots/[botId]`.
 */
export function shouldReserveFloatingTabBarToastClearance(
  showRail: boolean,
  routeContext: TabletRouteContext,
): boolean {
  return !showRail && isTabletTabRoot(routeContext);
}

/**
 * Returns true when a target Expo Router href addresses a tab screen inside `(tabs)`.
 */
export function isTabRouteHref(href: string): boolean {
  const pathOnly = href.split(/[?#]/u, 1)[0] ?? '';
  return /^\/\(tabs\)(?:\/|$)/u.test(pathOnly) || /^\/(?:sessions|bots|flows|projects|settings)\/?$/u.test(pathOnly);
}

export type TabReturnNavigationAction = 'dismissTo' | 'navigate' | 'replace';

/**
 * Resolves the root-stack-safe action when jumping to a `/(tabs)/*` route from `pathname`:
 * - Already on a tab root: `navigate` (switches active tab inside `TabRouter`, never `POP_TO`)
 * - On a pushed screen (`/bots/*`, `/library`, `/pair`, etc.) above `(tabs)`: `dismissTo` (unwinds back to `(tabs)`)
 * - On a cold-started non-tab screen with no `(tabs)` underneath (`!canDismiss`): `replace`
 */
export function resolveTabReturnAction(pathname: string, canDismiss: boolean): TabReturnNavigationAction {
  const routeContext = resolveTabletRouteContext(pathname);
  if (isTabletTabRoot(routeContext)) {
    return 'navigate';
  }
  return canDismiss ? 'dismissTo' : 'replace';
}

interface NavStateLike {
  type?: unknown;
  index?: unknown;
  routes?: Array<{ key?: unknown; name?: unknown; state?: NavStateLike }>;
}

/**
 * Returns true when the currently focused stack route was pushed on top of a
 * non-tab route belonging to a different tablet domain (for example, opening
 * `/runs/[runId]` or `/schedules/[scheduleId]` from a BOT or Group chat).
 *
 * Used on tablet viewports so cross-domain detail pushes retain their `<` back
 * button and swipe-back gesture to return cleanly to the originating screen.
 */
export function isCrossDomainDetailPush(
  navState: unknown,
  currentDomain: TabletDomain,
  currentRouteKey?: string,
): boolean {
  if (!navState || typeof navState !== 'object') return false;
  const state = navState as NavStateLike;
  if (!Array.isArray(state.routes) || state.routes.length < 2) return false;
  const activeIdx =
    currentRouteKey !== undefined
      ? state.routes.findIndex((r) => r?.key === currentRouteKey)
      : typeof state.index === 'number'
        ? state.index
        : state.routes.length - 1;
  if (activeIdx <= 0) return false;
  const selfName = typeof state.routes[activeIdx]?.name === 'string' ? (state.routes[activeIdx]!.name as string) : '';
  const selfDomain = selfName ? resolveTabletRouteContext(`/${selfName}`).domain : currentDomain;
  const prev = state.routes[activeIdx - 1];
  const prevName = typeof prev?.name === 'string' ? prev.name : '';
  if (!prevName || prevName === '(tabs)' || prevName.startsWith('(tabs)/')) return false;
  const prevCtx = resolveTabletRouteContext(`/${prevName}`);
  return prevCtx.domain !== selfDomain;
}

/**
 * Extracts the root `<Stack />` route count from an Expo Router / React Navigation root state.
 * Unwraps the single top-level `__root` wrapper route when present.
 */
export function readRootStackDepth(rootState: unknown): number | undefined {
  if (!rootState || typeof rootState !== 'object') return undefined;
  const state = rootState as NavStateLike;
  if (!Array.isArray(state.routes)) return undefined;
  if (
    state.routes.length === 1 &&
    state.routes[0]?.state?.type === 'stack' &&
    Array.isArray(state.routes[0].state.routes)
  ) {
    return state.routes[0].state.routes.length;
  }
  if (state.type === 'stack') {
    return state.routes.length;
  }
  return undefined;
}

/**
 * Determines how selecting a different entity from the Tablet Master pane should mutate
 * the navigation stack so the root stack stays shallow without ever discarding `(tabs)`:
 * - `dismissAndReplace` from a sub-detail (e.g. `/flows/[flowId]/runs/[runId]`) ONLY when
 *   root stack depth is `>= 3` (`[(tabs), detail, sub-detail]`); if pushed directly from a
 *   tab root (depth 2), fall back to `replace` so `(tabs)` is preserved.
 * - `replace` from a detail root so rapid sidebar clicks do not grow an unbounded back stack
 * - `push` from a tab root so shrinking to compact still leaves a valid back target
 */
export function resolveMasterSelectNavigationMode(
  routeContext: TabletRouteContext,
  options?: { rootStackDepth?: number },
): MasterSelectNavigationMode {
  if (routeContext.isSubDetail || (typeof options?.rootStackDepth === 'number' && options.rootStackDepth >= 3)) {
    if (typeof options?.rootStackDepth === 'number' && options.rootStackDepth < 3) {
      return 'replace';
    }
    return 'dismissAndReplace';
  }
  return routeContext.isDetail || !isTabletTabRoot(routeContext) ? 'replace' : 'push';
}

const DOMAIN_DEFAULT_HREF: Record<Exclude<TabletDomain, 'modal'>, string> = {
  sessions: '/(tabs)/sessions',
  projects: '/(tabs)/projects',
  bots: '/(tabs)/bots',
  flows: '/(tabs)/flows',
  schedules: '/schedules',
  runs: '/runs',
  inbox: '/inbox',
  library: '/library',
  settings: '/(tabs)/settings',
};

/**
 * Resolves a root-stack-safe navigation plan for tablet domain switches (Rail clicks,
 * Cmd+1..4 / Cmd+Shift+I shortcuts, Android Back, and deep tab jumps).
 *
 * - Never uses root-stack `NAVIGATE` when returning from a pushed detail or `/library`
 *   screen to `(tabs)` because React Navigation 7 reorders an existing `(tabs)` route to
 *   the top of the stack instead of popping above it, triggering Fabric snapshot lock-in.
 * - Never uses `dismissTo` when already on a `(tabs)` root screen because `TabRouter` does
 *   not handle `POP_TO` and would silently drop the switch if `canDismiss` is true.
 * - Only uses `dismissAndReplace` from sub-detail screens when `rootStackDepth >= 3` so a
 *   sub-detail pushed directly from a tab (depth 2) never replaces the `(tabs)` root.
 */
export function resolveTabletDomainNavigationPlan(
  routeContext: TabletRouteContext,
  targetDomain: Exclude<TabletDomain, 'modal'>,
  options?: { canDismiss?: boolean; rootStackDepth?: number; hrefOverride?: string },
): TabletDomainNavigationPlan {
  const href = options?.hrefOverride ?? DOMAIN_DEFAULT_HREF[targetDomain];

  if (
    targetDomain === 'inbox' ||
    targetDomain === 'library' ||
    targetDomain === 'schedules' ||
    targetDomain === 'runs'
  ) {
    if (routeContext.domain === targetDomain && !routeContext.isDetail && !options?.hrefOverride) {
      return { kind: 'noop' };
    }
    if (routeContext.isSubDetail || (typeof options?.rootStackDepth === 'number' && options.rootStackDepth >= 3)) {
      if (typeof options?.rootStackDepth === 'number' && options.rootStackDepth < 3) {
        return { kind: 'replace', href };
      }
      return { kind: 'dismissAndReplace', href };
    }
    if (routeContext.isDetail || !isTabletTabRoot(routeContext)) {
      return { kind: 'replace', href };
    }
    return { kind: 'push', href };
  }

  // Target is a tab domain (`bots`, `flows`, `projects`, `settings`) inside `(tabs)`.
  if (isTabletTabRoot(routeContext)) {
    return { kind: 'tabSwitch', href };
  }
  if (options?.canDismiss === false) {
    return { kind: 'replace', href };
  }
  return { kind: 'dismissToTab', href };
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
 *
 * Priority:
 * 1. Modal scope / compact phone: passthrough to modal / native stack
 * 2. Inline offline session preview: close preview overlay
 * 3. Medium overlay drawer: close drawer
 * 4. Sub-details, cross-domain detail pushes, and non-BOT detail screens
 *    (`/projects/:id`, `/flows/:id`, `/schedules/:id`, `/runs/:id`, `/settings/:section`):
 *    passthrough to native stack so Back pops cleanly to the real parent instead of hijacking to BOTs
 * 5. Top-level non-BOT roots: navigate back to BOTs root
 * 6. Medium BOT detail (`!showDockedMaster`): navigate back to BOTs root
 * 7. BOTs root: passthrough to OS
 */
export function resolveTabletAndroidBackAction(input: {
  showRail: boolean;
  hasModalScope: boolean;
  offlinePreviewOpen?: boolean;
  overlayDrawerOpen: boolean;
  isCrossDomainPush?: boolean;
  routeContext: TabletRouteContext;
  showDockedMaster: boolean;
}): TabletAndroidBackAction {
  if (!input.showRail || input.hasModalScope) return 'passthrough';
  if (input.offlinePreviewOpen) return 'closeOfflinePreview';
  if (input.overlayDrawerOpen) return 'closeDrawer';
  if (input.routeContext.isSubDetail || input.isCrossDomainPush) return 'passthrough';
  if (input.routeContext.isDetail && input.routeContext.domain !== 'bots') return 'passthrough';
  if (input.routeContext.domain !== 'bots') return 'navigateBots';
  if (input.routeContext.isDetail && !input.showDockedMaster) return 'navigateBotsRoot';
  return 'passthrough';
}
