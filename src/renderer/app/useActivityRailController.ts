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
  onToggleIntroNavigation: () => void;
  getLastEntityRoute: () => string;
  getLastNonInboxRoute: () => string;
  getLastBot: () => string | undefined;
  getLastFlow: () => string | undefined;
  getLastProject: () => string | undefined;
  navigationBots: Accessor<readonly { id: string }[]>;
  navigationFlows: Accessor<readonly { id: string }[]>;
  activeProjects: Accessor<readonly { id: string }[]>;
  setKind: (next: EntityKind) => void;
}

/**
 * Encapsulates Desktop Activity Rail customization state (drag reorder, move in/out of More,
 * persistence) and intelligent Context List visibility across docked, project auto-collapsed,
 * standalone hidden, compact drawer, and Zen Mode states.
 */
export function useActivityRailController(opts: ActivityRailControllerOptions) {
  const [visibleDomains, setVisibleDomains] = createSignal<CustomizableRailDomain[]>(readRailVisibleDomains());
  const [projectListOverride, setProjectListOverride] = createSignal(false);
  const [zenModeActive, setZenModeActive] = createSignal(false);

  const contextListMode = () => resolveContextListMode(opts.page(), opts.parts());
  const railHidden = () => Boolean(opts.firstVisit() || opts.firstVisitPending() || zenModeActive());
  const listSupported = () => contextListMode() !== 'hidden';
  const listOpen = () => {
    if (railHidden()) return false;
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

  function toggleList() {
    if (opts.compact()) {
      if (opts.navigationOpen()) {
        opts.closeCompactNavigation();
      } else {
        if (!listSupported()) go(opts.getLastEntityRoute());
        opts.toggleCompactNavigation();
        queueMicrotask(() => document.getElementById('workspace-search')?.focus({ preventScroll: true }));
      }
      return;
    }
    if (opts.firstVisit()) {
      opts.onToggleIntroNavigation();
      return;
    }
    if (contextListMode() === 'hidden') {
      opts.setDockedSidebarCollapsed(false);
      go(opts.getLastEntityRoute());
      return;
    }
    if (contextListMode() === 'auto-collapsed') {
      setProjectListOverride((open) => !open);
      return;
    }
    opts.toggleDockedSidebar();
  }

  function selectEntityDomain(next: EntityKind) {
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
    if (!opts.compact() && next !== 'projects') {
      opts.setDockedSidebarCollapsed(false);
    }
    if (next === 'projects') {
      const target =
        opts.activeProjects().find((item) => item.id === opts.getLastProject()) ?? opts.activeProjects()[0];
      go(target ? `projects/${target.id}` : 'projects');
      return;
    }
    const items = next === 'bots' ? opts.navigationBots() : opts.navigationFlows();
    const last = next === 'bots' ? opts.getLastBot() : opts.getLastFlow();
    const selected = items.find((item) => item.id === last) ?? items[0];
    go(selected ? `${next}/${selected.id}` : next);
  }

  function toggleInboxPage() {
    if (opts.page() === 'inbox') {
      go(opts.getLastNonInboxRoute());
    } else {
      go('inbox');
    }
  }

  return {
    visibleDomains,
    zenModeActive,
    setZenModeActive,
    resetProjectListOverride: () => setProjectListOverride(false),
    railHidden,
    listSupported,
    listOpen,
    reorderDomain,
    moveDomainToOverflow,
    moveDomainToVisible,
    resetLayout,
    toggleList,
    selectEntityDomain,
    toggleInboxPage,
  };
}
