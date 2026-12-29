import { type Accessor, createSignal } from 'solid-js';
import {
  DEFAULT_VISIBLE_RAIL_DOMAINS,
  moveRailDomainToOverflow,
  moveRailDomainToVisible,
  readRailVisibleDomains,
  reorderRailDomain,
  resolveContextListMode,
  writeRailVisibleDomains,
  type CustomizableRailDomain,
} from './activity-rail-config';
import { go, type EntityKind } from './navigation';

export interface ActivityRailControllerOptions {
  page: Accessor<string>;
  parts: Accessor<string[]>;
  firstVisit: Accessor<boolean>;
  firstVisitPending: Accessor<boolean>;
  compact: Accessor<boolean>;
  navigationOpen: Accessor<boolean>;
  dockedSidebarOpen: Accessor<boolean>;
  setDockedSidebarCollapsed: (collapsed: boolean) => void;
  toggleDockedSidebar: () => void;
  toggleCompactNavigation: () => void;
  closeCompactNavigation: () => void;
  onFinishFirstVisit?: () => void;
  getLastEntityRoute: () => string;
  getLastNonInboxRoute: () => string;
  getLastSessionsRoute?: () => string | undefined;
  getLastBot: () => string | undefined;
  getLastFlow: () => string | undefined;
  getLastProject: () => string | undefined;
  navigationBots: Accessor<readonly { id: string }[]>;
  navigationFlows: Accessor<readonly { id: string }[]>;
  activeProjects: Accessor<readonly { id: string }[]>;
  setKind: (next: EntityKind) => void;
  navigate?: (path: string) => void;
}

/**
 * Encapsulates Desktop Activity Rail customization state (drag reorder, move in/out of More,
 * persistence) and intelligent Context List visibility across docked, project auto-collapsed,
 * standalone hidden, compact drawer, FirstVisit, and Zen Mode states.
 */
