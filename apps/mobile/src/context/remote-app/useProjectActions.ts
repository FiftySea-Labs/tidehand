import { useCallback, useMemo } from 'react';
import type { RemoteRpcClient } from '@tidehand/remote-protocol';
import {
  approveRemoteProjectAutomation,
  createRemoteProjectEntry,
  getRemoteProject,
  listRemoteProjectConversations,
  listRemoteProjectDir,
  listRemoteProjects,
  listRemoteProjectSchedules,
  readRemoteProjectFile,
  writeRemoteProjectFile,
  type MobileProjectConversationSummary,
  type MobileProjectDetail,
  type MobileProjectDirResponse,
  type MobileProjectFileReadResult,
  type MobileProjectSchedulesSummary,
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
      listProjectDir,
      readProjectFile,
      writeProjectFile,
      createProjectEntry,
      listProjectConversations,
      listProjectSchedules,
      approveProjectAutomation,
    }),
    [
      listProjects,
      getProject,
      listProjectDir,
      readProjectFile,
      writeProjectFile,
      createProjectEntry,
      listProjectConversations,
      listProjectSchedules,
      approveProjectAutomation,
    ],
  );
}
