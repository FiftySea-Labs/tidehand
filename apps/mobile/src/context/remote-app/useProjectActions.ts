import { useCallback, useMemo } from 'react';
import type { RemoteRpcClient } from '@tidehand/remote-protocol';
import {
  approveRemoteProjectAutomation,
  createRemoteProjectEntry,
  getRemoteProject,
  listRemoteProjectBacklinks,
  listRemoteProjectConversations,
  listRemoteProjectDir,
  listRemoteProjects,
  listRemoteProjectSchedules,
  moveRemoteProjectEntry,
  readRemoteProjectFile,
  readRemoteProjectMemory,
  renameRemoteProjectEntry,
  saveRemoteProjectAsset,
  searchRemoteProject,
  togglePinRemoteProjectFile,
  trashRemoteProjectEntry,
  updateRemoteProject,
  updateRemoteProjectFrontmatter,
  writeRemoteProjectFile,
  writeRemoteProjectMemory,
  type MobileProjectBacklinkEntry,
  type MobileProjectConversationSummary,
  type MobileProjectDetail,
  type MobileProjectDirResponse,
  type MobileProjectFileReadResult,
  type MobileProjectFrontmatterValue,
  type MobileProjectSchedulesSummary,
  type MobileProjectSearchResult,
  type MobileProjectSummary,
} from '../../features/projects/projectClient';
import { useHostSessionStore } from '../../stores/remoteStores';

export interface ProjectActionDeps {
  getActiveRpc: () => RemoteRpcClient | null;
}

export function useProjectActions(deps: ProjectActionDeps) {
  const { getActiveRpc } = deps;

  const caps = () => useHostSessionStore.getState().hostCapabilities;

  const listProjects = useCallback(async (): Promise<MobileProjectSummary[]> => {
    return listRemoteProjects(getActiveRpc(), caps());
  }, [getActiveRpc]);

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
    async (params: { projectId: string; relPath: string; content: string; expectedSha256?: string }) => {
      return writeRemoteProjectFile(getActiveRpc(), caps(), params);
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

  const approveProjectAutomation = useCallback(
    async (params: { projectId: string; key: string; sha256: string }) => {
      return approveRemoteProjectAutomation(getActiveRpc(), caps(), params);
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
      updateProjectFrontmatter,
      createProjectEntry,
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
      approveProjectAutomation,
    }),
    [
      listProjects,
      getProject,
      updateProject,
      listProjectDir,
      readProjectFile,
      writeProjectFile,
      updateProjectFrontmatter,
      createProjectEntry,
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
      approveProjectAutomation,
    ],
  );
}
