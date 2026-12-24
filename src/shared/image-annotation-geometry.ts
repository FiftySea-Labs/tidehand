/**
 * Pure geometry helpers for interactive image annotation selection, hit-testing,
 * translation, and handle-based resizing in normalized `[0..1]` coordinates.
 */

import {
  clamp01,
  round4,
  snapLineEndpoint,
  type AnnotationPoint,
  type ImageAnnotationItem,
  type ImageCropRegion,
  MIN_CROP_SPAN,
} from './image-annotation';

export type AnnotationResizeHandle = 'nw' | 'ne' | 'sw' | 'se' | 'start' | 'end';
export type CropResizeHandle = 'n' | 's' | 'e' | 'w' | 'nw' | 'ne' | 'sw' | 'se';

export type NormalizedBounds = {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
};

/**
 * Returns the normalized `[0..1]` bounding box for any annotation mark.
 */
export function getAnnotationItemBounds(item: ImageAnnotationItem): NormalizedBounds {
  if (item.kind === 'freehand') {
    let x0 = 1;
    let y0 = 1;
    let x1 = 0;
    let y1 = 0;
    for (const p of item.points) {
      if (p.x < x0) x0 = p.x;
      if (p.y < y0) y0 = p.y;
      if (p.x > x1) x1 = p.x;
      if (p.y > y1) y1 = p.y;
    }
    if (x0 > x1) return { x0: 0, y0: 0, x1: 0, y1: 0 };
    return { x0: round4(x0), y0: round4(y0), x1: round4(x1), y1: round4(y1) };
  }
  if (item.kind === 'rect' || item.kind === 'ellipse' || item.kind === 'line' || item.kind === 'arrow') {
    return {
      x0: round4(Math.min(item.x0, item.x1)),
      y0: round4(Math.min(item.y0, item.y1)),
      x1: round4(Math.max(item.x0, item.x1)),
      y1: round4(Math.max(item.y0, item.y1)),
    };
  }
  if (item.kind === 'badge') {
    const r = 0.022;
    return {
      x0: round4(item.x - r),
      y0: round4(item.y - r),
      x1: round4(item.x + r),
      y1: round4(item.y + r),
    };
  }
  const halfW = Math.min(0.22, Math.max(0.04, item.text.length * 0.008));
  const halfH = 0.024;
  return {
    x0: round4(item.x),
    y0: round4(item.y - halfH),
    x1: round4(item.x + halfW),
    y1: round4(item.y + halfH),
  };
}

function distToSegment(px: number, py: number, x0: number, y0: number, x1: number, y1: number): number {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-10) return Math.hypot(px - x0, py - y0);
  const t = Math.max(0, Math.min(1, ((px - x0) * dx + (py - y0) * dy) / lenSq));
  return Math.hypot(px - (x0 + t * dx), py - (y0 + t * dy));
}

