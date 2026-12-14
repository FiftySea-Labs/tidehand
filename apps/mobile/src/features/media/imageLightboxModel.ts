/**
 * Pure worklet-safe geometry helpers for `MobileImageLightbox`.
 *
 * Every function carries a `'worklet'` directive so Reanimated can invoke it on
 * the UI thread during 60/120fps pinch, pan, and vertical dismiss gestures while
 * remaining 100% unit-testable in Node.
 */

export const LIGHTBOX_MIN_SCALE = 1;
export const LIGHTBOX_MAX_SCALE = 4;
export const LIGHTBOX_DOUBLE_TAP_SCALE = 2.5;
export const LIGHTBOX_DISMISS_DISTANCE_PX = 110;
export const LIGHTBOX_DISMISS_VELOCITY_PX_S = 700;

export interface LightboxPoint {
  x: number;
  y: number;
}

/**
 * Clamps pan translation `(x, y)` so zoomed image edges never detach inward from
 * the viewport bounds while keeping smaller axes centered at `0`.
 */
export function clampLightboxTranslation(
  x: number,
  y: number,
  scale: number,
  viewportW: number,
  viewportH: number,
  contentW: number,
  contentH: number,
): LightboxPoint {
  'worklet';
  const safeScale = Math.max(LIGHTBOX_MIN_SCALE, scale);
  const effectiveW = contentW > 0 ? contentW : viewportW;
  const effectiveH = contentH > 0 ? contentH : viewportH;
  const maxX = Math.max(0, (effectiveW * safeScale - viewportW) / 2);
  const maxY = Math.max(0, (effectiveH * safeScale - viewportH) / 2);
  const clampedX = Math.max(-maxX, Math.min(maxX, x));
  const clampedY = Math.max(-maxY, Math.min(maxY, y));
  return {
    x: clampedX === 0 ? 0 : clampedX,
    y: clampedY === 0 ? 0 : clampedY,
  };
}

/**
 * Computes the next translation `(x, y)` when pinching from `startScale` to `nextScale`
 * so the viewport pixel under `(focalX, focalY)` stays anchored beneath the user's fingers.
 */
export function lightboxPinchTranslation(params: {
  focalX: number;
  focalY: number;
  startTranslateX: number;
  startTranslateY: number;
  startScale: number;
  nextScale: number;
  viewportW: number;
  viewportH: number;
}): LightboxPoint {
  'worklet';
  const { focalX, focalY, startTranslateX, startTranslateY, startScale, nextScale, viewportW, viewportH } = params;
  const safeStartScale = Math.max(0.01, startScale);
  const ratio = nextScale / safeStartScale;
  const offsetX = focalX - viewportW / 2;
  const offsetY = focalY - viewportH / 2;
  return {
    x: offsetX - (offsetX - startTranslateX) * ratio,
    y: offsetY - (offsetY - startTranslateY) * ratio,
  };
}

/**
 * Computes target `{ scale, x, y }` for a double-tap gesture at `(tapX, tapY)`:
 * toggles between `1×` and `targetScale` (default `2.5×`) centered on the tap point.
 */
export function lightboxDoubleTapTranslate(params: {
  tapX: number;
  tapY: number;
  currentScale: number;
  viewportW: number;
  viewportH: number;
  contentW: number;
  contentH: number;
  targetScale?: number;
}): { scale: number; x: number; y: number } {
  'worklet';
  const {
    tapX,
    tapY,
    currentScale,
    viewportW,
    viewportH,
    contentW,
    contentH,
    targetScale = LIGHTBOX_DOUBLE_TAP_SCALE,
  } = params;

  if (currentScale > 1.05) {
    return { scale: LIGHTBOX_MIN_SCALE, x: 0, y: 0 };
  }
  const raw = lightboxPinchTranslation({
    focalX: tapX,
    focalY: tapY,
    startTranslateX: 0,
    startTranslateY: 0,
    startScale: 1,
    nextScale: targetScale,
    viewportW,
    viewportH,
  });
  const clamped = clampLightboxTranslation(raw.x, raw.y, targetScale, viewportW, viewportH, contentW, contentH);
  return { scale: targetScale, x: clamped.x, y: clamped.y };
}

/**
 * Applies soft logarithmic resistance when pinching beyond `[min, max]`.
 */
export function rubberBandLightboxScale(scale: number, min = LIGHTBOX_MIN_SCALE, max = LIGHTBOX_MAX_SCALE): number {
  'worklet';
  if (scale < min) {
    const delta = min - scale;
    return Math.max(min * 0.55, min - delta / (1 + delta * 2.5));
  }
  if (scale > max) {
    const delta = scale - max;
    return max + delta / (1 + delta * 1.6);
  }
  return scale;
}

/**
 * Determines whether a vertical drag gesture at `1×` zoom should dismiss the lightbox.
 */
export function shouldDismissLightbox(translateY: number, velocityY: number, scale: number): boolean {
  'worklet';
  if (scale > 1.02) return false;
  return Math.abs(translateY) > LIGHTBOX_DISMISS_DISTANCE_PX || Math.abs(velocityY) > LIGHTBOX_DISMISS_VELOCITY_PX_S;
}

/**
 * Maps vertical dismiss drag distance to backdrop opacity `[0.15, 1]`.
 */
export function lightboxBackgroundOpacity(translateY: number): number {
  'worklet';
  const progress = Math.min(1, Math.abs(translateY) / 360);
  if (progress >= 1) return 0.15;
  return Math.max(0.15, 1 - progress * 0.85);
}

/**
 * Computes aspect-fitted content dimensions inside a viewport for accurate pan clamping.
 */
export function computeFittedLightboxContentSize(
  viewportW: number,
  viewportH: number,
  naturalW?: number,
  naturalH?: number,
): { width: number; height: number } {
  'worklet';
  if (!naturalW || !naturalH || naturalW <= 0 || naturalH <= 0 || viewportW <= 0 || viewportH <= 0) {
    return { width: viewportW, height: viewportH };
  }
  const scale = Math.min(viewportW / naturalW, viewportH / naturalH);
  return {
    width: Math.round(naturalW * scale),
    height: Math.round(naturalH * scale),
  };
}
