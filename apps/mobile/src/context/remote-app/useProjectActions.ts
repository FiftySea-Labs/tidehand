import { useCallback, useMemo } from 'react';
import type { RemoteRpcClient } from '@tidehand/remote-protocol';
import {
  analyzeRemoteProjectImage,
  cancelRemoteProjectAiInlineEdit,
  getRemoteProjectPdfInfo,
  getRemoteProjectThumb,
  previewRemoteProjectFile,
  revertRemoteProjectChangeHunk,
  runRemoteProjectAiInlineEdit,
  transcribeRemoteProjectAudio,
} from '../../features/projects/projectMediaClient';
import {
  approveRemoteProjectAutomation,
  createRemoteProjectEntry,
  downloadRemoteProjectFile,
  evaluateRemoteProjectCrossTopicNudge,
  getRemoteProject,
  getRemoteProjectChange,
  listRemoteProjectBacklinks,
  listRemoteProjectChanges,
  listRemoteProjectConversations,
  listRemoteProjectDir,
  listRemoteProjects,
  listRemoteProjectSchedules,
  moveRemoteProjectEntry,
  patchRemoteProjectFrontmatter,
  readRemoteProjectFile,
  readRemoteProjectMemory,
  reapplyRemoteProjectChange,
  renameRemoteProjectEntry,
  saveRemoteProjectAsset,
  searchRemoteProject,
  togglePinRemoteProjectFile,
  trashRemoteProjectEntry,
  undoRemoteProjectChange,
  updateRemoteProject,
  updateRemoteProjectFrontmatter,
  uploadRemoteProjectFile,
  writeRemoteProjectFile,
  writeRemoteProjectMemory,
  type MobileProjectBacklinkEntry,
  type MobileProjectChangeDetail,
  type MobileProjectChangeSummary,
  type MobileProjectConversationSummary,
  type MobileProjectCrossTopicNudge,
  type MobileProjectDetail,
  type MobileProjectDirResponse,
  type MobileProjectFileReadResult,
  type MobileProjectFrontmatterValue,
  type MobileProjectSchedulesSummary,
  type MobileProjectSearchResult,
  type MobileProjectSummary,
} from '../../features/projects/projectClient';
import type {
  MobileProjectFileDownloadResult,
  MobileProjectFileUploadParams,
  MobileProjectFileUploadResult,
} from '../../features/media/transferClient';
import { useHostSessionStore } from '../../stores/remoteStores';

export interface ProjectActionDeps {
  getActiveRpc: () => RemoteRpcClient | null;
  setProjects?: (next: MobileProjectSummary[]) => void;
}