function hitsItem(item: ImageAnnotationItem, pt: AnnotationPoint, tolerance: number): boolean {
  if (item.kind === 'freehand') {
    for (let i = 1; i < item.points.length; i += 1) {
      const a = item.points[i - 1]!;
      const b = item.points[i]!;
      if (distToSegment(pt.x, pt.y, a.x, a.y, b.x, b.y) <= tolerance) return true;
    }
    return false;
  }
  if (item.kind === 'line' || item.kind === 'arrow') {
    return distToSegment(pt.x, pt.y, item.x0, item.y0, item.x1, item.y1) <= tolerance;
  }
  if (item.kind === 'rect') {
    const x0 = Math.min(item.x0, item.x1);
    const y0 = Math.min(item.y0, item.y1);
    const x1 = Math.max(item.x0, item.x1);
    const y1 = Math.max(item.y0, item.y1);
    const nearLeft = Math.abs(pt.x - x0) <= tolerance && pt.y >= y0 - tolerance && pt.y <= y1 + tolerance;
    const nearRight = Math.abs(pt.x - x1) <= tolerance && pt.y >= y0 - tolerance && pt.y <= y1 + tolerance;
    const nearTop = Math.abs(pt.y - y0) <= tolerance && pt.x >= x0 - tolerance && pt.x <= x1 + tolerance;
    const nearBottom = Math.abs(pt.y - y1) <= tolerance && pt.x >= x0 - tolerance && pt.x <= x1 + tolerance;
    return nearLeft || nearRight || nearTop || nearBottom;
  }
  if (item.kind === 'ellipse') {
    const cx = (item.x0 + item.x1) / 2;
    const cy = (item.y0 + item.y1) / 2;
    const rx = Math.max(0.005, Math.abs(item.x1 - item.x0) / 2);
    const ry = Math.max(0.005, Math.abs(item.y1 - item.y0) / 2);
    const nx = (pt.x - cx) / rx;
    const ny = (pt.y - cy) / ry;
    const normDist = Math.hypot(nx, ny);
    const tolNorm = tolerance / Math.min(rx, ry);
    return Math.abs(normDist - 1) <= Math.max(0.18, tolNorm);
  }
  if (item.kind === 'badge') {
    return Math.hypot(pt.x - item.x, pt.y - item.y) <= Math.max(tolerance * 1.4, 0.026);
  }
  const box = getAnnotationItemBounds(item);
  return (
    pt.x >= box.x0 - tolerance && pt.x <= box.x1 + tolerance && pt.y >= box.y0 - tolerance && pt.y <= box.y1 + tolerance
  );
}

/**
 * Returns the topmost annotation item intersecting `pt` (searching reverse paint order).
 */
export function hitTestAnnotationItem(
  items: readonly ImageAnnotationItem[],
  pt: AnnotationPoint,
  tolerance = 0.02,
): ImageAnnotationItem | undefined {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i]!;
    if (hitsItem(item, pt, tolerance)) return item;
  }
  return undefined;
}

/**
 * Translates an annotation item by `(dx, dy)` while keeping its footprint clamped within `[0..1]`.
 */
export function translateAnnotationItem(item: ImageAnnotationItem, dx: number, dy: number): ImageAnnotationItem {
  const bounds = getAnnotationItemBounds(item);
  const clampedDx = Math.max(-bounds.x0, Math.min(1 - bounds.x1, dx));
  const clampedDy = Math.max(-bounds.y0, Math.min(1 - bounds.y1, dy));

  if (item.kind === 'freehand') {
    return {
      ...item,
      points: item.points.map((p) => ({ x: round4(p.x + clampedDx), y: round4(p.y + clampedDy) })),
    };
  }
  if (item.kind === 'rect' || item.kind === 'ellipse' || item.kind === 'line' || item.kind === 'arrow') {
    return {
      ...item,
      x0: round4(item.x0 + clampedDx),
      y0: round4(item.y0 + clampedDy),
      x1: round4(item.x1 + clampedDx),
      y1: round4(item.y1 + clampedDy),
    };
  }
  return {
    ...item,
    x: round4(item.x + clampedDx),
    y: round4(item.y + clampedDy),
  };
}

/**
 * Resizes an annotation item from a corner or endpoint handle to `target`.
 */
