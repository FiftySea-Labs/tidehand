/**
 * Non-destructive vector image annotation model, adaptive stroke width calculation,
 * spatial region clustering, regional crop math, and multimodal prompt hint formatting.
 *
 * Pure module with zero DOM dependencies so main process, renderer, and unit tests
 * share identical geometry and sanitization rules.
 */

export type AnnotationColor = 'red' | 'amber' | 'cobalt' | 'emerald' | 'violet' | 'ink';

export const ANNOTATION_COLORS: readonly AnnotationColor[] = [
  'red',
  'amber',
  'cobalt',
  'emerald',
  'violet',
  'ink',
] as const;

/**
 * Curated high-contrast ink colors rendered onto user screenshots during preview and burn-in.
 * Paired with a 1.8x white outer stroke so marks remain legible on dark, light, or red UIs.
 */
export const ANNOTATION_COLOR_HEX: Record<AnnotationColor, string> = {
  red: '#FF3B30',
  amber: '#F59E0B',
  cobalt: '#2563EB',
  emerald: '#10B981',
  violet: '#8B5CF6',
  ink: '#18181B',
};

export type AnnotationWeight = 'thin' | 'medium' | 'bold';

export const ANNOTATION_WEIGHTS: readonly AnnotationWeight[] = ['thin', 'medium', 'bold'] as const;

export const ANNOTATION_WEIGHT_MULTIPLIER: Record<AnnotationWeight, number> = {
  thin: 0.65,
  medium: 1,
  bold: 1.55,
};

export const ANNOTATION_HALO_STROKE = 'rgba(255, 255, 255, 0.92)';
export const ANNOTATION_TEXT_BADGE_BG = 'rgba(255, 255, 255, 0.96)';
export const ANNOTATION_TEXT_BADGE_FG = '#181818';
export const ANNOTATION_BADGE_FG = '#FFFFFF';

export type AnnotationPoint = { x: number; y: number };

export type ImageAnnotationItem =
  | { id: string; kind: 'freehand'; color: AnnotationColor; weight?: AnnotationWeight; points: AnnotationPoint[] }
  | {
      id: string;
      kind: 'rect';
      color: AnnotationColor;
      weight?: AnnotationWeight;
      x0: number;
      y0: number;
      x1: number;
      y1: number;
    }
  | {
      id: string;
      kind: 'ellipse';
      color: AnnotationColor;
      weight?: AnnotationWeight;
      x0: number;
      y0: number;
      x1: number;
      y1: number;
    }
  | {
      id: string;
      kind: 'line';
      color: AnnotationColor;
      weight?: AnnotationWeight;
      x0: number;
      y0: number;
      x1: number;
      y1: number;
    }
  | {
      id: string;
      kind: 'arrow';
      color: AnnotationColor;
      weight?: AnnotationWeight;
      x0: number;
      y0: number;
      x1: number;
      y1: number;
    }
  | {
      id: string;
      kind: 'badge';
      color: AnnotationColor;
      weight?: AnnotationWeight;
      x: number;
      y: number;
      number: number;
    }
  | { id: string; kind: 'text'; color: AnnotationColor; weight?: AnnotationWeight; x: number; y: number; text: string };

export type ImageCropRegion = {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
};

export type ImageDimensions = {
  width: number;
  height: number;
};

export type DraftAnnotationState = {
  items: ImageAnnotationItem[];
  cropRegion?: ImageCropRegion;
};

export type ImageAnnotationRegion = {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  notes?: string[];
};

export type ImageAnnotationSummary = {
  count: number;
  regions: ImageAnnotationRegion[];
  cropRegion?: ImageCropRegion;
  originalDimensions?: ImageDimensions;
  croppedDimensions?: ImageDimensions;
};

const MAX_ANNOTATION_ITEMS = 64;
const MAX_POINTS_PER_STROKE = 2000;
const MAX_TEXT_LENGTH = 80;
const MAX_BADGE_NUMBER = 99;
const MERGE_GAP_THRESHOLD = 0.02;
const MAX_SUMMARY_REGIONS = 6;
const MAX_IMAGE_DIM = 32_768;

export const DEFAULT_CROP_PADDING_RATIO = 0.12;
export const MIN_CROP_SPAN = 0.04;
const MIN_CROP_MARGIN = 0.03;

export function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

export function round4(value: number): number {
  return Math.round(clamp01(value) * 10_000) / 10_000;
}

