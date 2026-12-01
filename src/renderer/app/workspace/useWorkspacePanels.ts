import { createSignal, onCleanup } from 'solid-js';

type Overlay = 'navigation' | 'inspector';

/**
 * Manages responsive panel visibility across desktop and compact widths:
 * - Desktop (> 720px): left sidebar is docked and freely collapsible; inspector docks at >= 1120px and overlays at 721–1119px.
 * - Compact (<= 720px): navigation and inspector are mutually exclusive overlays.
 */
export function useWorkspacePanels() {
  const wideQuery = matchMedia('(min-width: 1120px)');
  const compactQuery = matchMedia('(max-width: 720px)');
  const [wide, setWide] = createSignal(wideQuery.matches);
  const [compact, setCompact] = createSignal(compactQuery.matches);
  const [dockedSidebar, setDockedSidebar] = createSignal(true);
  const [dockedInspector, setDockedInspector] = createSignal(true);
  const [overlay, setOverlay] = createSignal<Overlay>();

  const navigationOpen = () => overlay() === 'navigation';
  const sidebarOpen = () => (compact() ? navigationOpen() : dockedSidebar());
  const inspectorOpen = () => (wide() ? dockedInspector() : overlay() === 'inspector');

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
    closeOverlay,
    toggleSidebar: () => {
      if (compact()) setOverlay(navigationOpen() ? undefined : 'navigation');
      else setDockedSidebar(!dockedSidebar());
    },
    toggleNavigation: () => setOverlay(navigationOpen() ? undefined : 'navigation'),
    toggleInspector: () => {
      if (wide()) setDockedInspector(!dockedInspector());
      else setOverlay(inspectorOpen() ? undefined : 'inspector');
    },
  };
}
