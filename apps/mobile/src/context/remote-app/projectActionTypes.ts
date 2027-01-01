import type { createProjectSnippetActions } from '../../features/projects/projectSnippetClient';
import type { MobileProjectFileUploadParams, MobileProjectFileUploadResult } from '../../features/media/transferClient';
import type {
  MobileProjectBacklinkEntry,
  MobileProjectChangeDetail,
  MobileProjectChangeSummary,
  MobileProjectConversationSummary,
  MobileProjectDetail,
  MobileProjectDirResponse,
  MobileProjectFileReadResult,
  MobileProjectFrontmatterValue,
  MobileProjectSchedulesSummary,
  MobileProjectSearchResult,
  MobileProjectSummary,
} from '../../features/projects/projectClient';
import type {
  MobileProjectMemoryFileSummary,
  MobileProjectMemoryProposal,
  MobileProjectPropertiesSummary,
  MobileProjectUpdateParams,
} from '../../features/projects/projectGovernanceClient';
import type {
  MobileProjectAiInlineEditResult,
  MobileProjectAnalyzeImageResult,
  MobileProjectBatchImageOcrResult,
  MobileProjectHtmlRenderResult,
  MobileProjectOcrPdfPagesResult,
  MobileProjectPdfAnnotation,
  MobileProjectPdfHighlightColor,
  MobileProjectPdfHighlightRect,
  MobileProjectPdfInfoResult,
  MobileProjectRichPreviewResult,
  MobileProjectSpreadsheetCellReadResult,
  MobileProjectSpreadsheetEditCellResult,
  MobileProjectSpreadsheetSheetResult,
  MobileProjectThumbResult,
  MobileProjectTranscribeAudioResult,
} from '../../features/projects/projectMediaClient';
import type {
  MobileProjectFileContextResult,
  MobileProjectJournalNeighborsResult,
  MobileProjectJournalOpenResult,
  MobileProjectTasksListResult,
} from '../../features/projects/projectV10Client';
import type {
  MobileHostDirEntry,
  MobileHostDirListResult,
  MobileProjectDirectoryInspection,
  MobileProjectSharingMember,
  MobileProjectTemplateItem,
} from '../../features/projects/projectV3Client';
import type {
  MobileProjectCompileExportResult,
  MobileProjectCompileFormat,
  MobileProjectTimelineListResult,
  MobileProjectWordCountSummary,
} from '../../features/projects/projectV6Client';

