import { createEffect, createMemo, createSignal, onCleanup, untrack } from 'solid-js';
import { createHostQuery, invoke, subscribeHostInvalidation } from '../../../app/host';
import { useRemoteContext } from '../../../app/remote-context';
import { createKeyedEffect } from '../../../ui/reactivity';
import {
  buildDirMapFromFlatTree,
  sortWorkspaceEntries,
  type WorkspaceFileSort,
  type WorkspaceTreeEntry,
} from './file-format';

const EXPANDED_STORAGE_PREFIX = 'tidehand:files:expanded:v1:';
const PREF_SORT_KEY = 'tidehand:files:sort:v1';
const PREF_HIDDEN_KEY = 'tidehand:files:hidden:v1';
const ROOT_DIR_KEY = '';

export interface WorkspaceListDirResult {
  roots: Array<{ label: string; writable: boolean }>;
  dirPath: string;
  entries: WorkspaceTreeEntry[];
  truncated: boolean;
}

export interface PendingCreateState {
  parentDisplayPath: string;
  depth: number;
  kind: 'file' | 'directory';
}

export type FlattenedTreeRow =
  | {
      kind: 'entry';
      key: string;
      depth: number;
      entry: WorkspaceTreeEntry;
    }
  | {
      kind: 'pending_create';
      key: string;
      depth: number;
      parentDisplayPath: string;
      entryKind: 'file' | 'directory';
    }
  | {
      kind: 'truncated';
      key: string;
      depth: number;
      dirPath: string;
    };

function loadExpandedDirs(botId: string): Set<string> {
  try {
    const raw = sessionStorage.getItem(`${EXPANDED_STORAGE_PREFIX}${botId}`);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return new Set(parsed.filter((v): v is string => typeof v === 'string' && v.length > 0));
    }
  } catch {
    // Ignore storage quota or SSR errors.
  }
  return new Set();
}

function saveExpandedDirs(botId: string, expanded: ReadonlySet<string>) {
  try {
    sessionStorage.setItem(`${EXPANDED_STORAGE_PREFIX}${botId}`, JSON.stringify([...expanded].slice(0, 200)));
  } catch {
    // Ignore storage errors.
  }
}

function loadSortPref(): WorkspaceFileSort {
  try {
    const raw = localStorage.getItem(PREF_SORT_KEY);
    if (raw === 'modified' || raw === 'size' || raw === 'name') return raw;
  } catch {
    // Ignore storage errors.
  }
  return 'name';
}

function loadHiddenPref(): boolean {
  try {
    return localStorage.getItem(PREF_HIDDEN_KEY) === '1';
  } catch {
    return false;
  }
}

