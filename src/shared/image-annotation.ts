/**
 * Non-destructive vector image annotation model, adaptive stroke width calculation,
 * spatial region clustering, and multimodal prompt hint formatting.
 *
 * Pure module with zero DOM dependencies so main process, renderer, and unit tests
 * share identical geometry and sanitization rules.
 */

export type AnnotationColor = 'red' | 'amber' | 'cobalt';

export const ANNOTATION_COLORS: readonly AnnotationColor[] = ['red', 'amber', 'cobalt'] as const;

/**
 * High-contrast ink colors rendered onto user screenshots during preview and burn-in.
 * Paired with a 1.8x white outer stroke so marks remain legible on dark, light, or red UIs.
 */
export const ANNOTATION_COLOR_HEX: Record<AnnotationColor, string> = {
  red: '#FF3B30',
  amber: '#F59E0B',
  cobalt: '#2563EB',
};

export const ANNOTATION_HALO_STROKE = 'rgba(255, 255, 255, 0.92)';
export const ANNOTATION_TEXT_BADGE_BG = 'rgba(255, 255, 255, 0.96)';
export const ANNOTATION_TEXT_BADGE_FG = '#181818';

export type AnnotationPoint = { x: number; y: number };

export type ImageAnnotationItem =
  | { id: string; kind: 'freehand'; color: AnnotationColor; points: AnnotationPoint[] }
  | { id: string; kind: 'rect'; color: AnnotationColor; x0: number; y0: number; x1: number; y1: number }
  | { id: string; kind: 'arrow'; color: AnnotationColor; x0: number; y0: number; x1: number; y1: number }
  | { id: string; kind: 'text'; color: AnnotationColor; x: number; y: number; text: string };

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
};

const MAX_ANNOTATION_ITEMS = 64;
const MAX_POINTS_PER_STROKE = 2000;
const MAX_TEXT_LENGTH = 80;
const MERGE_GAP_THRESHOLD = 0.02;
const MAX_SUMMARY_REGIONS = 6;

export function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

export function round4(value: number): number {
  return Math.round(clamp01(value) * 10_000) / 10_000;
}

function isAnnotationColor(value: unknown): value is AnnotationColor {
  return value === 'red' || value === 'amber' || value === 'cobalt';
}

/**
 * Computes aspect-ratio-adaptive stroke widths in natural image pixels so that
 * annotations stay crisp (>= 3px) even after multimodal vision models downscale
 * tall screenshots to a 1568px long edge.
 */
export function computeAdaptiveStrokeWidth(
  naturalWidth: number,
  naturalHeight: number,
): { primaryWidth: number; outlineWidth: number; arrowHeadLength: number; fontSize: number } {
  const w = Math.max(1, naturalWidth);
  const h = Math.max(1, naturalHeight);
  const shortEdge = Math.min(w, h);
  const longEdge = Math.max(w, h);
  let primary = Math.max(4, Math.min(24, shortEdge * 0.005));
  if (longEdge / shortEdge > 2.6) {
    const tallFloor = Math.min((longEdge / 1568) * 3, shortEdge * 0.02);
    primary = Math.max(primary, tallFloor);
  }
  const roundedPrimary = Math.round(primary * 10) / 10;
  return {
    primaryWidth: roundedPrimary,
    outlineWidth: Math.round(roundedPrimary * 1.8 * 10) / 10,
    arrowHeadLength: Math.max(14, Math.round(roundedPrimary * 4.2)),
    fontSize: Math.max(14, Math.min(48, Math.round(roundedPrimary * 3.6))),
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
        items.push({ id, kind: 'freehand', color, points });
      }
    } else if (
      (obj.kind === 'rect' || obj.kind === 'arrow') &&
      typeof obj.x0 === 'number' &&
      typeof obj.y0 === 'number' &&
      typeof obj.x1 === 'number' &&
      typeof obj.y1 === 'number'
    ) {
      items.push({
        id,
        kind: obj.kind,
        color,
        x0: round4(obj.x0),
        y0: round4(obj.y0),
        x1: round4(obj.x1),
        y1: round4(obj.y1),
      });
    } else if (
      obj.kind === 'text' &&
      typeof obj.x === 'number' &&
      typeof obj.y === 'number' &&
      typeof obj.text === 'string'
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

function itemToBox(item: ImageAnnotationItem): MutableBox | undefined {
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
  if (item.kind === 'rect' || item.kind === 'arrow') {
    return {
      x0: round4(Math.min(item.x0, item.x1)),
      y0: round4(Math.min(item.y0, item.y1)),
      x1: round4(Math.max(item.x0, item.x1)),
      y1: round4(Math.max(item.y0, item.y1)),
      notes: [],
    };
  }
  // Text anchor gets a small normalized footprint so adjacent strokes merge with it cleanly.
  const halfW = Math.min(0.18, Math.max(0.03, item.text.length * 0.008));
  const halfH = 0.025;
  return {
    x0: round4(item.x - halfW * 0.2),
    y0: round4(item.y - halfH),
    x1: round4(item.x + halfW),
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
 * Clusters nearby annotations (gap < 0.02) into merged bounding boxes, keeping up to 6
 * highest-area regions ordered top-to-bottom then left-to-right.
 */
export function summarizeAnnotationRegions(items: ImageAnnotationItem[]): ImageAnnotationSummary {
  const boxes: MutableBox[] = [];
  for (const item of items) {
    const box = itemToBox(item);
    if (box) boxes.push(box);
  }
  if (!boxes.length) return { count: 0, regions: [] };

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
  };
}

/**
 * Validates a persisted or IPC-supplied ImageAnnotationSummary.
 */
export function sanitizeAnnotationSummary(raw: unknown): ImageAnnotationSummary | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const count =
    typeof obj.count === 'number' && Number.isInteger(obj.count) && obj.count > 0
      ? Math.min(MAX_ANNOTATION_ITEMS, obj.count)
      : undefined;
  if (!count || !Array.isArray(obj.regions)) return undefined;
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
      ...(notes && notes.length ? { notes } : {}),
    });
  }
  if (!regions.length) return undefined;
  return { count, regions };
}

/**
 * Formats a concise coordinate summary injected right beside the image in `resolveForPrompt`
 * so multimodal models can anchor accurately to user-marked areas on dense UI screenshots.
 */
export function formatAnnotationPromptHint(fileName: string, summary: ImageAnnotationSummary): string {
  if (!summary.regions.length) return '';
  const safeName =
    fileName
      .replace(/[\r\n"]/g, ' ')
      .trim()
      .slice(0, 120) || 'image';
  const regionDescriptions = summary.regions.map((region, idx) => {
    const coords = `x ${region.x0.toFixed(2)}-${region.x1.toFixed(2)}, y ${region.y0.toFixed(2)}-${region.y1.toFixed(2)}`;
    const noteText = region.notes?.length
      ? `, note: ${region.notes.map((n) => `"${n.replace(/"/g, "'")}"`).join('; ')}`
      : '';
    return `#${idx + 1} (${coords}${noteText})`;
  });
  const regionWord = summary.regions.length === 1 ? 'region' : 'regions';
  return `[Annotated image "${safeName}": ${summary.regions.length} user-marked ${regionWord} (normalized 0..1) — ${regionDescriptions.join(', ')}]`;
}
