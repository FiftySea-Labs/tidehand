/**
 * Safe multi-term FTS5 trigram query parser, date/numeric range filter evaluator,
 * and history timestamp bound parser shared across SQLite FTS, project search,
 * memory retrieval, and session history lookup.
 */

export const MAX_FTS_QUERY_CHARS = 200;
export const MAX_FTS_QUERY_TERMS = 8;

export interface ParsedFtsQuery {
  /** Normalized terms >= 3 Unicode code points suitable for FTS5 trigram MATCH. */
  trigramTerms: string[];
  /** Normalized terms of 1-2 Unicode code points filtered via case-insensitive `instr()`. */
  shortTerms: string[];
  /** All parsed terms in order (deduplicated case-insensitively), capped at MAX_FTS_QUERY_TERMS. */
  allTerms: string[];
}

/**
 * Splits a raw user query into explicit `"quoted phrases"` and whitespace-separated terms.
 * Whitespace-separated terms combine with logical AND; quoted phrases stay contiguous.
 */
export function parseFtsQuery(rawQuery: string): ParsedFtsQuery {
  const trimmed = rawQuery.trim();
  if (!trimmed || trimmed.length > MAX_FTS_QUERY_CHARS) {
    return { trigramTerms: [], shortTerms: [], allTerms: [] };
  }

  const trigramTerms: string[] = [];
  const shortTerms: string[] = [];
  const allTerms: string[] = [];
  const seen = new Set<string>();

  const rawTokens = trimmed.match(/"[^"]*"|\S+/g) ?? [];
  for (const rawTok of rawTokens) {
    const unwrapped = rawTok.startsWith('"') && rawTok.endsWith('"') ? rawTok.slice(1, -1) : rawTok;
    const clean = unwrapped.replace(/\s+/g, ' ').trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    allTerms.push(clean);
    if (Array.from(clean).length >= 3) {
      trigramTerms.push(clean);
    } else {
      shortTerms.push(clean);
    }
    if (allTerms.length >= MAX_FTS_QUERY_TERMS) break;
  }

  return { trigramTerms, shortTerms, allTerms };
}

/**
 * Builds an FTS5 `MATCH` expression safely quoting every trigram term and joining with `AND`.
 */
export function buildFts5MatchExpr(trigramTerms: readonly string[]): string {
  return trigramTerms.map((term) => `"${term.replaceAll('"', '""')}"`).join(' AND ');
}

/**
 * Case-insensitive substring check verifying that every term is present in `haystack`.
 */
export function matchesAllTerms(haystack: string, terms: readonly string[]): boolean {
  if (terms.length === 0) return false;
  const lower = haystack.toLowerCase();
  return terms.every((term) => lower.includes(term.toLowerCase()));
}

/**
 * Finds the earliest index of any parsed term inside `haystack` (case-insensitive).
 */
export function findFirstTermIndex(haystack: string, terms: readonly string[]): { index: number; term: string } {
  const lower = haystack.toLowerCase();
  let bestIndex = -1;
  let bestTerm = '';
  for (const term of terms) {
    if (!term) continue;
    const idx = lower.indexOf(term.toLowerCase());
    if (idx >= 0 && (bestIndex < 0 || idx < bestIndex)) {
      bestIndex = idx;
      bestTerm = term;
    }
  }
  return { index: bestIndex, term: bestTerm };
}

// ---------------------------------------------------------------------------
// Date & numeric comparison / range filters (e.g. `2026-01..2026-03`, `>=2024`)
// ---------------------------------------------------------------------------

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/**
 * Normalizes a `YYYY`, `YYYY-MM`, or `YYYY-MM-DD` date literal into a canonical `YYYY-MM-DD`
 * boundary string (`start` expands partial dates to first day; `end` expands to last day).
 */
