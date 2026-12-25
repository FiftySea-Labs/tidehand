/**
 * Desktop `localStorage` adapter and reactive SolidJS helper for remembering
 * per-folder Project display preferences (list/table/gallery/calendar,
 * month/timeline sub-mode, and selected calendar date field) scoped by
 * `(hostId, projectId, relDir)`.
 */

import {
  clearProjectFolderViewPrefsForHost,
  normalizeProjectFolderRelDir,
  patchProjectFolderViewPref,
  readProjectFolderViewPref,
  type ProjectFolderViewPreference,
  type ProjectFolderViewPreferencePatch,
  type SyncKeyValueStorageLike,
} from '@tidehand/composer-kit';
import { createEffect, createMemo, createSignal, untrack } from 'solid-js';
import type { ProjectManifestV1 } from '../../../../shared/projects';
import type { ProjectActiveSelection, ProjectFolderViewMode, ProjectListDirResponse } from '../live-types';
import { pickSmartFolderViewMode, resolveManifestDefaultFolderView } from './projectReadingActions';

function getDesktopLocalStorage(): SyncKeyValueStorageLike | null {
  try {
    return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function readDesktopProjectFolderViewPref(
  hostId: string | undefined,
  projectId: string,
  relDir: string | undefined,
  storage: SyncKeyValueStorageLike | null = getDesktopLocalStorage(),
): ProjectFolderViewPreference | null {
  return readProjectFolderViewPref(storage, hostId, projectId, relDir);
}

export function saveDesktopProjectFolderViewPref(
  hostId: string | undefined,
  projectId: string,
  relDir: string | undefined,
  patch: ProjectFolderViewPreferencePatch,
  storage: SyncKeyValueStorageLike | null = getDesktopLocalStorage(),
): ProjectFolderViewPreference | null {
  return patchProjectFolderViewPref(storage, hostId, projectId, relDir, patch);
}

const [desktopPrefsEpoch, setDesktopPrefsEpoch] = createSignal(0);

export function getDesktopProjectFolderViewPrefsEpoch(): number {
  return desktopPrefsEpoch();
}

export function clearDesktopProjectFolderViewPrefsForHost(
  hostId: string | undefined,
  storage: SyncKeyValueStorageLike | null = getDesktopLocalStorage(),
): void {
  clearProjectFolderViewPrefsForHost(storage, hostId);
  setDesktopPrefsEpoch((v) => v + 1);
}

/**
 * Manages the active directory's view mode (`list | table | gallery | calendar`)
 * with precedence: explicit user selection (persisted per host/project/folder) >
 * `manifest.propertySchemas[dir].defaultView` > smart directory heuristic.
 */
export function useDesktopProjectFolderViewMode(params: {
  hostId: () => string;
  projectId: () => string;
  selection: () => ProjectActiveSelection;
  manifest: () => ProjectManifestV1 | undefined;
  dirData: () => ProjectListDirResponse | undefined;
  imageExts: ReadonlySet<string>;
}): {
  folderMode: () => ProjectFolderViewMode;
  setFolderMode: (mode: ProjectFolderViewMode) => void;
} {
  const scopeKey = createMemo(() =>
    params.selection().kind === 'dir'
      ? `${params.hostId()}::${params.projectId()}::${normalizeProjectFolderRelDir(params.selection().relPath)}`
      : undefined,
  );
  const [userPick, setUserPick] = createSignal<{ scopeKey: string; epoch: number; mode: ProjectFolderViewMode }>();
  const [smartPick, setSmartPick] = createSignal<{ scopeKey: string; mode: ProjectFolderViewMode }>();

  const savedViewMode = createMemo<ProjectFolderViewMode | undefined>(() => {
    void desktopPrefsEpoch();
    if (!scopeKey()) return undefined;
    return readDesktopProjectFolderViewPref(params.hostId(), params.projectId(), params.selection().relPath)?.viewMode;
  });

  // Compute smart default at most once per opened directory when no saved/user/manifest mode exists.
  createEffect(
    () => ({
      key: scopeKey(),
      epoch: desktopPrefsEpoch(),
      relPath: params.selection().relPath,
      manifest: params.manifest(),
      data: params.dirData(),
      saved: savedViewMode(),
      picked: userPick(),
    }),
    ({ key, epoch, relPath, manifest, data, saved, picked }) => {
      if (!key || !data || saved) return;
      if (picked && picked.scopeKey === key && picked.epoch === epoch) return;
      if (resolveManifestDefaultFolderView(manifest, relPath)) return;
      const curSmart = untrack(() => smartPick());
      if (curSmart && curSmart.scopeKey === key) return;
      if (normalizeProjectFolderRelDir(data.relDir) !== normalizeProjectFolderRelDir(relPath)) {
        return;
      }
      const resolved = pickSmartFolderViewMode(data.entries, params.imageExts, manifest, relPath);
      setSmartPick({ scopeKey: key, mode: resolved });
    },
  );

  const folderMode = createMemo<ProjectFolderViewMode>(() => {
    const key = scopeKey();
    if (!key) return 'list';
    const epoch = desktopPrefsEpoch();
    const picked = userPick();
    if (picked && picked.scopeKey === key && picked.epoch === epoch) return picked.mode;
    const saved = savedViewMode();
    if (saved) return saved;
    const manifestDefault = resolveManifestDefaultFolderView(params.manifest(), params.selection().relPath);
    if (manifestDefault) return manifestDefault;
    const smart = smartPick();
    if (smart && smart.scopeKey === key) return smart.mode;
    return 'list';
  });

  const setFolderMode = (mode: ProjectFolderViewMode) => {
    const key = scopeKey();
    if (!key) return;
    setUserPick({ scopeKey: key, epoch: untrack(() => desktopPrefsEpoch()), mode });
    saveDesktopProjectFolderViewPref(params.hostId(), params.projectId(), params.selection().relPath, {
      viewMode: mode,
    });
  };

  return { folderMode, setFolderMode };
}
