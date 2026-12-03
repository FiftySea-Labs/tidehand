import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { BackHandler, PanResponder, Platform, Pressable, StyleSheet, useWindowDimensions, View } from 'react-native';
import { type Href, useNavigation, usePathname, useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useShallow } from 'zustand/react/shallow';
import { enterModalKeyScope, hasActiveModalKeyScope } from '../features/keyboard/keyCommands';
import { useKeyCommand } from '../features/keyboard/useKeyCommand';
import {
  clampMasterWidth,
  computeTabletShellGeometry,
  resolveMasterSelectNavigationMode,
  resolveTabletAndroidBackAction,
  resolveTabletRouteContext,
  TABLET_MASTER_DEFAULT_WIDTH,
  type TabletDomain,
  type TabletRouteContext,
  type TabletShellGeometry,
} from '../features/navigation/tabletShell';
import { canViewLibraryOnHost } from '../features/security/aclPermissions';
import { useHostSessionStore, usePendingAttentionCount } from '../stores/remoteStores';
import { useMobileTheme } from '../theme/ThemeProvider';
import { PaneWidthProvider } from './ResponsiveLayout';
import { TabletBotsMasterPane } from './TabletBotsMasterPane';
import { TabletFlowsMasterPane } from './TabletFlowsMasterPane';
import { TabletNavigationRail } from './TabletNavigationRail';

export interface TabletShellContextValue {
  geometry: TabletShellGeometry;
  routeContext: TabletRouteContext;
  overlayDrawerOpen: boolean;
  /** True when the detail stage should hide duplicate inline master lists (e.g. expanded tabs root). */
  showSplitEmptyStage: boolean;
  toggleSidebar: () => void;
  closeOverlayDrawer: () => void;
  setAutoCollapseReason: (reason: string, active: boolean) => void;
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
 * `/flows/[flowId]`) while the Tablet Shell is active so users cannot swipe away the detail pane,
 * while preserving native swipe-back on compact phone viewports and nested sub-details.
 */
export function useSplitDetailRoot(): void {
  const navigation = useNavigation();
  const { geometry } = useTabletShell();

  useEffect(() => {
    navigation.setOptions({
      gestureEnabled: !geometry.disableDetailRootSwipeBack,
    });
  }, [geometry.disableDetailRootSwipeBack, navigation]);
}

/**
 * Three-tier adaptive tablet shell wrapping the root Expo Router `<Stack />`:
 * - `< 700` (`compact`): zero extra chrome, 100% phone behavior
 * - `700-959` (`medium`): 68pt Navigation Rail + single-pane Detail + 320pt slide-over Master drawer
 * - `>= 960` (`expanded`): 68pt Navigation Rail + collapsible/resizable Master column + Detail stage
 *
 * Keeps `detail-stage` at a fixed child slot and key across all breakpoints so resizing never
 * unmounts `<Stack />` or loses active drafts, streams, or scroll offsets.
 */
