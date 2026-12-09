export type InlineChartType = 'bar' | 'line' | 'area' | 'pie' | 'donut';

export interface InlineChartSeries {
  name: string;
  values: number[];
}

export interface InlineChartSpec {
  type: InlineChartType;
  title?: string;
  unit?: string;
  labels: string[];
  series: InlineChartSeries[];
}

const VALID_TYPES = new Set<InlineChartType>(['bar', 'line', 'area', 'pie', 'donut']);
const MAX_POINTS = 48;
const MAX_SERIES = 6;

function finiteNumber(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return value;
}

function cleanLabel(value: unknown, fallback: string): string {
  if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 48);
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return fallback;
}

/**
 * Parses and validates an inline Markdown `chart` / `chart-json` code fence payload.
 * Accepts either:
 *   1) `{ type, title?, unit?, data: [{ label, value }] }`
 *   2) `{ type, title?, unit?, labels: string[], series: [{ name, values: number[] }] }`
 * Returns `null` on invalid or out-of-bounds input so callers can safely fall back to raw JSON.
 */
export function parseInlineChartSpec(raw: string): InlineChartSpec | null {
  if (!raw || raw.length > 32_000) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;

  const rawType = typeof obj.type === 'string' ? obj.type.trim().toLowerCase() : 'bar';
  if (!VALID_TYPES.has(rawType as InlineChartType)) return null;
  const type = rawType as InlineChartType;

  const title = typeof obj.title === 'string' && obj.title.trim() ? obj.title.trim().slice(0, 120) : undefined;
  const unit = typeof obj.unit === 'string' && obj.unit.trim() ? obj.unit.trim().slice(0, 24) : undefined;

  // Format A: single-series `data: [{ label/name, value }]`
  if (Array.isArray(obj.data) && obj.data.length > 0) {
    const slice = obj.data.slice(0, MAX_POINTS);
    const labels: string[] = [];
    const values: number[] = [];
    for (let i = 0; i < slice.length; i++) {
      const item = slice[i];
      if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
      const rec = item as Record<string, unknown>;
      const num = finiteNumber(rec.value ?? rec.y ?? rec.count);
      if (num === null) return null;
      labels.push(cleanLabel(rec.label ?? rec.name ?? rec.x, `#${i + 1}`));
      values.push(num);
    }
    if ((type === 'pie' || type === 'donut') && values.every((v) => v <= 0)) return null;
    const seriesName =
      typeof obj.seriesName === 'string' && obj.seriesName.trim()
        ? obj.seriesName.trim().slice(0, 48)
        : (title ?? 'Value');
    return { type, title, unit, labels, series: [{ name: seriesName, values }] };
  }

  // Format B: multi-series `{ labels: [...], series: [{ name, values: [...] }] }`
  if (Array.isArray(obj.labels) && obj.labels.length > 0 && Array.isArray(obj.series) && obj.series.length > 0) {
    const labels = obj.labels.slice(0, MAX_POINTS).map((item, idx) => cleanLabel(item, `#${idx + 1}`));
    const series: InlineChartSeries[] = [];
    for (let s = 0; s < Math.min(obj.series.length, MAX_SERIES); s++) {
      const item = obj.series[s];
      if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
      const rec = item as Record<string, unknown>;
      if (!Array.isArray(rec.values) || rec.values.length === 0) return null;
      const values: number[] = [];
      for (let i = 0; i < labels.length; i++) {
        const num = finiteNumber(rec.values[i] ?? 0);
        if (num === null) return null;
        values.push(num);
      }
      series.push({
        name: cleanLabel(rec.name, `Series ${s + 1}`),
        values,
      });
    }
    if ((type === 'pie' || type === 'donut') && series[0]!.values.every((v) => v <= 0)) return null;
    return { type, title, unit, labels, series };
  }

  return null;
}

export function formatChartValue(value: number, unit?: string): string {
  const abs = Math.abs(value);
  let formatted: string;
  if (abs >= 1_000_000) formatted = `${(value / 1_000_000).toFixed(1)}M`;
  else if (abs >= 10_000) formatted = `${(value / 1_000).toFixed(1)}K`;
  else if (Number.isInteger(value)) formatted = String(value);
  else formatted = value.toFixed(2).replace(/\.?0+$/, '');
  return unit ? `${formatted}${unit}` : formatted;
}
