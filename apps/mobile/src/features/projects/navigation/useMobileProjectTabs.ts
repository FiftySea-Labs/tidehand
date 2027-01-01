import { normalizeProjectFolderRelDir } from '@tidehand/composer-kit';
import { useCallback, useEffect, useRef, useState } from 'react';

export interface MobileProjectDocTab {
  relPath: string;
  name: string;
  ext: string;
  dirty?: boolean;
  lastVisitedAt: number;
}

const MAX_OPEN_TABS = 14;
const MAX_HISTORY_ENTRIES = 48;

function extractFileMeta(relPath: string): { name: string; ext: string } {
  const clean = normalizeProjectFolderRelDir(relPath);
  const name = clean.split('/').pop() || clean;
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot).toLowerCase() : '';
  return { name, ext };
}

/**
 * Prunes deleted paths (matching `deletedPrefix` or `${deletedPrefix}/...`) from a
 * history `{ stack, index }` state while preserving the exact relative cursor position
 * and collapsing any newly adjacent duplicate entries.
 */
export function pruneTabHistoryPrefix(
  prev: { stack: string[]; index: number },
  deletedRaw: string,
): { stack: string[]; index: number } {
  const target = normalizeProjectFolderRelDir(deletedRaw);
  if (!target || prev.stack.length === 0) return prev;
  const isDeleted = (p: string) => p === target || p.startsWith(`${target}/`);

  const out: string[] = [];
  let nextIndex = prev.index;

  for (let i = 0; i < prev.stack.length; i++) {
    const item = prev.stack[i]!;
    if (isDeleted(item)) {
      if (i <= prev.index) nextIndex -= 1;
      continue;
    }
    if (out.length > 0 && out[out.length - 1] === item) {
      if (i <= prev.index) nextIndex -= 1;
      continue;
    }
    out.push(item);
  }

  if (out.length === 0) {
    return { stack: [], index: -1 };
  }
  return {
    stack: out,
    index: Math.max(0, Math.min(nextIndex, out.length - 1)),
  };
}

/**
 * Executes an async back/forward history step based strictly on `openFile`'s boolean
 * outcome rather than checking a React render-committed ref in a `.then()` microtask
 * (preventing false rollbacks before React 18+ commits `setOpenedFile`).
 */
export async function executeHistoryStepWithRollback(params: {
  step: () => string | null;
  openFile: (relPath: string, createNotesIfMissing?: boolean) => Promise<boolean>;
  rollback: () => void;
}): Promise<boolean> {
  const target = params.step();
  if (!target) return false;
  try {
    const opened = await params.openFile(target, false);
    if (!opened) {
      params.rollback();
      return false;
    }
    return true;
  } catch {
    params.rollback();
    return false;
  }
}

export interface MobileProjectTabsController {
  tabs: readonly MobileProjectDocTab[];
  canGoBack: boolean;
  canGoForward: boolean;
  backTargetName?: string;
  forwardTargetName?: string;
  recordOpen: (relPath: string) => void;
  setTabDirty: (relPath: string, dirty: boolean) => void;
  closeTab: (relPath: string, activeRelPath?: string) => string | null;
  goBack: () => string | null;
  goForward: () => string | null;
  rollbackHistoryNavigation: () => void;
  remapPath: (oldRelPath: string, newRelPath: string) => void;
  removePrefix: (deletedRelPath: string, activeRelPath?: string) => string | null;
}

/**
 * Scope-fenced multi-document tabs and back/forward browsing history for iPad Project stage.
 */