export function useProjectActions(deps: ProjectActionDeps) {
  const { getActiveRpc, setProjects } = deps;

  const caps = () => useHostSessionStore.getState().hostCapabilities;

  const listProjects = useCallback(async (): Promise<MobileProjectSummary[]> => {
    const list = await listRemoteProjects(getActiveRpc(), caps());
    setProjects?.(list);
    return list;
  }, [getActiveRpc, setProjects]);

  const getProject = useCallback(
    async (projectId: string): Promise<MobileProjectDetail> => {
      return getRemoteProject(getActiveRpc(), caps(), projectId);
    },
    [getActiveRpc],
  );

  const updateProject = useCallback(
    async (params: { projectId: string; expectedVersion?: number; name?: string }) => {
      return updateRemoteProject(getActiveRpc(), caps(), params);
    },
    [getActiveRpc],
  );

  const listProjectDir = useCallback(
    async (params: {
      projectId: string;
      relDir?: string;
      filter?: 'all' | 'md' | 'pdf' | 'media' | 'sheet';
      sort?: 'name' | 'recent';
      includeFrontmatter?: boolean;
    }): Promise<MobileProjectDirResponse> => {
      return listRemoteProjectDir(getActiveRpc(), caps(), params);
    },
    [getActiveRpc],
  );

  const readProjectFile = useCallback(
    async (projectId: string, relPath: string): Promise<MobileProjectFileReadResult> => {
      return readRemoteProjectFile(getActiveRpc(), caps(), projectId, relPath);
    },
    [getActiveRpc],
  );

  const writeProjectFile = useCallback(
    async (params: {
      projectId: string;
      relPath: string;
      content: string;
      expectedSha256?: string;
      autoTouchFrontmatter?: boolean;
    }) => {
      return writeRemoteProjectFile(getActiveRpc(), caps(), params);
    },
    [getActiveRpc],
  );

  const patchProjectFrontmatter = useCallback(
    async (params: {
      projectId: string;
      relPath: string;
      patch: Record<string, MobileProjectFrontmatterValue | null>;
      expectedSha256?: string;
    }) => {
      return patchRemoteProjectFrontmatter(getActiveRpc(), caps(), params);
    },
    [getActiveRpc],
  );

  const updateProjectFrontmatter = useCallback(
    async (params: {
      projectId: string;
      relPath: string;
      patch: Record<string, MobileProjectFrontmatterValue | null>;
      expectedSha256?: string;
    }) => {
      return updateRemoteProjectFrontmatter(getActiveRpc(), caps(), params);
    },
    [getActiveRpc],
  );

  const createProjectEntry = useCallback(
    async (params: {
      projectId: string;
      parentRelDir?: string;
      name: string;
      kind: 'md' | 'thesis' | 'csv' | 'folder';
      initialContent?: string;
    }) => {
      return createRemoteProjectEntry(getActiveRpc(), caps(), params);
    },
    [getActiveRpc],
  );

  const uploadProjectFile = useCallback(
    async (params: MobileProjectFileUploadParams): Promise<MobileProjectFileUploadResult> => {
      const conn = useHostSessionStore.getState().connectionState;
      const transport = params.transport ?? (conn.kind === 'online' ? conn.route : undefined);
      return uploadRemoteProjectFile(getActiveRpc(), caps(), { ...params, transport });
    },
    [getActiveRpc],
  );

  const downloadProjectFile = useCallback(
    async (params: {
      projectId: string;
      relPath: string;
      signal?: AbortSignal;
      onProgress?: (percent: number) => void;
    }): Promise<MobileProjectFileDownloadResult> => {
      const conn = useHostSessionStore.getState().connectionState;
      const transport = conn.kind === 'online' ? conn.route : undefined;
      return downloadRemoteProjectFile(getActiveRpc(), caps(), { ...params, transport });
    },
    [getActiveRpc],
  );

  const renameProjectEntry = useCallback(
    async (params: { projectId: string; relPath: string; newName: string }) => {
      return renameRemoteProjectEntry(getActiveRpc(), caps(), params);
    },
    [getActiveRpc],
  );

  const moveProjectEntry = useCallback(
    async (params: { projectId: string; relPath: string; targetParentRelDir?: string }) => {
      return moveRemoteProjectEntry(getActiveRpc(), caps(), params);
    },
    [getActiveRpc],
  );

  const trashProjectEntry = useCallback(
    async (params: { projectId: string; relPath: string }) => {
      return trashRemoteProjectEntry(getActiveRpc(), caps(), params);
    },
    [getActiveRpc],
  );

  const togglePinProjectFile = useCallback(
    async (params: { projectId: string; relPath: string }) => {
      return togglePinRemoteProjectFile(getActiveRpc(), caps(), params);
    },
    [getActiveRpc],
  );

  const saveProjectAsset = useCallback(
    async (params: { projectId: string; currentRelPath?: string; fileName?: string; dataBase64: string }) => {
      return saveRemoteProjectAsset(getActiveRpc(), caps(), params);
    },
    [getActiveRpc],
  );

  const searchProject = useCallback(
    async (params: { projectId: string; query: string; limit?: number }): Promise<MobileProjectSearchResult> => {
      return searchRemoteProject(getActiveRpc(), caps(), params);
    },
    [getActiveRpc],
  );

  const listProjectBacklinks = useCallback(
    async (projectId: string, relPath: string): Promise<MobileProjectBacklinkEntry[]> => {
      return listRemoteProjectBacklinks(getActiveRpc(), caps(), projectId, relPath);
    },
    [getActiveRpc],
  );

  const readProjectMemory = useCallback(
    async (projectId: string) => {
      return readRemoteProjectMemory(getActiveRpc(), caps(), projectId);
    },
    [getActiveRpc],
  );

  const writeProjectMemory = useCallback(
    async (params: { projectId: string; content: string; expectedSha256?: string }) => {
      return writeRemoteProjectMemory(getActiveRpc(), caps(), params);
    },
    [getActiveRpc],
  );

  const listProjectConversations = useCallback(
    async (params: {
      projectId: string;
      relPath?: string;
      entityId?: string;
      query?: string;
      limit?: number;
    }): Promise<MobileProjectConversationSummary[]> => {
      return listRemoteProjectConversations(getActiveRpc(), caps(), params);
    },
    [getActiveRpc],
  );

  const listProjectSchedules = useCallback(
    async (projectId: string): Promise<MobileProjectSchedulesSummary> => {
      return listRemoteProjectSchedules(getActiveRpc(), caps(), projectId);
    },
    [getActiveRpc],
  );

  const listProjectChanges = useCallback(
    async (projectId: string, limit = 30): Promise<MobileProjectChangeSummary[]> => {
      return listRemoteProjectChanges(getActiveRpc(), caps(), projectId, limit);
    },
    [getActiveRpc],
  );

  const getProjectChange = useCallback(
    async (projectId: string, changeSetId: string): Promise<MobileProjectChangeDetail> => {
      return getRemoteProjectChange(getActiveRpc(), caps(), projectId, changeSetId);
    },
    [getActiveRpc],
  );

  const undoProjectChange = useCallback(
    async (projectId: string, changeSetId: string) => {
      return undoRemoteProjectChange(getActiveRpc(), caps(), projectId, changeSetId);
    },
    [getActiveRpc],
  );

  const reapplyProjectChange = useCallback(
    async (projectId: string, changeSetId: string) => {
      return reapplyRemoteProjectChange(getActiveRpc(), caps(), projectId, changeSetId);
    },
    [getActiveRpc],
  );

  const revertProjectChangeHunk = useCallback(
    async (params: { projectId: string; changeSetId: string; path: string; hunkIndex: number }) => {
      return revertRemoteProjectChangeHunk(getActiveRpc(), caps(), params);
    },
    [getActiveRpc],
  );

  const getProjectFileThumb = useCallback(
    async (projectId: string, relPath: string) => {
      return getRemoteProjectThumb(getActiveRpc(), caps(), projectId, relPath);
    },
    [getActiveRpc],
  );

  const analyzeProjectImage = useCallback(
    async (params: { projectId: string; relPath: string; language?: string }) => {
      return analyzeRemoteProjectImage(getActiveRpc(), caps(), params);
    },
    [getActiveRpc],
  );

  const transcribeProjectAudio = useCallback(
    async (params: {
      projectId: string;
      relPath: string;
      mode?: 'auto' | 'local' | 'cloud';
      language?: 'auto' | 'zh' | 'en';
    }) => {
      return transcribeRemoteProjectAudio(getActiveRpc(), caps(), params);
    },
    [getActiveRpc],
  );

  const previewProjectFile = useCallback(
    async (params: { projectId: string; relPath: string; sheet?: string }) => {
      return previewRemoteProjectFile(getActiveRpc(), caps(), params);
    },
    [getActiveRpc],
  );

  const getProjectPdfInfo = useCallback(
    async (projectId: string, relPath: string) => {
      return getRemoteProjectPdfInfo(getActiveRpc(), caps(), projectId, relPath);
    },
    [getActiveRpc],
  );

  const runProjectAiInlineEdit = useCallback(
    async (params: {
      projectId: string;
      relPath: string;
      selectionText: string;
      instruction: string;
      prefixContext?: string;
      suffixContext?: string;
      requestId?: string;
      language?: string;
    }) => {
      return runRemoteProjectAiInlineEdit(getActiveRpc(), caps(), params);
    },
    [getActiveRpc],
  );

  const cancelProjectAiInlineEdit = useCallback(
    async (params: { projectId: string; requestId: string }) => {
      return cancelRemoteProjectAiInlineEdit(getActiveRpc(), caps(), params);
    },
    [getActiveRpc],
  );

  const approveProjectAutomation = useCallback(
    async (params: { projectId: string; key: string; sha256: string }) => {
      return approveRemoteProjectAutomation(getActiveRpc(), caps(), params);
    },
    [getActiveRpc],
  );

  const evaluateProjectCrossTopicNudge = useCallback(
    async (params: {
      sessionReferencedRelPaths: readonly string[];
      turnCount: number;
      openedFileRelPath: string;
    }): Promise<MobileProjectCrossTopicNudge> => {
      return evaluateRemoteProjectCrossTopicNudge(getActiveRpc(), caps(), params);
    },
    [getActiveRpc],
  );

  const startProjectWatch = useCallback(
    async (projectId: string): Promise<{ watchId?: string; active: boolean; stop: () => Promise<void> } | null> => {
      const rpc = getActiveRpc();
      if (!rpc || !projectId) return null;
      const res = (await rpc.invoke('projects.watchStart', { projectId })) as
        | { watchId?: string; active?: boolean }
        | undefined;
      const watchId = typeof res?.watchId === 'string' && res.watchId.trim() ? res.watchId.trim() : undefined;
      let stopped = false;
      const stop = async () => {
        if (stopped) return;
        stopped = true;
        try {
          if (watchId) {
            await rpc.invoke('projects.watchStop', { projectId, watchId });
          }
        } catch {
          // Best-effort cleanup if host disconnected or session closed.
        } finally {
          void rpc.unsubscribe([`project:${projectId}:fs` as `project:${string}:fs`]).catch(() => {});
        }
      };
      return { watchId, active: Boolean(res?.active && watchId), stop };
    },
    [getActiveRpc],
  );

  const stopProjectWatch = useCallback(
    async (projectId: string, watchId?: string): Promise<void> => {
      const rpc = getActiveRpc();
      if (!rpc || !projectId) return;
      try {
        if (watchId) {
          await rpc.invoke('projects.watchStop', { projectId, watchId });
        }
      } finally {
        void rpc.unsubscribe([`project:${projectId}:fs` as `project:${string}:fs`]).catch(() => {});
      }
    },
    [getActiveRpc],
  );

  return useMemo(
    () => ({
      listProjects,
      getProject,
      updateProject,
      listProjectDir,
      readProjectFile,
      writeProjectFile,
      patchProjectFrontmatter,
      updateProjectFrontmatter,
      createProjectEntry,
      uploadProjectFile,
      downloadProjectFile,
      renameProjectEntry,
      moveProjectEntry,
      trashProjectEntry,
      togglePinProjectFile,
      saveProjectAsset,
      searchProject,
      listProjectBacklinks,
      readProjectMemory,
      writeProjectMemory,
      listProjectConversations,
      listProjectSchedules,
      listProjectChanges,
      getProjectChange,
      undoProjectChange,
      reapplyProjectChange,
      revertProjectChangeHunk,
      getProjectFileThumb,
      analyzeProjectImage,
      transcribeProjectAudio,
      previewProjectFile,
      getProjectPdfInfo,
      runProjectAiInlineEdit,
      cancelProjectAiInlineEdit,
      approveProjectAutomation,
      evaluateProjectCrossTopicNudge,
      startProjectWatch,
      stopProjectWatch,
    }),
    [
      listProjects,
      getProject,
      updateProject,
      listProjectDir,
      readProjectFile,
      writeProjectFile,
      patchProjectFrontmatter,
      updateProjectFrontmatter,
      createProjectEntry,
      uploadProjectFile,
      downloadProjectFile,
      renameProjectEntry,
      moveProjectEntry,
      trashProjectEntry,
      togglePinProjectFile,
      saveProjectAsset,
      searchProject,
      listProjectBacklinks,
      readProjectMemory,
      writeProjectMemory,
      listProjectConversations,
      listProjectSchedules,
      listProjectChanges,
      getProjectChange,
      undoProjectChange,
      reapplyProjectChange,
      revertProjectChangeHunk,
      getProjectFileThumb,
      analyzeProjectImage,
      transcribeProjectAudio,
      previewProjectFile,
      getProjectPdfInfo,
      runProjectAiInlineEdit,
      cancelProjectAiInlineEdit,
      approveProjectAutomation,
      evaluateProjectCrossTopicNudge,
      startProjectWatch,
      stopProjectWatch,
    ],
  );
}
