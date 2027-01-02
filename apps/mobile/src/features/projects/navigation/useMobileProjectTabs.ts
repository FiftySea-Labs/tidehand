import { normalizeProjectFolderRelDir } from '@tidehand/composer-kit';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { readPersistedProjectTabs, writePersistedProjectTabs } from '../layout/projectPadLayoutStore';

export interface MobileProjectDocTab {
  relPath: string;
  name: string;
  ext: string;
  dirty?: boolean;
  lastVisitedAt: number;
}

const MAX_OPEN_TABS = 14;
const MAX_CLOSED_TABS = 10;
const MAX_HISTORY_ENTRIES = 48;

function extractFileMeta(relPath: string): { name: string; ext: string } {
  const clean = normalizeProjectFolderRelDir(relPath);
  const name = clean.split('/').pop() || clean;
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot).toLowerCase() : '';
  return { name, ext };
}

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
  closedTabs: readonly string[];
  recentRelPaths: readonly string[];
  secondaryRelPath: string | null;
  restoredActiveRelPath: string | null;
  canGoBack: boolean;
  canGoForward: boolean;
  backTargetName?: string;
  forwardTargetName?: string;
  recordOpen: (relPath: string) => void;
  setTabDirty: (relPath: string, dirty: boolean) => void;
  setSecondaryRelPath: (relPath: string | null) => void;
  closeTab: (relPath: string, activeRelPath?: string) => string | null;
  closeOtherTabs: (keepRelPath: string) => string | null;
  closeTabsToRight: (anchorRelPath: string, activeRelPath?: string) => string | null;
  closeAllTabs: () => void;
  reopenLastClosedTab: () => string | null;
  goBack: () => string | null;
  goForward: () => string | null;
  rollbackHistoryNavigation: () => void;
  remapPath: (oldRelPath: string, newRelPath: string) => void;
  removePrefix: (deletedRelPath: string, activeRelPath?: string) => string | null;
}

function hydrateTabsForScope(scopeKey: string): {
  tabs: MobileProjectDocTab[];
  closedTabs: string[];
  activeRelPath: string | null;
  secondaryRelPath: string | null;
} {
  const snap = readPersistedProjectTabs(scopeKey);
  if (!snap) return { tabs: [], closedTabs: [], activeRelPath: null, secondaryRelPath: null };
  const now = Date.now();
  const tabs = snap.tabs.map((relPath, idx) => {
    const meta = extractFileMeta(relPath);
    return {
      relPath,
      name: meta.name,
      ext: meta.ext,
      lastVisitedAt: now - (snap.tabs.length - idx),
    };
  });
  return {
    tabs,
    closedTabs: snap.closedTabs,
    activeRelPath: snap.activeRelPath ?? tabs[tabs.length - 1]?.relPath ?? null,
    secondaryRelPath: snap.secondaryRelPath ?? null,
  };
}

/**
 * Scope-fenced, MMKV-persisted multi-document tabs, closed-tab stack, side-by-side
 * secondary document slot, and back/forward browsing history for the Pad Project stage.
 */