export function useWorkspaceFileTree(props: {
  botId: () => string;
  workspacePath: () => string | undefined;
  sessionId?: () => string | undefined;
  active?: () => boolean;
}) {
  const remote = useRemoteContext();
  const [query, setQuery] = createSignal('');
  const [debouncedQuery, setDebouncedQuery] = createSignal('');
  const [sortBy, setSortBySignal] = createSignal<WorkspaceFileSort>(loadSortPref());
  const [includeHidden, setIncludeHiddenSignal] = createSignal<boolean>(loadHiddenPref());
  const [expandedDirs, setExpandedDirs] = createSignal<ReadonlySet<string>>(loadExpandedDirs(props.botId()));
  const [dirEntries, setDirEntries] = createSignal<ReadonlyMap<string, WorkspaceTreeEntry[]>>(new Map());
  const [truncatedDirs, setTruncatedDirs] = createSignal<ReadonlySet<string>>(new Set());
  const [loadingDirs, setLoadingDirs] = createSignal<ReadonlySet<string>>(new Set());
  const [rootsMeta, setRootsMeta] = createSignal<Array<{ label: string; writable: boolean }>>([]);
  const [rootLoading, setRootLoading] = createSignal(false);
  const [rootError, setRootError] = createSignal<unknown>();
  const [selectedPath, setSelectedPath] = createSignal<string | undefined>();
  const [pendingCreate, setPendingCreate] = createSignal<PendingCreateState | undefined>();
  const [renamingPath, setRenamingPath] = createSignal<string | undefined>();
  const [docVisible, setDocVisible] = createSignal(
    typeof document === 'undefined' ? true : document.visibilityState !== 'hidden',
  );

  let loadEpoch = 0;

  const isSearching = () => debouncedQuery().trim().length > 0;
  const useLazyLocal = () => !remote.isRemote();

  function setSortBy(next: WorkspaceFileSort) {
    setSortBySignal(next);
    try {
      localStorage.setItem(PREF_SORT_KEY, next);
    } catch {
      // Ignore storage errors.
    }
  }

  function setIncludeHidden(next: boolean) {
    setIncludeHiddenSignal(next);
    try {
      localStorage.setItem(PREF_HIDDEN_KEY, next ? '1' : '0');
    } catch {
      // Ignore storage errors.
    }
  }

  function clearSearchImmediate() {
    setQuery('');
    setDebouncedQuery('');
  }

  createEffect(
    () => query(),
    (raw) => {
      const timer = setTimeout(() => setDebouncedQuery(raw), 200);
      return () => clearTimeout(timer);
    },
  );

  // Track document visibility to pause fs.watch when the Electron window is hidden/minimized.
  if (typeof document !== 'undefined') {
    const onVisChange = () => setDocVisible(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', onVisChange);
    onCleanup(() => document.removeEventListener('visibilitychange', onVisChange));
  }

  // Search query (local & remote) AND remote fallback browse query.
  const searchOrRemoteTree = createHostQuery<{
    roots: string[];
    items: WorkspaceTreeEntry[];
    truncated: boolean;
  }>(
    'workspace.tree',
    () => {
      const q = debouncedQuery().trim();
      if (!q && useLazyLocal()) return undefined;
      const sessionId = props.sessionId?.();
      return {
        botId: props.botId(),
        ...(sessionId ? { sessionId } : {}),
        query: q || undefined,
        maxDepth: q ? 4 : 3,
        limit: q ? 160 : 250,
      };
    },
    true,
    { scopes: ['turn_change_sets', 'workspace_files'], debounceMs: 400 },
  );

  async function fetchDir(dirPath: string, epoch: number, silent = false) {
    const { local, botId, sessionId, hidden } = untrack(() => ({
      local: useLazyLocal(),
      botId: props.botId(),
      sessionId: props.sessionId?.(),
      hidden: includeHidden(),
    }));
    if (!local) return;
    if (!silent) {
      if (dirPath === ROOT_DIR_KEY) setRootLoading(true);
      setLoadingDirs((prev) => {
        const next = new Set(prev);
        next.add(dirPath);
        return next;
      });
    }
    try {
      const res = await invoke<WorkspaceListDirResult>('workspace.listDir', {
        botId,
        ...(sessionId ? { sessionId } : {}),
        dirPath: dirPath || undefined,
        includeHidden: hidden,
      });
      if (epoch !== loadEpoch) return;
      if (dirPath === ROOT_DIR_KEY) {
        setRootsMeta(res.roots);
        setRootError(undefined);
      }
      setDirEntries((prev) => {
        const next = new Map(prev);
        next.set(dirPath, res.entries);
        return next;
      });
      setTruncatedDirs((prev) => {
        const next = new Set(prev);
        if (res.truncated) next.add(dirPath);
        else next.delete(dirPath);
        return next;
      });
    } catch (err) {
      if (epoch !== loadEpoch) return;
      if (dirPath === ROOT_DIR_KEY) {
        setRootError(err);
      } else {
        // Directory may have been removed on disk; collapse cleanly.
        setExpandedDirs((prev) => {
          if (!prev.has(dirPath)) return prev;
          const next = new Set(prev);
          next.delete(dirPath);
          saveExpandedDirs(botId, next);
          return next;
        });
      }
    } finally {
      if (epoch === loadEpoch) {
        if (dirPath === ROOT_DIR_KEY) setRootLoading(false);
        setLoadingDirs((prev) => {
          if (!prev.has(dirPath)) return prev;
          const next = new Set(prev);
          next.delete(dirPath);
          return next;
        });
      }
    }
  }

  async function refreshLoadedDirs(silent = false) {
    const { local, expanded } = untrack(() => ({
      local: useLazyLocal(),
      expanded: [...expandedDirs()],
    }));
    if (!local) {
      searchOrRemoteTree.refresh();
      return;
    }
    const epoch = ++loadEpoch;
    // Always fetch root first, then refresh all currently expanded directories in parallel.
    await fetchDir(ROOT_DIR_KEY, epoch, silent);
    if (epoch !== loadEpoch) return;
    if (expanded.length > 0) {
      await Promise.all(expanded.map((dir) => fetchDir(dir, epoch, true)));
    }
    if (untrack(() => isSearching())) {
      searchOrRemoteTree.refresh();
    }
  }

  // Reset state when switching BOTs.
  createKeyedEffect(
    () => props.botId(),
    (botId) => {
      loadEpoch += 1;
      setQuery('');
      setDebouncedQuery('');
      setSelectedPath(undefined);
      setPendingCreate(undefined);
      setRenamingPath(undefined);
      setDirEntries(new Map());
      setTruncatedDirs(new Set<string>());
      setLoadingDirs(new Set<string>());
      setRootError(undefined);
      setExpandedDirs(loadExpandedDirs(botId));
    },
    { skipInitial: true },
  );

  // Initial & reactive reload when botId, workspacePath, sessionId, includeHidden, or remote mode changes.
  createEffect(
    () => ({
      botId: props.botId(),
      workspacePath: props.workspacePath(),
      sessionId: props.sessionId?.(),
      includeHidden: includeHidden(),
      local: useLazyLocal(),
    }),
    ({ local }) => {
      if (!local) return;
      void refreshLoadedDirs(false);
    },
  );

  // Subscribe to workspace_files / turn_change_sets host events for automatic incremental refresh.
  createEffect(
    () => ({ botId: props.botId(), local: useLazyLocal() }),
    ({ local }) => {
      if (!local) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const unsub = subscribeHostInvalidation((scopes) => {
        if (
          scopes &&
          !scopes.includes('workspace_files') &&
          !scopes.includes('turn_change_sets') &&
          !scopes.includes('grants')
        ) {
          return;
        }
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          timer = undefined;
          void refreshLoadedDirs(true);
        }, 320);
      });
      return () => {
        if (timer) clearTimeout(timer);
        unsub();
      };
    },
  );

  // Visibility-gated lightweight filesystem watcher (local desktop only).
  createEffect(
    () => ({
      botId: props.botId(),
      workspacePath: props.workspacePath(),
      sessionId: props.sessionId?.(),
      local: useLazyLocal(),
      visible: docVisible() && (props.active ? props.active() : true),
    }),
    ({ botId, workspacePath, sessionId, local, visible }) => {
      if (!local || !visible || !workspacePath) return;
      let cancelled = false;
      let activeWatchId = '';
      void invoke<{ watchId: string; active: boolean }>('workspace.watchStart', {
        botId,
        ...(sessionId ? { sessionId } : {}),
      })
        .then((res) => {
          if (cancelled) {
            if (res?.watchId) void invoke('workspace.watchStop', { watchId: res.watchId }).catch(() => {});
            return;
          }
          activeWatchId = res?.watchId ?? '';
        })
        .catch(() => {});
      return () => {
        cancelled = true;
        if (activeWatchId) {
          const id = activeWatchId;
          activeWatchId = '';
          void invoke('workspace.watchStop', { watchId: id }).catch(() => {});
        }
      };
    },
  );

  function toggleFolder(displayPath: string) {
    const botId = props.botId();
    const currentlyExpanded = expandedDirs().has(displayPath);
    const next = new Set(expandedDirs());
    if (currentlyExpanded) {
      next.delete(displayPath);
    } else {
      next.add(displayPath);
    }
    setExpandedDirs(next);
    saveExpandedDirs(botId, next);
    if (!currentlyExpanded && useLazyLocal() && !dirEntries().has(displayPath)) {
      void fetchDir(displayPath, loadEpoch, false);
    }
  }

  function ensureFolderExpanded(displayPath: string) {
    if (!displayPath) return;
    if (!expandedDirs().has(displayPath)) {
      toggleFolder(displayPath);
    }
  }

  function collapseAll() {
    const botId = props.botId();
    setExpandedDirs(new Set<string>());
    saveExpandedDirs(botId, new Set());
  }

  function remapExpandedAfterRename(oldDisplayPath: string, newDisplayPath: string) {
    const botId = props.botId();
    const prev = expandedDirs();
    let changed = false;
    const next = new Set<string>();
    const oldPrefix = `${oldDisplayPath}/`;
    for (const dir of prev) {
      if (dir === oldDisplayPath) {
        next.add(newDisplayPath);
        changed = true;
      } else if (dir.startsWith(oldPrefix)) {
        next.add(`${newDisplayPath}${dir.slice(oldDisplayPath.length)}`);
        changed = true;
      } else {
        next.add(dir);
      }
    }
    if (changed) {
      setExpandedDirs(next);
      saveExpandedDirs(botId, next);
    }
  }

  const effectiveDirMap = createMemo(() => {
    if (useLazyLocal()) return dirEntries();
    const data = searchOrRemoteTree.data();
    return buildDirMapFromFlatTree(data?.items ?? [], data?.roots ?? []);
  });

  const flattenedRows = createMemo<FlattenedTreeRow[]>(() => {
    const sort = sortBy();
    const pending = pendingCreate();

    if (isSearching()) {
      const items = sortWorkspaceEntries(searchOrRemoteTree.data()?.items ?? [], sort);
      const rows: FlattenedTreeRow[] = items.map((entry) => ({
        kind: 'entry',
        key: `s:${entry.displayPath}`,
        depth: 0,
        entry,
      }));
      if (searchOrRemoteTree.data()?.truncated) {
        rows.push({ kind: 'truncated', key: 't:__search__', depth: 0, dirPath: '__search__' });
      }
      return rows;
    }

    const map = effectiveDirMap();
    const expanded = expandedDirs();
    const truncatedSet = truncatedDirs();
    const rows: FlattenedTreeRow[] = [];

    const visit = (dirKey: string, depth: number) => {
      if (pending && pending.parentDisplayPath === dirKey) {
        rows.push({
          kind: 'pending_create',
          key: `pending:${dirKey}:${pending.kind}`,
          depth,
          parentDisplayPath: dirKey,
          entryKind: pending.kind,
        });
      }
      const list = map.get(dirKey);
      if (!list) return;
      const ordered = sortWorkspaceEntries(list, sort);
      for (const entry of ordered) {
        rows.push({
          kind: 'entry',
          key: `e:${entry.displayPath}`,
          depth,
          entry,
        });
        if (entry.kind === 'directory' && expanded.has(entry.displayPath)) {
          visit(entry.displayPath, depth + 1);
        }
      }
      if (truncatedSet.has(dirKey)) {
        rows.push({ kind: 'truncated', key: `t:${dirKey}`, depth, dirPath: dirKey });
      }
    };

    visit(ROOT_DIR_KEY, 0);
    if (!useLazyLocal() && searchOrRemoteTree.data()?.truncated) {
      rows.push({ kind: 'truncated', key: 't:__remote__', depth: 0, dirPath: '__remote__' });
    }
    return rows;
  });

  const canWriteWorkspace = () =>
    useLazyLocal() && (rootsMeta().length === 0 ? Boolean(props.workspacePath()) : rootsMeta().some((r) => r.writable));

  return {
    query,
    setQuery,
    clearSearchImmediate,
    debouncedQuery,
    isSearching,
    sortBy,
    setSortBy,
    includeHidden,
    setIncludeHidden,
    expandedDirs,
    loadingDirs,
    rootsMeta,
    canWriteWorkspace,
    loading: () => (isSearching() || !useLazyLocal() ? searchOrRemoteTree.loading() : rootLoading()),
    error: () => (isSearching() || !useLazyLocal() ? searchOrRemoteTree.error() : rootError()),
    flattenedRows,
    selectedPath,
    setSelectedPath,
    pendingCreate,
    setPendingCreate,
    renamingPath,
    setRenamingPath,
    toggleFolder,
    ensureFolderExpanded,
    collapseAll,
    remapExpandedAfterRename,
    refresh: () => refreshLoadedDirs(false),
    refreshSilent: () => refreshLoadedDirs(true),
  };
}
