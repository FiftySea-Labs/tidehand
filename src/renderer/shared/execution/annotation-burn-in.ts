import getStroke from 'perfect-freehand';
import {
  ANNOTATION_BADGE_FG,
  ANNOTATION_COLOR_HEX,
  ANNOTATION_HALO_STROKE,
  ANNOTATION_TEXT_BADGE_BG,
  ANNOTATION_TEXT_BADGE_FG,
  computeAdaptiveStrokeWidth,
  computeCropPixelRect,
  isSubImageCrop,
  type AnnotationPoint,
  type ImageAnnotationItem,
  type ImageCropRegion,
} from '../../../shared/image-annotation';

const WHITE_HALO_STROKE = ANNOTATION_HALO_STROKE;
const TEXT_BADGE_BG = ANNOTATION_TEXT_BADGE_BG;
const TEXT_BADGE_FG = ANNOTATION_TEXT_BADGE_FG;

/**
 * Generates an SVG path data string from `perfect-freehand` polygon points.
 */
export function buildFreehandOutlinePath(
  points: AnnotationPoint[],
  width: number,
  height: number,
  size: number,
): string {
  if (points.length < 2) return '';
  const scaled = points.map((p) => [p.x * width, p.y * height] as [number, number]);
  const outline = getStroke(scaled, {
    size,
    thinning: 0.35,
    smoothing: 0.55,
    streamline: 0.5,
    simulatePressure: true,
    last: true,
  });
  if (!outline.length) return '';
  const parts: string[] = [];
  for (let i = 0; i < outline.length; i++) {
    const curr = outline[i]!;
    const next = outline[(i + 1) % outline.length]!;
    const mx = (curr[0] + next[0]) / 2;
    const my = (curr[1] + next[1]) / 2;
    if (i === 0) {
      parts.push(
        `M ${curr[0].toFixed(2)} ${curr[1].toFixed(2)} Q ${curr[0].toFixed(2)} ${curr[1].toFixed(2)} ${mx.toFixed(2)} ${my.toFixed(2)}`,
      );
    } else {
      parts.push(`Q ${curr[0].toFixed(2)} ${curr[1].toFixed(2)} ${mx.toFixed(2)} ${my.toFixed(2)}`);
    }
  }
  parts.push('Z');
  return parts.join(' ');
}

/**
 * Computes arrow head wing points for a line segment `(x0,y0) -> (x1,y1)`.
 */
export function computeArrowHead(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  headLength: number,
): { leftX: number; leftY: number; rightX: number; rightY: number } {
  const angle = Math.atan2(y1 - y0, x1 - x0);
  const spread = Math.PI / 6.5;
  return {
    leftX: x1 - headLength * Math.cos(angle - spread),
    leftY: y1 - headLength * Math.sin(angle - spread),
    rightX: x1 - headLength * Math.cos(angle + spread),
    rightY: y1 - headLength * Math.sin(angle + spread),
  };
}

/**
 * Builds a deterministic filename for an annotated image copy without double-suffixing.
 */
export function annotatedFileName(originalName: string): string {
  const clean = originalName.trim() || 'image.png';
  const dot = clean.lastIndexOf('.');
  const stem = (dot > 0 ? clean.slice(0, dot) : clean).replace(/-annotated$/i, '');
  return `${stem}-annotated.png`;
}

function loadImage(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      if (img.naturalWidth > 0 && img.naturalHeight > 0) resolve(img);
      else reject(new Error('BURN_IN_INVALID_IMAGE'));
    };
    img.onerror = () => reject(new Error('BURN_IN_LOAD_FAILED'));
    img.src = dataUrl;
  });
}

function drawPolygonPath(ctx: CanvasRenderingContext2D, points: number[][]) {
  if (!points.length) return;
  ctx.beginPath();
  ctx.moveTo(points[0]![0]!, points[0]![1]!);
  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1]!;
    const curr = points[i]!;
    const mx = (prev[0]! + curr[0]!) / 2;
    const my = (prev[1]! + curr[1]!) / 2;
    ctx.quadraticCurveTo(prev[0]!, prev[1]!, mx, my);
  }
  ctx.closePath();
}

function drawRoundedRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

export interface BurnAnnotationsOptions {
  cropRegion?: ImageCropRegion;
}

export interface BurnAnnotationsResult {
  base64: string;
  width: number;
  height: number;
  originalWidth?: number;
  originalHeight?: number;
  cropRegion?: ImageCropRegion;
}

/**
 * Renders non-destructive vector annotations onto the original natural-resolution image
 * using double-pass white halo + primary ink burn-in and returns a PNG base64 string.
 * When `options.cropRegion` is a valid sub-image region, extracts the cropped high-resolution
 * sub-image after burning annotations so marks stay crisp and unclipped.
 * Throws on any failure so callers enforce `burnFailure: 'abort'`.
 */
