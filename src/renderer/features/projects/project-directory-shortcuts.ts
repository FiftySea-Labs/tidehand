import { createContext, createEffect, createMemo, createSignal, useContext } from 'solid-js';
import { uniqueProjectDirectories } from '../../../shared/project-search-scope';
import { isTransientDirectoryError } from './project-tree';
import { invoke } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { toast } from '../../ui/toast';
import type { ProjectListDirResponse } from './live-types';
import { remapDirectoryList, validDirectory } from './project-entry-navigation';

export type TreeRequest = {
  projectId: string;
  action: 'reveal' | 'rename' | 'new' | 'choose' | 'markdown' | 'worksets' | 'projectDuplicate' | 'projectClipboard';
  path: string;
  kind?: 'file' | 'dir';
  templateId?: string;
};
export const TREE_REQUEST = 'tidehand:project-tree-request';

export function requestTree(request: TreeRequest) {
  window.dispatchEvent(new CustomEvent(TREE_REQUEST, { detail: request }));
}

type Workset = { name: string; paths: string[]; lastUsed: number };
type Preferences = { pinned: string[]; recent: string[]; sets: Workset[] };
type StoredNavigation = { key: string; value: Preferences };
const empty = (): Preferences => ({ pinned: [], recent: [], sets: [] });

function scopedPaths(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((dir): dir is string => typeof dir === 'string' && !!dir && validDirectory(dir)))];
}

function loadPreferences(key: string, legacy: string): Preferences {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? localStorage.getItem(legacy) ?? '{}');
    const sets: Workset[] = Array.isArray(value?.sets)
      ? value.sets.flatMap((set: Workset) => {
          if (!set || typeof set.name !== 'string' || !set.name.trim()) return [];
          return [
            {
              name: set.name,
              paths: uniqueProjectDirectories(scopedPaths(set.paths)),
              lastUsed: Number(set.lastUsed) || 0,
            },
          ];
        })
      : [];
    return { pinned: scopedPaths(value?.pinned), recent: scopedPaths(value?.recent), sets };
  } catch {
    return empty();
  }
}

