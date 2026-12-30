import { isInside } from './project-entry-navigation';
import type { ProjectActiveSelection } from './live-types';

export interface DraftActions {
  dirty: () => boolean;
  save: () => Promise<boolean>;
  discard: () => void;
}

export function movedPath(path: string, oldPath: string, next: string, kind: 'dir' | 'file') {
  if (path === oldPath) return next;
  return kind === 'dir' && path.startsWith(oldPath + '/') ? next + path.slice(oldPath.length) : path;
}

export function tabLabel(tab: ProjectActiveSelection, all: readonly ProjectActiveSelection[]) {
  const stem = (entry: ProjectActiveSelection) => {
    const base = entry.relPath.split('/').pop() || '/';
    return entry.kind === 'file' ? base.replace(/\.(md|markdown)$/i, '') : base;
  };
  const label = stem(tab);
  const matches = all.filter((other) => other.relPath !== tab.relPath && stem(other) === label);
  if (matches.length === 0) return label;
  const parent = (entry: ProjectActiveSelection) => entry.relPath.split('/').slice(0, -1);
  const parts = parent(tab);
  const suffix = (entry: ProjectActiveSelection, n: number) => parent(entry).slice(-n).join('/');
  for (let i = 1; i <= parts.length; i++) {
    const candidate = suffix(tab, i);
    if (matches.every((other) => suffix(other, i) !== candidate)) return label + ' · ' + candidate;
  }
  return tab.relPath.includes('/') ? '/' + tab.relPath : '/' + (tab.relPath || label);
}

export type DocumentLocation = { anchor: number; head: number; scroll: number; innerScroll: number };
export function createDocumentMemory() {
  const records = new Map<string, DocumentLocation>();
  const active = new Set<{ path: string; capture?: () => DocumentLocation }>();
  function remember(path: string, location: DocumentLocation) {
    records.delete(path);
    records.set(path, location);
    if (records.size > 60) records.delete(records.keys().next().value!);
  }
  let snippets: string[] = [];
  let newPath: string | undefined;
  return {
    markCreated(path: string) {
      newPath = path;
    },
    creating(path: string) {
      return newPath === path;
    },
    consumeCreation(path: string) {
      const fresh = newPath === path;
      if (fresh) newPath = undefined;
      return fresh;
    },
    snippets: () => snippets,
    saveSnippet(text: string) {
      snippets = [text, ...snippets.filter((t) => t !== text)].slice(0, 8);
    },
    reset() {
      records.clear();
      active.clear();
      newPath = undefined;
      snippets = [];
    },
    read(path: string) {
      return records.get(path);
    },
    restore(path: string, position: DocumentLocation) {
      remember(path, position);
    },
    snapshot(path: string) {
      const live = [...active].find((entry) => entry.path === path);
      return live?.capture?.() ?? records.get(path);
    },
    track(path: string, capture?: () => DocumentLocation) {
      const entry = { path, capture };
      active.add(entry);
      return (location: DocumentLocation) => {
        if (active.delete(entry)) remember(entry.path, location);
      };
    },
    remove(path: string) {
      for (const entry of active) if (isInside(entry.path, path)) active.delete(entry);
      for (const key of records.keys()) if (isInside(key, path)) records.delete(key);
      if (newPath && isInside(newPath, path)) newPath = undefined;
    },
    move(oldPath: string, next: string, kind: 'file' | 'dir') {
      for (const entry of active) entry.path = movedPath(entry.path, oldPath, next, kind);
      if (newPath) newPath = movedPath(newPath, oldPath, next, kind);
      for (const [path, position] of [...records]) {
        const target = movedPath(path, oldPath, next, kind);
        if (target !== path) {
          records.delete(path);
          records.set(target, position);
        }
      }
    },
  };
}
export type DocumentMemory = ReturnType<typeof createDocumentMemory>;