export function AdaptiveTabletShell(props: { children: React.ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const insets = useSafeAreaInsets();
  const { width: windowWidth } = useWindowDimensions();
  const { theme } = useMobileTheme();
  const { language, hostCapabilities } = useHostSessionStore(
    useShallow((s) => ({
      language: s.language,
      hostCapabilities: s.hostCapabilities,
    })),
  );
  const pendingAttentionCount = usePendingAttentionCount();
  const showLibrary = canViewLibraryOnHost(hostCapabilities);

  const routeContext = useMemo(() => resolveTabletRouteContext(pathname), [pathname]);

  const [requestedMasterWidth, setRequestedMasterWidth] = useState(TABLET_MASTER_DEFAULT_WIDTH);
  const [userCollapsed, setUserCollapsed] = useState(false);
  const [userOverrideExpanded, setUserOverrideExpanded] = useState(false);
  const [overlayDrawerOpen, setOverlayDrawerOpen] = useState(false);
  const [autoCollapseReasons, setAutoCollapseReasons] = useState<string[]>([]);

  const setAutoCollapseReason = useCallback((reason: string, active: boolean) => {
    setAutoCollapseReasons((prev) => {
      const exists = prev.includes(reason);
      if (active && !exists) {
        setUserOverrideExpanded(false);
        return [...prev, reason];
      }
      if (!active && exists) {
        const next = prev.filter((item) => item !== reason);
        if (next.length === 0) setUserOverrideExpanded(false);
        return next;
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
        autoCollapseCount: autoCollapseReasons.length,
        userOverrideExpanded,
        routeContext,
      }),
    [
      autoCollapseReasons.length,
      insets.left,
      requestedMasterWidth,
      routeContext,
      userCollapsed,
      userOverrideExpanded,
      windowWidth,
    ],
  );

  // Close the medium slide-over drawer automatically if viewport moves out of medium or domain changes.
  useEffect(() => {
    if (!geometry.canUseOverlayDrawer && overlayDrawerOpen) {
      setOverlayDrawerOpen(false);
    }
  }, [geometry.canUseOverlayDrawer, overlayDrawerOpen]);

  // Register modal key scope while the medium overlay drawer is open so Esc closes it cleanly.
  useEffect(() => {
    if (!overlayDrawerOpen) return;
    return enterModalKeyScope();
  }, [overlayDrawerOpen]);

  useKeyCommand(
    'escape',
    () => {
      if (!overlayDrawerOpen) return false;
      setOverlayDrawerOpen(false);
      return true;
    },
    overlayDrawerOpen,
  );

  const toggleSidebar = useCallback(() => {
    if (geometry.canDockMaster) {
      if (autoCollapseReasons.length > 0) {
        if (geometry.showDockedMaster) {
          setUserOverrideExpanded(false);
          setUserCollapsed(true);
        } else {
          setUserCollapsed(false);
          setUserOverrideExpanded(true);
        }
      } else {
        setUserCollapsed((prev) => !prev);
      }
      return;
    }
    if (geometry.canUseOverlayDrawer) {
      setOverlayDrawerOpen((prev) => !prev);
    }
  }, [autoCollapseReasons.length, geometry.canDockMaster, geometry.canUseOverlayDrawer, geometry.showDockedMaster]);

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

  const navigateDomain = useCallback(
    (domain: Exclude<TabletDomain, 'modal'>) => {
      setOverlayDrawerOpen(false);
      if (domain === routeContext.domain) {
        // Re-tapping the active split domain expands a collapsed Master pane for quick switching.
        if (geometry.canDockMaster && !geometry.showDockedMaster) {
          setUserCollapsed(false);
          if (autoCollapseReasons.length > 0) setUserOverrideExpanded(true);
        }
        return;
      }
      if (domain === 'bots') {
        router.navigate('/(tabs)/bots');
      } else if (domain === 'flows') {
        router.navigate('/(tabs)/flows');
      } else if (domain === 'inbox') {
        router.navigate('/(tabs)/inbox');
      } else if (domain === 'library') {
        router.navigate('/library');
      } else if (domain === 'settings') {
        router.navigate('/(tabs)/settings');
      }
    },
    [autoCollapseReasons.length, geometry.canDockMaster, geometry.showDockedMaster, routeContext.domain, router],
  );

  // Global Cmd+1..4 navigation works from every screen (including detail routes and Library).
  useKeyCommand('tabBots', () => {
    if (hasActiveModalKeyScope() && !overlayDrawerOpen) return false;
    setOverlayDrawerOpen(false);
    router.navigate('/(tabs)/bots');
    return true;
  });
  useKeyCommand('tabFlows', () => {
    if (hasActiveModalKeyScope() && !overlayDrawerOpen) return false;
    setOverlayDrawerOpen(false);
    router.navigate('/(tabs)/flows');
    return true;
  });
  useKeyCommand('tabInbox', () => {
    if (hasActiveModalKeyScope() && !overlayDrawerOpen) return false;
    setOverlayDrawerOpen(false);
    router.navigate('/(tabs)/inbox');
    return true;
  });
  useKeyCommand('tabSettings', () => {
    if (hasActiveModalKeyScope() && !overlayDrawerOpen) return false;
    setOverlayDrawerOpen(false);
    router.navigate('/(tabs)/settings');
    return true;
  });

  // Android hardware / gesture back priority in Tablet Shell.
  useEffect(() => {
    if (Platform.OS !== 'android' || !geometry.showRail) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      const action = resolveTabletAndroidBackAction({
        showRail: geometry.showRail,
        hasModalScope: hasActiveModalKeyScope() && !overlayDrawerOpen,
        overlayDrawerOpen,
        routeContext,
        showDockedMaster: geometry.showDockedMaster,
      });
      if (action === 'closeDrawer') {
        setOverlayDrawerOpen(false);
        return true;
      }
      if (action === 'navigateBots' || action === 'navigateBotsRoot') {
        router.navigate('/(tabs)/bots');
        return true;
      }
      return false;
    });
    return () => sub.remove();
  }, [geometry.showDockedMaster, geometry.showRail, overlayDrawerOpen, routeContext, router]);

  const navigateEntity = useCallback(
    (href: Href) => {
      setOverlayDrawerOpen(false);
      const mode = resolveMasterSelectNavigationMode(routeContext);
      if (mode === 'replace') {
        router.replace(href);
      } else {
        router.push(href);
      }
    },
    [routeContext, router],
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
    (groupId: string) => {
      navigateEntity(`/groups/${encodeURIComponent(groupId)}` as Href);
    },
    [navigateEntity],
  );

  const handleSelectFlow = useCallback(
    (flowId: string) => {
      navigateEntity(`/flows/${encodeURIComponent(flowId)}` as Href);
    },
    [navigateEntity],
  );

  const handleSelectSchedules = useCallback(() => {
    setOverlayDrawerOpen(false);
    router.navigate('/(tabs)/flows?segment=schedules' as Href);
  }, [router]);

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

  const contextValue = useMemo<TabletShellContextValue>(
    () => ({
      geometry,
      routeContext,
      overlayDrawerOpen,
      showSplitEmptyStage: geometry.showDockedMaster && !routeContext.isDetail,
      toggleSidebar,
      closeOverlayDrawer,
      setAutoCollapseReason,
    }),
    [closeOverlayDrawer, geometry, overlayDrawerOpen, routeContext, setAutoCollapseReason, toggleSidebar],
  );

  const masterDomain: 'bots' | 'flows' = routeContext.domain === 'flows' ? 'flows' : 'bots';

  return (
    <TabletShellContext.Provider value={contextValue}>
      <View style={[styles.shellRow, { backgroundColor: theme.colors.background }]}>
        {geometry.showRail ? (
          <TabletNavigationRail
            activeDomain={routeContext.domain}
            language={language}
            pendingAttentionCount={pendingAttentionCount}
            showLibrary={showLibrary}
            onSelectDomain={navigateDomain}
          />
        ) : null}

        {geometry.showDockedMaster ? (
          <View
            testID="tablet.masterColumn"
            style={[
              styles.masterPane,
              {
                width: geometry.masterWidth,
                backgroundColor: theme.colors.surface,
                borderRightColor: theme.colors.border,
              },
            ]}
          >
            <PaneWidthProvider width={geometry.masterWidth}>
              {masterDomain === 'flows' ? (
                <TabletFlowsMasterPane
                  activeFlowId={routeContext.activeEntityKind === 'flow' ? routeContext.activeEntityId : null}
                  onSelectFlow={handleSelectFlow}
                  onSelectBot={handleSelectBot}
                  onSelectGroup={handleSelectGroup}
                />
              ) : (
                <TabletBotsMasterPane
                  activeEntityKind={routeContext.activeEntityKind}
                  activeEntityId={routeContext.activeEntityId}
                  onSelectBot={handleSelectBot}
                  onSelectGroup={handleSelectGroup}
                  onSelectFlow={handleSelectFlow}
                  onSelectSchedules={handleSelectSchedules}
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

        <View key="detail-stage" style={styles.detailStage}>
          <PaneWidthProvider width={geometry.detailPaneWidth}>{props.children}</PaneWidthProvider>
        </View>

        {geometry.canUseOverlayDrawer && overlayDrawerOpen ? (
          <View testID="tablet.overlayDrawerBackdrop" style={[styles.drawerOverlayRoot, { left: geometry.railWidth }]}>
            <Pressable style={styles.drawerScrim} onPress={closeOverlayDrawer} />
            <View
              testID="tablet.overlayDrawer"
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
                {masterDomain === 'flows' ? (
                  <TabletFlowsMasterPane
                    activeFlowId={routeContext.activeEntityKind === 'flow' ? routeContext.activeEntityId : null}
                    onSelectFlow={handleSelectFlow}
                    onSelectBot={handleSelectBot}
                    onSelectGroup={handleSelectGroup}
                    onCloseDrawer={closeOverlayDrawer}
                  />
                ) : (
                  <TabletBotsMasterPane
                    activeEntityKind={routeContext.activeEntityKind}
                    activeEntityId={routeContext.activeEntityId}
                    onSelectBot={handleSelectBot}
                    onSelectGroup={handleSelectGroup}
                    onSelectFlow={handleSelectFlow}
                    onSelectSchedules={handleSelectSchedules}
                    onCloseDrawer={closeOverlayDrawer}
                  />
                )}
              </PaneWidthProvider>
            </View>
          </View>
        ) : null}
      </View>
    </TabletShellContext.Provider>
  );
}

const styles = StyleSheet.create({
  shellRow: {
    flex: 1,
    flexDirection: 'row',
  },
  masterPane: {
    borderRightWidth: StyleSheet.hairlineWidth,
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
    backgroundColor: 'rgba(0, 0, 0, 0.24)',
  },
  drawerPanel: {
    height: '100%',
    borderRightWidth: StyleSheet.hairlineWidth,
    zIndex: 2,
  },
});
