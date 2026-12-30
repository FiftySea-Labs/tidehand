import type {
  ProjectAutomationStatusItem,
  ProjectConversationSummary,
  ProjectCrossTopicNudge,
  ProjectFileEntry,
  ProjectFileFilterKind,
  ProjectFileReadResult,
  ProjectFileSortMode,
  ProjectGrantMode,
  ProjectManifestV1,
  ProjectMemoryFileEntry,
  ProjectObsidianCompatConfig,
  ProjectRecord,
  ProjectScheduleItem,
  ProjectSchedulesSummary,
} from '../../../shared/projects';

export type {
  ProjectAutomationStatusItem,
  ProjectConversationSummary,
  ProjectCrossTopicNudge,
  ProjectFileEntry,
  ProjectFileFilterKind,
  ProjectFileReadResult,
  ProjectFileSortMode,
  ProjectGrantMode,
  ProjectManifestV1,
  ProjectMemoryFileEntry,
  ProjectObsidianCompatConfig,
  ProjectRecord,
  ProjectScheduleItem,
  ProjectSchedulesSummary,
};

export interface ProjectListItem extends ProjectRecord {
  folderLabel: string;
  inboxDir?: string;
  dailyNoteEnabled?: boolean;
  dailyNotePathTemplate?: string;
  manifestStatus?: 'ok' | 'corrupt' | 'higher_version';
  pendingConsentCount?: number;
  remoteGrantMode?: ProjectGrantMode;
}

export interface ProjectListResponse {
  projects: ProjectListItem[];
}

export interface ProjectDetailResponse {
  project: ProjectRecord;
  folderLabel: string;
  resolvedInstructionsFile?: string;
  manifest?: ProjectManifestV1;
  manifestSha256?: string;
  obsidianConfig?: ProjectObsidianCompatConfig;
  manifestError?: string;
  manifestReadOnlyHigherVersion?: boolean;
  automations: ProjectAutomationStatusItem[];
  automationsError?: string;
  remoteGrantMode?: ProjectGrantMode;
  conversationMode?: 'isolated' | 'shared';
}

export interface ProjectListDirResponse {
  relDir: string;
  entries: ProjectFileEntry[];
  pinnedEntries: ProjectFileEntry[];
  aiReadOnlyDir: boolean;
  truncated: boolean;
}

export type ProjectTopTab = 'home' | 'flows' | 'schedules';
export type ProjectLeftRailTab = 'files' | 'conversations' | 'tags_tasks';
export type ProjectChatMode = 'full' | 'split' | 'floating' | 'minimized';
export type ProjectFolderViewMode = 'list' | 'table' | 'gallery' | 'calendar';

export interface ProjectActiveSelection {
  pdfPage?: number;
  kind: 'file' | 'dir';
  relPath: string;
  lineNumber?: number;
}

export interface ProjectActiveEntity {
  kind: 'bot' | 'group';
  id: string;
}
