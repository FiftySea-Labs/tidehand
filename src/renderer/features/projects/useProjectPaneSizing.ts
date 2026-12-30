import { createSignal, onCleanup } from 'solid-js';
const RAIL_WIDTH_KEY = 'tidehand.project.railWidth';
const SPLIT_WIDTH_KEY = 'tidehand.project.splitChatWidth';

function readStoredPx(key: string, fallback: number, min: number, max: number): number {
  try {
    const raw = Number(window.localStorage.getItem(key));
    if (Number.isFinite(raw) && raw >= min && raw <= max) return raw;
  } catch {
    // Ignore storage access failures.
  }
  return fallback;
}

export function useProjectPaneSizing() {
  const [railWidth, setRailWidth] = createSignal(readStoredPx(RAIL_WIDTH_KEY, 272, 236, 360));
  const [splitChatWidth, setSplitChatWidth] = createSignal(readStoredPx(SPLIT_WIDTH_KEY, 440, 340, 640));
  const [resizingTarget, setResizingTarget] = createSignal<'rail' | 'split' | undefined>();
  let stopResizeListeners: (() => void) | undefined;

  onCleanup(() => stopResizeListeners?.());

  function startPaneResize(kind: 'rail' | 'split', e: PointerEvent) {
    if (e.button !== 0) return;
    e.preventDefault();
    stopResizeListeners?.();
    setResizingTarget(kind);
    const startX = e.clientX;
    const base = kind === 'rail' ? railWidth() : splitChatWidth();
    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - startX;
      if (kind === 'rail') {
        setRailWidth(Math.min(360, Math.max(236, Math.round(base + dx))));
      } else {
        setSplitChatWidth(Math.min(640, Math.max(340, Math.round(base - dx))));
      }
    };
    const cleanup = () => {
      setResizingTarget(undefined);
      try {
        if (kind === 'rail') window.localStorage.setItem(RAIL_WIDTH_KEY, String(railWidth()));
        else window.localStorage.setItem(SPLIT_WIDTH_KEY, String(splitChatWidth()));
      } catch {
        // Ignore storage errors.
      }
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', cleanup);
      window.removeEventListener('pointercancel', cleanup);
      stopResizeListeners = undefined;
    };
    stopResizeListeners = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', cleanup);
    window.addEventListener('pointercancel', cleanup);
  }

  return {
    startPaneResize,
    railWidth,
    setRailWidth,
    splitChatWidth,
    setSplitChatWidth,
    resizingTarget,
    RAIL_WIDTH_KEY,
    SPLIT_WIDTH_KEY,
  };
}