export function isAnnotationColor(value: unknown): value is AnnotationColor {
  return (
    value === 'red' ||
    value === 'amber' ||
    value === 'cobalt' ||
    value === 'emerald' ||
    value === 'violet' ||
    value === 'ink'
  );
}

export function isAnnotationWeight(value: unknown): value is AnnotationWeight {
  return value === 'thin' || value === 'medium' || value === 'bold';
}

export function resolveAnnotationWeightMultiplier(weight?: AnnotationWeight): number {
  return ANNOTATION_WEIGHT_MULTIPLIER[weight ?? 'medium'];
}

/**
 * Returns the next auto-increment numbered badge value (`1`, `2`, `3`, ..., clamped to `99`).
 */
export function nextBadgeNumber(items: readonly ImageAnnotationItem[]): number {
  let max = 0;
  for (const item of items) {
    if (item.kind === 'badge' && Number.isInteger(item.number) && item.number > max) {
      max = item.number;
    }
  }
  return Math.min(MAX_BADGE_NUMBER, max + 1);
}

/**
 * Snaps a line endpoint to the nearest 0° / 45° / 90° increment in natural pixel space
 * so Shift-constrained lines look geometrically accurate on any aspect ratio.
 */
export function snapLineEndpoint(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  naturalWidth = 1,
  naturalHeight = 1,
): AnnotationPoint {
  const w = Math.max(1, naturalWidth);
  const h = Math.max(1, naturalHeight);
  const dxPx = (x1 - x0) * w;
  const dyPx = (y1 - y0) * h;
  const distPx = Math.hypot(dxPx, dyPx);
  if (distPx < 1e-6) return { x: round4(x0), y: round4(y0) };
  const angle = Math.atan2(dyPx, dxPx);
  const step = Math.PI / 4;
  const snapped = Math.round(angle / step) * step;
  const sx = x0 + (Math.cos(snapped) * distPx) / w;
  const sy = y0 + (Math.sin(snapped) * distPx) / h;
  return { x: round4(sx), y: round4(sy) };
}

/**
 * Computes aspect-ratio-adaptive stroke widths in natural image pixels so that
 * annotations stay crisp (>= 3px) even after multimodal vision models downscale
 * tall screenshots to a 1568px long edge.
 */
export function computeAdaptiveStrokeWidth(
  naturalWidth: number,
  naturalHeight: number,
  weight: AnnotationWeight = 'medium',
): { primaryWidth: number; outlineWidth: number; arrowHeadLength: number; fontSize: number; badgeRadius: number } {
  const w = Math.max(1, naturalWidth);
  const h = Math.max(1, naturalHeight);
  const shortEdge = Math.min(w, h);
  const longEdge = Math.max(w, h);
  let primary = Math.max(4, Math.min(24, shortEdge * 0.005));
  if (longEdge / shortEdge > 2.6) {
    const tallFloor = Math.min((longEdge / 1568) * 3, shortEdge * 0.02);
    primary = Math.max(primary, tallFloor);
  }
  const scaledPrimary = Math.max(2.5, primary * resolveAnnotationWeightMultiplier(weight));
  const roundedPrimary = Math.round(scaledPrimary * 10) / 10;
  const fontSize = Math.max(14, Math.min(48, Math.round(primary * 3.6)));
  const badgeRadius = Math.max(
    12,
    Math.min(34, Math.round(fontSize * 0.68 * (0.85 + 0.15 * resolveAnnotationWeightMultiplier(weight)))),
  );
  return {
    primaryWidth: roundedPrimary,
    outlineWidth: Math.round(roundedPrimary * 1.8 * 10) / 10,
    arrowHeadLength: Math.max(14, Math.round(roundedPrimary * 4.2)),
    fontSize,
    badgeRadius,
  };
}

/**
 * Normalizes and validates untrusted vector annotation items from UI or IPC.
 */
