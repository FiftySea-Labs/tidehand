import { useCallback, useMemo } from 'react';
import type { RemoteRpcClient } from '@tidehand/remote-protocol';
import {
  createRemoteHostDir,
  createRemoteProject,
  inspectRemoteProjectDirectory,
  listRemoteHostDirs,
  listRemoteProjectSharing,
  listRemoteProjectTemplates,
  updateRemoteProjectSharing,
} from '../../features/projects/projectV3Client';
import {
  compileRemoteProjectExport,
  getRemoteProjectWordCountSummary,
  listRemoteProjectTimeline,
  type MobileProjectCompileFormat,
} from '../../features/projects/projectV6Client';
import {
  getRemoteProjectFileContext,
  getRemoteProjectJournalNeighbors,
  linkRemoteProjectMention,
  listRemoteProjectTasks,
  openOrCreateRemoteProjectJournal,
  rolloverRemoteProjectJournalTasks,
  toggleRemoteProjectTask,
} from '../../features/projects/projectV10Client';
import {
  applyRemoteProjectMemoryProposal,
  applyRemoteProjectTemplate,
  archiveRemoteProject,
  deleteRemoteProject,
  deleteRemoteProjectMemoryFile,
  exportRemoteProjectConfigBundle,
  exportRemoteProjectScenarioPack,
  getRemoteProjectPropertiesSummary,
  importRemoteProjectConfigBundle,
  linkRemoteProjectEntity,
  listRemoteProjectMemoryFiles,
  listRemoteProjectMemoryProposals,
  rebuildRemoteProjectIndex,
  rejectRemoteProjectMemoryProposal,
  unlinkRemoteProjectEntity,
  updateRemoteProjectSettings,
  type MobileProjectUpdateParams,
} from '../../features/projects/projectGovernanceClient';
import {
  analyzeRemoteProjectImage,
  analyzeRemoteProjectImagesBatch,
  cancelRemoteProjectAiInlineEdit,
  deleteRemoteProjectPdfAnnotation,
  editRemoteProjectSpreadsheetCell,
  getRemoteProjectPdfInfo,
  getRemoteProjectThumb,
  listRemoteProjectPdfAnnotations,
  ocrRemoteProjectPdfPages,
  previewRemoteProjectFile,
  readRemoteProjectSpreadsheetCell,
  readRemoteProjectSpreadsheetSheet,
  renderRemoteProjectHtml,
  revertRemoteProjectChangeHunk,
  runRemoteProjectAiInlineEdit,
  transcribeRemoteProjectAudio,
  upsertRemoteProjectPdfAnnotation,
  type MobileProjectPdfHighlightColor,
  type MobileProjectPdfHighlightRect,
} from '../../features/projects/projectMediaClient';
import {
  appendRemoteProjectFile,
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
import { createProjectSnippetActions } from '../../features/projects/projectSnippetClient';
import type {
  MobileProjectFileDownloadResult,
  MobileProjectFileUploadParams,
  MobileProjectFileUploadResult,
} from '../../features/media/transferClient';
import {
  PROJECT_READING_CAPABILITY,
  type ProjectReadingState,
  type ProjectReadingChange,
} from '@tidehand/remote-protocol';
import { flushProjectOfflineQueueOnConnect } from '../../features/projects/projectOfflineQueueRuntime';
import type { MobileKeyValueStorage } from '../../transport/persistentStorage';
import { useHostSessionStore } from '../../stores/remoteStores';

export interface ProjectActionDeps {
  encryptedMetaStorage: MobileKeyValueStorage;
  getActiveRpc: () => RemoteRpcClient | null;
  setProjects?: (next: MobileProjectSummary[]) => void;
}

export function useProjectActions(deps: ProjectActionDeps) {
  const { getActiveRpc, encryptedMetaStorage, setProjects } = deps;

  const flushOfflineProjectWrites = useCallback(
    async (hostId: string) => {
      const rpc = getActiveRpc();
      if (!rpc || useHostSessionStore.getState().activeHost?.hostId !== hostId) throw new Error('HOST_NOT_CONNECTED');
      await flushProjectOfflineQueueOnConnect(encryptedMetaStorage, hostId, rpc);
    },
    [getActiveRpc, encryptedMetaStorage],
  );

  const caps = () => useHostSessionStore.getState().hostCapabilities;

  const projectReading = useCallback(
    async (projectId: string, change?: ProjectReadingChange) => {
      const rpc = getActiveRpc();
      if (!rpc || !caps().has(PROJECT_READING_CAPABILITY)) throw new Error('HOST_UPGRADE_REQUIRED');
      return rpc.invoke<ProjectReadingState>(change ? 'projects.reading.update' : 'projects.reading.list', {
        projectId,
        ...change,
      });
    },
    [getActiveRpc],
  );
  const projectSnippets = useMemo(
    () => createProjectSnippetActions(getActiveRpc, useHostSessionStore.getState),
    [getActiveRpc],
  );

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
    async (params: MobileProjectUpdateParams) => {
      const res = await updateRemoteProjectSettings(getActiveRpc(), caps(), params);
      if (setProjects) {
        const list = await listRemoteProjects(getActiveRpc(), caps()).catch(() => null);
        if (list) setProjects(list);
      }
      return res;
    },
    [getActiveRpc, setProjects],
  );

  const applyProjectTemplate = useCallback(
    async (params: { projectId: string; templateId: string; focusMode?: string }) => {
      const res = await applyRemoteProjectTemplate(getActiveRpc(), caps(), params);
      if (setProjects) {
        const list = await listRemoteProjects(getActiveRpc(), caps()).catch(() => null);
        if (list) setProjects(list);
      }
      return res;
    },
    [getActiveRpc, setProjects],
  );

  const exportProjectScenarioPack = useCallback(
    async (projectId: string) => exportRemoteProjectScenarioPack(getActiveRpc(), caps(), projectId),
    [getActiveRpc],
  );

  const archiveProject = useCallback(
    async (params: { projectId: string; archived: boolean }) => {
      const res = await archiveRemoteProject(getActiveRpc(), caps(), params);
      if (setProjects) {
        const list = await listRemoteProjects(getActiveRpc(), caps()).catch(() => null);
        if (list) setProjects(list);
      }
      return res;
    },
    [getActiveRpc, setProjects],
  );

  const deleteProject = useCallback(
    async (params: { projectId: string; removeMetadataDir?: boolean }) => {
      const res = await deleteRemoteProject(getActiveRpc(), caps(), params);
      if (setProjects) {
        const list = await listRemoteProjects(getActiveRpc(), caps()).catch(() => null);
        if (list) setProjects(list);
      }
      return res;
    },
    [getActiveRpc, setProjects],
  );

  const linkProjectEntity = useCallback(
    async (params: { projectId: string; kind: 'bot' | 'group' | 'flow'; entityId: string }) => {
      return linkRemoteProjectEntity(getActiveRpc(), caps(), params);
    },
    [getActiveRpc],
  );

  const unlinkProjectEntity = useCallback(
    async (params: { projectId: string; kind: 'bot' | 'group' | 'flow'; entityId: string }) => {
      return unlinkRemoteProjectEntity(getActiveRpc(), caps(), params);
    },
    [getActiveRpc],
  );

  const listProjectMemoryFiles = useCallback(
    async (projectId: string) => listRemoteProjectMemoryFiles(getActiveRpc(), caps(), projectId),
    [getActiveRpc],
  );

  const deleteProjectMemoryFile = useCallback(
    async (projectId: string, fileName: string) =>
      deleteRemoteProjectMemoryFile(getActiveRpc(), caps(), projectId, fileName),
    [getActiveRpc],
  );

  const listProjectMemoryProposals = useCallback(
    async (projectId: string, status: 'pending' | 'applied' | 'rejected' | 'all' = 'pending') =>
      listRemoteProjectMemoryProposals(getActiveRpc(), caps(), projectId, status),
    [getActiveRpc],
  );

  const applyProjectMemoryProposal = useCallback(
    async (params: { projectId: string; proposalId: string; editedContent?: string; forceOverwrite?: boolean }) =>
      applyRemoteProjectMemoryProposal(getActiveRpc(), caps(), params),
    [getActiveRpc],
  );

  const rejectProjectMemoryProposal = useCallback(
    async (params: { projectId: string; proposalId: string }) =>
      rejectRemoteProjectMemoryProposal(getActiveRpc(), caps(), params),
    [getActiveRpc],
  );

  const exportProjectConfigBundle = useCallback(
    async (projectId: string) => exportRemoteProjectConfigBundle(getActiveRpc(), caps(), projectId),
    [getActiveRpc],
  );

  const importProjectConfigBundle = useCallback(
    async (params: { projectId: string; bundle: Record<string, unknown> }) =>
      importRemoteProjectConfigBundle(getActiveRpc(), caps(), params),
    [getActiveRpc],
  );

  const rebuildProjectIndex = useCallback(
    async (projectId: string) => rebuildRemoteProjectIndex(getActiveRpc(), caps(), projectId),
    [getActiveRpc],
  );

  const getProjectPropertiesSummary = useCallback(
    async (projectId: string) => getRemoteProjectPropertiesSummary(getActiveRpc(), caps(), projectId),
    [getActiveRpc],
  );

  const listHostDirs = useCallback(
    async (params?: { path?: string; showHidden?: boolean }) => listRemoteHostDirs(getActiveRpc(), caps(), params),
    [getActiveRpc],
  );

  const createHostDir = useCallback(
    async (params: { parentPath: string; name: string }) => createRemoteHostDir(getActiveRpc(), caps(), params),
    [getActiveRpc],
  );

  const inspectProjectDirectory = useCallback(
    async (rootPath: string) => inspectRemoteProjectDirectory(getActiveRpc(), caps(), rootPath),
    [getActiveRpc],
  );

  const listProjectTemplates = useCallback(
    async () => listRemoteProjectTemplates(getActiveRpc(), caps()),
    [getActiveRpc],
  );

  const createProject = useCallback(
    async (params: {
      name: string;
      rootPath: string;
      creationId?: string;
      leadBotId: string;
      templateId?: string;
      focusMode?: string;
      privacyIsolated?: boolean;
      icon?: string;
      color?: string;
      mode?: 'create' | 'import';
      reclaimHistory?: boolean;
    }) => {
      const res = await createRemoteProject(getActiveRpc(), caps(), params);
      if (setProjects) {
        const list = await listRemoteProjects(getActiveRpc(), caps()).catch(() => null);
        if (list) setProjects(list);
      }
      return res;
    },
    [getActiveRpc, setProjects],
  );

  const listProjectSharing = useCallback(
    async (projectId: string) => listRemoteProjectSharing(getActiveRpc(), caps(), projectId),
    [getActiveRpc],
  );

  const updateProjectSharing = useCallback(
    async (params: {
      projectId: string;
      principalId: string;
      expectedVersion?: number;
      mode: 'none' | 'view_only' | 'collaborate';
      conversationMode?: 'isolated' | 'shared';
      excludedSubdirs?: string[];
      syncBaseExecutors?: boolean;
    }) => updateRemoteProjectSharing(getActiveRpc(), caps(), params),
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
      templateId?: string;
      templateVars?: Record<string, string>;
      onExists?: 'error' | 'open_or_append';
    }) => {
      return createRemoteProjectEntry(getActiveRpc(), caps(), params);
    },
    [getActiveRpc],
  );

  const appendProjectFile = useCallback(
    async (params: {
      projectId: string;
      relPath: string;
      content: string;
      sectionHeading?: string;
      createIfMissing?: boolean;
      initialTitle?: string;
      initialFrontmatter?: Record<string, MobileProjectFrontmatterValue>;
      clientMutationId?: string;
    }) => {
      return appendRemoteProjectFile(getActiveRpc(), caps(), params);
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
    async (projectId: string, fileName?: string) => {
      return readRemoteProjectMemory(getActiveRpc(), caps(), projectId, fileName);
    },
    [getActiveRpc],
  );

  const writeProjectMemory = useCallback(
    async (params: { projectId: string; content: string; expectedSha256?: string; fileName?: string }) => {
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
      includeArchived?: boolean;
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

  const ocrProjectPdfPages = useCallback(
    async (params: {
      projectId: string;
      relPath: string;
      pages: number[];
      syncCompanionNotes?: boolean;
      language?: string;
    }) => {
      return ocrRemoteProjectPdfPages(getActiveRpc(), caps(), params);
    },
    [getActiveRpc],
  );

  const analyzeProjectImagesBatch = useCallback(
    async (params: {
      projectId: string;
      relPaths: string[];
      outputMode?: 'per_image' | 'merged_note';
      mergedNoteRelPath?: string;
      mergeStrategy?: 'replace_block' | 'append_block';
      startIndex?: number;
      title?: string;
      language?: string;
    }) => {
      return analyzeRemoteProjectImagesBatch(getActiveRpc(), caps(), params);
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
    async (params: { projectId: string; relPath: string; sheet?: string; chapter?: number }) => {
      return previewRemoteProjectFile(getActiveRpc(), caps(), params);
    },
    [getActiveRpc],
  );

  const listProjectPdfAnnotations = useCallback(
    async (projectId: string, relPath: string) =>
      listRemoteProjectPdfAnnotations(getActiveRpc(), caps(), projectId, relPath),
    [getActiveRpc],
  );

  const upsertProjectPdfAnnotation = useCallback(
    async (params: {
      projectId: string;
      relPath: string;
      annotation: {
        id?: string;
        page: number;
        color: MobileProjectPdfHighlightColor;
        rects: MobileProjectPdfHighlightRect[];
        quote: string;
        note?: string;
      };
      syncToCompanionNotes?: boolean;
    }) => upsertRemoteProjectPdfAnnotation(getActiveRpc(), caps(), params),
    [getActiveRpc],
  );

  const deleteProjectPdfAnnotation = useCallback(
    async (params: { projectId: string; relPath: string; annotationId: string }) =>
      deleteRemoteProjectPdfAnnotation(getActiveRpc(), caps(), params),
    [getActiveRpc],
  );

  const readProjectSpreadsheetSheet = useCallback(
    async (params: { projectId: string; relPath: string; sheetIndex?: number; maxRows?: number; maxCols?: number }) =>
      readRemoteProjectSpreadsheetSheet(getActiveRpc(), caps(), params),
    [getActiveRpc],
  );

  const readProjectSpreadsheetCell = useCallback(
    async (params: { projectId: string; relPath: string; sheetIndex: number; row: number; col: number }) =>
      readRemoteProjectSpreadsheetCell(getActiveRpc(), caps(), params),
    [getActiveRpc],
  );

  const editProjectSpreadsheetCell = useCallback(
    async (params: {
      projectId: string;
      relPath: string;
      sheetIndex: number;
      row: number;
      col: number;
      input: string;
      expectedSha256: string;
    }) => editRemoteProjectSpreadsheetCell(getActiveRpc(), caps(), params),
    [getActiveRpc],
  );

  const renderProjectHtml = useCallback(
    async (params: { projectId: string; relPath: string; draftHtml?: string }) => {
      return renderRemoteProjectHtml(getActiveRpc(), caps(), params);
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

  const getProjectWordCountSummary = useCallback(
    async (params: { projectId: string; relDir?: string }) =>
      getRemoteProjectWordCountSummary(getActiveRpc(), caps(), params),
    [getActiveRpc],
  );

  const listProjectTimeline = useCallback(
    async (params: {
      projectId: string;
      relDir?: string;
      dateField?: string;
      dateFrom?: string;
      dateTo?: string;
      limit?: number;
    }) => listRemoteProjectTimeline(getActiveRpc(), caps(), params),
    [getActiveRpc],
  );

  const compileProjectExport = useCallback(
    async (params: {
      projectId: string;
      relDir?: string;
      relPaths?: string[];
      format: MobileProjectCompileFormat;
      title?: string;
      includeToc?: boolean;
      pageBreakBetweenChapters?: boolean;
      stripFrontmatter?: boolean;
    }) => {
      const conn = useHostSessionStore.getState().connectionState;
      const transport = conn.kind === 'online' ? conn.route : undefined;
      return compileRemoteProjectExport(getActiveRpc(), caps(), { ...params, transport });
    },
    [getActiveRpc],
  );

  const openOrCreateProjectJournal = useCallback(
    async (params: { projectId: string; date?: string }) =>
      openOrCreateRemoteProjectJournal(getActiveRpc(), caps(), params),
    [getActiveRpc],
  );
  const getProjectJournalNeighbors = useCallback(
    async (params: { projectId: string; relPath: string }) =>
      getRemoteProjectJournalNeighbors(getActiveRpc(), caps(), params),
    [getActiveRpc],
  );
  const rolloverProjectJournalTasks = useCallback(
    async (params: { projectId: string; targetRelPath: string; sourceDate?: string; tasks: string[] }) =>
      rolloverRemoteProjectJournalTasks(getActiveRpc(), caps(), params),
    [getActiveRpc],
  );
  const getProjectFileContext = useCallback(
    async (params: { projectId: string; relPath: string }) =>
      getRemoteProjectFileContext(getActiveRpc(), caps(), params),
    [getActiveRpc],
  );
  const linkProjectMention = useCallback(
    async (params: {
      projectId: string;
      sourceRelPath: string;
      lineNumber: number;
      matchedTerm: string;
      targetLink: string;
    }) => linkRemoteProjectMention(getActiveRpc(), caps(), params),
    [getActiveRpc],
  );
  const listProjectTasks = useCallback(
    async (params: {
      projectId: string;
      status?: 'open' | 'done' | 'all';
      relDir?: string;
      tag?: string;
      limit?: number;
    }) => listRemoteProjectTasks(getActiveRpc(), caps(), params),
    [getActiveRpc],
  );
  const toggleProjectTask = useCallback(
    async (params: { projectId: string; relPath: string; lineNumber: number; expectedChecked?: boolean }) =>
      toggleRemoteProjectTask(getActiveRpc(), caps(), params),
    [getActiveRpc],
  );

  return useMemo(
    () => ({
      projectReading,
      flushOfflineProjectWrites,
      listProjects,
      getProject,
      updateProject,
      applyProjectTemplate,
      exportProjectScenarioPack,
      archiveProject,
      deleteProject,
      linkProjectEntity,
      unlinkProjectEntity,
      listProjectMemoryFiles,
      deleteProjectMemoryFile,
      listProjectMemoryProposals,
      applyProjectMemoryProposal,
      rejectProjectMemoryProposal,
      exportProjectConfigBundle,
      importProjectConfigBundle,
      rebuildProjectIndex,
      getProjectPropertiesSummary,
      listHostDirs,
      createHostDir,
      inspectProjectDirectory,
      listProjectTemplates,
      createProject,
      listProjectSharing,
      updateProjectSharing,
      listProjectDir,
      readProjectFile,
      writeProjectFile,
      patchProjectFrontmatter,
      updateProjectFrontmatter,
      createProjectEntry,
      appendProjectFile,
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
      ocrProjectPdfPages,
      analyzeProjectImagesBatch,
      transcribeProjectAudio,
      previewProjectFile,
      listProjectPdfAnnotations,
      upsertProjectPdfAnnotation,
      deleteProjectPdfAnnotation,
      readProjectSpreadsheetSheet,
      readProjectSpreadsheetCell,
      editProjectSpreadsheetCell,
      renderProjectHtml,
      getProjectPdfInfo,
      runProjectAiInlineEdit,
      cancelProjectAiInlineEdit,
      approveProjectAutomation,
      evaluateProjectCrossTopicNudge,
      startProjectWatch,
      stopProjectWatch,
      getProjectWordCountSummary,
      listProjectTimeline,
      compileProjectExport,
      openOrCreateProjectJournal,
      getProjectJournalNeighbors,
      rolloverProjectJournalTasks,
      getProjectFileContext,
      linkProjectMention,
      projectSnippets,
      listProjectTasks,
      toggleProjectTask,
    }),
    [
      projectReading,
      flushOfflineProjectWrites,
      listProjects,
      getProject,
      updateProject,
      applyProjectTemplate,
      exportProjectScenarioPack,
      archiveProject,
      deleteProject,
      linkProjectEntity,
      unlinkProjectEntity,
      listProjectMemoryFiles,
      deleteProjectMemoryFile,
      listProjectMemoryProposals,
      applyProjectMemoryProposal,
      rejectProjectMemoryProposal,
      exportProjectConfigBundle,
      importProjectConfigBundle,
      rebuildProjectIndex,
      getProjectPropertiesSummary,
      listHostDirs,
      createHostDir,
      inspectProjectDirectory,
      listProjectTemplates,
      createProject,
      listProjectSharing,
      updateProjectSharing,
      listProjectDir,
      readProjectFile,
      writeProjectFile,
      patchProjectFrontmatter,
      updateProjectFrontmatter,
      createProjectEntry,
      appendProjectFile,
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
      ocrProjectPdfPages,
      analyzeProjectImagesBatch,
      transcribeProjectAudio,
      previewProjectFile,
      listProjectPdfAnnotations,
      upsertProjectPdfAnnotation,
      deleteProjectPdfAnnotation,
      readProjectSpreadsheetSheet,
      readProjectSpreadsheetCell,
      editProjectSpreadsheetCell,
      renderProjectHtml,
      getProjectPdfInfo,
      runProjectAiInlineEdit,
      cancelProjectAiInlineEdit,
      approveProjectAutomation,
      evaluateProjectCrossTopicNudge,
      startProjectWatch,
      stopProjectWatch,
      getProjectWordCountSummary,
      listProjectTimeline,
      compileProjectExport,
      openOrCreateProjectJournal,
      getProjectJournalNeighbors,
      rolloverProjectJournalTasks,
      getProjectFileContext,
      linkProjectMention,
      projectSnippets,
      listProjectTasks,
      toggleProjectTask,
    ],
  );
}
