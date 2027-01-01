/**
 * Per-host local preference store for customizable pinned & recently used
 * incoming OS share destinations (writable Projects and BOTs).
 *
 * Pure TypeScript + React `useSyncExternalStore` (zero React Native runtime
 * imports) so all pinning, reordering, persistence, and partitioning logic runs
 * directly under Node unit tests.
 */

import { useCallback, useSyncExternalStore } from 'react';
import type { MobileBotSummary } from '../bots/botChatStore';
import type { MobileSidebarItemRef } from '../groups/groupChatStore';
import type { MobileProjectSummary } from '../projects/projectClient';

export type IncomingShareTargetKind = 'project' | 'bot';

export interface IncomingShareTargetRef {
  kind: IncomingShareTargetKind;
  id: string;
}

export type IncomingSharePinnedItem =
  | { kind: 'project'; id: string; project: MobileProjectSummary }
  | { kind: 'bot'; id: string; bot: MobileBotSummary };

export interface SharePrefsStorageLike {
  getItem: (key: string) => Promise<string | null> | string | null;
  getItemSync?: (key: string) => string | null;
  setItem: (key: string, value: string) => Promise<void> | void;
}

export const SHARE_PINNED_TARGETS_STORAGE_KEY = 'tidehand.share.pinnedTargets.v1';
export const SHARE_RECENT_TARGETS_STORAGE_KEY = 'tidehand.share.recentTargets.v1';
export const MAX_SHARE_PINNED_TARGETS_PER_HOST = 24;
export const MAX_SHARE_RECENT_TARGETS_PER_HOST = 6;

const EMPTY_REFS: readonly IncomingShareTargetRef[] = Object.freeze([]);

type TargetsByHostMap = Record<string, IncomingShareTargetRef[]>;

let storageGetter: (() => SharePrefsStorageLike | null) | null = null;
let pinnedByHost: TargetsByHostMap = {};
let recentByHost: TargetsByHostMap = {};
let hydrated = false;
let hydratePromise: Promise<void> | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      // Ignore subscriber errors.
    }
  }
}

export function makeShareTargetKey(target: IncomingShareTargetRef): string {
  return `${target.kind}:${target.id}`;
}

function normalizeTargetRef(raw: unknown): IncomingShareTargetRef | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as { kind?: unknown; id?: unknown };
  if (record.kind !== 'project' && record.kind !== 'bot') return null;
  if (typeof record.id !== 'string') return null;
  const id = record.id.trim();
  if (!id) return null;
  return { kind: record.kind, id };
}

function dedupeTargetList(list: readonly IncomingShareTargetRef[], limit: number): IncomingShareTargetRef[] {
  const seen = new Set<string>();
  const out: IncomingShareTargetRef[] = [];
  for (const item of list) {
    const normalized = normalizeTargetRef(item);
    if (!normalized) continue;
    const key = makeShareTargetKey(normalized);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(normalized);
    if (out.length >= limit) break;
  }
  return out;
}

