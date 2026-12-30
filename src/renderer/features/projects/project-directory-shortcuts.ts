import { createEffect, createSignal } from 'solid-js';
import { invoke } from '../../app/host';
import type { ProjectListDirResponse } from './live-types';
import { remapDirectoryList, validDirectory } from './project-entry-navigation';

export type TreeRequest = { projectId: string; action: 'reveal' | 'new'; templateId?: string; path: string };
export const TREE_REQUEST = 'tidehand:project-tree-request';

export function requestTree(request: TreeRequest) {
  window.dispatchEvent(new CustomEvent(TREE_REQUEST, { detail: request }));
}

type Shortcuts = { pinned: string[]; recent: string[] };

function scopedPaths(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((dir) => typeof dir === 'string' && dir && validDirectory(dir));
}

export function useDirectoryShortcuts(projectId: () => string, hostId: () => string) {
  const key = () => JSON.stringify(['tidehand.project.directories.v1', hostId(), projectId()]);
  const [shortcuts, setShortcuts] = createSignal<Shortcuts>({ pinned: [], recent: [] });
  const save = (paths: Shortcuts) => {
    setShortcuts(paths);
    try {
      localStorage.setItem(key(), JSON.stringify(paths));
    } catch {
      // Shortcuts are still usable for this window.
    }
  };

  createEffect(key, (storageKey) => {
    setShortcuts({ pinned: [], recent: [] });
    let saved: Partial<Shortcuts>;
    try {
      saved = JSON.parse(localStorage.getItem(storageKey) ?? '{}') ?? {};
    } catch {
      return;
    }
    let cancelled = false;
    const pinned = scopedPaths(saved.pinned);
    const recent = scopedPaths(saved.recent);
    const load = async () => {
      const available = new Set<string>();
      for (const dir of new Set([...pinned, ...recent])) {
        if (cancelled) return;
        try {
          await invoke<ProjectListDirResponse>('projects.files.listDir', { projectId: projectId(), relDir: dir });
          available.add(dir);
        } catch {
          // A removed or inaccessible directory should not be offered.
        }
      }
      if (cancelled || storageKey !== key()) return;
      setShortcuts((current) => ({
        pinned: [...new Set([...current.pinned, ...pinned.filter((dir) => available.has(dir))])],
        recent: [...new Set([...current.recent, ...recent.filter((dir) => available.has(dir))])].slice(0, 6),
      }));
    };
    void load();
    return () => {
      cancelled = true;
    };
  });

  return {
    pinned: () => shortcuts().pinned,
    recent: () => shortcuts().recent.filter((dir) => !shortcuts().pinned.includes(dir)),
    toggle: (dir: string) => {
      const previous = shortcuts();
      save({
        ...previous,
        pinned: previous.pinned.includes(dir)
          ? previous.pinned.filter((path) => path !== dir)
          : [dir, ...previous.pinned],
      });
    },
    remember: (dir: string) => {
      if (!dir) return;
      const previous = shortcuts();
      save({ ...previous, recent: [dir, ...previous.recent.filter((path) => path !== dir)].slice(0, 6) });
    },
    change: (from: string, to?: string) =>
      save({
        pinned: remapDirectoryList(shortcuts().pinned, from, to),
        recent: remapDirectoryList(shortcuts().recent, from, to),
      }),
  };
}
