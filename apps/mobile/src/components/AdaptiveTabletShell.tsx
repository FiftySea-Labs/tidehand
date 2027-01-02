import { CachedSessionPreview, type PreviewProps } from '../features/sessions/CachedSessionPreview';
import type React from 'react';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { BackHandler, PanResponder, Platform, Pressable, StyleSheet, View, type LayoutChangeEvent } from 'react-native';
import Animated, { FadeIn, FadeOut, SlideInLeft, SlideOutLeft } from 'react-native-reanimated';
import { useNavigationState, useRoute } from '@react-navigation/native';
import {
  type Href,
  useGlobalSearchParams,
  useNavigation,
  useNavigationContainerRef,
  usePathname,
  useRouter,
} from 'expo-router';
import { LEGACY_DEFAULT_SESSION_SENTINEL } from '@tidehand/remote-protocol';
import { SafeAreaInsetsContext, useSafeAreaInsets } from 'react-native-safe-area-context';
import { useShallow } from 'zustand/react/shallow';
import type { MobileFlowSummary, MobileScheduleSummary } from '../features/flows/flowStore';
import type { MobileRosterEntry } from '../features/groups/rosterLayout';
import { enterModalKeyScope, hasActiveModalKeyScope } from '../features/keyboard/keyCommands';
import { useKeyCommand } from '../features/keyboard/useKeyCommand';
import {
  clampMasterWidth,
  computeTabletShellGeometry,
  isCrossDomainDetailPush,
  parseTabletShellPrefs,
  readRootStackDepth,
  resolveMasterSelectNavigationMode,
  resolveTabletAndroidBackAction,
  resolveTabletDomainNavigationPlan,
  resolveTabletRouteContext,
  serializeTabletShellPrefs,
  TABLET_MASTER_DEFAULT_WIDTH,
  type TabletDomain,
  type TabletRouteContext,
  type TabletShellGeometry,
} from '../features/navigation/tabletShell';
import { canViewLibraryOnHost } from '../features/security/aclPermissions';
import { useHostSessionStore, useInboxUnreadCount, usePendingAttentionCount } from '../stores/remoteStores';
import { MOBILE_EASE_IN, MOBILE_EASE_OUT } from '../theme/motion';
import { MOBILE_OVERLAY_COLORS } from '../theme/tokens';
import { useMobileTheme } from '../theme/ThemeProvider';
import { getSharedMobilePrefsStorage } from '../transport/persistentStorage';
import { PaneWidthProvider, useHasRootViewportProvider, useReliableWindowDimensions } from './ResponsiveLayout';
import { TabletBotsMasterPane } from './TabletBotsMasterPane';
import { TabletFlowsMasterPane } from './TabletFlowsMasterPane';
import { TabletNavigationRail } from './TabletNavigationRail';
import { TabletRunsMasterPane } from './TabletRunsMasterPane';
import { TabletSchedulesMasterPane } from './TabletSchedulesMasterPane';
import { TabletSessionsMasterPane } from './TabletSessionsMasterPane';
import { INITIAL_TABLET_SHELL_MODAL_STATE, type TabletShellModalState, TabletShellModals } from './TabletShellModals';

const TABLET_SHELL_PREFS_KEY = 'tidehand.mobile.tabletShellPrefs.v1';
const shellPrefsStorage = getSharedMobilePrefsStorage();

interface AutoCollapseState {
  reasons: string[];
  userOverrideExpanded: boolean;
}

export interface TabletShellContextValue {
  geometry: TabletShellGeometry;
  routeContext: TabletRouteContext;
  overlayDrawerOpen: boolean;
  /** True when the detail stage should hide duplicate inline master lists (e.g. expanded tabs root). */
  showSplitEmptyStage: boolean;
  zenModeActive?: boolean;
  toggleSidebar: () => void;
  closeOverlayDrawer: () => void;
  setAutoCollapseReason: (reason: string, active: boolean) => void;
  setZenModeActive?: (active: boolean) => void;
}

const DEFAULT_ROUTE_CONTEXT = resolveTabletRouteContext('/');
const DEFAULT_GEOMETRY = computeTabletShellGeometry({
  windowWidth: 390,
  leftInset: 0,
  requestedMasterWidth: TABLET_MASTER_DEFAULT_WIDTH,
  userCollapsed: false,
  autoCollapseCount: 0,
  userOverrideExpanded: false,
  routeContext: DEFAULT_ROUTE_CONTEXT,
});

const TabletShellContext = createContext<TabletShellContextValue>({
  geometry: DEFAULT_GEOMETRY,
  routeContext: DEFAULT_ROUTE_CONTEXT,
  overlayDrawerOpen: false,
  showSplitEmptyStage: false,
  toggleSidebar: () => {},
  closeOverlayDrawer: () => {},
  setAutoCollapseReason: () => {},
});

export function useTabletShell(): TabletShellContextValue {
  return useContext(TabletShellContext);
}

/**
 * Automatically collapses the docked Master column on `expanded` viewports while
 * `active` is true (for example, when viewing the full-viewport Flow DAG topology graph),
 * restoring it cleanly when `active` flips back to false or on unmount.
 */
