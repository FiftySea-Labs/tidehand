/**
 * Multi-tab document state, Back/Forward navigation history (`Cmd+[/]`),
 * and optional secondary split document pane for Desktop Projects.
 */

import { createSignal } from 'solid-js';
import type { ProjectActiveSelection } from './live-types';

const MAX_OPEN_TABS = 12;
const MAX_HISTORY_ENTRIES = 60;

export function useProjectTabs() {
  const [tabs, setTabs] = createSignal<ProjectActiveSelection[]>([]);
  const [history, setHistory] = createSignal<ProjectActiveSelection[]>([]);
  const [historyIndex, setHistoryIndex] = createSignal(-1);
  const [secondarySelection, setSecondarySelection] = createSignal<ProjectActiveSelection | undefined>();

  function reset() {
    setTabs([]);
    setHistory([]);
    setHistoryIndex(-1);
    setSecondarySelection(undefined);
  }

  function recordSelection(sel: ProjectActiveSelection | undefined, options?: { fromHistory?: boolean }) {
    if (!sel) return;
    setTabs((prev) => {
      if (prev.some((t) => t.kind === sel.kind && t.relPath === sel.relPath)) return prev;
      const next = [...prev, { kind: sel.kind, relPath: sel.relPath }];
      return next.length > MAX_OPEN_TABS ? next.slice(next.length - MAX_OPEN_TABS) : next;
    });
    if (options?.fromHistory) return;
    setHistory((prev) => {
      const idx = historyIndex();
      const head = idx >= 0 ? prev.slice(0, idx + 1) : prev;
      const last = head[head.length - 1];
      if (last && last.kind === sel.kind && last.relPath === sel.relPath) return head;
      const next = [...head, { kind: sel.kind, relPath: sel.relPath }];
      const trimmed = next.length > MAX_HISTORY_ENTRIES ? next.slice(next.length - MAX_HISTORY_ENTRIES) : next;
      setHistoryIndex(trimmed.length - 1);
      return trimmed;
    });
  }

  function closeTab(relPath: string, activeRelPath?: string): ProjectActiveSelection | undefined {
    let fallback: ProjectActiveSelection | undefined;
    setTabs((prev) => {
      const idx = prev.findIndex((t) => t.relPath === relPath);
      const next = prev.filter((t) => t.relPath !== relPath);
      if (activeRelPath === relPath) {
        fallback = next[Math.min(idx, next.length - 1)];
      }
      return next;
    });
    if (secondarySelection()?.relPath === relPath) {
      setSecondarySelection(undefined);
    }
    return fallback;
  }

  const canGoBack = () => historyIndex() > 0;
  const canGoForward = () => historyIndex() >= 0 && historyIndex() < history().length - 1;

  function stepBack(): ProjectActiveSelection | undefined {
    if (!canGoBack()) return undefined;
    const nextIdx = historyIndex() - 1;
    setHistoryIndex(nextIdx);
    return history()[nextIdx];
  }

  function stepForward(): ProjectActiveSelection | undefined {
    if (!canGoForward()) return undefined;
    const nextIdx = historyIndex() + 1;
    setHistoryIndex(nextIdx);
    return history()[nextIdx];
  }

  return {
    tabs,
    secondarySelection,
    setSecondarySelection,
    canGoBack,
    canGoForward,
    reset,
    recordSelection,
    closeTab,
    stepBack,
    stepForward,
  };
}
