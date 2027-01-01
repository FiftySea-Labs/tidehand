import { moveConflictCopies } from './editor/projectDraftStore';
import { createSignal } from 'solid-js';
import type { ProjectActiveSelection } from './live-types';
import { isInside } from './project-entry-navigation';
import { createDocumentMemory, movedPath } from './projectDocumentState';

const MAX_OPEN_TABS = 12;
const MAX_HISTORY_ENTRIES = 60;
type Entry = ProjectActiveSelection;
export type TabCloseMode = 'one' | 'others' | 'right' | 'all';

export function tabsToClose(tabs: readonly Entry[], target: string, mode: TabCloseMode) {
  const index = tabs.findIndex((entry) => entry.relPath === target);
  if (index < 0) return [];
  if (mode === 'one') return tabs.slice(index, index + 1);
  if (mode === 'right') return tabs.slice(index + 1);
  if (mode === 'others') return tabs.filter((_, i) => i !== index);
  return tabs.slice();
}

export function useProjectTabs(recovery?: { scope: () => [string, string]; failed: () => void }) {
  const memory = createDocumentMemory();
  const [tabs, setTabs] = createSignal<Entry[]>([]);
  const [history, setHistory] = createSignal<Entry[]>([]);
  const [historyIndex, setHistoryIndex] = createSignal(-1);
  const [secondarySelection, setSecondarySelection] = createSignal<Entry>();
  const [closed, setClosed] = createSignal<Entry[]>([]);
  let recent: string[] = [];
  let pinned = new Set<string>();

  function reset() {
    setTabs([]);
    setHistory([]);
    setClosed([]);
    recent = [];
    pinned.clear();
    memory.reset();
    setHistoryIndex(-1);
    setSecondarySelection(undefined);
  }

  function retire(entry: Entry) {
    recent = recent.filter((path) => path !== entry.relPath);
    setClosed((prev) => [entry, ...prev.filter((t) => t.relPath !== entry.relPath)].slice(0, 12));
  }

  function recordSelection(sel: Entry | undefined, options?: { fromHistory?: boolean }) {
    if (!sel) return;
    if (secondarySelection()?.relPath === sel.relPath) setSecondarySelection(undefined);
    const entry = { kind: sel.kind, relPath: sel.relPath };
    recent = [entry.relPath, ...recent.filter((path) => path !== entry.relPath)];
    setClosed((prev) => prev.filter((t) => t.relPath !== entry.relPath));
    const open = tabs();
    if (!open.some((t) => t.relPath === entry.relPath)) {
      const next = [...open, entry];
      while (next.length > MAX_OPEN_TABS) {
        const path = [...recent]
          .reverse()
          .find((p) => !pinned.has(p) && p !== secondarySelection()?.relPath && p !== entry.relPath);
        const index = next.findIndex((t) => t.relPath === path);
        if (index < 0) break;
        retire(next.splice(index, 1)[0]);
      }
      setTabs(next);
    }
    if (options?.fromHistory || history()[historyIndex()]?.relPath === entry.relPath) return;
    const next = [...history().slice(0, historyIndex() + 1), entry].slice(-MAX_HISTORY_ENTRIES);
    setHistory(next);
    setHistoryIndex(next.length - 1);
  }

  function closeMany(items: readonly Entry[], activeRelPath?: string): Entry | undefined {
    if (!items.length) return;
    const removed = items.filter((item) => tabs().includes(item));
    if (!removed.length) return;
    const closing = new Set(removed.map((item) => item.relPath));
    const next = tabs().filter((item) => !closing.has(item.relPath));
    recent = recent.filter((path) => !closing.has(path));
    const active = removed.find((item) => item.relPath === activeRelPath);
    const ordered = active ? [active, ...removed.filter((item) => item !== active)] : removed;
    setClosed((prev) => [...ordered, ...prev.filter((item) => !closing.has(item.relPath))].slice(0, MAX_OPEN_TABS));
    setTabs(next);
    const fallback = active ? (next.find((item) => item.relPath === recent[0]) ?? next.at(-1)) : undefined;
    const secondary = secondarySelection();
    if (secondary && (closing.has(secondary.relPath) || secondary.relPath === fallback?.relPath)) {
      setSecondarySelection(undefined);
    }
    return fallback;
  }

  function closeTab(relPath: string, activeRelPath?: string) {
    return closeMany(tabsToClose(tabs(), relPath, 'one'), activeRelPath);
  }

  function move(oldPath: string, next: string, kind: 'dir' | 'file', active?: Entry) {
    if (recovery) {
      try {
        moveConflictCopies(...recovery.scope(), oldPath, next, kind);
      } catch {
        recovery.failed();
      }
    }
    memory.move(oldPath, next, kind);
    const rename = (path: string) => movedPath(path, oldPath, next, kind);
    const map = (t: Entry) => (rename(t.relPath) === t.relPath ? t : { ...t, relPath: rename(t.relPath) });
    const unique = (entries: Entry[]) => [...new Map(entries.map(map).map((t) => [t.relPath, t])).values()];
    pinned = new Set([...pinned].map(rename));
    recent = [...new Set(recent.map(rename))];
    setTabs(unique(tabs()));
    setClosed(unique(closed()).filter((t) => !recent.includes(t.relPath)));
    setHistory(history().map(map));
    setSecondarySelection((t) => (t ? map(t) : undefined));
    if (active) {
      const relPath = rename(active.relPath);
      if (relPath !== active.relPath) return { kind: active.kind, relPath };
    }
  }

  function remove(path: string) {
    memory.remove(path);
    const keep = (item: Entry) => !isInside(item.relPath, path);
    const prior = history()
      .slice(0, historyIndex() + 1)
      .filter(keep);
    setHistoryIndex(prior.length - 1);
    setHistory((items) => items.filter(keep));
    setTabs((items) => items.filter(keep));
    setClosed((items) => items.filter(keep));
    setSecondarySelection((item) => (item && keep(item) ? item : undefined));
    recent = recent.filter((p) => !isInside(p, path));
    pinned = new Set([...pinned].filter((p) => !isInside(p, path)));
  }

  function step(delta: number) {
    const dest = historyIndex() + delta;
    const entry = history()[dest];
    if (entry) setHistoryIndex(dest);
    return entry;
  }
  function recentEntries() {
    const entries = [...tabs(), ...closed()];
    return [...recent, ...closed().map((t) => t.relPath)].flatMap((path) => entries.filter((t) => t.relPath === path));
  }
  return {
    memory,
    restore(entries: Entry[], order: string[], active: Entry, secondary?: Entry) {
      setTabs(entries);
      recent = order;
      setSecondarySelection(secondary);
      setHistory([active]);
      setHistoryIndex(0);
    },
    remove,
    setPinned: (paths: string[]) => {
      pinned = new Set(paths);
    },
    recentEntries,
    tabs,
    secondarySelection,
    setSecondarySelection,
    closed,
    move,
    canGoBack: () => historyIndex() > 0,
    canGoForward: () => historyIndex() < history().length - 1,
    prevEntry: () => (historyIndex() > 0 ? history()[historyIndex() - 1] : undefined),
    nextEntry: () => (historyIndex() < history().length - 1 ? history()[historyIndex() + 1] : undefined),
    reset,
    recordSelection,
    closeTab,
    closeMany,
    stepBack: () => step(-1),
    stepForward: () => step(1),
  };
}