export function useMobileProjectTabs(scopeKey: string): MobileProjectTabsController {
  const [tabs, setTabs] = useState<MobileProjectDocTab[]>([]);
  const [history, setHistory] = useState<{ stack: string[]; index: number }>({ stack: [], index: -1 });
  const scopeRef = useRef(scopeKey);
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const historyRef = useRef(history);
  historyRef.current = history;
  const navigatingHistoryRef = useRef(false);
  const pendingPrevIndexRef = useRef<number | null>(null);

  useEffect(() => {
    scopeRef.current = scopeKey;
    navigatingHistoryRef.current = false;
    pendingPrevIndexRef.current = null;
    setTabs([]);
    setHistory({ stack: [], index: -1 });
  }, [scopeKey]);

  const recordOpen = useCallback((rawRelPath: string) => {
    const relPath = normalizeProjectFolderRelDir(rawRelPath);
    if (!relPath) return;
    const now = Date.now();
    const { name, ext } = extractFileMeta(relPath);

    setTabs((prev) => {
      const existingIdx = prev.findIndex((t) => t.relPath === relPath);
      if (existingIdx >= 0) {
        return prev.map((t, i) => (i === existingIdx ? { ...t, name, ext, lastVisitedAt: now } : t));
      }
      const next = [...prev, { relPath, name, ext, lastVisitedAt: now }];
      if (next.length <= MAX_OPEN_TABS) return next;
      const retireCandidate = [...next]
        .filter((t) => t.relPath !== relPath && !t.dirty)
        .sort((a, b) => a.lastVisitedAt - b.lastVisitedAt)[0];
      if (!retireCandidate) return next;
      return next.filter((t) => t.relPath !== retireCandidate.relPath);
    });

    if (navigatingHistoryRef.current) {
      navigatingHistoryRef.current = false;
      pendingPrevIndexRef.current = null;
      return;
    }

    setHistory((prev) => {
      const current = prev.stack[prev.index];
      if (current === relPath) return prev;
      const truncated = prev.stack.slice(0, prev.index + 1);
      const nextStack = [...truncated, relPath].slice(-MAX_HISTORY_ENTRIES);
      return { stack: nextStack, index: nextStack.length - 1 };
    });
  }, []);

  const setTabDirty = useCallback((rawRelPath: string, dirty: boolean) => {
    const relPath = normalizeProjectFolderRelDir(rawRelPath);
    if (!relPath) return;
    setTabs((prev) => {
      const hit = prev.find((t) => t.relPath === relPath);
      if (!hit || Boolean(hit.dirty) === dirty) return prev;
      return prev.map((t) => (t.relPath === relPath ? { ...t, dirty } : t));
    });
  }, []);

  const closeTab = useCallback((rawRelPath: string, activeRelPath?: string): string | null => {
    const relPath = normalizeProjectFolderRelDir(rawRelPath);
    const currentTabs = tabsRef.current;
    const idx = currentTabs.findIndex((t) => t.relPath === relPath);
    if (idx < 0) return activeRelPath ?? null;
    const remaining = currentTabs.filter((t) => t.relPath !== relPath);
    setTabs(remaining);
    if (remaining.length === 0) return null;
    const cleanActive = activeRelPath ? normalizeProjectFolderRelDir(activeRelPath) : '';
    if (cleanActive && cleanActive !== relPath) return cleanActive;
    const byRecent = [...remaining].sort((a, b) => b.lastVisitedAt - a.lastVisitedAt)[0];
    return byRecent?.relPath ?? remaining[Math.max(0, idx - 1)]?.relPath ?? null;
  }, []);

  const goBack = useCallback((): string | null => {
    const cur = historyRef.current;
    if (cur.index <= 0) return null;
    const nextIdx = cur.index - 1;
    const target = cur.stack[nextIdx];
    if (!target) return null;
    pendingPrevIndexRef.current = cur.index;
    navigatingHistoryRef.current = true;
    setHistory({ stack: cur.stack, index: nextIdx });
    return target;
  }, []);

  const goForward = useCallback((): string | null => {
    const cur = historyRef.current;
    if (cur.index < 0 || cur.index >= cur.stack.length - 1) return null;
    const nextIdx = cur.index + 1;
    const target = cur.stack[nextIdx];
    if (!target) return null;
    pendingPrevIndexRef.current = cur.index;
    navigatingHistoryRef.current = true;
    setHistory({ stack: cur.stack, index: nextIdx });
    return target;
  }, []);

  const rollbackHistoryNavigation = useCallback(() => {
    navigatingHistoryRef.current = false;
    const prevIdx = pendingPrevIndexRef.current;
    pendingPrevIndexRef.current = null;
    if (prevIdx !== null) {
      setHistory((prev) => ({
        stack: prev.stack,
        index: Math.max(-1, Math.min(prevIdx, prev.stack.length - 1)),
      }));
    }
  }, []);

  const remapPath = useCallback((oldRaw: string, newRaw: string) => {
    const src = normalizeProjectFolderRelDir(oldRaw);
    const dst = normalizeProjectFolderRelDir(newRaw);
    if (!src || !dst) return;
    const mapOne = (p: string): string => {
      if (p === src) return dst;
      if (p.startsWith(`${src}/`)) return `${dst}${p.slice(src.length)}`;
      return p;
    };
    setTabs((prev) =>
      prev.map((tab) => {
        const mapped = mapOne(tab.relPath);
        if (mapped === tab.relPath) return tab;
        const meta = extractFileMeta(mapped);
        return { ...tab, relPath: mapped, name: meta.name, ext: meta.ext };
      }),
    );
    setHistory((prev) => ({
      stack: prev.stack.map(mapOne),
      index: prev.index,
    }));
  }, []);

  const removePrefix = useCallback((deletedRaw: string, activeRelPath?: string): string | null => {
    const target = normalizeProjectFolderRelDir(deletedRaw);
    if (!target) return activeRelPath ?? null;
    const isDeleted = (p: string) => p === target || p.startsWith(`${target}/`);
    const remaining = tabsRef.current.filter((t) => !isDeleted(t.relPath));
    setTabs(remaining);
    setHistory((prev) => pruneTabHistoryPrefix(prev, target));
    const cleanActive = activeRelPath ? normalizeProjectFolderRelDir(activeRelPath) : '';
    if (cleanActive && !isDeleted(cleanActive)) return cleanActive;
    return [...remaining].sort((a, b) => b.lastVisitedAt - a.lastVisitedAt)[0]?.relPath ?? null;
  }, []);

  const canGoBack = history.index > 0;
  const canGoForward = history.index >= 0 && history.index < history.stack.length - 1;
  const backTargetName = canGoBack ? extractFileMeta(history.stack[history.index - 1] ?? '').name : undefined;
  const forwardTargetName = canGoForward ? extractFileMeta(history.stack[history.index + 1] ?? '').name : undefined;

  return {
    tabs,
    canGoBack,
    canGoForward,
    backTargetName,
    forwardTargetName,
    recordOpen,
    setTabDirty,
    closeTab,
    goBack,
    goForward,
    rollbackHistoryNavigation,
    remapPath,
    removePrefix,
  };
}