export function useMobileProjectTabs(scopeKey: string): MobileProjectTabsController {
  const initial = useMemo(() => hydrateTabsForScope(scopeKey), [scopeKey]);
  const [tabs, setTabs] = useState<MobileProjectDocTab[]>(() => initial.tabs);
  const [closedTabs, setClosedTabs] = useState<string[]>(() => initial.closedTabs);
  const [secondaryRelPath, setSecondaryRelPathState] = useState<string | null>(() => initial.secondaryRelPath);
  const [activeTrackedRelPath, setActiveTrackedRelPath] = useState<string | null>(() => initial.activeRelPath);
  const [history, setHistory] = useState<{ stack: string[]; index: number }>(() =>
    initial.activeRelPath ? { stack: [initial.activeRelPath], index: 0 } : { stack: [], index: -1 },
  );

  const scopeRef = useRef(scopeKey);
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const closedRef = useRef(closedTabs);
  closedRef.current = closedTabs;
  const secondaryRef = useRef(secondaryRelPath);
  secondaryRef.current = secondaryRelPath;
  const historyRef = useRef(history);
  historyRef.current = history;
  const navigatingHistoryRef = useRef(false);
  const pendingPrevIndexRef = useRef<number | null>(null);

  useEffect(() => {
    if (scopeRef.current === scopeKey) return;
    scopeRef.current = scopeKey;
    navigatingHistoryRef.current = false;
    pendingPrevIndexRef.current = null;
    const next = hydrateTabsForScope(scopeKey);
    setTabs(next.tabs);
    setClosedTabs(next.closedTabs);
    setSecondaryRelPathState(next.secondaryRelPath);
    setActiveTrackedRelPath(next.activeRelPath);
    setHistory(next.activeRelPath ? { stack: [next.activeRelPath], index: 0 } : { stack: [], index: -1 });
  }, [scopeKey]);

  // Persist tab bar state whenever tabs, closedTabs, active, or secondary change for the current scope.
  useEffect(() => {
    if (scopeRef.current !== scopeKey) return;
    writePersistedProjectTabs(
      scopeKey,
      tabs.length > 0 || closedTabs.length > 0
        ? {
            tabs: tabs.map((t) => t.relPath),
            closedTabs,
            activeRelPath: activeTrackedRelPath ?? undefined,
            secondaryRelPath: secondaryRelPath ?? undefined,
          }
        : null,
    );
  }, [activeTrackedRelPath, closedTabs, scopeKey, secondaryRelPath, tabs]);

  const setSecondaryRelPath = useCallback((raw: string | null) => {
    const clean = raw ? normalizeProjectFolderRelDir(raw) : null;
    secondaryRef.current = clean || null;
    setSecondaryRelPathState(clean || null);
  }, []);

  const pushClosedPaths = useCallback((paths: readonly string[]) => {
    if (paths.length === 0) return;
    setClosedTabs((prev) => {
      const merged = [...paths, ...prev.filter((p) => !paths.includes(p))].slice(0, MAX_CLOSED_TABS);
      closedRef.current = merged;
      return merged;
    });
  }, []);

  const recordOpen = useCallback((rawRelPath: string) => {
    const relPath = normalizeProjectFolderRelDir(rawRelPath);
    if (!relPath) return;
    const now = Date.now();
    const { name, ext } = extractFileMeta(relPath);
    setActiveTrackedRelPath(relPath);
    setClosedTabs((prev) => (prev.includes(relPath) ? prev.filter((p) => p !== relPath) : prev));
    if (secondaryRef.current === relPath) {
      secondaryRef.current = null;
      setSecondaryRelPathState(null);
    }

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

  const closeTab = useCallback(
    (rawRelPath: string, activeRelPath?: string): string | null => {
      const relPath = normalizeProjectFolderRelDir(rawRelPath);
      const currentTabs = tabsRef.current;
      const idx = currentTabs.findIndex((t) => t.relPath === relPath);
      if (idx < 0) return activeRelPath ?? null;
      pushClosedPaths([relPath]);
      if (secondaryRef.current === relPath) {
        secondaryRef.current = null;
        setSecondaryRelPathState(null);
      }
      const remaining = currentTabs.filter((t) => t.relPath !== relPath);
      setTabs(remaining);
      if (remaining.length === 0) {
        setActiveTrackedRelPath(null);
        return null;
      }
      const cleanActive = activeRelPath ? normalizeProjectFolderRelDir(activeRelPath) : '';
      if (cleanActive && cleanActive !== relPath) {
        setActiveTrackedRelPath(cleanActive);
        return cleanActive;
      }
      const byRecent = [...remaining].sort((a, b) => b.lastVisitedAt - a.lastVisitedAt)[0];
      const nextActive = byRecent?.relPath ?? remaining[Math.max(0, idx - 1)]?.relPath ?? null;
      setActiveTrackedRelPath(nextActive);
      return nextActive;
    },
    [pushClosedPaths],
  );

  const closeOtherTabs = useCallback(
    (rawKeepRelPath: string): string | null => {
      const keep = normalizeProjectFolderRelDir(rawKeepRelPath);
      if (!keep) return null;
      const removed = tabsRef.current.filter((t) => t.relPath !== keep && !t.dirty).map((t) => t.relPath);
      pushClosedPaths(removed);
      const remaining = tabsRef.current.filter((t) => t.relPath === keep || t.dirty);
      setTabs(remaining);
      if (secondaryRef.current && removed.includes(secondaryRef.current)) {
        secondaryRef.current = null;
        setSecondaryRelPathState(null);
      }
      setActiveTrackedRelPath(keep);
      return keep;
    },
    [pushClosedPaths],
  );

  const closeTabsToRight = useCallback(
    (rawAnchorRelPath: string, activeRelPath?: string): string | null => {
      const anchor = normalizeProjectFolderRelDir(rawAnchorRelPath);
      const idx = tabsRef.current.findIndex((t) => t.relPath === anchor);
      if (idx < 0) return activeRelPath ?? null;
      const rightItems = tabsRef.current.slice(idx + 1).filter((t) => !t.dirty);
      const removedPaths = rightItems.map((t) => t.relPath);
      pushClosedPaths(removedPaths);
      const remaining = tabsRef.current.filter((t, i) => i <= idx || Boolean(t.dirty));
      setTabs(remaining);
      if (secondaryRef.current && removedPaths.includes(secondaryRef.current)) {
        secondaryRef.current = null;
        setSecondaryRelPathState(null);
      }
      const cleanActive = activeRelPath ? normalizeProjectFolderRelDir(activeRelPath) : '';
      const nextActive = cleanActive && remaining.some((t) => t.relPath === cleanActive) ? cleanActive : anchor;
      setActiveTrackedRelPath(nextActive);
      return nextActive;
    },
    [pushClosedPaths],
  );

  const closeAllTabs = useCallback(() => {
    const cleanable = tabsRef.current.filter((t) => !t.dirty).map((t) => t.relPath);
    pushClosedPaths(cleanable);
    const remaining = tabsRef.current.filter((t) => t.dirty);
    setTabs(remaining);
    secondaryRef.current = null;
    setSecondaryRelPathState(null);
    setActiveTrackedRelPath(remaining[0]?.relPath ?? null);
  }, [pushClosedPaths]);

  const reopenLastClosedTab = useCallback((): string | null => {
    const latest = closedRef.current[0];
    if (!latest) return null;
    setClosedTabs((prev) => {
      const rest = prev.slice(1);
      closedRef.current = rest;
      return rest;
    });
    return latest;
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
    setClosedTabs((prev) => prev.map(mapOne));
    if (secondaryRef.current) {
      const mappedSec = mapOne(secondaryRef.current);
      if (mappedSec !== secondaryRef.current) {
        secondaryRef.current = mappedSec;
        setSecondaryRelPathState(mappedSec);
      }
    }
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
    setClosedTabs((prev) => prev.filter((p) => !isDeleted(p)));
    if (secondaryRef.current && isDeleted(secondaryRef.current)) {
      secondaryRef.current = null;
      setSecondaryRelPathState(null);
    }
    setHistory((prev) => pruneTabHistoryPrefix(prev, target));
    const cleanActive = activeRelPath ? normalizeProjectFolderRelDir(activeRelPath) : '';
    if (cleanActive && !isDeleted(cleanActive)) return cleanActive;
    const next = [...remaining].sort((a, b) => b.lastVisitedAt - a.lastVisitedAt)[0]?.relPath ?? null;
    setActiveTrackedRelPath(next);
    return next;
  }, []);

  const canGoBack = history.index > 0;
  const canGoForward = history.index >= 0 && history.index < history.stack.length - 1;
  const backTargetName = canGoBack ? extractFileMeta(history.stack[history.index - 1] ?? '').name : undefined;
  const forwardTargetName = canGoForward ? extractFileMeta(history.stack[history.index + 1] ?? '').name : undefined;

  const recentRelPaths = useMemo(() => {
    const orderedOpen = [...tabs].sort((a, b) => b.lastVisitedAt - a.lastVisitedAt).map((t) => t.relPath);
    const out = [...orderedOpen];
    for (const cPath of closedTabs) {
      if (!out.includes(cPath)) out.push(cPath);
    }
    return out;
  }, [closedTabs, tabs]);

  return {
    tabs,
    closedTabs,
    recentRelPaths,
    secondaryRelPath,
    restoredActiveRelPath: initial.activeRelPath,
    canGoBack,
    canGoForward,
    backTargetName,
    forwardTargetName,
    recordOpen,
    setTabDirty,
    setSecondaryRelPath,
    closeTab,
    closeOtherTabs,
    closeTabsToRight,
    closeAllTabs,
    reopenLastClosedTab,
    goBack,
    goForward,
    rollbackHistoryNavigation,
    remapPath,
    removePrefix,
  };
}