export function normalizeDateBoundary(raw: string, bound: 'start' | 'end'): string | undefined {
  const trimmed = raw.trim();
  const full = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (full) {
    const y = Number(full[1]);
    const m = Number(full[2]);
    const d = Number(full[3]);
    if (m < 1 || m > 12 || d < 1 || d > daysInMonth(y, m)) return undefined;
    return `${full[1]}-${full[2]}-${full[3]}`;
  }
  const ym = /^(\d{4})-(\d{2})$/.exec(trimmed);
  if (ym) {
    const y = Number(ym[1]);
    const m = Number(ym[2]);
    if (m < 1 || m > 12) return undefined;
    return bound === 'start' ? `${ym[1]}-${ym[2]}-01` : `${ym[1]}-${ym[2]}-${pad2(daysInMonth(y, m))}`;
  }
  const yOnly = /^(\d{4})$/.exec(trimmed);
  if (yOnly) {
    return bound === 'start' ? `${yOnly[1]}-01-01` : `${yOnly[1]}-12-31`;
  }
  return undefined;
}

/**
 * Extracts a canonical `YYYY-MM-DD` prefix from a date-like string or Date timestamp.
 */
export function extractIsoDateDay(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    // Handle 4-digit YAML integer years (e.g. `year: 2026`) distinctly from epoch timestamps.
    if (Number.isInteger(value) && value >= 1900 && value <= 2999) {
      return `${value}-01-01`;
    }
    if (value < 1e11) return undefined;
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return undefined;
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  const isoMatch = /^(\d{4}-\d{2}-\d{2})/.exec(trimmed);
  if (isoMatch?.[1]) return normalizeDateBoundary(isoMatch[1], 'start');
  const ymMatch = /^(\d{4}-\d{2})$/.exec(trimmed);
  if (ymMatch?.[1]) return normalizeDateBoundary(ymMatch[1], 'start');
  const yMatch = /^(\d{4})$/.exec(trimmed);
  if (yMatch?.[1]) return normalizeDateBoundary(yMatch[1], 'start');
  return undefined;
}

export type ParsedRangeCondition =
  | { kind: 'date_range'; min?: string; max?: string; minInclusive: boolean; maxInclusive: boolean }
  | { kind: 'num_range'; min?: number; max?: number; minInclusive: boolean; maxInclusive: boolean };

/**
 * Parses filter expressions such as `2026-01..2026-03`, `>=2026-01-01`, `<=2025-12-31`,
 * `2026-03` (for date keys), `2022..2026`, `>=2024`, or `>3000`.
 * Returns `undefined` if the expression is a plain text substring match.
 */
export function parseRangeFilterExpr(raw: string, preferDate = false): ParsedRangeCondition | undefined {
  const expr = raw.trim();
  if (!expr) return undefined;

  // Closed or half-open range `a..b`
  const dots = expr.indexOf('..');
  if (dots >= 0) {
    const left = expr.slice(0, dots).trim();
    const right = expr.slice(dots + 2).trim();
    if (!left && !right) return undefined;

    const leftDate = left ? normalizeDateBoundary(left, 'start') : undefined;
    const rightDate = right ? normalizeDateBoundary(right, 'end') : undefined;
    const looksLikeDate =
      preferDate || (left.includes('-') && leftDate !== undefined) || (right.includes('-') && rightDate !== undefined);
    if (looksLikeDate && (!left || leftDate) && (!right || rightDate)) {
      return {
        kind: 'date_range',
        ...(leftDate ? { min: leftDate } : {}),
        ...(rightDate ? { max: rightDate } : {}),
        minInclusive: true,
        maxInclusive: true,
      };
    }

    const leftNum = left ? Number(left) : undefined;
    const rightNum = right ? Number(right) : undefined;
    if ((!left || Number.isFinite(leftNum)) && (!right || Number.isFinite(rightNum))) {
      return {
        kind: 'num_range',
        ...(leftNum !== undefined ? { min: leftNum } : {}),
        ...(rightNum !== undefined ? { max: rightNum } : {}),
        minInclusive: true,
        maxInclusive: true,
      };
    }
    return undefined;
  }

  // Comparison operators `>=`, `<=`, `>`, `<`
  const opMatch = /^(>=|<=|>|<)(.+)$/.exec(expr);
  if (opMatch) {
    const op = opMatch[1]!;
    const operand = opMatch[2]!.trim();
    if (!operand) return undefined;
    const isLower = op === '>=' || op === '>';
    const inclusive = op === '>=' || op === '<=';

    const dateVal = normalizeDateBoundary(
      operand,
      isLower ? (inclusive ? 'start' : 'end') : inclusive ? 'end' : 'start',
    );
    if (dateVal && (preferDate || operand.includes('-'))) {
      return {
        kind: 'date_range',
        ...(isLower ? { min: dateVal } : { max: dateVal }),
        minInclusive: inclusive,
        maxInclusive: inclusive,
      };
    }
    const numVal = Number(operand);
    if (Number.isFinite(numVal)) {
      return {
        kind: 'num_range',
        ...(isLower ? { min: numVal } : { max: numVal }),
        minInclusive: inclusive,
        maxInclusive: inclusive,
      };
    }
    return undefined;
  }

  // Exact partial date on date-typed keys (e.g. `date:2026-03` -> whole month)
  if (preferDate && /^\d{4}(?:-\d{2}){0,2}$/.test(expr)) {
    const min = normalizeDateBoundary(expr, 'start');
    const max = normalizeDateBoundary(expr, 'end');
    if (min && max) {
      return { kind: 'date_range', min, max, minInclusive: true, maxInclusive: true };
    }
  }

  return undefined;
}

