import type { SearchHitItem, SearchProvider, SearchResultGroup, SearchScope } from './types';

const RECENT_STORAGE_KEY = 'tidehand:search-recent-v1';
const MAX_RECENT = 8;

export interface ParsedScopedQuery {
  scope: SearchScope;
  query: string;
  explicitPrefix: boolean;
}

/**
 * Extracts an optional scope prefix (`#` settings, `>` commands, `@` entities)
 * from the raw search box value.
 */
export function parseScopedQuery(raw: string, selectedScope: SearchScope): ParsedScopedQuery {
  const trimmedStart = raw.trimStart();
  if (trimmedStart.startsWith('#')) {
    return { scope: 'settings', query: trimmedStart.slice(1).trim(), explicitPrefix: true };
  }
  if (trimmedStart.startsWith('>')) {
    return { scope: 'commands', query: trimmedStart.slice(1).trim(), explicitPrefix: true };
  }
  if (trimmedStart.startsWith('@')) {
    return { scope: 'entities', query: trimmedStart.slice(1).trim(), explicitPrefix: true };
  }
  return { scope: selectedScope, query: raw.trim(), explicitPrefix: false };
}

export function readRecentSearchIds(): string[] {
  try {
    const raw = window.localStorage.getItem(RECENT_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string').slice(0, MAX_RECENT)
      : [];
  } catch {
    return [];
  }
}

export function recordRecentSearchId(id: string): void {
  try {
    const current = readRecentSearchIds().filter((item) => item !== id);
    const next = [id, ...current].slice(0, MAX_RECENT);
    window.localStorage.setItem(RECENT_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage quota or private mode restrictions.
  }
}

const DEFAULT_GROUP_ORDER: readonly SearchResultGroup[] = [
  'recent',
  'settings',
  'actions',
  'models',
  'entities',
  'fulltext',
];

const WORKSPACE_GROUP_ORDER: readonly SearchResultGroup[] = [
  'recent',
  'entities',
  'settings',
  'models',
  'actions',
  'fulltext',
];

const PER_GROUP_LIMIT: Record<SearchResultGroup, number> = {
  recent: 4,
  settings: 8,
  actions: 6,
  models: 6,
  entities: 6,
  fulltext: 10,
};

/**
 * Runs all matching synchronous search providers, deduplicates by ID,
 * orders groups according to user context (Settings vs Workspace), and caps per-group results.
 */
export function runSyncSearchProviders(
  providers: readonly SearchProvider[],
  input: {
    rawQuery: string;
    query: string;
    scope: SearchScope;
    inSettings: boolean;
    recentIds: ReadonlySet<string>;
  },
): SearchHitItem[] {
  const seen = new Set<string>();
  const buckets = new Map<SearchResultGroup, SearchHitItem[]>();

  for (const provider of providers) {
    if (!provider.searchSync) continue;
    if (input.scope !== 'all' && !provider.scopes.includes(input.scope)) continue;
    const hits = provider.searchSync(input);
    for (const hit of hits) {
      if (seen.has(hit.id)) continue;
      seen.add(hit.id);
      const list = buckets.get(hit.group) ?? [];
      list.push(hit);
      buckets.set(hit.group, list);
    }
  }

  const order = input.inSettings || input.scope === 'settings' ? DEFAULT_GROUP_ORDER : WORKSPACE_GROUP_ORDER;
  const output: SearchHitItem[] = [];
  for (const group of order) {
    const list = buckets.get(group);
    if (!list || list.length === 0) continue;
    list.sort((a, b) => b.score - a.score);
    const cap = input.scope === 'all' ? PER_GROUP_LIMIT[group] : 20;
    output.push(...list.slice(0, cap));
  }
  return output;
}

export interface TextHighlightSegment {
  text: string;
  highlighted: boolean;
}

/**
 * Splits a string into plain and highlighted segments based on sorted `[start, end)` ranges.
 */
export function splitHighlightSegments(text: string, ranges?: readonly [number, number][]): TextHighlightSegment[] {
  if (!ranges || ranges.length === 0) return [{ text, highlighted: false }];
  const segments: TextHighlightSegment[] = [];
  let cursor = 0;
  for (const [rawStart, rawEnd] of ranges) {
    const start = Math.max(cursor, Math.min(text.length, rawStart));
    const end = Math.max(start, Math.min(text.length, rawEnd));
    if (start > cursor) {
      segments.push({ text: text.slice(cursor, start), highlighted: false });
    }
    if (end > start) {
      segments.push({ text: text.slice(start, end), highlighted: true });
    }
    cursor = end;
  }
  if (cursor < text.length) {
    segments.push({ text: text.slice(cursor), highlighted: false });
  }
  return segments;
}
