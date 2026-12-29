import { createSignal } from 'solid-js';
import {
  SIDEBAR_DEFAULT_WIDTH,
  clampSidebarWidth,
  computeKeyboardSidebarWidth,
  readStoredSidebarWidth,
  writeStoredSidebarWidth,
} from './shell-storage';

/**
 * Manages persisted resizable width and pointer/keyboard drag handling for the
 * Desktop secondary Context List pane.
 */
export function useSidebarResize() {
  const [sidebarWidth, setSidebarWidth] = createSignal<number | null>(readStoredSidebarWidth());
  const [resizingSidebar, setResizingSidebar] = createSignal(false);

  function persistSidebarWidth(next: number | null) {
    setSidebarWidth(next);
    writeStoredSidebarWidth(next);
  }

  function startSidebarResize(event: PointerEvent) {
    if (event.button !== 0) return;
    event.preventDefault();
    const startX = event.clientX;
    const shell = (event.currentTarget as HTMLElement | null)?.closest('.app-shell') as HTMLElement | null;
    const currentWidth =
      sidebarWidth() ??
      (shell
        ? Number.parseFloat(getComputedStyle(shell).getPropertyValue('--sidebar-width')) || SIDEBAR_DEFAULT_WIDTH
        : SIDEBAR_DEFAULT_WIDTH);
    setResizingSidebar(true);
    let latest = currentWidth;
    const onMove = (moveEvent: PointerEvent) => {
      latest = clampSidebarWidth(currentWidth + (moveEvent.clientX - startX));
      setSidebarWidth(latest);
    };
    const onEnd = () => {
      setResizingSidebar(false);
      persistSidebarWidth(latest);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onEnd);
      window.removeEventListener('pointercancel', onEnd);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onEnd);
    window.addEventListener('pointercancel', onEnd);
  }

  function handleSidebarResizerKeyDown(event: KeyboardEvent) {
    const base = sidebarWidth() ?? SIDEBAR_DEFAULT_WIDTH;
    const result = computeKeyboardSidebarWidth(event.key, base);
    if (!result.handled) return;
    event.preventDefault();
    persistSidebarWidth(result.nextWidth);
  }

  return {
    sidebarWidth,
    resizingSidebar,
    resetSidebarWidth: () => persistSidebarWidth(null),
    startSidebarResize,
    handleSidebarResizerKeyDown,
  };
}