export function sanitizeAnnotationItems(raw: unknown): ImageAnnotationItem[] {
  if (!Array.isArray(raw)) return [];
  const items: ImageAnnotationItem[] = [];
  for (const entry of raw) {
    if (items.length >= MAX_ANNOTATION_ITEMS) break;
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim().slice(0, 64) : `ann-${items.length + 1}`;
    const color: AnnotationColor = isAnnotationColor(obj.color) ? obj.color : 'red';
    const weight = isAnnotationWeight(obj.weight) && obj.weight !== 'medium' ? obj.weight : undefined;
    const weightField = weight ? { weight } : {};

    if (obj.kind === 'freehand' && Array.isArray(obj.points)) {
      const points: AnnotationPoint[] = [];
      for (const pt of obj.points) {
        if (points.length >= MAX_POINTS_PER_STROKE) break;
        if (!pt || typeof pt !== 'object') continue;
        const p = pt as Record<string, unknown>;
        if (typeof p.x === 'number' && typeof p.y === 'number' && Number.isFinite(p.x) && Number.isFinite(p.y)) {
          points.push({ x: round4(p.x), y: round4(p.y) });
        }
      }
      if (points.length >= 2) {
        items.push({ id, kind: 'freehand', color, ...weightField, points });
      }
    } else if (
      (obj.kind === 'rect' || obj.kind === 'ellipse' || obj.kind === 'line' || obj.kind === 'arrow') &&
      typeof obj.x0 === 'number' &&
      typeof obj.y0 === 'number' &&
      typeof obj.x1 === 'number' &&
      typeof obj.y1 === 'number' &&
      Number.isFinite(obj.x0) &&
      Number.isFinite(obj.y0) &&
      Number.isFinite(obj.x1) &&
      Number.isFinite(obj.y1)
    ) {
      items.push({
        id,
        kind: obj.kind,
        color,
        ...weightField,
        x0: round4(obj.x0),
        y0: round4(obj.y0),
        x1: round4(obj.x1),
        y1: round4(obj.y1),
      });
    } else if (
      obj.kind === 'badge' &&
      typeof obj.x === 'number' &&
      typeof obj.y === 'number' &&
      typeof obj.number === 'number' &&
      Number.isFinite(obj.x) &&
      Number.isFinite(obj.y) &&
      Number.isFinite(obj.number)
    ) {
      const num = Math.max(1, Math.min(MAX_BADGE_NUMBER, Math.round(obj.number)));
      items.push({
        id,
        kind: 'badge',
        color,
        ...weightField,
        x: round4(obj.x),
        y: round4(obj.y),
        number: num,
      });
    } else if (
      obj.kind === 'text' &&
      typeof obj.x === 'number' &&
      typeof obj.y === 'number' &&
      typeof obj.text === 'string' &&
      Number.isFinite(obj.x) &&
      Number.isFinite(obj.y)
    ) {
      const cleanText = obj.text
        .replace(/[\r\n\t]+/g, ' ')
        .trim()
        .slice(0, MAX_TEXT_LENGTH);
      if (cleanText) {
        items.push({
          id,
          kind: 'text',
          color,
          ...weightField,
          x: round4(obj.x),
          y: round4(obj.y),
          text: cleanText,
        });
      }
    }
  }
  return items;
}

type MutableBox = {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  notes: string[];
};

export type NaturalImageSize = {
  naturalWidth: number;
  naturalHeight: number;
};

function isWideVisualCodePoint(cp: number): boolean {
  return (
    cp > 0xffff ||
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6)
  );
}

/**
 * Estimates horizontal text advance in narrow-character units where CJK, fullwidth,
 * and astral emoji glyphs count as 2x ASCII width.
 */
function estimateTextWidthUnits(text: string): number {
  let units = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    units += isWideVisualCodePoint(cp) ? 2 : 1;
  }
  return units;
}

function resolveValidNaturalSize(size?: Partial<NaturalImageSize>): NaturalImageSize | undefined {
  if (
    !size ||
    typeof size.naturalWidth !== 'number' ||
    typeof size.naturalHeight !== 'number' ||
    !Number.isFinite(size.naturalWidth) ||
    !Number.isFinite(size.naturalHeight) ||
    size.naturalWidth <= 0 ||
    size.naturalHeight <= 0
  ) {
    return undefined;
  }
  return { naturalWidth: Math.max(1, size.naturalWidth), naturalHeight: Math.max(1, size.naturalHeight) };
}

