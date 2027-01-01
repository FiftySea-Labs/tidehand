import { createEffect, createMemo, createSignal, onCleanup, untrack } from 'solid-js';
import { desktopBridge, HostFailure, invoke, subscribeHostInvalidation } from '../../app/host';
import { shouldRefreshForScopes, stabilizeQueryData } from '../../app/query-stabilizer';
import type { ProjectFileFilterKind, ProjectFileSortMode, ProjectListDirResponse } from './live-types';
import { isInside, parentDir, remapDirectoryList } from './project-entry-navigation';

export const INTERNAL_DRAG_MIME = 'application/x-tidehand-project-entry';
type Listing = { data?: ProjectListDirResponse; failed?: boolean; loading?: boolean };
type Query = { scope: string; projectId: string; filter: ProjectFileFilterKind; sort: ProjectFileSortMode };

// Preserve visible rows only on a transport failure. Unknown host errors
// must not keep potentially revoked paths in a shared project.
const TRANSIENT_READ_ERRORS = new Set([
  'OFFLINE',
  'HOST_OFFLINE',
  'PEER_OFFLINE',
  'RELAY_UNREACHABLE',
  'PINNED_TRANSPORT_UNAVAILABLE',
  'RELAY_CONNECT_TIMEOUT',
  'RELAY_HTTP_TIMEOUT',
  'REQUEST_TIMEOUT',
  'RPC_TIMEOUT',
  'UNAVAILABLE',
  'NETWORK_ERROR',
  'DISCONNECTED',
  'CONNECTION_CLOSED',
  'TRANSPORT_CLOSED',
  'TIMEOUT',
]);
export function isTransientDirectoryError(error: unknown) {
  return error instanceof HostFailure && TRANSIENT_READ_ERRORS.has(error.code);
}

