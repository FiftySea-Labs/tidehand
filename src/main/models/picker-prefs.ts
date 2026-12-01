import type { Data, ModelSelection, Store } from '../../shared/host';
import { parseSelection, TABLE } from './routes';
import { record } from './types';

export type PickerPrefs = {
  favorites: ModelSelection[];
  recent: ModelSelection[];
};

const MAX_FAVORITES = 40;
const MAX_RECENT = 8;

export function selectionIdentity(selection: ModelSelection): string {
  if (selection.kind === 'direct') return `direct:${selection.connectionId}:${selection.modelId}`;
  if (selection.kind === 'modelRoute') return `modelRoute:${selection.routeId}`;
  return `providerRoute:${selection.routeId}:${selection.modelKey}`;
}

function normalizeList(raw: unknown, max: number): ModelSelection[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const list: ModelSelection[] = [];
  for (const item of raw) {
    try {
      const parsed = parseSelection(item);
      const id = selectionIdentity(parsed);
      if (seen.has(id)) continue;
      seen.add(id);
      list.push(parsed);
      if (list.length >= max) break;
    } catch {
      // Skip malformed legacy preference entries.
    }
  }
  return list;
}

export function readPickerPrefs(store: Store): PickerPrefs {
  const row = store.get(TABLE.settings, 'picker-prefs');
  const data = record(row);
  return {
    favorites: normalizeList(data.favorites, MAX_FAVORITES),
    recent: normalizeList(data.recent, MAX_RECENT),
  };
}

export function toggleFavoriteSelection(store: Store, input: Data): PickerPrefs {
  const selection = parseSelection(input.selection ?? input);
  const current = readPickerPrefs(store);
  const target = selectionIdentity(selection);
  const exists = current.favorites.some((item) => selectionIdentity(item) === target);
  const favorites = exists
    ? current.favorites.filter((item) => selectionIdentity(item) !== target)
    : [selection, ...current.favorites].slice(0, MAX_FAVORITES);
  const next: PickerPrefs = { ...current, favorites };
  store.put(TABLE.settings, { id: 'picker-prefs', ...next });
  return next;
}

export function recordRecentSelection(store: Store, input: Data): PickerPrefs {
  const selection = parseSelection(input.selection ?? input);
  const current = readPickerPrefs(store);
  const target = selectionIdentity(selection);
  const recent = [selection, ...current.recent.filter((item) => selectionIdentity(item) !== target)].slice(
    0,
    MAX_RECENT,
  );
  const next: PickerPrefs = { ...current, recent };
  store.put(TABLE.settings, { id: 'picker-prefs', ...next });
  return next;
}
