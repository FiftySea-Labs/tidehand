import { existsSync, statSync, watch, type FSWatcher } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';

const WATCH_IGNORED_SEGMENTS = new Set([
  '.git',
  'node_modules',
  '.worktree',
  '.DS_Store',
  'dist',
  'out',
  '.vite',
  '.next',
  '.turbo',
  'coverage',
]);

const WATCH_DEBOUNCE_MS = 300;
const MAX_ACTIVE_WATCHERS = 12;

function isIgnoredWatchFilename(filename: string | Buffer | null | undefined): boolean {
  if (!filename) return false;
  const raw = typeof filename === 'string' ? filename : filename.toString('utf8');
  if (!raw) return false;
  const parts = raw.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts.some((segment) => WATCH_IGNORED_SEGMENTS.has(segment));
}

interface ActiveRootWatcher {
  root: string;
  watcher: FSWatcher;
  refIds: Set<string>;
  debounceTimer?: ReturnType<typeof setTimeout>;
}

/**
 * Lightweight, ref-counted filesystem watcher for active Desktop Workspace Files panels.
 * Coalesces bursts over 300ms and filters noisy build/VCS directories so external edits
 * refresh the file tree promptly without polling or background churn.
 */
export function createWorkspaceWatcher(onWorkspaceFilesChanged?: () => void) {
  const byRoot = new Map<string, ActiveRootWatcher>();
  const tokenToRoot = new Map<string, string>();
  let closed = false;

  function scheduleEmit(entry: ActiveRootWatcher) {
    if (closed || !onWorkspaceFilesChanged) return;
    if (entry.debounceTimer) clearTimeout(entry.debounceTimer);
    entry.debounceTimer = setTimeout(() => {
      entry.debounceTimer = undefined;
      if (closed || !byRoot.has(entry.root)) return;
      onWorkspaceFilesChanged();
    }, WATCH_DEBOUNCE_MS);
  }

  function tearDownRoot(root: string) {
    const entry = byRoot.get(root);
    if (!entry) return;
    byRoot.delete(root);
    if (entry.debounceTimer) {
      clearTimeout(entry.debounceTimer);
      entry.debounceTimer = undefined;
    }
    for (const token of entry.refIds) {
      tokenToRoot.delete(token);
    }
    try {
      entry.watcher.close();
    } catch {
      // Ignore close errors on already-closed OS descriptors.
    }
  }

  function start(targetDir: string): { watchId: string; active: boolean } {
    if (closed || !targetDir) return { watchId: '', active: false };
    let realRoot: string;
    try {
      if (!existsSync(targetDir) || !statSync(targetDir).isDirectory()) {
        return { watchId: '', active: false };
      }
      realRoot = realpathSync(targetDir);
    } catch {
      return { watchId: '', active: false };
    }

    const existing = byRoot.get(realRoot);
    if (existing) {
      const watchId = randomUUID();
      existing.refIds.add(watchId);
      tokenToRoot.set(watchId, realRoot);
      return { watchId, active: true };
    }

    if (byRoot.size >= MAX_ACTIVE_WATCHERS) {
      return { watchId: '', active: false };
    }

    const watchId = randomUUID();
    const recursive = process.platform === 'darwin' || process.platform === 'win32';
    try {
      const watcher = watch(realRoot, { recursive, persistent: false }, (_eventType, filename) => {
        if (isIgnoredWatchFilename(filename)) return;
        const current = byRoot.get(realRoot);
        if (current) scheduleEmit(current);
      });
      const entry: ActiveRootWatcher = {
        root: realRoot,
        watcher,
        refIds: new Set([watchId]),
      };
      watcher.on('error', () => {
        tearDownRoot(realRoot);
      });
      byRoot.set(realRoot, entry);
      tokenToRoot.set(watchId, realRoot);
      return { watchId, active: true };
    } catch {
      return { watchId: '', active: false };
    }
  }

  function stop(watchId: string): { stopped: boolean } {
    const root = tokenToRoot.get(watchId);
    if (!root) return { stopped: false };
    tokenToRoot.delete(watchId);
    const entry = byRoot.get(root);
    if (!entry) return { stopped: true };
    entry.refIds.delete(watchId);
    if (entry.refIds.size === 0) {
      tearDownRoot(root);
    }
    return { stopped: true };
  }

  function closeAll() {
    closed = true;
    for (const root of [...byRoot.keys()]) {
      tearDownRoot(root);
    }
    tokenToRoot.clear();
  }

  return {
    start,
    stop,
    closeAll,
    hasWatchId: (watchId: string) => tokenToRoot.has(watchId),
    activeRootCount: () => byRoot.size,
  };
}