// Separates the shared directory listing cache (`branches`) from independent
// expansion ownership for the main file tree (`mainOpen`) and pinned folders (`pinnedOpen`).
export function createProjectTree(query: () => Query, revision: () => number) {
  const [snapshot, publish] = createSignal(new Map<string, Listing>());
  const [mainExpandedSet, setMainExpandedSet] = createSignal<Set<string>>(new Set());
  const [pinnedExpandedSet, setPinnedExpandedSet] = createSignal<Set<string>>(new Set());
  const branches = new Map<string, Listing>();
  const mainOpen = new Set<string>();
  const pinnedOpen = new Set<string>();
  const pendingRefresh = new WeakSet<Listing>();
  let current: Query | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  const listing = (path: string) => snapshot().get(path);
  const isMainExpanded = (path: string) => mainExpandedSet().has(path);
  const isPinnedExpanded = (path: string) => pinnedExpandedSet().has(path);
  const stale = createMemo(() =>
    [...snapshot()].some(([dir, state]) => isHeld(dir) && Boolean(state.failed && state.data)),
  );
  const expanded = createMemo(() =>
    Object.fromEntries([...mainExpandedSet()].map((path) => [path, snapshot().get(path)?.data?.entries ?? []])),
  );

  function isHeld(dir: string): boolean {
    return dir === '' || mainOpen.has(dir) || pinnedOpen.has(dir);
  }

  function syncExpansionSignals() {
    setMainExpandedSet(new Set(mainOpen));
    setPinnedExpandedSet(new Set(pinnedOpen));
  }

  function gcCache() {
    for (const dir of [...branches.keys()]) {
      if (!isHeld(dir)) branches.delete(dir);
    }
  }

  function pruneSet(target: Set<string>, path: string) {
    for (const dir of [...target]) {
      if (!path || isInside(dir, path)) target.delete(dir);
    }
  }

  function pruneAll(path: string) {
    pruneSet(mainOpen, path);
    pruneSet(pinnedOpen, path);
    syncExpansionSignals();
    gcCache();
  }

  async function read(path: string, retain = true, replace = false) {
    if (!current || disposed) return;
    const { scope, projectId, filter, sort } = current;
    const prior = branches.get(path);
    if (!replace && prior?.loading) {
      pendingRefresh.add(prior);
      return;
    }
    const previous = retain ? prior?.data : undefined;
    const request: Listing = { data: previous, loading: true };
    branches.set(path, request);
    const valid = () => !disposed && branches.get(path) === request && query().scope === scope && isHeld(path);
    try {
      const next = await invoke<ProjectListDirResponse>('projects.files.listDir', {
        projectId,
        relDir: path,
        filter,
        sort,
      });
      if (!valid()) return;
      if (!next.truncated) {
        const visible = new Set(next.entries.filter((entry) => entry.kind === 'dir').map((entry) => entry.relPath));
        let prunedAny = false;
        for (const dir of [...mainOpen, ...pinnedOpen]) {
          if (dir && parentDir(dir) === path && !visible.has(dir)) {
            pruneSet(mainOpen, dir);
            pruneSet(pinnedOpen, dir);
            prunedAny = true;
          }
        }
        if (prunedAny) {
          syncExpansionSignals();
          gcCache();
        }
      }
      branches.set(path, { data: stabilizeQueryData(previous, next) });
    } catch (error) {
      if (!valid()) return;
      const purge = !isTransientDirectoryError(error);
      if (purge && path) {
        for (const dir of [...mainOpen]) if (dir !== path && isInside(dir, path)) mainOpen.delete(dir);
        for (const dir of [...pinnedOpen]) if (dir !== path && isInside(dir, path)) pinnedOpen.delete(dir);
        syncExpansionSignals();
        gcCache();
      }
      branches.set(path, { failed: true, data: purge ? undefined : previous });
    }
    if (pendingRefresh.has(request) && isHeld(path)) void read(path);
    publish(new Map(branches));
  }

  function refresh(retain = true, replace = false) {
    clearTimeout(timer);
    timer = undefined;
    if (!branches.has('')) branches.set('', {});
    gcCache();
    for (const dir of new Set(['', ...mainOpen, ...pinnedOpen])) {
      void read(dir, retain, replace);
    }
    publish(new Map(branches));
  }

  const queryKey = createMemo(() => JSON.stringify([query(), revision()]));
  createEffect(queryKey, () => {
    const next = untrack(query);
    const changed = current?.scope !== next.scope;
    if (changed) {
      branches.clear();
      mainOpen.clear();
      pinnedOpen.clear();
      syncExpansionSignals();
    }
    const retain = !changed && next.filter === current?.filter;
    const replace = !retain || next.sort !== current?.sort;
    current = next;
    refresh(retain, replace);
  });

  const invalidate = (event: Parameters<typeof shouldRefreshForScopes>[1]) => {
    if (timer || !shouldRefreshForScopes(['projects', 'project_files', 'project_file_index'], event)) return;
    timer = setTimeout(() => refresh(), 120);
  };
  const unsubscribe = desktopBridge()?.subscribe(invalidate);
  const unsubscribeRefresh = subscribeHostInvalidation((scopes) => invalidate({ scopes }));
  onCleanup(() => {
    disposed = true;
    clearTimeout(timer);
    unsubscribe?.();
    unsubscribeRefresh();
  });

  function retry(path: string) {
    if (!isHeld(path)) return;
    void read(path);
    publish(new Map(branches));
  }

  function toggle(path: string) {
    if (mainOpen.has(path)) {
      pruneSet(mainOpen, path);
      syncExpansionSignals();
      gcCache();
    } else {
      mainOpen.add(path);
      syncExpansionSignals();
      if (!branches.has(path) || branches.get(path)?.failed) void read(path);
    }
    publish(new Map(branches));
  }

  function togglePinned(path: string) {
    if (pinnedOpen.has(path)) {
      pruneSet(pinnedOpen, path);
      syncExpansionSignals();
      gcCache();
    } else {
      pinnedOpen.add(path);
      syncExpansionSignals();
      if (!branches.has(path) || branches.get(path)?.failed) void read(path);
    }
    publish(new Map(branches));
  }

  function syncPinnedRoots(roots: readonly string[]) {
    let changed = false;
    for (const dir of [...pinnedOpen]) {
      if (!roots.some((root) => isInside(dir, root))) {
        pinnedOpen.delete(dir);
        changed = true;
      }
    }
    if (changed) {
      syncExpansionSignals();
      gcCache();
      publish(new Map(branches));
    }
  }

  function collapse() {
    mainOpen.clear();
    syncExpansionSignals();
    gcCache();
    publish(new Map(branches));
  }

  function moved(from: string, to?: string) {
    const prevMain = [...mainOpen].filter((dir) => isInside(dir, from));
    const prevPinned = [...pinnedOpen].filter((dir) => isInside(dir, from));
    pruneAll(from);
    for (const dir of remapDirectoryList(prevMain, from, to)) mainOpen.add(dir);
    for (const dir of remapDirectoryList(prevPinned, from, to)) pinnedOpen.add(dir);
    syncExpansionSignals();
    for (const dir of new Set([...mainOpen, ...pinnedOpen])) {
      if (!branches.has(dir)) {
        branches.set(dir, {});
        void read(dir);
      }
    }
    publish(new Map(branches));
  }

  function reveal(path: string) {
    const dirs: string[] = [];
    for (let dir = parentDir(path); dir; dir = parentDir(dir)) dirs.unshift(dir);
    for (const dir of dirs) {
      mainOpen.add(dir);
      if (!branches.has(dir) || branches.get(dir)?.failed) void read(dir);
    }
    syncExpansionSignals();
    publish(new Map(branches));
  }

  return {
    listing,
    isMainExpanded,
    isPinnedExpanded,
    expanded,
    retry,
    toggle,
    togglePinned,
    syncPinnedRoots,
    collapse,
    moved,
    reveal,
    stale,
    refresh: () => refresh(),
  };
}