export function useActivityRailController(opts: ActivityRailControllerOptions) {
  const navigate = opts.navigate ?? go;
  const [visibleDomains, setVisibleDomains] = createSignal<CustomizableRailDomain[]>(readRailVisibleDomains());
  const [projectListOverride, setProjectListOverride] = createSignal(false);
  const [firstVisitListOpen, setFirstVisitListOpen] = createSignal(false);
  const [zenModeActive, setZenModeActive] = createSignal(false);

  // One-shot flags coordinating programmatic route jumps initiated by `toggleList()` so the
  // App-level route effect does not immediately dismiss a freshly opened drawer or project override.
  let skipNextOverlayClose = false;
  let preserveProjectOverrideOnce = false;

  const contextListMode = () => resolveContextListMode(opts.page(), opts.parts());
  const isFirstVisit = () => Boolean(opts.firstVisit() || opts.firstVisitPending());
  // Only Zen Mode hides the primary Activity Rail; FirstVisit keeps the rail visible with
  // the Context List collapsed so traffic lights stay framed and users/E2E can expand or open Settings.
  const railHidden = () => zenModeActive();
  const listSupported = () => contextListMode() !== 'hidden';
  const listOpen = () => {
    if (railHidden()) return false;
    if (isFirstVisit()) return firstVisitListOpen();
    if (opts.compact()) return opts.navigationOpen();
    if (contextListMode() === 'hidden') return false;
    if (contextListMode() === 'auto-collapsed') return projectListOverride();
    return opts.dockedSidebarOpen();
  };

  function persistVisible(next: CustomizableRailDomain[]) {
    setVisibleDomains(next);
    writeRailVisibleDomains(next);
  }

  function reorderDomain(
    dragged: CustomizableRailDomain,
    target: CustomizableRailDomain,
    position: 'before' | 'after',
  ) {
    persistVisible(reorderRailDomain(visibleDomains(), dragged, target, position));
  }

  function moveDomainToOverflow(domain: CustomizableRailDomain) {
    persistVisible(moveRailDomainToOverflow(visibleDomains(), domain));
  }

  function moveDomainToVisible(domain: CustomizableRailDomain, insertAtIndex?: number) {
    persistVisible(moveRailDomainToVisible(visibleDomains(), domain, insertAtIndex));
  }

  function resetLayout() {
    persistVisible([...DEFAULT_VISIBLE_RAIL_DOMAINS]);
  }

  function setListCollapsed(collapsed: boolean) {
    if (isFirstVisit()) {
      setFirstVisitListOpen(!collapsed);
      return;
    }
    if (opts.compact()) {
      if (collapsed) opts.closeCompactNavigation();
      else if (!opts.navigationOpen()) opts.toggleCompactNavigation();
      return;
    }
    if (contextListMode() === 'auto-collapsed') {
      setProjectListOverride(!collapsed);
      return;
    }
    if (contextListMode() === 'hidden') return;
    opts.setDockedSidebarCollapsed(collapsed);
  }

  function collapseList() {
    setListCollapsed(true);
  }

  function toggleList() {
    if (opts.compact()) {
      if (opts.navigationOpen()) {
        opts.closeCompactNavigation();
      } else {
        if (!listSupported()) {
          skipNextOverlayClose = true;
          navigate(opts.getLastEntityRoute());
        }
        opts.toggleCompactNavigation();
        if (typeof requestAnimationFrame === 'function' && typeof document !== 'undefined') {
          requestAnimationFrame(() => document.getElementById('workspace-search')?.focus({ preventScroll: true }));
        }
      }
      return;
    }
    if (isFirstVisit()) {
      setFirstVisitListOpen((open) => !open);
      return;
    }
    if (contextListMode() === 'hidden') {
      const target = opts.getLastEntityRoute();
      if (/^projects\/[^/]+/.test(target)) {
        preserveProjectOverrideOnce = true;
        setProjectListOverride(true);
      } else {
        opts.setDockedSidebarCollapsed(false);
      }
      navigate(target);
      return;
    }
    if (contextListMode() === 'auto-collapsed') {
      setProjectListOverride((open) => !open);
      return;
    }
    opts.toggleDockedSidebar();
  }

  function selectEntityDomain(next: EntityKind) {
    if (isFirstVisit()) opts.onFinishFirstVisit?.();
    const currentPage = opts.page();
    const isAlreadyActive =
      (next === 'bots' && (currentPage === 'home' || currentPage === 'bots' || currentPage === 'groups')) ||
      currentPage === next;
    if (isAlreadyActive) {
      toggleList();
      return;
    }
    opts.setKind(next);
    setProjectListOverride(false);
    if (next === 'sessions') {
      if (!opts.compact()) {
        opts.setDockedSidebarCollapsed(false);
      }
      navigate(opts.getLastSessionsRoute?.() || 'sessions');
      return;
    }
    if (next === 'projects') {
      const target =
        opts.activeProjects().find((item) => item.id === opts.getLastProject()) ?? opts.activeProjects()[0];
      if (!target && !opts.compact()) {
        opts.setDockedSidebarCollapsed(false);
      }
      navigate(target ? `projects/${target.id}` : 'projects');
      return;
    }
    if (!opts.compact()) {
      opts.setDockedSidebarCollapsed(false);
    }
    const items = next === 'bots' ? opts.navigationBots() : opts.navigationFlows();
    const last = next === 'bots' ? opts.getLastBot() : opts.getLastFlow();
    const selected = items.find((item) => item.id === last) ?? items[0];
    navigate(selected ? `${next}/${selected.id}` : next);
  }

  function toggleInboxPage() {
    if (isFirstVisit()) opts.onFinishFirstVisit?.();
    if (opts.page() === 'inbox') {
      navigate(opts.getLastNonInboxRoute());
    } else {
      navigate('inbox');
    }
  }

  function onRouteChanged() {
    const shouldSkipOverlayClose = skipNextOverlayClose;
    skipNextOverlayClose = false;
    if (preserveProjectOverrideOnce) {
      preserveProjectOverrideOnce = false;
    } else {
      setProjectListOverride(false);
    }
    if (opts.page() !== 'projects') {
      setZenModeActive(false);
    }
    return { skipOverlayClose: shouldSkipOverlayClose };
  }

  return {
    visibleDomains,
    zenModeActive,
    setZenModeActive,
    onRouteChanged,
    railHidden,
    listSupported,
    listOpen,
    reorderDomain,
    moveDomainToOverflow,
    moveDomainToVisible,
    resetLayout,
    setListCollapsed,
    collapseList,
    toggleList,
    selectEntityDomain,
    toggleInboxPage,
  };
}