import type { ProjectReadingChange, ProjectReadingState } from '@tidehand/remote-protocol';
export interface ProjectRemoteAppActions {
  projectReading: (projectId: string, change?: ProjectReadingChange) => Promise<ProjectReadingState>;
  projectSnippets: ReturnType<typeof createProjectSnippetActions>;
  listProjects: () => Promise<MobileProjectSummary[]>;
  getProject: (projectId: string) => Promise<MobileProjectDetail>;
  listProjectDir: (params: {
    projectId: string;
    relDir?: string;
    filter?: 'all' | 'md' | 'pdf' | 'media' | 'sheet';
    sort?: 'name' | 'recent';
    includeFrontmatter?: boolean;
  }) => Promise<MobileProjectDirResponse>;
  readProjectFile: (projectId: string, relPath: string) => Promise<MobileProjectFileReadResult>;
  writeProjectFile: (params: {
    projectId: string;
    relPath: string;
    content: string;
    expectedSha256?: string;
    autoTouchFrontmatter?: boolean;
  }) => Promise<{ relPath: string; sha256: string; bytes: number; mtimeMs: number }>;
  patchProjectFrontmatter: (params: {
    projectId: string;
    relPath: string;
    patch: Record<string, string | string[] | number | boolean | null>;
    expectedSha256?: string;
  }) => Promise<{
    relPath: string;
    sha256: string;
    bytes: number;
    mtimeMs: number;
    frontmatter?: Record<string, string | string[] | number | boolean>;
  }>;
  createProjectEntry: (params: {
    projectId: string;
    parentRelDir?: string;
    name: string;
    kind: 'md' | 'thesis' | 'csv' | 'folder';
    initialContent?: string;
    templateId?: string;
    templateVars?: Record<string, string>;
    onExists?: 'error' | 'open_or_append';
  }) => Promise<{ relPath: string; kind: 'file' | 'dir'; sha256?: string; existed?: boolean }>;
  appendProjectFile: (params: {
    projectId: string;
    relPath: string;
    content: string;
    sectionHeading?: string;
    createIfMissing?: boolean;
    initialTitle?: string;
    initialFrontmatter?: Record<string, string | string[] | number | boolean>;
    clientMutationId?: string;
  }) => Promise<{
    relPath: string;
    sha256: string;
    bytes: number;
    mtimeMs: number;
    created?: boolean;
    deduplicated?: boolean;
  }>;
  uploadProjectFile: (params: MobileProjectFileUploadParams) => Promise<MobileProjectFileUploadResult>;
  downloadProjectFile: (params: {
    projectId: string;
    relPath: string;
    signal?: AbortSignal;
    onProgress?: (percent: number) => void;
  }) => Promise<{ name: string; mimeType: string; bytes: Uint8Array; sha256: string }>;
  listProjectConversations: (params: {
    projectId: string;
    relPath?: string;
    entityId?: string;
    query?: string;
    limit?: number;
    includeArchived?: boolean;
  }) => Promise<MobileProjectConversationSummary[]>;
  listProjectSchedules: (projectId: string) => Promise<MobileProjectSchedulesSummary>;
  listProjectChanges: (projectId: string, limit?: number) => Promise<MobileProjectChangeSummary[]>;
  getProjectChange: (projectId: string, changeSetId: string) => Promise<MobileProjectChangeDetail>;
  undoProjectChange: (projectId: string, changeSetId: string) => Promise<unknown>;
  reapplyProjectChange: (projectId: string, changeSetId: string) => Promise<unknown>;
  revertProjectChangeHunk: (params: {
    projectId: string;
    changeSetId: string;
    path: string;
    hunkIndex: number;
  }) => Promise<MobileProjectChangeDetail>;
  getProjectFileThumb: (projectId: string, relPath: string) => Promise<MobileProjectThumbResult>;
  analyzeProjectImage: (params: {
    projectId: string;
    relPath: string;
    language?: string;
  }) => Promise<MobileProjectAnalyzeImageResult>;
  ocrProjectPdfPages: (params: {
    projectId: string;
    relPath: string;
    pages: number[];
    syncCompanionNotes?: boolean;
    language?: string;
  }) => Promise<MobileProjectOcrPdfPagesResult>;
  analyzeProjectImagesBatch: (params: {
    projectId: string;
    relPaths: string[];
    outputMode?: 'per_image' | 'merged_note';
    mergedNoteRelPath?: string;
    mergeStrategy?: 'replace_block' | 'append_block';
    startIndex?: number;
    title?: string;
    language?: string;
  }) => Promise<MobileProjectBatchImageOcrResult>;
  transcribeProjectAudio: (params: {
    projectId: string;
    relPath: string;
    mode?: 'auto' | 'local' | 'cloud';
    language?: 'auto' | 'zh' | 'en';
  }) => Promise<MobileProjectTranscribeAudioResult>;
  previewProjectFile: (params: {
    projectId: string;
    relPath: string;
    sheet?: string;
    chapter?: number;
  }) => Promise<MobileProjectRichPreviewResult>;
  listProjectPdfAnnotations: (
    projectId: string,
    relPath: string,
  ) => Promise<{ relPath: string; sha256: string; annotations: MobileProjectPdfAnnotation[] }>;
  upsertProjectPdfAnnotation: (params: {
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
  }) => Promise<{
    relPath: string;
    sha256: string;
    annotation: MobileProjectPdfAnnotation;
    annotations: MobileProjectPdfAnnotation[];
    syncedCompanionRelPath?: string;
  }>;
  deleteProjectPdfAnnotation: (params: {
    projectId: string;
    relPath: string;
    annotationId: string;
  }) => Promise<{ relPath: string; sha256: string; deleted: boolean; annotations: MobileProjectPdfAnnotation[] }>;
  readProjectSpreadsheetSheet: (params: {
    projectId: string;
    relPath: string;
    sheetIndex?: number;
    maxRows?: number;
    maxCols?: number;
  }) => Promise<MobileProjectSpreadsheetSheetResult>;
  readProjectSpreadsheetCell: (params: {
    projectId: string;
    relPath: string;
    sheetIndex: number;
    row: number;
    col: number;
  }) => Promise<MobileProjectSpreadsheetCellReadResult>;
  editProjectSpreadsheetCell: (params: {
    projectId: string;
    relPath: string;
    sheetIndex: number;
    row: number;
    col: number;
    input: string;
    expectedSha256: string;
  }) => Promise<MobileProjectSpreadsheetEditCellResult>;
  renderProjectHtml: (params: {
    projectId: string;
    relPath: string;
    draftHtml?: string;
  }) => Promise<MobileProjectHtmlRenderResult>;
  getProjectPdfInfo: (projectId: string, relPath: string) => Promise<MobileProjectPdfInfoResult>;
  runProjectAiInlineEdit: (params: {
    projectId: string;
    relPath: string;
    selectionText: string;
    instruction: string;
    prefixContext?: string;
    suffixContext?: string;
    requestId?: string;
    language?: string;
  }) => Promise<MobileProjectAiInlineEditResult>;
  cancelProjectAiInlineEdit: (params: { projectId: string; requestId: string }) => Promise<{ cancelled: boolean }>;
  approveProjectAutomation: (params: { projectId: string; key: string; sha256: string }) => Promise<unknown>;
  evaluateProjectCrossTopicNudge: (params: {
    sessionReferencedRelPaths: readonly string[];
    turnCount: number;
    openedFileRelPath: string;
  }) => Promise<{
    shouldNudge: boolean;
    currentFocusDir?: string;
    newTargetDir?: string;
    newFileRelPath?: string;
  }>;
  startProjectWatch: (
    projectId: string,
  ) => Promise<{ watchId?: string; active: boolean; stop: () => Promise<void> } | null>;
  stopProjectWatch: (projectId: string, watchId?: string) => Promise<void>;
  updateProject: (params: MobileProjectUpdateParams) => Promise<{ project: MobileProjectSummary }>;
  applyProjectTemplate: (params: {
    projectId: string;
    templateId: string;
    focusMode?: string;
  }) => Promise<{ project?: MobileProjectSummary; applied?: boolean }>;
  exportProjectScenarioPack: (projectId: string) => Promise<{ bundle: Record<string, unknown> }>;
  archiveProject: (params: { projectId: string; archived: boolean }) => Promise<{ project: MobileProjectSummary }>;
  deleteProject: (params: { projectId: string; removeMetadataDir?: boolean }) => Promise<{ deleted: boolean }>;
  linkProjectEntity: (params: {
    projectId: string;
    kind: 'bot' | 'group' | 'flow';
    entityId: string;
  }) => Promise<{ project: MobileProjectSummary }>;
  unlinkProjectEntity: (params: {
    projectId: string;
    kind: 'bot' | 'group' | 'flow';
    entityId: string;
  }) => Promise<{ project: MobileProjectSummary }>;
  listProjectMemoryFiles: (projectId: string) => Promise<{ files: MobileProjectMemoryFileSummary[] }>;
  deleteProjectMemoryFile: (projectId: string, fileName: string) => Promise<{ deleted: boolean }>;
  listProjectMemoryProposals: (
    projectId: string,
    status?: 'pending' | 'applied' | 'rejected' | 'all',
  ) => Promise<{ proposals: MobileProjectMemoryProposal[] }>;
  applyProjectMemoryProposal: (params: {
    projectId: string;
    proposalId: string;
    editedContent?: string;
    forceOverwrite?: boolean;
  }) => Promise<{ applied: boolean; proposal?: MobileProjectMemoryProposal }>;
  rejectProjectMemoryProposal: (params: {
    projectId: string;
    proposalId: string;
  }) => Promise<{ rejected: boolean; undoToken?: string }>;
  exportProjectConfigBundle: (projectId: string) => Promise<{ bundle: Record<string, unknown> }>;
  importProjectConfigBundle: (params: {
    projectId: string;
    bundle: Record<string, unknown>;
  }) => Promise<{ imported: boolean }>;
  rebuildProjectIndex: (
    projectId: string,
  ) => Promise<{ indexedCount: number; updatedCount: number; removedCount: number }>;
  getProjectPropertiesSummary: (projectId: string) => Promise<MobileProjectPropertiesSummary>;
  listHostDirs: (params?: { path?: string; showHidden?: boolean }) => Promise<MobileHostDirListResult>;
  createHostDir: (params: { parentPath: string; name: string }) => Promise<{ entry: MobileHostDirEntry }>;
  inspectProjectDirectory: (rootPath: string) => Promise<MobileProjectDirectoryInspection | null>;
  listProjectTemplates: () => Promise<MobileProjectTemplateItem[]>;
  createProject: (params: {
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
  }) => Promise<{ project: MobileProjectSummary; reclaimed?: { conversations: number; pdfAnnotationFiles: number } }>;
  listProjectSharing: (projectId: string) => Promise<{ projectId: string; members: MobileProjectSharingMember[] }>;
  updateProjectSharing: (params: {
    projectId: string;
    principalId: string;
    expectedVersion?: number;
    mode: 'none' | 'view_only' | 'collaborate';
    conversationMode?: 'isolated' | 'shared';
    excludedSubdirs?: string[];
    syncBaseExecutors?: boolean;
  }) => Promise<{ member: MobileProjectSharingMember }>;
  updateProjectFrontmatter: (params: {
    projectId: string;
    relPath: string;
    patch: Record<string, MobileProjectFrontmatterValue | null>;
    expectedSha256?: string;
  }) => Promise<{
    relPath: string;
    sha256: string;
    content: string;
    frontmatter?: Record<string, MobileProjectFrontmatterValue>;
  }>;
  renameProjectEntry: (params: {
    projectId: string;
    relPath: string;
    newName: string;
  }) => Promise<{ oldRelPath: string; newRelPath: string }>;
  moveProjectEntry: (params: {
    projectId: string;
    relPath: string;
    targetParentRelDir?: string;
  }) => Promise<{ oldRelPath: string; newRelPath: string }>;
  trashProjectEntry: (params: { projectId: string; relPath: string }) => Promise<{ relPath: string; trashed: true }>;
  togglePinProjectFile: (params: {
    projectId: string;
    relPath: string;
  }) => Promise<{ relPath: string; pinned: boolean; pinnedFiles: string[] }>;
  saveProjectAsset: (params: {
    projectId: string;
    currentRelPath?: string;
    fileName?: string;
    dataBase64: string;
  }) => Promise<{ relPath: string; markdownRelPath: string; bytes: number }>;
  searchProject: (params: { projectId: string; query: string; limit?: number }) => Promise<MobileProjectSearchResult>;
  listProjectBacklinks: (projectId: string, relPath: string) => Promise<MobileProjectBacklinkEntry[]>;
  readProjectMemory: (
    projectId: string,
    fileName?: string,
  ) => Promise<{ content: string; sha256: string; bytes: number }>;
  writeProjectMemory: (params: {
    projectId: string;
    content: string;
    expectedSha256?: string;
    fileName?: string;
  }) => Promise<{ sha256: string; bytes: number }>;
  getProjectWordCountSummary: (params: {
    projectId: string;
    relDir?: string;
  }) => Promise<MobileProjectWordCountSummary>;
  listProjectTimeline: (params: {
    projectId: string;
    relDir?: string;
    dateField?: string;
    dateFrom?: string;
    dateTo?: string;
    limit?: number;
  }) => Promise<MobileProjectTimelineListResult>;
  compileProjectExport: (params: {
    projectId: string;
    relDir?: string;
    relPaths?: string[];
    format: MobileProjectCompileFormat;
    title?: string;
    includeToc?: boolean;
    pageBreakBetweenChapters?: boolean;
    stripFrontmatter?: boolean;
  }) => Promise<MobileProjectCompileExportResult>;
  openOrCreateProjectJournal: (params: { projectId: string; date?: string }) => Promise<MobileProjectJournalOpenResult>;
  getProjectJournalNeighbors: (params: {
    projectId: string;
    relPath: string;
  }) => Promise<MobileProjectJournalNeighborsResult>;
  rolloverProjectJournalTasks: (params: {
    projectId: string;
    targetRelPath: string;
    sourceDate?: string;
    tasks: string[];
  }) => Promise<{ relPath: string; addedCount: number }>;
  getProjectFileContext: (params: { projectId: string; relPath: string }) => Promise<MobileProjectFileContextResult>;
  linkProjectMention: (params: {
    projectId: string;
    sourceRelPath: string;
    lineNumber: number;
    matchedTerm: string;
    targetLink: string;
  }) => Promise<{ relPath: string }>;
  listProjectTasks: (params: {
    projectId: string;
    status?: 'open' | 'done' | 'all';
    relDir?: string;
    tag?: string;
    limit?: number;
  }) => Promise<MobileProjectTasksListResult>;
  toggleProjectTask: (params: {
    projectId: string;
    relPath: string;
    lineNumber: number;
    expectedChecked?: boolean;
  }) => Promise<{ relPath: string; lineNumber: number; checked: boolean }>;
}
