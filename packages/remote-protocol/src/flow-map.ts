/**
 * Pure shared contracts and parsers for bounded DAG Flow `map` batch nodes.
 * Zero Node built-in imports so Host, Desktop, and Mobile share a single source of truth.
 */

export const FLOW_MAP_MAX_ITEMS = 50;
export const FLOW_MAP_DEFAULT_MAX_ITEMS = 50;
export const FLOW_MAP_MIN_CONCURRENCY = 1;
export const FLOW_MAP_DEFAULT_CONCURRENCY = 2;
export const FLOW_MAP_MAX_CONCURRENCY = 4;
export const FLOW_MAP_MAX_ITEM_RETRIES = 2;
export const FLOW_MAP_MAX_GLOB_LENGTH = 256;

export type FlowMapSource =
  | { kind: 'upstream_array'; field?: string; fromStepId?: string }
  | { kind: 'project_glob'; glob: string; baseDir?: string };

export type FlowMapErrorPolicy = 'continue_on_error' | 'fail_fast';

export interface FlowMapItemStatus {
  index: number;
  label: string;
  status: 'pending' | 'running' | 'succeeded' | 'failed' | 'skipped' | 'cancelled';
  durationMs?: number;
  retries?: number;
  error?: string;
}

export interface FlowMapProgress {
  total: number;
  completed: number;
  succeeded: number;
  failed: number;
  skipped: number;
  running: number;
  concurrency: number;
  errorPolicy: FlowMapErrorPolicy;
  items?: FlowMapItemStatus[];
}

const UNSAFE_MAP_ABS_PATH_RE = /^(?:[\\/]|[a-zA-Z]:)/;

/**
 * Validates that a relative `project_glob` pattern or `baseDir` is non-empty,
 * within `FLOW_MAP_MAX_GLOB_LENGTH`, and contains no absolute prefixes,
 * parent directory traversals (`..`), or control characters (`\0`, `\r`, `\n`).
 */
export function isSafeFlowMapRelPath(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > FLOW_MAP_MAX_GLOB_LENGTH) return false;
  if (/[\0\r\n]/.test(trimmed)) return false;
  if (UNSAFE_MAP_ABS_PATH_RE.test(trimmed)) return false;
  const segments = trimmed.replace(/\\/g, '/').split('/');
  if (segments.some((seg) => seg === '..')) return false;
  return true;
}

/**
 * Extracts the last valid JSON array from a fenced code block, raw text, or trailing array slice.
 */
export function extractLastJsonArray(text: string): unknown[] | null {
  const fenced = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
  for (let i = fenced.length - 1; i >= 0; i--) {
    const candidate = fenced[i]?.[1]?.trim();
    if (!candidate) continue;
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (Array.isArray(parsed)) return parsed;
    } catch {
      // continue searching
    }
  }
  const trimmed = text.trim();
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) return parsed;
    } catch {
      // fall through
    }
  }
  const lastClose = text.lastIndexOf(']');
  if (lastClose < 0) return null;
  for (let i = lastClose; i >= 0; i--) {
    if (text[i] !== '[') continue;
    try {
      const parsed = JSON.parse(text.slice(i, lastClose + 1)) as unknown;
      if (Array.isArray(parsed)) return parsed;
    } catch {
      // keep walking back
    }
  }
  return null;
}