export function resizeAnnotationItem(
  item: ImageAnnotationItem,
  handle: AnnotationResizeHandle,
  target: AnnotationPoint,
  options?: { shiftKey?: boolean; naturalWidth?: number; naturalHeight?: number },
): ImageAnnotationItem {
  const tx = round4(clamp01(target.x));
  const ty = round4(clamp01(target.y));

  if (item.kind === 'line' || item.kind === 'arrow') {
    if (handle === 'start') {
      const snapped =
        options?.shiftKey && item.kind === 'line'
          ? snapLineEndpoint(item.x1, item.y1, tx, ty, options.naturalWidth, options.naturalHeight)
          : { x: tx, y: ty };
      return { ...item, x0: snapped.x, y0: snapped.y };
    }
    if (handle === 'end') {
      const snapped =
        options?.shiftKey && item.kind === 'line'
          ? snapLineEndpoint(item.x0, item.y0, tx, ty, options.naturalWidth, options.naturalHeight)
          : { x: tx, y: ty };
      return { ...item, x1: snapped.x, y1: snapped.y };
    }
    return item;
  }

  if (item.kind === 'rect' || item.kind === 'ellipse') {
    let x0 = Math.min(item.x0, item.x1);
    let y0 = Math.min(item.y0, item.y1);
    let x1 = Math.max(item.x0, item.x1);
    let y1 = Math.max(item.y0, item.y1);
    if (handle === 'nw' || handle === 'sw') x0 = tx;
    if (handle === 'ne' || handle === 'se') x1 = tx;
    if (handle === 'nw' || handle === 'ne') y0 = ty;
    if (handle === 'sw' || handle === 'se') y1 = ty;
    return {
      ...item,
      x0: round4(Math.min(x0, x1)),
      y0: round4(Math.min(y0, y1)),
      x1: round4(Math.max(x0, x1)),
      y1: round4(Math.max(y0, y1)),
    };
  }

  if (item.kind === 'freehand') {
    const oldBounds = getAnnotationItemBounds(item);
    const oldW = Math.max(0.005, oldBounds.x1 - oldBounds.x0);
    const oldH = Math.max(0.005, oldBounds.y1 - oldBounds.y0);
    let nx0 = oldBounds.x0;
    let ny0 = oldBounds.y0;
    let nx1 = oldBounds.x1;
    let ny1 = oldBounds.y1;
    if (handle === 'nw' || handle === 'sw') nx0 = Math.min(tx, nx1 - 0.01);
    if (handle === 'ne' || handle === 'se') nx1 = Math.max(tx, nx0 + 0.01);
    if (handle === 'nw' || handle === 'ne') ny0 = Math.min(ty, ny1 - 0.01);
    if (handle === 'sw' || handle === 'se') ny1 = Math.max(ty, ny0 + 0.01);
    const newW = Math.max(0.01, nx1 - nx0);
    const newH = Math.max(0.01, ny1 - ny0);
    return {
      ...item,
      points: item.points.map((p) => ({
        x: round4(nx0 + ((p.x - oldBounds.x0) / oldW) * newW),
        y: round4(ny0 + ((p.y - oldBounds.y0) / oldH) * newH),
      })),
    };
  }

  return item;
}

/**
 * Translates a crop region by `(dx, dy)` while preserving its dimensions inside `[0..1]`.
 */
export function translateCropRegion(crop: ImageCropRegion, dx: number, dy: number): ImageCropRegion {
  const w = crop.x1 - crop.x0;
  const h = crop.y1 - crop.y0;
  const nx0 = clamp01(Math.max(0, Math.min(1 - w, crop.x0 + dx)));
  const ny0 = clamp01(Math.max(0, Math.min(1 - h, crop.y0 + dy)));
  return {
    x0: round4(nx0),
    y0: round4(ny0),
    x1: round4(nx0 + w),
    y1: round4(ny0 + h),
  };
}

/**
 * Resizes a crop region from any of its 8 edge/corner handles while enforcing `MIN_CROP_SPAN`.
 */
export function resizeCropRegion(
  crop: ImageCropRegion,
  handle: CropResizeHandle,
  target: AnnotationPoint,
): ImageCropRegion {
  const tx = clamp01(target.x);
  const ty = clamp01(target.y);
  let { x0, y0, x1, y1 } = crop;

  if (handle.includes('w')) x0 = Math.min(tx, x1 - MIN_CROP_SPAN);
  if (handle.includes('e')) x1 = Math.max(tx, x0 + MIN_CROP_SPAN);
  if (handle.includes('n')) y0 = Math.min(ty, y1 - MIN_CROP_SPAN);
  if (handle.includes('s')) y1 = Math.max(ty, y0 + MIN_CROP_SPAN);

  return {
    x0: round4(x0),
    y0: round4(y0),
    x1: round4(x1),
    y1: round4(y1),
  };
}
