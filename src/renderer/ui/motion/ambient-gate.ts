/**
 * Desktop ambient animation power gate & software-rendering fallback probe.
 *
 * 1. Pauses infinite ambient keyframes (`data-ambient-paused="true"`) when the window
 *    is hidden, unfocused with the pointer outside the viewport, or unfocused with no
 *    pointer movement for `UNFOCUSED_DWELL_PAUSE_MS` (covering `Cmd+Tab` / overlapping
 *    windows where Chromium does not fire `pointerleave`).
 * 2. Exposes `isAmbientMotionPaused()` and `subscribeAmbientMotionPaused()` so JS `rAF`
 *    schedulers (such as `PresetAvatar`) suspend synchronously alongside CSS keyframes.
 * 3. Performs a one-shot WebGL renderer string check to tag software-composited drivers
 *    (`data-gpu-fallback="true"`) so heavy `backdrop-filter` blur degrades cleanly to opaque surfaces.
 */

const SOFTWARE_RENDERER_RE = /\b(swiftshader|llvmpipe|softpipe|lavapipe|microsoft basic render driver)\b/i;
export const UNFOCUSED_DWELL_PAUSE_MS = 2_000;
const POINTER_MOVE_THROTTLE_MS = 250;

type AmbientPauseListener = (paused: boolean) => void;
const ambientPauseListeners = new Set<AmbientPauseListener>();

export function isSoftwareWebGLRenderer(renderer: string | null | undefined): boolean {
  if (!renderer) return false;
  return SOFTWARE_RENDERER_RE.test(renderer);
}

export function isAmbientMotionPaused(): boolean {
  if (typeof document === 'undefined') return false;
  const root = document.documentElement;
  return (
    document.visibilityState === 'hidden' ||
    root?.dataset.appHidden === 'true' ||
    root?.dataset.ambientPaused === 'true'
  );
}

export function subscribeAmbientMotionPaused(listener: AmbientPauseListener): () => void {
  ambientPauseListeners.add(listener);
  return () => {
    ambientPauseListeners.delete(listener);
  };
}

function notifyAmbientListeners(paused: boolean): void {
  for (const listener of ambientPauseListeners) {
    listener(paused);
  }
}

function detectSoftwareRendering(): boolean {
  if (typeof document === 'undefined') return false;
  try {
    const canvas = document.createElement('canvas');
    const gl =
      (canvas.getContext('webgl2', { failIfMajorPerformanceCaveat: false }) as WebGL2RenderingContext | null) ??
      (canvas.getContext('webgl', { failIfMajorPerformanceCaveat: false }) as WebGLRenderingContext | null);
    if (!gl) return false;
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const renderer = ext
      ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) ?? '')
      : String(gl.getParameter(gl.RENDERER) ?? '');
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return isSoftwareWebGLRenderer(renderer);
  } catch {
    return false;
  }
}

export function installAmbientMotionGate(): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return () => {};
  }

  const root = document.documentElement;
  if (detectSoftwareRendering()) {
    root.dataset.gpuFallback = 'true';
  }

  let focused = typeof document.hasFocus === 'function' ? document.hasFocus() : true;
  let pointerInside = focused;
  let unfocusedDwellTimer: ReturnType<typeof setTimeout> | undefined;
  let lastPointerMoveAt = 0;

  const clearUnfocusedTimer = () => {
    if (unfocusedDwellTimer !== undefined) {
      clearTimeout(unfocusedDwellTimer);
      unfocusedDwellTimer = undefined;
    }
  };

  const sync = () => {
    const hidden = document.visibilityState === 'hidden' || root.dataset.appHidden === 'true';
    const shouldPause = hidden || (!focused && !pointerInside);
    const wasPaused = root.dataset.ambientPaused === 'true';
    if (shouldPause) {
      root.dataset.ambientPaused = 'true';
    } else {
      delete root.dataset.ambientPaused;
    }
    if (shouldPause !== wasPaused) {
      notifyAmbientListeners(shouldPause);
    }
  };

  const scheduleUnfocusedPause = () => {
    clearUnfocusedTimer();
    if (focused) return;
    unfocusedDwellTimer = setTimeout(() => {
      unfocusedDwellTimer = undefined;
      if (!focused) {
        pointerInside = false;
        sync();
      }
    }, UNFOCUSED_DWELL_PAUSE_MS);
  };

  const onFocus = () => {
    focused = true;
    clearUnfocusedTimer();
    sync();
  };
  const onBlur = () => {
    focused = false;
    sync();
    if (pointerInside) {
      scheduleUnfocusedPause();
    }
  };
  const onPointerEnter = () => {
    pointerInside = true;
    sync();
    if (!focused) {
      scheduleUnfocusedPause();
    }
  };
  const onPointerMove = () => {
    if (focused) return;
    const now = Date.now();
    if (pointerInside && now - lastPointerMoveAt < POINTER_MOVE_THROTTLE_MS) return;
    lastPointerMoveAt = now;
    pointerInside = true;
    sync();
    scheduleUnfocusedPause();
  };
  const onPointerLeave = () => {
    pointerInside = false;
    clearUnfocusedTimer();
    sync();
  };
  const onVisibility = () => sync();

  window.addEventListener('focus', onFocus);
  window.addEventListener('blur', onBlur);
  root.addEventListener('pointerenter', onPointerEnter);
  root.addEventListener('pointermove', onPointerMove, { passive: true });
  root.addEventListener('pointerleave', onPointerLeave);
  document.addEventListener('visibilitychange', onVisibility);
  sync();
  if (!focused && pointerInside) {
    scheduleUnfocusedPause();
  }

  return () => {
    clearUnfocusedTimer();
    window.removeEventListener('focus', onFocus);
    window.removeEventListener('blur', onBlur);
    root.removeEventListener('pointerenter', onPointerEnter);
    root.removeEventListener('pointermove', onPointerMove);
    root.removeEventListener('pointerleave', onPointerLeave);
    document.removeEventListener('visibilitychange', onVisibility);
    const wasPaused = root.dataset.ambientPaused === 'true';
    delete root.dataset.ambientPaused;
    if (wasPaused) notifyAmbientListeners(false);
  };
}
