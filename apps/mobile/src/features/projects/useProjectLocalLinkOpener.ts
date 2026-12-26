import { useCallback } from 'react';
import { openProjectLocalLink, type OpenProjectLocalLinkParams } from './projectLocalLinkOpener';
import type {
  MobileProjectBacklinkEntry,
  MobileProjectConversationSummary,
  MobileProjectDirResponse,
  MobileProjectFileReadResult,
} from './projectClient';

export function useProjectLocalLinkOpener(params: {
  projectId?: string;
  folderLabel?: string;
  isOnline: boolean;
  supportsV2: boolean;
  useWideSplit: boolean;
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
    isOnline,
    supportsV2,
    useWideSplit,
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
        readProjectFile,
        listProjectDir,
        listProjectConversations,
        listProjectBacklinks,
        onOpenedFile: ({ file, relatedConvs, backlinks }) => {
          setOpenedFile(file);
          setOpenedOffline(false);
          setRelatedConvs(relatedConvs);
          setBacklinks(backlinks);
          if (!useWideSplit) setPhoneTab('files');
        },
        onOpenedDir: (nextRelDir, nextDirData) => {
          setRelDir(nextRelDir);
          setDirData(nextDirData);
          setOpenedFile(null);
          if (useWideSplit) setPadRailTab('files');
          else setPhoneTab('files');
        },
      }),
    [
      folderLabel,
      isOnline,
      listProjectBacklinks,
      listProjectConversations,
      listProjectDir,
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