function parseTargetsByHost(raw: string | null | undefined, limit: number): TargetsByHostMap {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: TargetsByHostMap = {};
    for (const [hostId, value] of Object.entries(parsed as Record<string, unknown>)) {
      const cleanHostId = hostId.trim();
      if (!cleanHostId || !Array.isArray(value)) continue;
      const items = dedupeTargetList(
        value.map(normalizeTargetRef).filter((entry): entry is IncomingShareTargetRef => entry !== null),
        limit,
      );
      if (items.length > 0) {
        out[cleanHostId] = items;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function readSyncFromStorage(): boolean {
  const storage = storageGetter?.();
  if (!storage?.getItemSync) return false;
  try {
    const rawPinned = storage.getItemSync(SHARE_PINNED_TARGETS_STORAGE_KEY);
    const rawRecent = storage.getItemSync(SHARE_RECENT_TARGETS_STORAGE_KEY);
    pinnedByHost = parseTargetsByHost(rawPinned, MAX_SHARE_PINNED_TARGETS_PER_HOST);
    recentByHost = parseTargetsByHost(rawRecent, MAX_SHARE_RECENT_TARGETS_PER_HOST);
    return true;
  } catch {
    return false;
  }
}

function persistMap(key: string, map: TargetsByHostMap): void {
  const storage = storageGetter?.();
  if (!storage) return;
  try {
    void Promise.resolve(storage.setItem(key, JSON.stringify(map))).catch(() => {
      // Best-effort local preference persistence.
    });
  } catch {
    // Ignore synchronous storage bridge errors.
  }
}

/**
 * Binds the persistent key-value store (typically MMKV `tidehand.prefs.v1`)
 * and performs an immediate synchronous read when supported so cold-start
 * `/incoming-share` renders pinned targets with zero flicker.
 */
export function bindShareTargetsPrefsStorage(getter: () => SharePrefsStorageLike | null): void {
  storageGetter = getter;
  if (!hydrated && readSyncFromStorage()) {
    hydrated = true;
    notify();
  }
}

export async function hydrateShareTargetPreferences(): Promise<void> {
  if (hydrated) return;
  if (readSyncFromStorage()) {
    hydrated = true;
    notify();
    return;
  }
  if (hydratePromise) return hydratePromise;
  const storage = storageGetter?.();
  if (!storage) {
    hydrated = true;
    return;
  }
  hydratePromise = (async () => {
    try {
      const [rawPinned, rawRecent] = await Promise.all([
        Promise.resolve(storage.getItem(SHARE_PINNED_TARGETS_STORAGE_KEY)).catch(() => null),
        Promise.resolve(storage.getItem(SHARE_RECENT_TARGETS_STORAGE_KEY)).catch(() => null),
      ]);
      const loadedPinned = parseTargetsByHost(rawPinned, MAX_SHARE_PINNED_TARGETS_PER_HOST);
      const loadedRecent = parseTargetsByHost(rawRecent, MAX_SHARE_RECENT_TARGETS_PER_HOST);
      // Preserve any edits made in memory before async hydration finished.
      pinnedByHost = { ...loadedPinned, ...pinnedByHost };
      recentByHost = { ...loadedRecent, ...recentByHost };
    } finally {
      hydrated = true;
      hydratePromise = null;
      notify();
    }
  })();
  return hydratePromise;
}

export function subscribeShareTargetPreferences(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getSharePinnedTargets(hostId: string | null | undefined): readonly IncomingShareTargetRef[] {
  const cleanHost = hostId?.trim();
  if (!cleanHost) return EMPTY_REFS;
  return pinnedByHost[cleanHost] ?? EMPTY_REFS;
}

export function getShareRecentTargets(hostId: string | null | undefined): readonly IncomingShareTargetRef[] {
  const cleanHost = hostId?.trim();
  if (!cleanHost) return EMPTY_REFS;
  return recentByHost[cleanHost] ?? EMPTY_REFS;
}

export function isShareTargetPinned(hostId: string | null | undefined, target: IncomingShareTargetRef): boolean {
  const list = getSharePinnedTargets(hostId);
  const key = makeShareTargetKey(target);
  return list.some((entry) => makeShareTargetKey(entry) === key);
}

export function setSharePinnedTargets(
  hostId: string | null | undefined,
  targets: readonly IncomingShareTargetRef[],
): readonly IncomingShareTargetRef[] {
  const cleanHost = hostId?.trim();
  if (!cleanHost) return EMPTY_REFS;
  const normalized = dedupeTargetList(targets, MAX_SHARE_PINNED_TARGETS_PER_HOST);
  if (normalized.length === 0) {
    if (!(cleanHost in pinnedByHost)) return EMPTY_REFS;
    const next = { ...pinnedByHost };
    delete next[cleanHost];
    pinnedByHost = next;
  } else {
    pinnedByHost = { ...pinnedByHost, [cleanHost]: normalized };
  }
  persistMap(SHARE_PINNED_TARGETS_STORAGE_KEY, pinnedByHost);
  notify();
  return pinnedByHost[cleanHost] ?? EMPTY_REFS;
}

/**
 * Toggles a Project or BOT in the host's pinned share list.
 * Returns `true` when the target is now pinned, `false` when unpinned.
 */
export function toggleShareTargetPin(hostId: string | null | undefined, target: IncomingShareTargetRef): boolean {
  const cleanHost = hostId?.trim();
  const normalized = normalizeTargetRef(target);
  if (!cleanHost || !normalized) return false;
  const existing = getSharePinnedTargets(cleanHost);
  const key = makeShareTargetKey(normalized);
  const exists = existing.some((entry) => makeShareTargetKey(entry) === key);
  if (exists) {
    setSharePinnedTargets(
      cleanHost,
      existing.filter((entry) => makeShareTargetKey(entry) !== key),
    );
    return false;
  }
  setSharePinnedTargets(cleanHost, [...existing, normalized]);
  return true;
}

/**
 * Moves a pinned target up or down by one position within the host's pinned list.
 * Returns `true` when the order changed.
 */
export function moveShareTargetPin(
  hostId: string | null | undefined,
  target: IncomingShareTargetRef,
  direction: 'up' | 'down',
): boolean {
  const cleanHost = hostId?.trim();
  const normalized = normalizeTargetRef(target);
  if (!cleanHost || !normalized) return false;
  const existing = [...getSharePinnedTargets(cleanHost)];
  const key = makeShareTargetKey(normalized);
  const idx = existing.findIndex((entry) => makeShareTargetKey(entry) === key);
  if (idx < 0) return false;
  const nextIdx = direction === 'up' ? idx - 1 : idx + 1;
  if (nextIdx < 0 || nextIdx >= existing.length) return false;
  const [moved] = existing.splice(idx, 1);
  existing.splice(nextIdx, 0, moved!);
  setSharePinnedTargets(cleanHost, existing);
  return true;
}

export function clearSharePinnedTargets(hostId: string | null | undefined): void {
  setSharePinnedTargets(hostId, []);
}

/**
 * Imports writable pinned BOTs from the host's `sidebarPrefs.pins` into the
 * share pinned list without overwriting existing project/BOT pins.
 * Returns the number of newly added pins.
 */
export function importSharePinsFromSidebar(
  hostId: string | null | undefined,
  sidebarPins: readonly MobileSidebarItemRef[] | null | undefined,
  writableBotIds: ReadonlySet<string>,
): number {
  const cleanHost = hostId?.trim();
  if (!cleanHost || !sidebarPins?.length) return 0;
  const existing = getSharePinnedTargets(cleanHost);
  const existingKeys = new Set(existing.map(makeShareTargetKey));
  const additions: IncomingShareTargetRef[] = [];
  for (const pin of sidebarPins) {
    if (pin.kind !== 'bot' || !writableBotIds.has(pin.id)) continue;
    const candidate: IncomingShareTargetRef = { kind: 'bot', id: pin.id };
    const key = makeShareTargetKey(candidate);
    if (existingKeys.has(key)) continue;
    existingKeys.add(key);
    additions.push(candidate);
  }
  if (additions.length === 0) return 0;
  const beforeLen = existing.length;
  const next = setSharePinnedTargets(cleanHost, [...existing, ...additions]);
  return Math.max(0, next.length - beforeLen);
}

/**
 * Records the most recently used share target for subtle tie-break ordering
 * among unpinned destinations.
 */
export function recordRecentShareTarget(hostId: string | null | undefined, target: IncomingShareTargetRef): void {
  const cleanHost = hostId?.trim();
  const normalized = normalizeTargetRef(target);
  if (!cleanHost || !normalized) return;
  const existing = getShareRecentTargets(cleanHost);
  const key = makeShareTargetKey(normalized);
  const next = dedupeTargetList(
    [normalized, ...existing.filter((entry) => makeShareTargetKey(entry) !== key)],
    MAX_SHARE_RECENT_TARGETS_PER_HOST,
  );
  recentByHost = { ...recentByHost, [cleanHost]: next };
  persistMap(SHARE_RECENT_TARGETS_STORAGE_KEY, recentByHost);
  notify();
}

export function useSharePinnedTargets(hostId: string | null | undefined): readonly IncomingShareTargetRef[] {
  const getSnapshot = useCallback(() => getSharePinnedTargets(hostId), [hostId]);
  return useSyncExternalStore(subscribeShareTargetPreferences, getSnapshot, getSnapshot);
}

export function useShareRecentTargets(hostId: string | null | undefined): readonly IncomingShareTargetRef[] {
  const getSnapshot = useCallback(() => getShareRecentTargets(hostId), [hostId]);
  return useSyncExternalStore(subscribeShareTargetPreferences, getSnapshot, getSnapshot);
}

export interface IncomingSharePartitionResult {
  isSearching: boolean;
  pinnedItems: IncomingSharePinnedItem[];
  pinnedKeySet: Set<string>;
  projects: MobileProjectSummary[];
  bots: MobileBotSummary[];
  totalWritableCount: number;
}

/**
 * Partitions writable Projects and BOTs into the top pinned dock and remaining lists:
 * - Filters out stale/archived/unauthorized pin references safely.
 * - Idle view (`query` empty): deduplicates pinned targets into `pinnedItems` (exact user order)
 *   and prioritizes recently used targets at the top of unpinned `projects` and `bots`.
 * - Search view (`query` non-empty): keeps all matching targets in `projects` / `bots`
 *   with pinned matches sorted first (in pin order), then recent matches, then original order.
 */
export function partitionIncomingShareTargets(params: {
  projects: readonly MobileProjectSummary[];
  bots: readonly MobileBotSummary[];
  pinnedRefs: readonly IncomingShareTargetRef[];
  recentRefs?: readonly IncomingShareTargetRef[];
  query: string;
}): IncomingSharePartitionResult {
  const { projects, bots, pinnedRefs, recentRefs = EMPTY_REFS, query } = params;
  const projectById = new Map(projects.map((project) => [project.id, project]));
  const botById = new Map(bots.map((bot) => [bot.id, bot]));

  const pinnedItems: IncomingSharePinnedItem[] = [];
  const pinnedRank = new Map<string, number>();
  const pinnedKeySet = new Set<string>();

  for (const ref of pinnedRefs) {
    const key = makeShareTargetKey(ref);
    if (pinnedKeySet.has(key)) continue;
    if (ref.kind === 'project') {
      const project = projectById.get(ref.id);
      if (!project) continue;
      pinnedKeySet.add(key);
      pinnedRank.set(key, pinnedItems.length);
      pinnedItems.push({ kind: 'project', id: project.id, project });
    } else {
      const bot = botById.get(ref.id);
      if (!bot) continue;
      pinnedKeySet.add(key);
      pinnedRank.set(key, pinnedItems.length);
      pinnedItems.push({ kind: 'bot', id: bot.id, bot });
    }
  }

  const recentRank = new Map<string, number>();
  for (const [idx, ref] of recentRefs.entries()) {
    const key = makeShareTargetKey(ref);
    if (!recentRank.has(key)) recentRank.set(key, idx);
  }

  const sortWithRanks = <T extends { id: string }>(
    list: readonly T[],
    kind: IncomingShareTargetKind,
    includePinnedBoost: boolean,
  ): T[] => {
    const indexed = list.map((item, originalIdx) => ({ item, originalIdx }));
    indexed.sort((a, b) => {
      const aKey = `${kind}:${a.item.id}`;
      const bKey = `${kind}:${b.item.id}`;
      if (includePinnedBoost) {
        const aPin = pinnedRank.get(aKey);
        const bPin = pinnedRank.get(bKey);
        if (aPin !== undefined && bPin !== undefined) return aPin - bPin;
        if (aPin !== undefined) return -1;
        if (bPin !== undefined) return 1;
      }
      const aRec = recentRank.get(aKey);
      const bRec = recentRank.get(bKey);
      if (aRec !== undefined && bRec !== undefined) return aRec - bRec;
      if (aRec !== undefined) return -1;
      if (bRec !== undefined) return 1;
      return a.originalIdx - b.originalIdx;
    });
    return indexed.map((entry) => entry.item);
  };

  const q = query.trim().toLowerCase();
  const isSearching = q.length > 0;

  if (isSearching) {
    const matchedProjects = projects.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.folderLabel.toLowerCase().includes(q) ||
        (p.inboxDir ?? '').toLowerCase().includes(q),
    );
    const matchedBots = bots.filter(
      (b) => b.name.toLowerCase().includes(q) || (b.workspaceLabel ?? '').toLowerCase().includes(q),
    );
    return {
      isSearching: true,
      pinnedItems,
      pinnedKeySet,
      projects: sortWithRanks(matchedProjects, 'project', true),
      bots: sortWithRanks(matchedBots, 'bot', true),
      totalWritableCount: projects.length + bots.length,
    };
  }

  const unpinnedProjects = projects.filter((p) => !pinnedKeySet.has(`project:${p.id}`));
  const unpinnedBots = bots.filter((b) => !pinnedKeySet.has(`bot:${b.id}`));

  return {
    isSearching: false,
    pinnedItems,
    pinnedKeySet,
    projects: sortWithRanks(unpinnedProjects, 'project', false),
    bots: sortWithRanks(unpinnedBots, 'bot', false),
    totalWritableCount: projects.length + bots.length,
  };
}

/** Test-only reset helper. */
export function resetSharePinnedTargetsForTests(): void {
  storageGetter = null;
  pinnedByHost = {};
  recentByHost = {};
  hydrated = false;
  hydratePromise = null;
  notify();
}