export function createDirectoryShortcuts(projectId: () => string, revision: () => number = () => 0) {
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const hostId = () => remote.activeHost()?.hostId ?? 'local';
  const principal = () => (remote.isRemote() ? remote.activeHost()?.effectiveAcl?.principalId : 'local');
  const key = createMemo(() => JSON.stringify(['tidehand.project.directories.v2', hostId(), principal(), projectId()]));
  const accessKey = createMemo(() => JSON.stringify([key(), remote.activeHost()?.effectiveAcl]));
  const [cache, setCache] = createSignal<StoredNavigation>();
  const prefs = createMemo(() => (cache()?.key === key() ? cache()!.value : empty()));
  const [active, setActive] = createSignal<string>();
  const [temporary, setTemporary] = createSignal<string[]>();
  const [verified, setVerified] = createSignal<{
    key: string;
    available: Set<string>;
  }>();
  const [visiblePins, setVisiblePins] = createSignal<{ scope: string; paths: Set<string> }>();
  const chosen = createMemo(() => prefs().sets.find((set) => set.name === active()));
  const selected = () => chosen()?.paths ?? temporary();
  const validationKey = createMemo(() =>
    JSON.stringify([accessKey(), revision(), selected(), prefs().pinned, prefs().recent]),
  );
  const visible = (paths: string[]) =>
    verified()?.key === validationKey() ? paths.filter((dir) => verified()!.available.has(dir)) : [];
  const scopes = createMemo(() => visible(selected() ?? []));
  const checking = () => verified()?.key !== validationKey();
  const validate = (paths: readonly string[]) => {
    const dirs = uniqueProjectDirectories(paths);
    if (dirs.length > 12 || !dirs.length || !dirs.every(validDirectory)) {
      toast.error(t('desktop.projects.worksetSize'));
      return;
    }
    return dirs;
  };
  const save = (value: Preferences) => {
    setCache({ key: key(), value });
    try {
      if (!principal()) throw new Error();
      localStorage.setItem(key(), JSON.stringify(value));
    } catch {
      toast.warning(t('desktop.projects.worksetTemporary'));
    }
  };
  const clear = () => {
    setActive(undefined);
    setTemporary(undefined);
  };
  createEffect(key, (storageKey) => {
    clear();
    const legacy = JSON.stringify(['tidehand.project.directories.v1', hostId(), projectId()]);
    setCache({ key: storageKey, value: principal() ? loadPreferences(storageKey, legacy) : empty() });
  });
  createEffect(validationKey, (token) => {
    let cancelled = false;
    const pending = [...new Set([...(selected() ?? []), ...prefs().pinned, ...prefs().recent])];
    const scope = accessKey();
    const available = new Set<string>();
    const pins = new Set(prefs().pinned);
    setVisiblePins((prev) => {
      if (prev?.scope !== scope) return;
      return { scope, paths: new Set([...prev.paths].filter((dir) => pins.has(dir))) };
    });
    const isCurrent = () => !cancelled && validationKey() === token;
    function recordPin(dir: string, allowed: boolean) {
      if (!pins.has(dir) || !isCurrent()) return;
      setVisiblePins((previous) => {
        const paths = new Set(previous?.scope === scope ? previous.paths : []);
        if (allowed) paths.add(dir);
        else paths.delete(dir);
        return { scope, paths };
      });
    }
    async function check() {
      for (let i = 0; i < pending.length; i += 3) {
        if (cancelled || validationKey() !== token) return;
        await Promise.all(
          pending.slice(i, i + 3).map(async (dir) => {
            try {
              const result = await invoke<ProjectListDirResponse>('projects.files.listDir', {
                projectId: projectId(),
                relDir: dir,
              });
              if (result.relDir === dir) available.add(dir);
              recordPin(dir, result.relDir === dir);
            } catch (error) {
              if (!isTransientDirectoryError(error)) recordPin(dir, false);
            }
          }),
        );
      }
      if (isCurrent()) setVerified({ key: token, available });
    }
    void check();
    return () => {
      cancelled = true;
    };
  });
  function activate(name: string) {
    setTemporary(undefined);
    setActive(name);
    save({ ...prefs(), sets: prefs().sets.map((set) => (set.name === name ? { ...set, lastUsed: Date.now() } : set)) });
  }
  function update(name: string, paths: readonly string[], previous?: string) {
    const value = prefs();
    if (!previous && value.sets.length >= 20) {
      toast.error(t('desktop.projects.worksetLimit'));
      return false;
    }
    const dirs = previous && !paths.length ? value.sets.find((set) => set.name === previous)?.paths : validate(paths);
    if (!dirs) return false;
    const title = name.trim();
    if (!title || value.sets.some((set) => set.name === title && title !== previous)) {
      toast.error(t('desktop.projects.worksetNameError'));
      return false;
    }
    const item = { name: title, paths: dirs, lastUsed: Date.now() };
    save({
      ...value,
      sets: previous ? value.sets.map((set) => (set.name === previous ? item : set)) : [...value.sets, item],
    });
    if (!previous || previous === active()) {
      setTemporary(undefined);
      setActive(title);
    }
    return true;
  }
  return {
    accessKey,
    identity: key,
    active,
    scopes,
    checking,
    clear,
    activate,
    update,
    sets: () => prefs().sets.map(({ name }) => name),
    scoped: () => active() !== undefined || temporary() !== undefined,
    unavailable: () => (checking() ? 0 : (selected()?.length ?? 0) - scopes().length),
    remove(name: string) {
      if (active() === name) clear();
      save({ ...prefs(), sets: prefs().sets.filter((set) => set.name !== name) });
    },
    select(paths: string[]) {
      const dirs = validate(paths);
      if (!dirs) return;
      setActive(undefined);
      setTemporary(dirs);
    },
    pinned: () =>
      visiblePins()?.scope === accessKey() ? prefs().pinned.filter((dir) => visiblePins()?.paths.has(dir)) : [],
    recent: () => visible(prefs().recent).filter((dir) => !prefs().pinned.includes(dir)),
    toggle(dir: string) {
      const { pinned } = prefs();
      save({ ...prefs(), pinned: pinned.includes(dir) ? pinned.filter((path) => path !== dir) : [dir, ...pinned] });
    },
    remember(dir: string) {
      if (!dir) return;
      save({ ...prefs(), recent: [dir, ...prefs().recent.filter((path) => path !== dir)].slice(0, 6) });
    },
    change(from: string, to?: string) {
      const remap = (paths: string[]) => remapDirectoryList(paths, from, to);
      const members = (paths: string[]) => (to ? uniqueProjectDirectories(remap(paths)) : paths);
      if (temporary()) setTemporary(members(temporary()!));
      save({
        pinned: remap(prefs().pinned),
        recent: remap(prefs().recent),
        sets: prefs().sets.map((set) => ({ ...set, paths: members(set.paths) })),
      });
    },
  };
}

export const DirectoryContext = createContext<ReturnType<typeof createDirectoryShortcuts> | null>(null);
export function useDirectoryShortcuts(projectId: () => string, _hostId?: () => string) {
  return useContext(DirectoryContext) ?? createDirectoryShortcuts(projectId);
}