function itemToBox(item: ImageAnnotationItem, naturalSize?: Partial<NaturalImageSize>): MutableBox | undefined {
  if (item.kind === 'freehand') {
    if (!item.points.length) return undefined;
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
    return { x0: round4(x0), y0: round4(y0), x1: round4(x1), y1: round4(y1), notes: [] };
  }
  if (item.kind === 'rect' || item.kind === 'ellipse' || item.kind === 'line' || item.kind === 'arrow') {
    return {
      x0: round4(Math.min(item.x0, item.x1)),
      y0: round4(Math.min(item.y0, item.y1)),
      x1: round4(Math.max(item.x0, item.x1)),
      y1: round4(Math.max(item.y0, item.y1)),
      notes: [],
    };
  }
  const dims = resolveValidNaturalSize(naturalSize);
  if (item.kind === 'badge') {
    if (dims) {
      const metrics = computeAdaptiveStrokeWidth(dims.naturalWidth, dims.naturalHeight, item.weight);
      const outerR = metrics.badgeRadius + Math.max(2, metrics.primaryWidth * 0.4);
      const rx = outerR / dims.naturalWidth;
      const ry = outerR / dims.naturalHeight;
      return {
        x0: round4(item.x - rx),
        y0: round4(item.y - ry),
        x1: round4(item.x + rx),
        y1: round4(item.y + ry),
        notes: [`#${item.number}`],
      };
    }
    const half = 0.022;
    return {
      x0: round4(item.x - half),
      y0: round4(item.y - half),
      x1: round4(item.x + half),
      y1: round4(item.y + half),
      notes: [`#${item.number}`],
    };
  }
  // Text anchor: match burn-in rendered pill bounds (accounting for CJK 2x width & padding) so
  // neither long CJK text nor text on small screenshots gets clipped during auto-crop.
  const units = estimateTextWidthUnits(item.text);
  if (dims) {
    const w = dims.naturalWidth;
    const h = dims.naturalHeight;
    const metrics = computeAdaptiveStrokeWidth(w, h, item.weight);
    const fontSize = metrics.fontSize;
    const padX = Math.round(fontSize * 0.55);
    const padY = Math.round(fontSize * 0.32);
    const borderW = Math.max(2, Math.round(metrics.primaryWidth * 0.45));
    const estimatedTextPx = units * fontSize * 0.58;
    const boxW = Math.min(Math.max(1, w - 16), Math.ceil(estimatedTextPx) + padX * 2 + borderW * 2);
    const boxH = Math.min(Math.max(1, h - 16), Math.ceil(fontSize * 1.25) + padY * 2 + borderW * 2);
    const bx = Math.max(8, Math.min(Math.max(8, w - boxW - 8), item.x * w));
    const by = Math.max(8, Math.min(Math.max(8, h - boxH - 8), item.y * h - boxH / 2));
    return {
      x0: round4(bx / w),
      y0: round4(by / h),
      x1: round4((bx + boxW) / w),
      y1: round4((by + boxH) / h),
      notes: [item.text],
    };
  }
  const textW = Math.min(0.65, Math.max(0.03, units * 0.0085));
  const halfH = 0.025;
  return {
    x0: round4(item.x - Math.min(0.036, textW * 0.2)),
    y0: round4(item.y - halfH),
    x1: round4(item.x + textW),
    y1: round4(item.y + halfH),
    notes: [item.text],
  };
}

function boxesWithinGap(a: MutableBox, b: MutableBox, gap: number): boolean {
  const dx = Math.max(0, Math.max(a.x0 - b.x1, b.x0 - a.x1));
  const dy = Math.max(0, Math.max(a.y0 - b.y1, b.y0 - a.y1));
  return dx <= gap && dy <= gap;
}

/**
 * Validates and normalizes an optional crop region in normalized `[0..1]` original-image coordinates.
 */
export function sanitizeCropRegion(raw: unknown): ImageCropRegion | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (
    typeof r.x0 !== 'number' ||
    typeof r.y0 !== 'number' ||
    typeof r.x1 !== 'number' ||
    typeof r.y1 !== 'number' ||
    !Number.isFinite(r.x0) ||
    !Number.isFinite(r.y0) ||
    !Number.isFinite(r.x1) ||
    !Number.isFinite(r.y1)
  ) {
    return undefined;
  }
  const x0 = round4(Math.min(r.x0, r.x1));
  const y0 = round4(Math.min(r.y0, r.y1));
  const x1 = round4(Math.max(r.x0, r.x1));
  const y1 = round4(Math.max(r.y0, r.y1));
  if (x1 - x0 < 0.01 || y1 - y0 < 0.01) return undefined;
  return { x0, y0, x1, y1 };
}

