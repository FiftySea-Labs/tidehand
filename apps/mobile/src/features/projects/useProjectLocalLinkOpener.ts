import { useCallback } from 'react';
import type { MobileProjectResolveFileResult } from '../files/diffAndFilesStore';
import type { ProjectPadRailTab } from './layout/projectPadLayoutTypes';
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
  sessionId?: string;
  folderLabel?: string;
  cacheFence: ProjectCacheSecurityFence | null;
  pinnedFiles?: readonly string[];
  fileFilter: 'all' | 'md' | 'pdf' | 'media' | 'sheet';
  fileSort: 'name' | 'recent';
  isOnline: boolean;
  supportsV2: boolean;
  supportsWorkspacePreviewV1?: boolean;
  useWideSplit: boolean;
  confirmLeaveIfDirty: (action: () => void) => void;
  resolveProjectFile?: (params: {
    projectId: string;
    query: string;
    sessionId?: string;
  }) => Promise<MobileProjectResolveFileResult>;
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
  setPadRailTab: (tab: ProjectPadRailTab) => void;
  onLineJump?: (relPath: string, lineStart: number, lineEnd?: number) => void;
  onOpenPhoneFile?: (params: {
    file: MobileProjectFileReadResult;
    relatedConvs: MobileProjectConversationSummary[];
    backlinks: MobileProjectBacklinkEntry[];
    offline?: boolean;
    lineStart?: number;
    lineEnd?: number;
  }) => void;
  onAmbiguousCandidates?: OpenProjectLocalLinkParams['onAmbiguousCandidates'];
  onFallbackOutsideProject?: (rawPath: string, senderBotId?: string) => Promise<boolean>;
}) {
  const {
    projectId,
    sessionId,
    folderLabel,
    cacheFence,
    pinnedFiles,
    fileFilter,
    fileSort,
    isOnline,
    supportsV2,
    supportsWorkspacePreviewV1,
    useWideSplit,
    confirmLeaveIfDirty,
    resolveProjectFile,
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
    onLineJump,
    onOpenPhoneFile,
    onAmbiguousCandidates,
    onFallbackOutsideProject,
  } = params;

  return useCallback(
    async (rawPath: string, senderBotId?: string): Promise<boolean> => {
      const openedInProject = await openProjectLocalLink({
        rawPath,
        projectId,
        sessionId,
        folderLabel,
        cacheFence,
        isOnline,
        supportsV2,
        supportsWorkspacePreviewV1,
        dirFilter: fileFilter,
        dirSort: fileSort,
        includeFrontmatter: true,
        resolveProjectFile,
        readProjectFile,
        listProjectDir,
        listProjectConversations,
        listProjectBacklinks,
        onAmbiguousCandidates,
        onOpenedFile: ({ file, relatedConvs, backlinks, offline, lineStart, lineEnd }) => {
          if (!offline) {
            const cache = getSharedProjectOfflineCache();
            if (cache && cacheFence && projectId) {
              void cache.saveFile(cacheFence, projectId, file).catch(() => {});
              if (pinnedFiles?.includes(file.relPath)) {
                cachePinnedProjectFile(cacheFence.hostId, projectId, file);
              }
            }
          }
          confirmLeaveIfDirty(() => {
            if (!useWideSplit && onOpenPhoneFile) {
              onOpenPhoneFile({ file, relatedConvs, backlinks, offline, lineStart, lineEnd });
              return;
            }
            setOpenedFile(file);
            setOpenedOffline(Boolean(offline));
            setRelatedConvs(relatedConvs);
            setBacklinks(backlinks);
            if (!useWideSplit) setPhoneTab('files');
            if (lineStart && lineStart >= 1) {
              onLineJump?.(file.relPath, lineStart, lineEnd);
            }
          });
        },
        onOpenedDir: (nextRelDir, nextDirData, offline) => {
          if (!offline) {
            const cache = getSharedProjectOfflineCache();
            if (cache && cacheFence && projectId && fileFilter === 'all' && fileSort === 'name') {
              void cache.saveDir(cacheFence, projectId, nextRelDir, nextDirData).catch(() => {});
            }
          }
          confirmLeaveIfDirty(() => {
            setRelDir(nextRelDir);
            setDirData(nextDirData);
            setOpenedFile(null);
            if (useWideSplit) setPadRailTab('files');
            else setPhoneTab('files');
          });
        },
      });
      if (openedInProject) return true;
      if (onFallbackOutsideProject) {
        return onFallbackOutsideProject(rawPath, senderBotId);
      }
      return false;
    },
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
      onAmbiguousCandidates,
      onFallbackOutsideProject,
      onLineJump,
      onOpenPhoneFile,
      pinnedFiles,
      projectId,
      readProjectFile,
      resolveProjectFile,
      sessionId,
      setBacklinks,
      setDirData,
      setOpenedFile,
      setOpenedOffline,
      setPadRailTab,
      setPhoneTab,
      setRelDir,
      setRelatedConvs,
      supportsV2,
      supportsWorkspacePreviewV1,
      useWideSplit,
    ],
  );
}
