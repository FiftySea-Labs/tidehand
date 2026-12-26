import { useEffect, useRef } from 'react';
import type { ProjectFsChangeSignal } from '../../stores/remoteStores';

export interface ProjectWatchHandle {
  watchId?: string;
  active: boolean;
  stop: () => Promise<void>;
}

/**
 * Pure lifecycle controller for starting/stopping a remote project FS watcher with
 * strict unmount/dispose race safety (guarantees `stop()` is called even when
 * `startProjectWatch` resolves after unmount or host switch).
 */
export function mountProjectWatchLifecycle(params: {
  projectId: string;
  startProjectWatch: (projectId: string) => Promise<ProjectWatchHandle | null>;
}): () => void {
  let disposed = false;
  let stopHandle: (() => Promise<void>) | null = null;

  void params
    .startProjectWatch(params.projectId)
    .then((handle) => {
      if (!handle) return;
      if (disposed) {
        void handle.stop();
        return;
      }
      stopHandle = handle.stop;
    })
    .catch(() => {});

  return () => {
    disposed = true;
    const stop = stopHandle;
    stopHandle = null;
    if (stop) void stop();
  };
}

/**
 * Manages live FS watcher subscription (`projects.watchStart`/`watchStop`) and
 * debounced hot-refresh of directory listings, metadata, and cleanly opened files
 * for a Mobile/iPad Project detail screen.
 */
export function useProjectLiveWatch(params: {
  projectId?: string;
  activeHostId: string;
  hostOnlineEpoch: number;
  isOnline: boolean;
  isFocused: boolean;
  supportsV2: boolean;
  fsEventKey: string;
  projectFsEvent?: ProjectFsChangeSignal;
  openedFileRelPath?: string;
  openedOffline: boolean;
  startProjectWatch: (projectId: string) => Promise<ProjectWatchHandle | null>;
  refreshDir: () => Promise<void>;
  refreshMetadata: () => Promise<void>;
  onReloadOpenedFile: (relPath: string) => void;
}) {
  const {
    projectId,
    activeHostId,
    hostOnlineEpoch,
    isOnline,
    isFocused,
    supportsV2,
    fsEventKey,
    projectFsEvent,
    openedFileRelPath,
    openedOffline,
    startProjectWatch,
    refreshDir,
    refreshMetadata,
    onReloadOpenedFile,
  } = params;

  useEffect(() => {
    if (!projectId || !isOnline || !supportsV2 || !isFocused) return;
    return mountProjectWatchLifecycle({ projectId, startProjectWatch });
  }, [activeHostId, hostOnlineEpoch, isFocused, isOnline, projectId, startProjectWatch, supportsV2]);

  // Re-fetch the active directory listing whenever the screen regains focus OR the host
  // reconnects (`hostOnlineEpoch` advances while focused & online, such as returning from
  // iOS lock screen while staying on the same Project screen), skipping the initial mount
  // which is already loaded by `useProjectStudioLoaders`.
  const wasFocusedRef = useRef(isFocused);
  const lastOnlineEpochRef = useRef(hostOnlineEpoch);
  useEffect(() => {
    const previouslyFocused = wasFocusedRef.current;
    const prevEpoch = lastOnlineEpochRef.current;
    wasFocusedRef.current = isFocused;
    lastOnlineEpochRef.current = hostOnlineEpoch;
    const regainedFocus = !previouslyFocused && isFocused;
    const reconnectedOnline = hostOnlineEpoch > prevEpoch && isFocused;
    if ((regainedFocus || reconnectedOnline) && projectId && isOnline) {
      void refreshDir();
    }
  }, [hostOnlineEpoch, isFocused, isOnline, projectId, refreshDir]);

  const lastFsEventKeyRef = useRef(fsEventKey);
  const lastFsRevRef = useRef(projectFsEvent?.revision ?? 0);

  useEffect(() => {
    if (lastFsEventKeyRef.current !== fsEventKey) {
      lastFsEventKeyRef.current = fsEventKey;
      lastFsRevRef.current = projectFsEvent?.revision ?? 0;
      return;
    }
    const nextRev = projectFsEvent?.revision ?? 0;
    if (nextRev <= lastFsRevRef.current) return;
    const snap = projectFsEvent;
    const isProgressOnly =
      Boolean(snap?.transcribeProgress) &&
      (snap?.relPaths.length ?? 0) === 0 &&
      !snap?.manifestChanged &&
      !snap?.automationsChanged;
    if (isProgressOnly) {
      lastFsRevRef.current = nextRev;
      return;
    }
    const timer = setTimeout(() => {
      lastFsRevRef.current = nextRev;
      void refreshDir();
      if (snap?.manifestChanged || snap?.automationsChanged) {
        void refreshMetadata();
      }
      if (openedFileRelPath && !openedOffline && snap?.relPaths.includes(openedFileRelPath)) {
        onReloadOpenedFile(openedFileRelPath);
      }
    }, 220);
    return () => clearTimeout(timer);
  }, [fsEventKey, onReloadOpenedFile, openedFileRelPath, openedOffline, projectFsEvent, refreshDir, refreshMetadata]);
}
