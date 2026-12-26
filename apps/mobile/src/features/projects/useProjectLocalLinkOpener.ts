import { useCallback } from 'react';
import { cachePinnedProjectFile } from './offlineCache';
import type {
  MobileProjectBacklinkEntry,
  MobileProjectConversationSummary,
  MobileProjectDirResponse,
  MobileProjectFileReadResult,
} from './projectClient';
import { openProjectLocalLink, type OpenProjectLocalLinkParams } from './projectLocalLinkOpener';
import { getSharedProjectOfflineCache, type ProjectCacheSecurityFence } from './projectOfflineCache';

export function useProjectLocalLinkOpener(params: {
  projectId?: string;
  folderLabel?: string;
  cacheFence: ProjectCacheSecurityFence | null;
  pinnedFiles?: readonly string[];
  fileFilter: 'all' | 'md' | 'pdf' | 'media' | 'sheet';
  fileSort: 'name' | 'recent';
  isOnline: boolean;
  supportsV2: boolean;
  useWideSplit: boolean;
  confirmLeaveIfDirty: (action: () => void) => void;
  readProjectFile: OpenProjectLocalLinkParams['readProjectFile'];
  listProjectDir: OpenProjectLocalLinkParams['listProjectDir'];
  listProjectConversations: OpenProjectLocalLinkParams['listProjectConversations'];
  listProjectBacklinks: OpenProjectLocalLinkParams['listProjectBacklinks'];
  setOpenedFile: (file: MobileProjectFileReadResult | null) => void;
  setOpenedOffline: (offline: boolean) => void;
  setRelatedConvs: (convs: MobileProjectConversationSummary[]) => void;
  setBacklinks: (links: MobileProjectBacklinkEntry[]) => void;
  setRelDir: (relDir: string) => void;
  setDirData: (dir: MobileProjectDirResponse | null) => void;
  setPhoneTab: (tab: 'chat' | 'files' | 'flows' | 'tasks') => void;
  setPadRailTab: (tab: 'files' | 'history' | 'flows' | 'tasks') => void;
}) {
  const {
    projectId,
    folderLabel,
    cacheFence,
    pinnedFiles,
    fileFilter,
    fileSort,
    isOnline,
    supportsV2,
    useWideSplit,
    confirmLeaveIfDirty,
    readProjectFile,
    listProjectDir,
    listProjectConversations,
    listProjectBacklinks,
    setOpenedFile,
    setOpenedOffline,
    setRelatedConvs,
    setBacklinks,
    setRelDir,
    setDirData,
    setPhoneTab,
    setPadRailTab,
  } = params;

  return useCallback(
    (rawPath: string) =>
      openProjectLocalLink({
        rawPath,
        projectId,
        folderLabel,
        isOnline,
        supportsV2,
        dirFilter: fileFilter,
        dirSort: fileSort,
        includeFrontmatter: true,
        readProjectFile,
        listProjectDir,
        listProjectConversations,
        listProjectBacklinks,
        onOpenedFile: ({ file, relatedConvs, backlinks }) => {
          const cache = getSharedProjectOfflineCache();
          if (cache && cacheFence && projectId) {
            void cache.saveFile(cacheFence, projectId, file).catch(() => {});
            if (pinnedFiles?.includes(file.relPath)) {
              cachePinnedProjectFile(cacheFence.hostId, projectId, file);
            }
          }
          confirmLeaveIfDirty(() => {
            setOpenedFile(file);
            setOpenedOffline(false);
            setRelatedConvs(relatedConvs);
            setBacklinks(backlinks);
            if (!useWideSplit) setPhoneTab('files');
          });
        },
        onOpenedDir: (nextRelDir, nextDirData) => {
          const cache = getSharedProjectOfflineCache();
          if (cache && cacheFence && projectId && fileFilter === 'all' && fileSort === 'name') {
            void cache.saveDir(cacheFence, projectId, nextRelDir, nextDirData).catch(() => {});
          }
          confirmLeaveIfDirty(() => {
            setRelDir(nextRelDir);
            setDirData(nextDirData);
            setOpenedFile(null);
            if (useWideSplit) setPadRailTab('files');
            else setPhoneTab('files');
          });
        },
      }),
    [
      cacheFence,
      confirmLeaveIfDirty,
      fileFilter,
      fileSort,
      folderLabel,
      isOnline,
      listProjectBacklinks,
      listProjectConversations,
      listProjectDir,
      pinnedFiles,
      projectId,
      readProjectFile,
      setBacklinks,
      setDirData,
      setOpenedFile,
      setOpenedOffline,
      setPadRailTab,
      setPhoneTab,
      setRelDir,
      setRelatedConvs,
      supportsV2,
      useWideSplit,
    ],
  );
}