export async function burnAnnotationsToPng(
  sourceDataUrl: string,
  items: ImageAnnotationItem[],
  options?: BurnAnnotationsOptions,
): Promise<BurnAnnotationsResult> {
  if (!sourceDataUrl.startsWith('data:image/')) throw new Error('BURN_IN_INVALID_SOURCE');
  const img = await loadImage(sourceDataUrl);
  const w = img.naturalWidth;
  const h = img.naturalHeight;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('BURN_IN_CANVAS_UNAVAILABLE');

  ctx.drawImage(img, 0, 0, w, h);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  // Pass 1: White outer halo for crisp legibility on any background (dark IDE, bright UI, red buttons).
  for (const item of items) {
    const metrics = computeAdaptiveStrokeWidth(w, h, item.weight);
    if (item.kind === 'freehand') {
      const scaled = item.points.map((p) => [p.x * w, p.y * h] as [number, number]);
      const haloOutline = getStroke(scaled, {
        size: metrics.outlineWidth,
        thinning: 0.35,
        smoothing: 0.55,
        streamline: 0.5,
        simulatePressure: true,
        last: true,
      });
      ctx.fillStyle = WHITE_HALO_STROKE;
      drawPolygonPath(ctx, haloOutline);
      ctx.fill();
    } else if (item.kind === 'rect') {
      const x = Math.min(item.x0, item.x1) * w;
      const y = Math.min(item.y0, item.y1) * h;
      const rw = Math.abs(item.x1 - item.x0) * w;
      const rh = Math.abs(item.y1 - item.y0) * h;
      ctx.strokeStyle = WHITE_HALO_STROKE;
      ctx.lineWidth = metrics.outlineWidth;
      ctx.strokeRect(x, y, rw, rh);
    } else if (item.kind === 'ellipse') {
      const cx = ((item.x0 + item.x1) / 2) * w;
      const cy = ((item.y0 + item.y1) / 2) * h;
      const rx = Math.max(1, (Math.abs(item.x1 - item.x0) / 2) * w);
      const ry = Math.max(1, (Math.abs(item.y1 - item.y0) / 2) * h);
      ctx.strokeStyle = WHITE_HALO_STROKE;
      ctx.lineWidth = metrics.outlineWidth;
      ctx.beginPath();
      ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
      ctx.stroke();
    } else if (item.kind === 'line') {
      ctx.strokeStyle = WHITE_HALO_STROKE;
      ctx.lineWidth = metrics.outlineWidth;
      ctx.beginPath();
      ctx.moveTo(item.x0 * w, item.y0 * h);
      ctx.lineTo(item.x1 * w, item.y1 * h);
      ctx.stroke();
    } else if (item.kind === 'arrow') {
      const x0 = item.x0 * w;
      const y0 = item.y0 * h;
      const x1 = item.x1 * w;
      const y1 = item.y1 * h;
      const head = computeArrowHead(x0, y0, x1, y1, metrics.arrowHeadLength);
      ctx.strokeStyle = WHITE_HALO_STROKE;
      ctx.lineWidth = metrics.outlineWidth;
      ctx.beginPath();
      ctx.moveTo(x0, y0);
      ctx.lineTo(x1, y1);
      ctx.moveTo(head.leftX, head.leftY);
      ctx.lineTo(x1, y1);
      ctx.lineTo(head.rightX, head.rightY);
      ctx.stroke();
    }
  }

  // Pass 2: Primary colored strokes, numbered badges, and high-contrast text tags.
  for (const item of items) {
    const metrics = computeAdaptiveStrokeWidth(w, h, item.weight);
    const hex = ANNOTATION_COLOR_HEX[item.color];
    if (item.kind === 'freehand') {
      const scaled = item.points.map((p) => [p.x * w, p.y * h] as [number, number]);
      const outline = getStroke(scaled, {
        size: metrics.primaryWidth,
        thinning: 0.35,
        smoothing: 0.55,
        streamline: 0.5,
        simulatePressure: true,
        last: true,
      });
      ctx.fillStyle = hex;
      drawPolygonPath(ctx, outline);
      ctx.fill();
    } else if (item.kind === 'rect') {
      const x = Math.min(item.x0, item.x1) * w;
      const y = Math.min(item.y0, item.y1) * h;
      const rw = Math.abs(item.x1 - item.x0) * w;
      const rh = Math.abs(item.y1 - item.y0) * h;
      ctx.strokeStyle = hex;
      ctx.lineWidth = metrics.primaryWidth;
      ctx.strokeRect(x, y, rw, rh);
    } else if (item.kind === 'ellipse') {
      const cx = ((item.x0 + item.x1) / 2) * w;
      const cy = ((item.y0 + item.y1) / 2) * h;
      const rx = Math.max(1, (Math.abs(item.x1 - item.x0) / 2) * w);
      const ry = Math.max(1, (Math.abs(item.y1 - item.y0) / 2) * h);
      ctx.strokeStyle = hex;
      ctx.lineWidth = metrics.primaryWidth;
      ctx.beginPath();
      ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
      ctx.stroke();
    } else if (item.kind === 'line') {
      ctx.strokeStyle = hex;
      ctx.lineWidth = metrics.primaryWidth;
      ctx.beginPath();
      ctx.moveTo(item.x0 * w, item.y0 * h);
      ctx.lineTo(item.x1 * w, item.y1 * h);
      ctx.stroke();
    } else if (item.kind === 'arrow') {
      const x0 = item.x0 * w;
      const y0 = item.y0 * h;
      const x1 = item.x1 * w;
      const y1 = item.y1 * h;
      const head = computeArrowHead(x0, y0, x1, y1, metrics.arrowHeadLength);
      ctx.strokeStyle = hex;
      ctx.lineWidth = metrics.primaryWidth;
      ctx.beginPath();
      ctx.moveTo(x0, y0);
      ctx.lineTo(x1, y1);
      ctx.moveTo(head.leftX, head.leftY);
      ctx.lineTo(x1, y1);
      ctx.lineTo(head.rightX, head.rightY);
      ctx.stroke();
    } else if (item.kind === 'badge') {
      const cx = item.x * w;
      const cy = item.y * h;
      const r = metrics.badgeRadius;
      ctx.beginPath();
      ctx.arc(cx, cy, r + Math.max(2, metrics.primaryWidth * 0.4), 0, Math.PI * 2);
      ctx.fillStyle = WHITE_HALO_STROKE;
      ctx.fill();
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.fillStyle = hex;
      ctx.fill();
      ctx.fillStyle = ANNOTATION_BADGE_FG;
      ctx.font = `700 ${Math.round(r * 1.18)}px -apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(item.number), cx, cy + 0.5);
      ctx.textAlign = 'start';
    } else if (item.kind === 'text') {
      const fontSize = metrics.fontSize;
      ctx.font = `600 ${fontSize}px -apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", sans-serif`;
      const padX = Math.round(fontSize * 0.55);
      const padY = Math.round(fontSize * 0.32);
      const measured = ctx.measureText(item.text);
      const boxW = Math.min(w - 16, Math.ceil(measured.width) + padX * 2);
      const boxH = Math.ceil(fontSize * 1.25) + padY * 2;
      const bx = Math.max(8, Math.min(w - boxW - 8, item.x * w));
      const by = Math.max(8, Math.min(h - boxH - 8, item.y * h - boxH / 2));
      const borderW = Math.max(2, Math.round(metrics.primaryWidth * 0.45));
      drawRoundedRect(ctx, bx, by, boxW, boxH, Math.round(fontSize * 0.42));
      ctx.fillStyle = TEXT_BADGE_BG;
      ctx.fill();
      ctx.strokeStyle = hex;
      ctx.lineWidth = borderW;
      ctx.stroke();
      ctx.fillStyle = TEXT_BADGE_FG;
      ctx.textBaseline = 'middle';
      ctx.fillText(item.text, bx + padX, by + boxH / 2, boxW - padX * 2);
    }
  }

  let outputCanvas = canvas;
  let outW = w;
  let outH = h;
  const activeCrop = isSubImageCrop(options?.cropRegion) ? options?.cropRegion : undefined;
  if (activeCrop) {
    const rect = computeCropPixelRect(w, h, activeCrop);
    const cropCanvas = document.createElement('canvas');
    cropCanvas.width = rect.sw;
    cropCanvas.height = rect.sh;
    const cropCtx = cropCanvas.getContext('2d');
    if (!cropCtx) throw new Error('BURN_IN_CANVAS_UNAVAILABLE');
    cropCtx.drawImage(canvas, rect.sx, rect.sy, rect.sw, rect.sh, 0, 0, rect.sw, rect.sh);
    outputCanvas = cropCanvas;
    outW = rect.sw;
    outH = rect.sh;
  }

  const outUrl = outputCanvas.toDataURL('image/png');
  const comma = outUrl.indexOf(',');
  if (comma < 0) throw new Error('BURN_IN_ENCODE_FAILED');
  return {
    base64: outUrl.slice(comma + 1),
    width: outW,
    height: outH,
    originalWidth: w,
    originalHeight: h,
    ...(activeCrop ? { cropRegion: activeCrop } : {}),
  };
}

/**
 * Converts a burned PNG result to a `Blob` suitable for clipboard copy or file download.
 */
export function burnedPngToBlob(base64: string): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: 'image/png' });
}