export function evaluateRangeCondition(cond: ParsedRangeCondition, rawValue: unknown): boolean {
  if (cond.kind === 'date_range') {
    const day = extractIsoDateDay(rawValue);
    if (!day) return false;
    if (cond.min !== undefined) {
      if (cond.minInclusive ? day < cond.min : day <= cond.min) return false;
    }
    if (cond.max !== undefined) {
      if (cond.maxInclusive ? day > cond.max : day >= cond.max) return false;
    }
    return true;
  }

  const num =
    typeof rawValue === 'number'
      ? rawValue
      : typeof rawValue === 'string' && rawValue.trim()
        ? Number(rawValue)
        : Number.NaN;
  if (!Number.isFinite(num)) return false;
  if (cond.min !== undefined) {
    if (cond.minInclusive ? num < cond.min : num <= cond.min) return false;
  }
  if (cond.max !== undefined) {
    if (cond.maxInclusive ? num > cond.max : num >= cond.max) return false;
  }
  return true;
}

/**
 * Parses a relative (`24h`, `7d`, `30d`) or ISO date/datetime bound into epoch milliseconds.
 * For date-only strings (`YYYY-MM-DD`), `boundary === 'end'` resolves to the end of that day (`23:59:59.999Z`).
 */
export function parseTimeBoundMs(
  raw: string | undefined,
  boundary: 'start' | 'end',
  nowMs = Date.now(),
): number | undefined {
  const clean = raw?.trim();
  if (!clean) return undefined;
  const rel = /^(\d+)([hd])$/i.exec(clean);
  if (rel) {
    const amount = Number(rel[1]);
    if (!Number.isFinite(amount) || amount <= 0) return undefined;
    const unitMs = rel[2]!.toLowerCase() === 'h' ? 3_600_000 : 86_400_000;
    return nowMs - amount * unitMs;
  }
  if (/^\d{4}(?:-\d{2}){0,2}$/.test(clean)) {
    const normalized = normalizeDateBoundary(clean, boundary);
    if (!normalized) return undefined;
    const [yStr, mStr, dStr] = normalized.split('-');
    const y = Number(yStr);
    const m = Number(mStr);
    const d = Number(dStr);
    const dt = boundary === 'end' ? new Date(y, m - 1, d, 23, 59, 59, 999) : new Date(y, m - 1, d, 0, 0, 0, 0);
    return Number.isFinite(dt.getTime()) ? dt.getTime() : undefined;
  }
  // Reject invalid calendar dates inside ISO timestamps (e.g. `2026-02-30T00:00:00Z`).
  const isoPrefix = /^(\d{4}-\d{2}-\d{2})[T\s]/.exec(clean);
  if (isoPrefix?.[1] && !normalizeDateBoundary(isoPrefix[1], 'start')) {
    return undefined;
  }
  const parsed = Date.parse(clean);
  return Number.isFinite(parsed) ? parsed : undefined;
}