/**
 * Returns true when `cropRegion` represents a meaningful sub-region smaller than the full image.
 */
export function isSubImageCrop(cropRegion: ImageCropRegion | undefined): cropRegion is ImageCropRegion {
  if (!cropRegion) return false;
  return !(cropRegion.x0 <= 0.001 && cropRegion.y0 <= 0.001 && cropRegion.x1 >= 0.999 && cropRegion.y1 >= 0.999);
}

/**
 * Computes a tight bounding box around all annotation items expanded by `paddingRatio` (default 12%)
 * and clamped inside `[0..1]`, enforcing `MIN_CROP_SPAN` along both axes.
 */
export function computeAutoCropRegion(
  items: readonly ImageAnnotationItem[],
  paddingRatioOrOptions:
    | number
    | { paddingRatio?: number; naturalWidth?: number; naturalHeight?: number } = DEFAULT_CROP_PADDING_RATIO,
  dimensions?: Partial<NaturalImageSize>,
): ImageCropRegion | undefined {
  const paddingRatio =
    typeof paddingRatioOrOptions === 'number'
      ? paddingRatioOrOptions
      : (paddingRatioOrOptions.paddingRatio ?? DEFAULT_CROP_PADDING_RATIO);
  const naturalSize =
    dimensions ??
    (typeof paddingRatioOrOptions === 'object'
      ? { naturalWidth: paddingRatioOrOptions.naturalWidth, naturalHeight: paddingRatioOrOptions.naturalHeight }
      : undefined);

  let x0 = 1;
  let y0 = 1;
  let x1 = 0;
  let y1 = 0;
  let found = false;
  for (const item of items) {
    const box = itemToBox(item, naturalSize);
    if (!box) continue;
    found = true;
    if (box.x0 < x0) x0 = box.x0;
    if (box.y0 < y0) y0 = box.y0;
    if (box.x1 > x1) x1 = box.x1;
    if (box.y1 > y1) y1 = box.y1;
  }
  if (!found) return undefined;

  const safeRatio = Number.isFinite(paddingRatio)
    ? Math.max(0, Math.min(0.5, paddingRatio))
    : DEFAULT_CROP_PADDING_RATIO;
  const spanX = Math.max(MIN_CROP_SPAN, x1 - x0);
  const spanY = Math.max(MIN_CROP_SPAN, y1 - y0);
  const padX = Math.max(spanX * safeRatio, MIN_CROP_MARGIN);
  const padY = Math.max(spanY * safeRatio, MIN_CROP_MARGIN);

  let cx0 = clamp01(x0 - padX);
  let cy0 = clamp01(y0 - padY);
  let cx1 = clamp01(x1 + padX);
  let cy1 = clamp01(y1 + padY);

  if (cx1 - cx0 < MIN_CROP_SPAN) {
    const mid = (cx0 + cx1) / 2;
    cx0 = clamp01(mid - MIN_CROP_SPAN / 2);
    cx1 = clamp01(cx0 + MIN_CROP_SPAN);
    cx0 = clamp01(cx1 - MIN_CROP_SPAN);
  }
  if (cy1 - cy0 < MIN_CROP_SPAN) {
    const mid = (cy0 + cy1) / 2;
    cy0 = clamp01(mid - MIN_CROP_SPAN / 2);
    cy1 = clamp01(cy0 + MIN_CROP_SPAN);
    cy0 = clamp01(cy1 - MIN_CROP_SPAN);
  }

  return { x0: round4(cx0), y0: round4(cy0), x1: round4(cx1), y1: round4(cy1) };
}

/**
 * Converts a normalized crop region into clamped integer pixel bounds for natural image burn-in.
 */
export function computeCropPixelRect(
  naturalWidth: number,
  naturalHeight: number,
  cropRegion: ImageCropRegion,
): { sx: number; sy: number; sw: number; sh: number } {
  const w = Math.max(1, Math.round(naturalWidth));
  const h = Math.max(1, Math.round(naturalHeight));
  const minPxW = Math.min(w, 16);
  const minPxH = Math.min(h, 16);

  let sx = Math.max(0, Math.min(w - minPxW, Math.floor(clamp01(cropRegion.x0) * w)));
  let sy = Math.max(0, Math.min(h - minPxH, Math.floor(clamp01(cropRegion.y0) * h)));
  const ex = Math.max(sx + minPxW, Math.min(w, Math.ceil(clamp01(cropRegion.x1) * w)));
  const ey = Math.max(sy + minPxH, Math.min(h, Math.ceil(clamp01(cropRegion.y1) * h)));
  const sw = Math.max(minPxW, Math.min(w - sx, ex - sx));
  const sh = Math.max(minPxH, Math.min(h - sy, ey - sy));
  if (sx + sw > w) sx = Math.max(0, w - sw);
  if (sy + sh > h) sy = Math.max(0, h - sh);
  return { sx, sy, sw, sh };
}