export function useTabletAutoCollapse(reason: string, active: boolean): void {
  const { setAutoCollapseReason } = useTabletShell();
  useEffect(() => {
    setAutoCollapseReason(reason, active);
    return () => {
      setAutoCollapseReason(reason, false);
    };
  }, [active, reason, setAutoCollapseReason]);
}

/**
 * Disables horizontal swipe-back on split detail roots (`/bots/[botId]`, `/groups/[groupId]`,
 * `/flows/[flowId]`, `/projects/[projectId]`, `/runs/[runId]`, `/schedules/[scheduleId]`) while
 * the Tablet Shell is active so users cannot accidentally swipe away the detail pane, while
 * preserving native swipe-back on compact phone viewports, nested sub-details, and cross-domain
 * detail pushes (for example, opening a delegated run or schedule from a BOT chat).
 */
export function useSplitDetailRoot(): { isCrossDomainPush: boolean } {
  const navigation = useNavigation();
  const route = useRoute();
  const { geometry, routeContext } = useTabletShell();
  const isCrossDomainPush = useNavigationState((state) =>
    isCrossDomainDetailPush(state, routeContext.domain, route.key),
  );

  useEffect(() => {
    navigation.setOptions({
      gestureEnabled: !geometry.disableDetailRootSwipeBack || isCrossDomainPush,
    });
  }, [geometry.disableDetailRootSwipeBack, isCrossDomainPush, navigation]);

  return { isCrossDomainPush };
}

/**
 * Three-tier adaptive tablet shell wrapping the root Expo Router `<Stack />`:
 * - `< 700` (`compact`): zero extra chrome, 100% phone behavior
 * - `700-959` (`medium`): 68pt Navigation Rail + single-pane Detail + 320pt slide-over Master drawer
 * - `>= 960` (`expanded`): 68pt Navigation Rail + collapsible/resizable Master column + Detail stage
 *
 * Keeps `detail-stage` at a fixed child slot and key across all breakpoints so resizing never
 * unmounts `<Stack />` or loses active drafts, streams, or scroll offsets. All sidebar-triggered
 * modals live in permanently mounted `TabletShellModals` so closing the drawer or collapsing the
 * sidebar never interrupts iOS `<SafeModal>` dismissal animations.
 */
