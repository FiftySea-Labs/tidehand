/**
 * Desktop ambient animation power gate & software-rendering fallback probe.
 *
 * 1. Pauses infinite ambient keyframes (`data-ambient-paused="true"`) when the window
 *    is unfocused AND the pointer is outside the viewport, eliminating background GPU wakeups.
 * 2. Performs a one-shot WebGL renderer string check to tag software-composited drivers
 *    (`data-gpu-fallback="true"`) so heavy `backdrop-filter` blur degrades cleanly to opaque surfaces.
 */

const SOFTWARE_RENDERER_RE = /\b(swiftshader|llvmpipe|softpipe|lavapipe|microsoft basic render driver)\b/i;

export function isSoftwareWebGLRenderer(renderer: string | null | undefined): boolean {
  if (!renderer) return false;
  return SOFTWARE_RENDERER_RE.test(renderer);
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
  let pointerInside = true;

  const sync = () => {
    const hidden = document.visibilityState === 'hidden' || root.dataset.appHidden === 'true';
    const shouldPause = hidden || (!focused && !pointerInside);
    if (shouldPause) {
      root.dataset.ambientPaused = 'true';
    } else {
      delete root.dataset.ambientPaused;
    }
  };

  const onFocus = () => {
    focused = true;
    sync();
  };
  const onBlur = () => {
    focused = false;
    sync();
  };
  const onPointerEnter = () => {
    pointerInside = true;
    sync();
  };
  const onPointerLeave = () => {
    pointerInside = false;
    sync();
  };
  const onVisibility = () => sync();

  window.addEventListener('focus', onFocus);
  window.addEventListener('blur', onBlur);
  root.addEventListener('pointerenter', onPointerEnter);
  root.addEventListener('pointerleave', onPointerLeave);
  document.addEventListener('visibilitychange', onVisibility);
  sync();

  return () => {
    window.removeEventListener('focus', onFocus);
    window.removeEventListener('blur', onBlur);
    root.removeEventListener('pointerenter', onPointerEnter);
    root.removeEventListener('pointerleave', onPointerLeave);
    document.removeEventListener('visibilitychange', onVisibility);
    delete root.dataset.ambientPaused;
  };
}