function sanitizeImageDimensions(raw: unknown): ImageDimensions | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.width !== 'number' ||
    typeof obj.height !== 'number' ||
    !Number.isInteger(obj.width) ||
    !Number.isInteger(obj.height) ||
    obj.width < 1 ||
    obj.height < 1 ||
    obj.width > MAX_IMAGE_DIM ||
    obj.height > MAX_IMAGE_DIM
  ) {
    return undefined;
  }
  return { width: obj.width, height: obj.height };
}

/**
 * Clusters nearby annotations (gap < 0.02) into merged bounding boxes, keeping up to 6
 * highest-area regions ordered top-to-bottom then left-to-right.
 */
export function summarizeAnnotationRegions(
  items: ImageAnnotationItem[],
  options?: {
    cropRegion?: ImageCropRegion;
    originalDimensions?: ImageDimensions;
    croppedDimensions?: ImageDimensions;
  },
): ImageAnnotationSummary {
  const safeOrig = sanitizeImageDimensions(options?.originalDimensions);
  const naturalSize = safeOrig ? { naturalWidth: safeOrig.width, naturalHeight: safeOrig.height } : undefined;
  const boxes: MutableBox[] = [];
  for (const item of items) {
    const box = itemToBox(item, naturalSize);
    if (box) boxes.push(box);
  }
  const safeCrop = sanitizeCropRegion(options?.cropRegion);
  const safeCropped = sanitizeImageDimensions(options?.croppedDimensions);
  const cropMeta =
    safeCrop && isSubImageCrop(safeCrop)
      ? {
          cropRegion: safeCrop,
          ...(safeOrig ? { originalDimensions: safeOrig } : {}),
          ...(safeCropped ? { croppedDimensions: safeCropped } : {}),
        }
      : {};

  if (!boxes.length) return { count: 0, regions: [], ...cropMeta };

  let merged = true;
  while (merged) {
    merged = false;
    for (let i = 0; i < boxes.length && !merged; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        if (boxesWithinGap(boxes[i]!, boxes[j]!, MERGE_GAP_THRESHOLD)) {
          const a = boxes[i]!;
          const b = boxes[j]!;
          a.x0 = round4(Math.min(a.x0, b.x0));
          a.y0 = round4(Math.min(a.y0, b.y0));
          a.x1 = round4(Math.max(a.x1, b.x1));
          a.y1 = round4(Math.max(a.y1, b.y1));
          for (const note of b.notes) {
            if (!a.notes.includes(note)) a.notes.push(note);
          }
          boxes.splice(j, 1);
          merged = true;
          break;
        }
      }
    }
  }

  // Keep the 6 largest regions (prioritizing annotated regions with notes on ties), then sort reading-order.
  const ranked = [...boxes]
    .sort((a, b) => {
      const areaA = Math.max(0.0001, (a.x1 - a.x0) * (a.y1 - a.y0));
      const areaB = Math.max(0.0001, (b.x1 - b.x0) * (b.y1 - b.y0));
      if (areaB !== areaA) return areaB - areaA;
      return b.notes.length - a.notes.length;
    })
    .slice(0, MAX_SUMMARY_REGIONS);

  ranked.sort((a, b) => {
    if (Math.abs(a.y0 - b.y0) > 0.03) return a.y0 - b.y0;
    return a.x0 - b.x0;
  });

  return {
    count: items.length,
    regions: ranked.map((box) => ({
      x0: box.x0,
      y0: box.y0,
      x1: box.x1,
      y1: box.y1,
      ...(box.notes.length ? { notes: box.notes.slice(0, 4) } : {}),
    })),
    ...cropMeta,
  };
}

/**
 * Validates a persisted or IPC-supplied ImageAnnotationSummary.
 */