export function AdaptiveTabletShell(props: { children: React.ReactNode }) {
  const router = useRouter();
  const navContainerRef = useNavigationContainerRef();
  const pathname = usePathname();
  const insets = useSafeAreaInsets();
  const hasRootViewport = useHasRootViewportProvider();
  const { width: reliableWindowWidth } = useReliableWindowDimensions();
  const [measuredShellWidth, setMeasuredShellWidth] = useState<number | null>(null);
  const handleShellLayout = useCallback(
    (event: LayoutChangeEvent) => {
      if (hasRootViewport) return;
      const nextWidth = event.nativeEvent.layout.width;
      if (!Number.isFinite(nextWidth) || nextWidth <= 0) return;
      setMeasuredShellWidth((prev) => (prev !== null && Math.abs(prev - nextWidth) < 0.5 ? prev : nextWidth));
    },
    [hasRootViewport],
  );
  const windowWidth =
    !hasRootViewport && measuredShellWidth !== null && Number.isFinite(measuredShellWidth) && measuredShellWidth > 0
      ? measuredShellWidth
      : reliableWindowWidth;
  const { theme } = useMobileTheme();
  const { language, hostCapabilities } = useHostSessionStore(
    useShallow((s) => ({
      language: s.language,
      hostCapabilities: s.hostCapabilities,
    })),
  );
  const pendingAttentionCount = usePendingAttentionCount();
  const inboxUnreadCount = useInboxUnreadCount();
  const showLibrary = canViewLibraryOnHost(hostCapabilities);

  const routeContext = useMemo(() => resolveTabletRouteContext(pathname), [pathname]);
  const { sessionId: activeRouteSessionId } = useGlobalSearchParams<{ sessionId?: string }>();
  const [offlinePreview, setOfflinePreview] = useState<PreviewProps>();
  const [stickySessionsSidebar, setStickySessionsSidebar] = useState(false);

  const [requestedMasterWidth, setRequestedMasterWidth] = useState(TABLET_MASTER_DEFAULT_WIDTH);
  const [userCollapsed, setUserCollapsed] = useState(false);
  const [prefsHydrated, setPrefsHydrated] = useState(false);
  const [autoCollapse, setAutoCollapse] = useState<AutoCollapseState>({
    reasons: [],
    userOverrideExpanded: false,
  });
  const [overlayDrawerOpen, setOverlayDrawerOpen] = useState(false);
  const [zenModeActive, setZenModeActive] = useState(false);
  const [modalState, setModalState] = useState<TabletShellModalState>(INITIAL_TABLET_SHELL_MODAL_STATE);

  // Hydrate persisted sidebar width & collapse state once on startup.
  useEffect(() => {
    let active = true;
    void Promise.resolve(shellPrefsStorage.getItem(TABLET_SHELL_PREFS_KEY))
      .then((raw) => {
        if (!active) return;
        const parsed = parseTabletShellPrefs(raw);
        if (parsed) {
          setRequestedMasterWidth(parsed.masterWidth);
          setUserCollapsed(parsed.userCollapsed);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (active) setPrefsHydrated(true);
      });
    return () => {
      active = false;
    };
  }, []);

  // Persist user width & collapse changes cleanly after initial hydration.
  const persistTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (!prefsHydrated) return;
    if (persistTimerRef.current) clearTimeout(persistTimerRef.current);
    persistTimerRef.current = setTimeout(() => {
      void Promise.resolve(
        shellPrefsStorage.setItem(
          TABLET_SHELL_PREFS_KEY,
          serializeTabletShellPrefs({ masterWidth: requestedMasterWidth, userCollapsed }),
        ),
      ).catch(() => {});
    }, 180);
    return () => {
      if (persistTimerRef.current) clearTimeout(persistTimerRef.current);
    };
  }, [prefsHydrated, requestedMasterWidth, userCollapsed]);

  // Pure React 19 state updater: keeps reasons and override in one atomic state object.
  const setAutoCollapseReason = useCallback((reason: string, active: boolean) => {
    setAutoCollapse((prev) => {
      const exists = prev.reasons.includes(reason);
      if (active && !exists) {
        return {
          reasons: [...prev.reasons, reason],
          userOverrideExpanded: false,
        };
      }
      if (!active && exists) {
        const nextReasons = prev.reasons.filter((item) => item !== reason);
        return {
          reasons: nextReasons,
          userOverrideExpanded: nextReasons.length === 0 ? false : prev.userOverrideExpanded,
        };
      }
      return prev;
    });
  }, []);

  const geometry = useMemo(
    () =>
      computeTabletShellGeometry({
        windowWidth,
        leftInset: insets.left,
        requestedMasterWidth,
        userCollapsed,
        autoCollapseCount: autoCollapse.reasons.length,
        userOverrideExpanded: autoCollapse.userOverrideExpanded,
        routeContext,
      }),
    [
      autoCollapse.reasons.length,
      autoCollapse.userOverrideExpanded,
      insets.left,
      requestedMasterWidth,
      routeContext,
      userCollapsed,
      windowWidth,
    ],
  );

  // Close the medium slide-over drawer automatically if viewport moves out of medium or domain changes.
  useEffect(() => {
    if (!geometry.canUseOverlayDrawer && overlayDrawerOpen) {
      setOverlayDrawerOpen(false);
    }
  }, [geometry.canUseOverlayDrawer, overlayDrawerOpen]);

  const isStickySessionsDetail = stickySessionsSidebar && routeContext.domain === 'bots' && routeContext.isDetail;
  const effectiveRailDomain: TabletDomain = isStickySessionsDetail ? 'sessions' : routeContext.domain;
  const masterDomain: 'sessions' | 'bots' | 'flows' | 'schedules' | 'runs' =
    routeContext.domain === 'sessions' || isStickySessionsDetail
      ? 'sessions'
      : routeContext.domain === 'flows'
        ? 'flows'
        : routeContext.domain === 'schedules'
          ? 'schedules'
          : routeContext.domain === 'runs'
            ? 'runs'
            : 'bots';
  const offlinePreviewVisible = Boolean(geometry.showDockedMaster && masterDomain === 'sessions' && offlinePreview);

  // Register modal key scope while the medium overlay drawer or inline offline preview is open so Esc closes it cleanly.
  useEffect(() => {
    if (!overlayDrawerOpen && !offlinePreviewVisible) return;
    return enterModalKeyScope();
  }, [offlinePreviewVisible, overlayDrawerOpen]);

  useKeyCommand(
    'escape',
    () => {
      if (offlinePreviewVisible) {
        setOfflinePreview(undefined);
        return true;
      }
      if (!overlayDrawerOpen) return false;
      setOverlayDrawerOpen(false);
      return true;
    },
    overlayDrawerOpen || offlinePreviewVisible,
  );

  const toggleSidebar = useCallback(() => {
    if (geometry.canDockMaster) {
      if (autoCollapse.reasons.length > 0) {
        if (geometry.showDockedMaster) {
          // Only drop temporary override while auto-collapsed; never pollute `userCollapsed`.
          setAutoCollapse((prev) => ({ ...prev, userOverrideExpanded: false }));
        } else {
          setUserCollapsed(false);
          setAutoCollapse((prev) => ({ ...prev, userOverrideExpanded: true }));
        }
      } else {
        setUserCollapsed((prev) => !prev);
      }
      return;
    }
    if (geometry.canUseOverlayDrawer) {
      setOverlayDrawerOpen((prev) => !prev);
    }
  }, [autoCollapse.reasons.length, geometry.canDockMaster, geometry.canUseOverlayDrawer, geometry.showDockedMaster]);

  useKeyCommand(
    'toggleSidebar',
    () => {
      if (hasActiveModalKeyScope() && !overlayDrawerOpen) return false;
      if (!geometry.canDockMaster && !geometry.canUseOverlayDrawer) return false;
      toggleSidebar();
      return true;
    },
    geometry.canDockMaster || geometry.canUseOverlayDrawer,
  );

  const executeDomainNavigation = useCallback(
    (domain: Exclude<TabletDomain, 'modal'>, hrefOverride?: string) => {
      if (domain !== 'sessions') setStickySessionsSidebar(false);
      const rootStackDepth = readRootStackDepth(navContainerRef.getRootState());
      const plan = resolveTabletDomainNavigationPlan(routeContext, domain, {
        canDismiss: router.canDismiss(),
        rootStackDepth,
        hrefOverride,
      });
      if (plan.kind === 'noop') return;
      const href = plan.href as Href;
      if (plan.kind === 'dismissToTab') {
        router.dismissTo(href);
      } else if (plan.kind === 'tabSwitch') {
        router.navigate(href);
      } else if (plan.kind === 'dismissAndReplace') {
        if (router.canDismiss() && (rootStackDepth === undefined || rootStackDepth >= 3)) {
          router.dismiss(1);
        }
        router.replace(href);
      } else if (plan.kind === 'replace') {
        router.replace(href);
      } else {
        router.push(href);
      }
    },
    [navContainerRef, routeContext, router],
  );

  const navigateDomain = useCallback(
    (domain: Exclude<TabletDomain, 'modal'>) => {
      if (domain === routeContext.domain) {
        if ((domain === 'settings' || domain === 'projects') && routeContext.isDetail) {
          executeDomainNavigation(domain);
          return;
        }
        if (geometry.canDockMaster && !geometry.showDockedMaster) {
          setUserCollapsed(false);
          if (autoCollapse.reasons.length > 0) {
            setAutoCollapse((prev) => ({ ...prev, userOverrideExpanded: true }));
          }
        } else if (geometry.canUseOverlayDrawer) {
          setOverlayDrawerOpen((prev) => !prev);
        }
        return;
      }
      setOverlayDrawerOpen(false);
      executeDomainNavigation(domain);
    },
    [
      autoCollapse.reasons.length,
      executeDomainNavigation,
      geometry.canDockMaster,
      geometry.canUseOverlayDrawer,
      geometry.showDockedMaster,
      routeContext.domain,
      routeContext.isDetail,
    ],
  );

  // Global Cmd+1..4 and Cmd+Shift+I navigation works across screens, but stays disabled on fullscreen /pair & /incoming-share.
  const tabShortcutsEnabled = !routeContext.hideRail;
  useKeyCommand(
    'tabBots',
    () => {
      if (hasActiveModalKeyScope() && !overlayDrawerOpen) return false;
      setOverlayDrawerOpen(false);
      executeDomainNavigation('bots');
      return true;
    },
    tabShortcutsEnabled,
  );
  useKeyCommand(
    'tabFlows',
    () => {
      if (hasActiveModalKeyScope() && !overlayDrawerOpen) return false;
      setOverlayDrawerOpen(false);
      executeDomainNavigation('flows');
      return true;
    },
    tabShortcutsEnabled,
  );
  useKeyCommand(
    'tabProjects',
    () => {
      if (hasActiveModalKeyScope() && !overlayDrawerOpen) return false;
      setOverlayDrawerOpen(false);
      executeDomainNavigation('projects');
      return true;
    },
    tabShortcutsEnabled,
  );
  useKeyCommand(
    'tabInbox',
    () => {
      if (hasActiveModalKeyScope() && !overlayDrawerOpen) return false;
      setOverlayDrawerOpen(false);
      executeDomainNavigation('inbox');
      return true;
    },
    tabShortcutsEnabled,
  );
  useKeyCommand(
    'tabSettings',
    () => {
      if (hasActiveModalKeyScope() && !overlayDrawerOpen) return false;
      setOverlayDrawerOpen(false);
      executeDomainNavigation('settings');
      return true;
    },
    tabShortcutsEnabled,
  );

  // Android hardware / gesture back priority in Tablet Shell.
  useEffect(() => {
    if (Platform.OS !== 'android' || !geometry.showRail) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      const rootState = navContainerRef.getRootState();
      const stackState =
        rootState && Array.isArray(rootState.routes) && rootState.routes.length === 1 && rootState.routes[0]?.state
          ? rootState.routes[0].state
          : rootState;
      const action = resolveTabletAndroidBackAction({
        showRail: geometry.showRail,
        hasModalScope: hasActiveModalKeyScope() && !overlayDrawerOpen && !offlinePreviewVisible,
        offlinePreviewOpen: offlinePreviewVisible,
        overlayDrawerOpen,
        isCrossDomainPush: isCrossDomainDetailPush(stackState, routeContext.domain),
        routeContext,
        showDockedMaster: geometry.showDockedMaster,
      });
      if (action === 'closeOfflinePreview') {
        setOfflinePreview(undefined);
        return true;
      }
      if (action === 'closeDrawer') {
        setOverlayDrawerOpen(false);
        return true;
      }
      if (action === 'navigateBots' || action === 'navigateBotsRoot') {
        executeDomainNavigation('bots');
        return true;
      }
      return false;
    });
    return () => sub.remove();
  }, [
    executeDomainNavigation,
    geometry.showDockedMaster,
    geometry.showRail,
    navContainerRef,
    offlinePreviewVisible,
    overlayDrawerOpen,
    routeContext,
  ]);

  const navigateEntity = useCallback(
    (href: Href) => {
      setOverlayDrawerOpen(false);
      const rootStackDepth = readRootStackDepth(navContainerRef.getRootState());
      const mode = resolveMasterSelectNavigationMode(routeContext, { rootStackDepth });
      if (mode === 'dismissAndReplace') {
        if (router.canDismiss() && (rootStackDepth === undefined || rootStackDepth >= 3)) {
          router.dismiss(1);
        }
        router.replace(href);
      } else if (mode === 'replace') {
        router.replace(href);
      } else {
        router.push(href);
      }
    },
    [navContainerRef, routeContext, router],
  );

  const handleSelectBot = useCallback(
    (botId: string, sessionId?: string) => {
      const encoded = encodeURIComponent(botId);
      const href = (
        sessionId ? `/bots/${encoded}?sessionId=${encodeURIComponent(sessionId)}` : `/bots/${encoded}`
      ) as Href;
      navigateEntity(href);
    },
    [navigateEntity],
  );

  const handleSelectGroup = useCallback(
    (groupId: string, sessionId?: string) => {
      const encoded = encodeURIComponent(groupId);
      const href = (
        sessionId ? `/groups/${encoded}?sessionId=${encodeURIComponent(sessionId)}` : `/groups/${encoded}`
      ) as Href;
      navigateEntity(href);
    },
    [navigateEntity],
  );

  const handleSelectSession = useCallback(
    (item: import('@tidehand/remote-protocol').UnifiedSessionItemDto) => {
      const isLegacy = Boolean(item.isLegacyEntityFallback || item.sessionId === LEGACY_DEFAULT_SESSION_SENTINEL);
      const sessionArg = isLegacy ? undefined : item.sessionId;
      if (item.kind === 'group') {
        setStickySessionsSidebar(true);
        handleSelectGroup(item.entityId, sessionArg);
        return;
      }
      if (item.projectId) {
        setStickySessionsSidebar(false);
        navigateEntity(
          (sessionArg
            ? `/projects/${encodeURIComponent(item.projectId)}?sessionId=${encodeURIComponent(sessionArg)}`
            : `/projects/${encodeURIComponent(item.projectId)}`) as Href,
        );
        return;
      }
      setStickySessionsSidebar(true);
      handleSelectBot(item.entityId, sessionArg);
    },
    [handleSelectBot, handleSelectGroup, navigateEntity],
  );

  const handleOpenSessionsFilter = useCallback(() => {
    setModalState((prev) => ({ ...prev, showSessionsFilter: true }));
  }, []);

  const handleOpenNewSession = useCallback(() => {
    setModalState((prev) => ({ ...prev, showNewSession: true }));
  }, []);

  const handleOpenSessionActions = useCallback((item: import('@tidehand/remote-protocol').UnifiedSessionItemDto) => {
    setModalState((prev) => ({ ...prev, actionSession: item }));
  }, []);

  const handleClearDeletedSession = useCallback(() => {
    setStickySessionsSidebar(false);
    navigateEntity('/(tabs)/sessions' as Href);
  }, [navigateEntity]);

  const handleSelectFlow = useCallback(
    (flowId: string) => {
      navigateEntity(`/flows/${encodeURIComponent(flowId)}` as Href);
    },
    [navigateEntity],
  );

  // Keep the Flow detail parent aligned with the launched Flow so Back returns cleanly to it.
  const handleOpenFlowRun = useCallback(
    (flowId: string, runId: string) => {
      setOverlayDrawerOpen(false);
      const encodedFlow = encodeURIComponent(flowId);
      const runHref = `/flows/${encodedFlow}/runs/${encodeURIComponent(runId)}` as Href;
      const onTargetFlowRoot =
        routeContext.domain === 'flows' && !routeContext.isSubDetail && routeContext.activeEntityId === flowId;
      if (onTargetFlowRoot) {
        router.push(runHref);
        return;
      }
      if (routeContext.isSubDetail && router.canDismiss()) {
        router.dismiss(1);
      }
      if (routeContext.isDetail) {
        router.replace(`/flows/${encodedFlow}` as Href);
      } else {
        router.push(`/flows/${encodedFlow}` as Href);
      }
      router.push(runHref);
    },
    [routeContext.activeEntityId, routeContext.domain, routeContext.isDetail, routeContext.isSubDetail, router],
  );

  const handleSelectSchedules = useCallback(
    (scheduleId?: string) => {
      setOverlayDrawerOpen(false);
      setUserCollapsed(false);
      if (scheduleId) {
        navigateEntity(`/schedules/${encodeURIComponent(scheduleId)}` as Href);
        return;
      }
      executeDomainNavigation('schedules');
    },
    [executeDomainNavigation, navigateEntity],
  );

  const handleSelectRun = useCallback(
    (runId?: string) => {
      setOverlayDrawerOpen(false);
      setUserCollapsed(false);
      if (runId) {
        navigateEntity(`/runs/${encodeURIComponent(runId)}` as Href);
        return;
      }
      executeDomainNavigation('runs');
    },
    [executeDomainNavigation, navigateEntity],
  );

  // Persistent shell modal trigger callbacks (passed down to Master panes).
  const handleOpenHostSwitcher = useCallback(() => {
    setModalState((prev) => ({ ...prev, showHostSwitcher: true }));
  }, []);
  const handleOpenSearch = useCallback((initialQuery?: string, archiveFilter?: 'active' | 'archived' | 'all') => {
    setModalState((prev) => ({
      ...prev,
      showGlobalSearch: true,
      initialQuery: typeof initialQuery === 'string' ? initialQuery : '',
      archiveFilter,
    }));
  }, []);
  const handleOpenCreateRoster = useCallback(() => {
    setModalState((prev) => ({ ...prev, showCreateSheet: true }));
  }, []);
  const handleOpenManageGroups = useCallback(() => {
    setModalState((prev) => ({ ...prev, showManageGroups: true }));
  }, []);
  const handleOpenEntryActions = useCallback((entry: MobileRosterEntry) => {
    setModalState((prev) => ({ ...prev, actionEntry: entry }));
  }, []);
  const handleOpenFlowActions = useCallback((flow: MobileFlowSummary) => {
    setModalState((prev) => ({ ...prev, actionFlow: flow }));
  }, []);
  const handleOpenRunInputSheet = useCallback((flow: MobileFlowSummary) => {
    setModalState((prev) => ({ ...prev, runSheetFlow: flow }));
  }, []);
  const handleOpenCreateFlow = useCallback(() => {
    setModalState((prev) => ({ ...prev, showCreateFlow: true }));
  }, []);
  const handleOpenManageFlowGroups = useCallback(() => {
    setModalState((prev) => ({ ...prev, showManageFlowGroups: true }));
  }, []);
  const handleOpenScheduleEditor = useCallback((rule: MobileScheduleSummary | null, defaultMode?: 'bot' | 'flow') => {
    setModalState((prev) => ({
      ...prev,
      editingSchedule: rule,
      scheduleDefaultMode: defaultMode,
      showScheduleEditor: true,
    }));
  }, []);

  // Vertical edge drag handle for resizing Master column (260-380pt) + double-tap reset to 300pt.
  const dragStartWidthRef = useRef(TABLET_MASTER_DEFAULT_WIDTH);
  const currentMasterWidthRef = useRef(geometry.masterWidth || TABLET_MASTER_DEFAULT_WIDTH);
  const remainingAfterRailRef = useRef(Math.max(320, windowWidth - geometry.railWidth));
  const lastHandleTapRef = useRef(0);
  currentMasterWidthRef.current = geometry.masterWidth || requestedMasterWidth;
  remainingAfterRailRef.current = Math.max(320, windowWidth - geometry.railWidth);

  const resizePanResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onMoveShouldSetPanResponder: (_, gs) => Math.abs(gs.dx) > 3,
        onPanResponderGrant: () => {
          dragStartWidthRef.current = currentMasterWidthRef.current;
          const now = Date.now();
          if (now - lastHandleTapRef.current < 280) {
            setRequestedMasterWidth(TABLET_MASTER_DEFAULT_WIDTH);
            lastHandleTapRef.current = 0;
          } else {
            lastHandleTapRef.current = now;
          }
        },
        onPanResponderMove: (_, gs) => {
          const next = clampMasterWidth(dragStartWidthRef.current + gs.dx, remainingAfterRailRef.current);
          setRequestedMasterWidth(next);
        },
      }),
    [],
  );

  const closeOverlayDrawer = useCallback(() => setOverlayDrawerOpen(false), []);

  const showVisibleRail = geometry.showRail && !zenModeActive;

  // Deduplicate left safe-area inset inside `detail-stage` once `TabletNavigationRail` already consumes it.
  const detailSafeAreaInsets = useMemo(
    () => ({
      ...insets,
      left: showVisibleRail ? 0 : insets.left,
    }),
    [showVisibleRail, insets],
  );

  const contextValue = useMemo<TabletShellContextValue>(
    () => ({
      geometry,
      routeContext,
      overlayDrawerOpen,
      showSplitEmptyStage: geometry.showDockedMaster && !routeContext.isDetail,
      zenModeActive,
      toggleSidebar,
      closeOverlayDrawer,
      setAutoCollapseReason,
      setZenModeActive,
    }),
    [
      closeOverlayDrawer,
      geometry,
      overlayDrawerOpen,
      routeContext,
      setAutoCollapseReason,
      toggleSidebar,
      zenModeActive,
    ],
  );

  return (
    <TabletShellContext.Provider value={contextValue}>
      <View style={[styles.shellRow, { backgroundColor: theme.colors.background }]} onLayout={handleShellLayout}>
        <View
          key="rail-slot"
          pointerEvents={showVisibleRail ? 'auto' : 'none'}
          style={showVisibleRail ? [styles.railSlot, { width: geometry.railWidth }] : styles.collapsedSlot}
        >
          {showVisibleRail ? (
            <TabletNavigationRail
              activeDomain={effectiveRailDomain}
              language={language}
              pendingAttentionCount={pendingAttentionCount}
              inboxUnreadCount={inboxUnreadCount}
              showLibrary={showLibrary}
              showProjects
              onSelectDomain={navigateDomain}
            />
          ) : null}
        </View>

        <View
          key="master-slot"
          pointerEvents={geometry.showDockedMaster ? 'auto' : 'none'}
          style={
            geometry.showDockedMaster
              ? [
                  styles.masterPane,
                  {
                    width: geometry.masterWidth,
                    backgroundColor: theme.colors.surface,
                    borderRightColor: theme.colors.border,
                  },
                ]
              : styles.collapsedSlot
          }
        >
          {geometry.showDockedMaster ? (
            <View testID="tablet.masterColumn" style={styles.masterInner}>
              <PaneWidthProvider width={geometry.masterWidth}>
                {masterDomain === 'sessions' ? (
                  <TabletSessionsMasterPane
                    onPreview={setOfflinePreview}
                    activeSessionId={typeof activeRouteSessionId === 'string' ? activeRouteSessionId : null}
                    onSelectSession={handleSelectSession}
                    onOpenHostSwitcher={handleOpenHostSwitcher}
                    onOpenSearch={handleOpenSearch}
                    onOpenFilterSheet={handleOpenSessionsFilter}
                    onOpenNewSession={handleOpenNewSession}
                    onOpenSessionActions={handleOpenSessionActions}
                  />
                ) : masterDomain === 'flows' ? (
                  <TabletFlowsMasterPane
                    activeFlowId={routeContext.activeEntityKind === 'flow' ? routeContext.activeEntityId : null}
                    onSelectFlow={handleSelectFlow}
                    onOpenFlowRun={handleOpenFlowRun}
                    onOpenRunInputSheet={handleOpenRunInputSheet}
                    onOpenSearch={handleOpenSearch}
                    onOpenCreateFlow={handleOpenCreateFlow}
                    onOpenManageFlowGroups={handleOpenManageFlowGroups}
                    onOpenFlowActions={handleOpenFlowActions}
                  />
                ) : masterDomain === 'schedules' ? (
                  <TabletSchedulesMasterPane
                    activeScheduleId={routeContext.activeEntityKind === 'schedule' ? routeContext.activeEntityId : null}
                    onSelectSchedule={handleSelectSchedules}
                    onOpenSearch={handleOpenSearch}
                    onOpenCreateSchedule={(mode) => handleOpenScheduleEditor(null, mode)}
                  />
                ) : masterDomain === 'runs' ? (
                  <TabletRunsMasterPane
                    activeRunId={routeContext.activeEntityKind === 'run' ? routeContext.activeEntityId : null}
                    onSelectRun={handleSelectRun}
                    onOpenSearch={handleOpenSearch}
                  />
                ) : (
                  <TabletBotsMasterPane
                    activeEntityKind={
                      routeContext.activeEntityKind === 'bot' || routeContext.activeEntityKind === 'group'
                        ? routeContext.activeEntityKind
                        : null
                    }
                    activeEntityId={routeContext.activeEntityId}
                    onSelectBot={handleSelectBot}
                    onSelectGroup={handleSelectGroup}
                    onOpenHostSwitcher={handleOpenHostSwitcher}
                    onOpenSearch={handleOpenSearch}
                    onOpenCreate={handleOpenCreateRoster}
                    onOpenManageGroups={handleOpenManageGroups}
                    onOpenEntryActions={handleOpenEntryActions}
                  />
                )}
              </PaneWidthProvider>
              <View
                testID="tablet.masterResizeHandle"
                accessibilityRole="adjustable"
                accessibilityLabel="Resize sidebar"
                style={styles.resizeHandle}
                {...resizePanResponder.panHandlers}
              />
            </View>
          ) : null}
        </View>

        <View key="detail-stage" style={styles.detailStage}>
          <SafeAreaInsetsContext.Provider value={detailSafeAreaInsets}>
            <PaneWidthProvider width={geometry.detailPaneWidth}>
              {props.children}
              {geometry.showDockedMaster && masterDomain === 'sessions' && offlinePreview && (
                <View accessibilityViewIsModal style={StyleSheet.absoluteFill}>
                  <CachedSessionPreview inline {...offlinePreview} />
                </View>
              )}
            </PaneWidthProvider>
          </SafeAreaInsetsContext.Provider>
        </View>

        {geometry.canUseOverlayDrawer && overlayDrawerOpen ? (
          <Animated.View
            testID="tablet.overlayDrawerBackdrop"
            entering={FadeIn.duration(theme.reduceMotion ? 0 : 180)}
            exiting={FadeOut.duration(theme.reduceMotion ? 0 : 140)}
            style={[styles.drawerOverlayRoot, { left: geometry.railWidth }]}
          >
            <Pressable style={styles.drawerScrim} onPress={closeOverlayDrawer} />
            <Animated.View
              testID="tablet.overlayDrawer"
              entering={SlideInLeft.duration(theme.reduceMotion ? 0 : 240).easing(MOBILE_EASE_OUT)}
              exiting={SlideOutLeft.duration(theme.reduceMotion ? 0 : 160).easing(MOBILE_EASE_IN)}
              style={[
                styles.drawerPanel,
                {
                  width: geometry.drawerWidth,
                  backgroundColor: theme.colors.surface,
                  borderRightColor: theme.colors.border,
                },
              ]}
            >
              <PaneWidthProvider width={geometry.drawerWidth}>
                {masterDomain === 'sessions' ? (
                  <TabletSessionsMasterPane
                    activeSessionId={typeof activeRouteSessionId === 'string' ? activeRouteSessionId : null}
                    onSelectSession={handleSelectSession}
                    onOpenHostSwitcher={handleOpenHostSwitcher}
                    onOpenSearch={handleOpenSearch}
                    onOpenFilterSheet={handleOpenSessionsFilter}
                    onOpenNewSession={handleOpenNewSession}
                    onOpenSessionActions={handleOpenSessionActions}
                    onCloseDrawer={closeOverlayDrawer}
                  />
                ) : masterDomain === 'flows' ? (
                  <TabletFlowsMasterPane
                    activeFlowId={routeContext.activeEntityKind === 'flow' ? routeContext.activeEntityId : null}
                    onSelectFlow={handleSelectFlow}
                    onOpenFlowRun={handleOpenFlowRun}
                    onOpenRunInputSheet={handleOpenRunInputSheet}
                    onOpenSearch={handleOpenSearch}
                    onOpenCreateFlow={handleOpenCreateFlow}
                    onOpenManageFlowGroups={handleOpenManageFlowGroups}
                    onOpenFlowActions={handleOpenFlowActions}
                    onCloseDrawer={closeOverlayDrawer}
                  />
                ) : masterDomain === 'schedules' ? (
                  <TabletSchedulesMasterPane
                    activeScheduleId={routeContext.activeEntityKind === 'schedule' ? routeContext.activeEntityId : null}
                    onSelectSchedule={handleSelectSchedules}
                    onOpenSearch={handleOpenSearch}
                    onOpenCreateSchedule={(mode) => handleOpenScheduleEditor(null, mode)}
                    onCloseDrawer={closeOverlayDrawer}
                  />
                ) : masterDomain === 'runs' ? (
                  <TabletRunsMasterPane
                    activeRunId={routeContext.activeEntityKind === 'run' ? routeContext.activeEntityId : null}
                    onSelectRun={handleSelectRun}
                    onOpenSearch={handleOpenSearch}
                    onCloseDrawer={closeOverlayDrawer}
                  />
                ) : (
                  <TabletBotsMasterPane
                    activeEntityKind={
                      routeContext.activeEntityKind === 'bot' || routeContext.activeEntityKind === 'group'
                        ? routeContext.activeEntityKind
                        : null
                    }
                    activeEntityId={routeContext.activeEntityId}
                    onSelectBot={handleSelectBot}
                    onSelectGroup={handleSelectGroup}
                    onOpenHostSwitcher={handleOpenHostSwitcher}
                    onOpenSearch={handleOpenSearch}
                    onOpenCreate={handleOpenCreateRoster}
                    onOpenManageGroups={handleOpenManageGroups}
                    onOpenEntryActions={handleOpenEntryActions}
                    onCloseDrawer={closeOverlayDrawer}
                  />
                )}
              </PaneWidthProvider>
            </Animated.View>
          </Animated.View>
        ) : null}
      </View>

      <TabletShellModals
        state={modalState}
        setState={setModalState}
        activeSessionId={typeof activeRouteSessionId === 'string' ? activeRouteSessionId : null}
        onSelectBot={handleSelectBot}
        onSelectGroup={handleSelectGroup}
        onSelectSession={handleSelectSession}
        onClearDeletedSession={handleClearDeletedSession}
        onSelectFlow={handleSelectFlow}
        onSelectSchedules={handleSelectSchedules}
        onOpenFlowRun={handleOpenFlowRun}
        onCloseDrawer={closeOverlayDrawer}
      />
    </TabletShellContext.Provider>
  );
}

const styles = StyleSheet.create({
  shellRow: {
    flex: 1,
    flexDirection: 'row',
  },
  collapsedSlot: {
    width: 0,
    overflow: 'hidden',
  },
  railSlot: {
    height: '100%',
    flexShrink: 0,
    overflow: 'hidden',
  },
  masterPane: {
    height: '100%',
    borderRightWidth: StyleSheet.hairlineWidth,
    position: 'relative',
    zIndex: 5,
    overflow: 'visible',
  },
  masterInner: {
    flex: 1,
    position: 'relative',
  },
  resizeHandle: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    right: -6,
    width: 12,
    zIndex: 20,
  },
  detailStage: {
    flex: 1,
    minWidth: 0,
  },
  drawerOverlayRoot: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    right: 0,
    zIndex: 50,
    flexDirection: 'row',
  },
  drawerScrim: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: MOBILE_OVERLAY_COLORS.scrimLight,
  },
  drawerPanel: {
    height: '100%',
    borderRightWidth: StyleSheet.hairlineWidth,
    zIndex: 2,
  },
});
