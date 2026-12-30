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

// Each open directory owns its pending read. A late response cannot recreate
// a collapsed branch, overwrite a newer request or cross a permission change.
export function createProjectTree(query: () => Query, revision: () => number) {
  const [snapshot, publish] = createSignal(new Map<string, Listing>());
  const branches = new Map<string, Listing>();
  const pendingRefresh = new WeakSet<Listing>();
  let current: Query | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  const listing = (path: string) => snapshot().get(path);
  const stale = createMemo(() => [...snapshot()].some(([, state]) => state.failed && state.data));
  const expanded = createMemo(() =>
    Object.fromEntries(
      [...snapshot()].filter(([path]) => !!path).map(([path, row]) => [path, row.data?.entries ?? []]),
    ),
  );

  function prune(path: string) {
    for (const dir of branches.keys()) {
      if (!path || isInside(dir, path)) branches.delete(dir);
    }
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
    const valid = () => !disposed && branches.get(path) === request && query().scope === scope;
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
        for (const dir of branches.keys()) {
          if (dir && parentDir(dir) === path && !visible.has(dir)) prune(dir);
        }
      }
      branches.set(path, { data: stabilizeQueryData(previous, next) });
    } catch (error) {
      if (!valid()) return;
      const purge = !isTransientDirectoryError(error);
      if (purge) prune(path);
      branches.set(path, { failed: true, data: purge ? undefined : previous });
    }
    // Coalesce a burst into one trailing read without starving the visible list.
    if (pendingRefresh.has(request)) void read(path);
    publish(new Map(branches));
  }

  function refresh(retain = true, replace = false) {
    clearTimeout(timer);
    timer = undefined;
    if (!branches.has('')) branches.set('', {});
    for (const dir of branches.keys()) void read(dir, retain, replace);
    publish(new Map(branches));
  }

  const queryKey = createMemo(() => JSON.stringify([query(), revision()]));
  createEffect(queryKey, () => {
    const next = untrack(query);
    const changed = current?.scope !== next.scope;
    if (changed) branches.clear();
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
    void read(path);
    publish(new Map(branches));
  }
  function toggle(path: string) {
    if (branches.has(path)) prune(path);
    else void read(path);
    publish(new Map(branches));
  }
  function collapse() {
    for (const path of branches.keys()) if (path) branches.delete(path);
    publish(new Map(branches));
  }
  function moved(from: string, to?: string) {
    const paths = [...branches.keys()].filter((dir) => isInside(dir, from));
    prune(from);
    for (const dir of remapDirectoryList(paths, from, to)) branches.set(dir, {});
    publish(new Map(branches));
  }
  function reveal(path: string) {
    // The filter reset and this request may occur in the same UI event.
    const dirs = [];
    for (let dir = parentDir(path); dir; dir = parentDir(dir)) dirs.unshift(dir);
    for (const dir of dirs) {
      if (!branches.has(dir) || branches.get(dir)?.failed) void read(dir);
    }
    publish(new Map(branches));
  }
  return { listing, expanded, retry, toggle, collapse, moved, reveal, stale, refresh: () => refresh() };
}