export function sanitizeAnnotationSummary(raw: unknown): ImageAnnotationSummary | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const count =
    typeof obj.count === 'number' && Number.isInteger(obj.count) && obj.count >= 0
      ? Math.min(MAX_ANNOTATION_ITEMS, obj.count)
      : undefined;
  const cropRegion = sanitizeCropRegion(obj.cropRegion);
  const validSubCrop = isSubImageCrop(cropRegion) ? cropRegion : undefined;
  if (count === undefined || (count === 0 && !validSubCrop) || !Array.isArray(obj.regions)) return undefined;

  const regions: ImageAnnotationRegion[] = [];
  for (const entry of obj.regions) {
    if (regions.length >= MAX_SUMMARY_REGIONS) break;
    if (!entry || typeof entry !== 'object') continue;
    const r = entry as Record<string, unknown>;
    if (typeof r.x0 !== 'number' || typeof r.y0 !== 'number' || typeof r.x1 !== 'number' || typeof r.y1 !== 'number') {
      continue;
    }
    const notes = Array.isArray(r.notes)
      ? r.notes
          .filter((n): n is string => typeof n === 'string' && n.trim().length > 0)
          .map((n) =>
            n
              .replace(/[\r\n\t]+/g, ' ')
              .trim()
              .slice(0, MAX_TEXT_LENGTH),
          )
          .slice(0, 4)
      : undefined;
    regions.push({
      x0: round4(Math.min(r.x0, r.x1)),
      y0: round4(Math.min(r.y0, r.y1)),
      x1: round4(Math.max(r.x0, r.x1)),
      y1: round4(Math.max(r.y0, r.y1)),
      ...(notes?.length ? { notes } : {}),
    });
  }
  if (!regions.length && !validSubCrop) return undefined;

  const originalDimensions = sanitizeImageDimensions(obj.originalDimensions);
  const croppedDimensions = sanitizeImageDimensions(obj.croppedDimensions);

  return {
    count,
    regions,
    ...(validSubCrop ? { cropRegion: validSubCrop } : {}),
    ...(validSubCrop && originalDimensions ? { originalDimensions } : {}),
    ...(validSubCrop && croppedDimensions ? { croppedDimensions } : {}),
  };
}

/**
 * Formats a concise coordinate summary injected right beside the image in `resolveForPrompt`
 * so multimodal models can anchor accurately to user-marked areas on dense UI screenshots.
 * When a regional crop is active, includes normalized original-image coordinates and dimensions.
 */
export function formatAnnotationPromptHint(fileName: string, summary: ImageAnnotationSummary): string {
  const safeName =
    fileName
      .replace(/[\r\n"]/g, ' ')
      .trim()
      .slice(0, 120) || 'image';

  const crop = isSubImageCrop(summary.cropRegion) ? summary.cropRegion : undefined;
  if (!summary.regions.length && !crop) return '';

  const regionDescriptions = summary.regions.map((region, idx) => {
    const coords = `x ${region.x0.toFixed(2)}-${region.x1.toFixed(2)}, y ${region.y0.toFixed(2)}-${region.y1.toFixed(2)}`;
    const noteText = region.notes?.length
      ? `, note: ${region.notes.map((n) => `"${n.replace(/"/g, "'")}"`).join('; ')}`
      : '';
    return `#${idx + 1} (${coords}${noteText})`;
  });
  const regionWord = summary.regions.length === 1 ? 'region' : 'regions';

  if (!crop) {
    return `[Annotated image "${safeName}": ${summary.regions.length} user-marked ${regionWord} (normalized 0..1) — ${regionDescriptions.join(', ')}]`;
  }

  const origDim = summary.originalDimensions
    ? `original ${summary.originalDimensions.width}x${summary.originalDimensions.height} `
    : '';
  const croppedDim = summary.croppedDimensions
    ? ` -> ${summary.croppedDimensions.width}x${summary.croppedDimensions.height}px`
    : '';
  const cropClause = `cropped from ${origDim}at x ${crop.x0.toFixed(2)}-${crop.x1.toFixed(2)}, y ${crop.y0.toFixed(2)}-${crop.y1.toFixed(2)}${croppedDim}`;

  if (!summary.regions.length) {
    return `[Annotated image "${safeName}" (${cropClause})]`;
  }

  return `[Annotated image "${safeName}" (${cropClause}): ${summary.regions.length} user-marked ${regionWord} (normalized 0..1 on original) — ${regionDescriptions.join(', ')}]`;
}
