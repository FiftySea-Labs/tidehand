import { createSignal, onCleanup } from 'solid-js';

type Overlay = 'navigation' | 'inspector';

export const INSPECTOR_DEFAULT_WIDTH = 320;
export const INSPECTOR_MIN_WIDTH = 280;
export const INSPECTOR_MAX_WIDTH = 480;

const INSPECTOR_OPEN_KEY = 'tidehand.inspector.open';
const INSPECTOR_WIDTH_KEY = 'tidehand.inspector.width';

export function clampInspectorWidth(width: number): number {
  return Math.max(INSPECTOR_MIN_WIDTH, Math.min(INSPECTOR_MAX_WIDTH, Math.round(width)));
}

function readPersistedInspectorOpen(): boolean {
  try {
    const raw = window.localStorage.getItem(INSPECTOR_OPEN_KEY);
    if (raw === 'false') return false;
    if (raw === 'true') return true;
  } catch {
    // Ignore storage access errors.
  }
  return true;
}

function readPersistedInspectorWidth(): number {
  try {
    const raw = window.localStorage.getItem(INSPECTOR_WIDTH_KEY);
    if (!raw) return INSPECTOR_DEFAULT_WIDTH;
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) return clampInspectorWidth(parsed);
  } catch {
    // Ignore storage access errors.
  }
  return INSPECTOR_DEFAULT_WIDTH;
}

/**
 * Manages responsive panel visibility, persisted docked inspector state, and resizable width:
 * - Desktop (> 720px): left sidebar is docked and freely collapsible; inspector docks at >= 1120px and overlays at 721–1119px.
 * - Compact (<= 720px): navigation and inspector are mutually exclusive overlays.
 */
export function useWorkspacePanels() {
  const wideQuery = matchMedia('(min-width: 1120px)');
  const compactQuery = matchMedia('(max-width: 720px)');
  const [wide, setWide] = createSignal(wideQuery.matches);
  const [compact, setCompact] = createSignal(compactQuery.matches);
  const [dockedSidebar, setDockedSidebar] = createSignal(true);
  const [dockedInspector, setDockedInspector] = createSignal(readPersistedInspectorOpen());
  const [inspectorWidth, setInspectorWidthSignal] = createSignal(readPersistedInspectorWidth());
  const [overlay, setOverlay] = createSignal<Overlay>();

  const navigationOpen = () => overlay() === 'navigation';
  const sidebarOpen = () => (compact() ? navigationOpen() : dockedSidebar());
  const inspectorOpen = () => (wide() ? dockedInspector() : overlay() === 'inspector');

  function persistInspectorOpen(next: boolean) {
    setDockedInspector(next);
    try {
      window.localStorage.setItem(INSPECTOR_OPEN_KEY, String(next));
    } catch {
      // Ignore storage quota errors.
    }
  }

  function setInspectorWidth(next: number | null) {
    if (next === null) {
      setInspectorWidthSignal(INSPECTOR_DEFAULT_WIDTH);
      try {
        window.localStorage.removeItem(INSPECTOR_WIDTH_KEY);
      } catch {
        // Ignore storage errors.
      }
      return;
    }
    const clamped = clampInspectorWidth(next);
    setInspectorWidthSignal(clamped);
    try {
      window.localStorage.setItem(INSPECTOR_WIDTH_KEY, String(clamped));
    } catch {
      // Ignore storage errors.
    }
  }

  function closeOverlay() {
    setOverlay(undefined);
  }

  function updateWide(event: MediaQueryListEvent) {
    setWide(event.matches);
    closeOverlay();
  }

  function updateCompact(event: MediaQueryListEvent) {
    setCompact(event.matches);
    closeOverlay();
  }

  wideQuery.addEventListener('change', updateWide);
  compactQuery.addEventListener('change', updateCompact);
  onCleanup(() => {
    wideQuery.removeEventListener('change', updateWide);
    compactQuery.removeEventListener('change', updateCompact);
  });

  return {
    wide,
    compact,
    sidebarOpen,
    navigationOpen,
    inspectorOpen,
    inspectorWidth,
    setInspectorWidth,
    closeOverlay,
    collapseSidebar: () => {
      if (compact()) setOverlay(undefined);
      else setDockedSidebar(false);
    },
    setSidebarCollapsed: (collapsed: boolean) => {
      if (compact()) setOverlay(collapsed ? undefined : 'navigation');
      else setDockedSidebar(!collapsed);
    },
    toggleSidebar: () => {
      if (compact()) setOverlay(navigationOpen() ? undefined : 'navigation');
      else setDockedSidebar(!dockedSidebar());
    },
    toggleNavigation: () => setOverlay(navigationOpen() ? undefined : 'navigation'),
    toggleInspector: () => {
      if (wide()) persistInspectorOpen(!dockedInspector());
      else setOverlay(inspectorOpen() ? undefined : 'inspector');
    },
  };
}
