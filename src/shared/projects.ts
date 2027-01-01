import type { ConversationRuntimeSummary } from '@tidehand/composer-kit';
import type { Item } from './host-primitives';

export const PROJECT_MANIFEST_SCHEMA_VERSION = 1;
export const PROJECT_METADATA_DIR = '.tidehand';
export const PROJECT_MANIFEST_FILE = 'project.json';
export const PROJECT_AUTOMATIONS_FILE = 'automations.json';
export const PROJECT_MEMORY_DIR = 'memory';
export const PROJECT_MEMORY_INDEX_FILE = 'MEMORY.md';
export const PROJECT_DEFAULT_INSTRUCTIONS_FILE = 'PROJECT.md';
export const PROJECT_MEMORY_HARD_BYTES = 6 * 1024;
export const PROJECT_HANDOFF_MAX_BYTES = 3 * 1024; // 3 KiB hard cap for rollover soft-handoff summaries
export const MAX_PROJECT_EXTRA_READ_PATHS = 8;
export const MAX_PROJECT_PINNED_FILES = 12;
export const MAX_PROJECT_REMOTE_EDIT_BYTES = 1024 * 1024; // 1 MiB
export const MAX_PROJECT_BINARY_STREAM_BYTES = 30 * 1024 * 1024; // 30 MiB (PDF deep reading & preview streaming)
export const MAX_PROJECT_COMPILE_OUTPUT_BYTES = 25 * 1024 * 1024; // 25 MiB (multi-chapter compile export cap)

export type ProjectStatus = 'active' | 'archived';
export type ProjectGrantMode = 'none' | 'view_only' | 'collaborate' | 'manage';
export type ProjectEntityKind = 'bot' | 'group' | 'flow';
export type ProjectFileCapabilityTier = 'editable' | 'view_only' | 'external_only';

export interface ProjectSyncEnvFlags {
  isCloudSynced?: 'icloud' | 'dropbox' | 'onedrive';
  isObsidianVault?: boolean;
  isGitRepo?: boolean;
}

export interface ProjectRecord extends Item {
  creationId?: string;
  id: string;
  version: number;
  name: string;
  icon?: string;
  color?: string;
  /** Canonical realpath of the bound local folder (Git worktrees collapse to main repo root). */
  rootPath: string;
  /** Optional additional read-only reference directories (canonical realpaths). */
  extraReadPaths: string[];
  syncEnvFlags?: ProjectSyncEnvFlags;
  templateId?: string;
  templateVersion?: number;
  /** Default BOT for the project; acts as single-writer for project shared memory. */
  leadBotId: string;
  memberBotIds: string[];
  groupChatIds: string[];
  flowIds: string[];
  /** When true, enforces the 8-point fail-closed anti-leakage fence (Owner-only). */
  privacyIsolated?: boolean;
  /** Optional explicit override allowing cloud embeddings on an isolated project (default false). */
  allowCloudEmbeddingsOnIsolated?: boolean;
  /** When true, requires local device authentication (Touch ID / passcode) before viewing this project. */
  secondaryLock?: boolean;
  archived: boolean;
  lastActivityAt: number;
  createdAt: number;
  updatedAt: number;
}

export type ProjectQuickActionKind =
  | 'capture_modal'
  | 'a2ui_form'
  | 'run_flow'
  | 'dispatch_group'
  | 'prompt_bot'
  | 'run_automation';

export type ProjectCaptureFieldPlacement = 'frontmatter' | 'body';

export interface ProjectCaptureFieldSpec {
  key: string;
  label: string;
  labelKey?: string;
  type: ProjectPropertyFieldType | 'textarea';
  options?: string[];
  required?: boolean;
  defaultValue?: ProjectFrontmatterValue;
  placement?: ProjectCaptureFieldPlacement;
}

export const DEFAULT_PROJECT_DAILY_NOTE_PATH_TEMPLATE = '01-Daily/{{YYYY}}/{{YYYY-MM}}/{{YYYY-MM-DD}}.md';

export interface ProjectDailyNoteConfig {
  /** Explicit per-project switch controlling Daily Journal visibility (default false when omitted on blank projects). */
  enabled?: boolean;
  /** Relative path template with date placeholders, e.g. `01-Daily/{{YYYY}}/{{YYYY-MM}}/{{YYYY-MM-DD}}.md`. */
  pathTemplate: string;
  /** Optional default heading for newly created daily notes. */
  titleTemplate?: string;
  /** Optional document template ID to apply when creating a daily note. */
  templateId?: string;
  /** When true, surfaces a 1-click banner to carry over unfinished tasks from the previous daily note. */
  rolloverUnfinishedTasks?: boolean;
}

/**
 * Resolves whether Daily Journal entry points are enabled for a project.
 * - Absent config -> false (keeps blank/ordinary projects clean by default).
 * - Explicit `enabled: false` -> false (preserves pathTemplate for later re-enabling).
 * - Explicit `enabled: true` -> true.
 * - Legacy config without `enabled` field -> true iff `pathTemplate` is non-empty.
 */
export function isProjectDailyNoteEnabled(dailyNote?: ProjectDailyNoteConfig | null): boolean {
  if (!dailyNote) return false;
  if (dailyNote.enabled === false) return false;
  if (dailyNote.enabled === true) return true;
  return Boolean(dailyNote.pathTemplate?.trim());
}

export interface ProjectObsidianCompatConfig {
  detected: boolean;
  dailyNotesPathTemplate?: string;
  dailyNotesTemplateRelPath?: string;
  templatesDir?: string;
  attachmentFolderPath?: string;
  newFileFolderPath?: string;
}

export interface ProjectIndexedTaskItem {
  lineNumber: number;
  text: string;
  checked: boolean;
  dueDate?: string;
  tags?: string[];
}

export interface ProjectDocumentTemplate {
  id: string;
  label: string;
  icon?: string;
  defaultDir?: string;
  fileNameTemplate: string;
  onExists?: 'error' | 'open_or_append';
  frontmatter?: Record<string, ProjectFrontmatterValue>;
  bodyTemplate: string;
}

export interface ProjectQuickAction {
  id: string;
  label: string;
  labelKey?: string;
  icon?: string;
  kind: ProjectQuickActionKind;
  targetDir?: string;
  flowKey?: string;
  groupKey?: string;
  dispatchMode?: 'parallel' | 'sequential';
  formId?: string;
  automationKey?: string;
  promptTemplate?: string;
  promptForFiles?: boolean;
  captureMode?: 'new_file' | 'append_daily';
  targetPathTemplate?: string;
  templateId?: string;
  fields?: ProjectCaptureFieldSpec[];
}

export type ProjectPropertyFieldType = 'text' | 'select' | 'tags' | 'number' | 'date' | 'boolean';

export type ProjectFrontmatterValue = string | string[] | number | boolean;

export interface ProjectPropertyFieldSchema {
  key: string;
  type: ProjectPropertyFieldType;
  label?: string;
  options?: string[];
  autoTouchOnSave?: boolean;
  defaultValue?: ProjectFrontmatterValue;
}

export type ProjectFolderViewModeShared = 'list' | 'table' | 'gallery' | 'calendar';

export interface ProjectDirectoryPropertySchema {
  fields: ProjectPropertyFieldSchema[];
  defaultView?: ProjectFolderViewModeShared;
  dateField?: string;
}

export interface ProjectManifestV1 {
  schemaVersion: number;
  name?: string;
  icon?: string;
  color?: string;
  templateId?: string;
  templateVersion?: number;
  focusMode?: string;
  instructionsFile?: string;
  inboxDir?: string;
  /** Optional relative directory for pasted/dropped editor images (defaults to `assets`). */
  assetsDir?: string;
  /** Optional daily note path configuration for 1-click daily capture & append. */
  dailyNote?: ProjectDailyNoteConfig;
  /** Optional declarative document templates exposed in New File menus & quick actions. */
  documentTemplates?: ProjectDocumentTemplate[];
  /** Optional directory-scoped YAML frontmatter property schemas (keyed by relative directory prefix). */
  propertySchemas?: Record<string, ProjectDirectoryPropertySchema>;
  /** Subdirectories protected from AI writes/edits/deletes (companion *.notes.md files remain allowed). */
  immutableDirs?: string[];
  /** Relative file paths pinned at the top of the project file tree. */
  pinnedFiles?: string[];
  /** Enable automatic soft-handoff conversation rollover (default: true). */
  autoRolloverEnabled?: boolean;
  /** When true, isolates project content/sessions from global memory, profile, search, and sharing. */
  privacyIsolated?: boolean;
  /** Optional explicit override allowing cloud embeddings on an isolated project (default false). */
  allowCloudEmbeddingsOnIsolated?: boolean;
  /** When true, gates opening this project on local biometric/passcode authentication. */
  secondaryLock?: boolean;
  actions?: ProjectQuickAction[];
}

export interface ProjectAutomationScheduleSpec {
  key: string;
  name: string;
  cron: string;
  silentByDefault?: boolean;
  target: 'lead_bot' | 'flow';
  targetKey?: string;
  instruction?: string;
}

export interface ProjectAutomationWatcherSpec {
  key: string;
  name: string;
  kind: 'file_added' | 'file_changed' | 'git_change';
  relativePath: string;
  glob?: string;
  cooldownSeconds?: number;
  silentByDefault?: boolean;
  targetKind?: 'bot' | 'flow';
  targetKey?: string;
  instruction: string;
}

export interface ProjectAutomationsManifestV1 {
  schemaVersion: number;
  schedules?: ProjectAutomationScheduleSpec[];
  watchers?: ProjectAutomationWatcherSpec[];
}

export interface ProjectAutomationConsentRecord extends Item {
  id: string; // `${projectId}:${automationKey}`
  projectId: string;
  automationKey: string;
  approvedSha256: string;
  approvedAt: number;
  approvedByPrincipalId: string;
}

export interface ProjectAutomationStatusItem {
  key: string;
  kind: 'schedule' | 'watcher';
  name: string;
  sha256: string;
  status: 'approved' | 'pending_consent';
  approvedAt?: number;
  spec: ProjectAutomationScheduleSpec | ProjectAutomationWatcherSpec;
}

export interface ProjectFileIndexRecord extends Item {
  id: string; // `${projectId}:${relPath}`
  projectId: string;
  relPath: string;
  name?: string;
  mtimeMs: number;
  size: number;
  sha256?: string;
  ext: string;
  title?: string;
  frontmatter?: Record<string, ProjectFrontmatterValue>;
  frontmatterTokens?: string;
  inlineTags?: string[];
  aliases?: string[];
  tasks?: ProjectIndexedTaskItem[];
  indexSchemaRev?: number;
  outboundLinks?: string[];
  bodyText?: string;
  /** Physical source line of the first character of bodyText, starting at one. */
  bodyStartLine?: number;
  wordCount?: number;
  charCount?: number;
  sidecarRelPath?: string;
  pageCount?: number;
  ocrUpdatedAt?: number;
  updatedAt: number;
}

export interface ProjectFileFtsEntry {
  projectId: string;
  relPath: string;
  title: string;
  frontmatterText: string;
  body: string;
  /** 1-based line number where `body` begins in the source file (accounts for stripped YAML frontmatter). */
  bodyStartLine?: number;
}

export interface ProjectFileSearchMatch {
  lineNumber?: number;
  page?: number;
  snippet: string;
}

export interface ProjectFileFtsHit {
  projectId: string;
  relPath: string;
  title: string;
  snippet: string;
  lineNumber?: number;
  startLine?: number;
  endLine?: number;
  matches?: ProjectFileSearchMatch[];
  rank?: number;
}

export type ProjectSearchMode = 'quick' | 'body' | 'all';

export interface ProjectSearchOptions {
  mode?: ProjectSearchMode;
  dirPrefixes?: readonly string[];
  cursor?: string;
  recentPaths?: readonly string[];
}

export type ProjectSearchKind = 'all' | 'md' | 'pdf' | 'media' | 'sheet' | 'code';

export interface ProjectSearchHit {
  projectId: string;
  projectName?: string;
  relPath: string;
  title: string;
  ext: string;
  snippet: string;
  score?: number;
  lineNumber?: number;
  startLine?: number;
  endLine?: number;
  matches?: ProjectFileSearchMatch[];
  page?: number;
  matchedCompanion?: boolean;
  mtimeMs?: number;
}

export interface ProjectPdfParsedSidecar {
  version?: number;
  sha256?: string;
  pageCount?: number;
  pages?: Array<{ page: number; charCount?: number; text: string }>;
}

export const PROJECT_PDF_HIGHLIGHT_COLORS = ['amber', 'coral', 'sage', 'sky', 'lavender'] as const;
export type ProjectPdfHighlightColor = (typeof PROJECT_PDF_HIGHLIGHT_COLORS)[number];

export interface ProjectPdfHighlightRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface ProjectPdfAnnotation {
  id: string;
  page: number;
  color: ProjectPdfHighlightColor;
  rects: ProjectPdfHighlightRect[];
  quote: string;
  note?: string;
  createdAt: number;
  updatedAt: number;
}

export interface ProjectPdfAnnotationsListResult {
  relPath: string;
  sha256: string;
  annotations: ProjectPdfAnnotation[];
}

export type FrontmatterScalar = string | number | boolean | null;
export type FrontmatterValue = FrontmatterScalar | string[];

export interface ProjectSearchFileHit {
  relPath: string;
  name: string;
  ext: string;
  title: string;
  snippet: string;
  lineNumber?: number;
  startLine?: number;
  endLine?: number;
  matches?: ProjectFileSearchMatch[];
  page?: number;
  matchedCompanion?: boolean;
  mtimeMs: number;
  size: number;
  frontmatter?: Record<string, ProjectFrontmatterValue>;
  matchedBy: Array<'name' | 'title' | 'body' | 'frontmatter' | 'pinyin' | 'semantic'>;
}

export interface ProjectSearchResult {
  nextCursor?: string;
  partial?: boolean;
  indexState?: 'ready' | 'building' | 'stale';
  directories?: string[];
  query: string;
  files: ProjectSearchFileHit[];
  hits: ProjectSearchHit[];
  conversations: ProjectConversationSummary[];
  totalIndexedFiles: number;
  indexedCount: number;
  parsedFilters: {
    text: string;
    properties: Record<string, string>;
    dirPrefix?: string;
    ext?: string;
  };
}

export interface ProjectBacklinkEntry {
  relPath: string;
  name: string;
  title: string;
  snippet?: string;
  mtimeMs: number;
}

export interface ProjectOutgoingLinkItem {
  rawTarget: string;
  resolvedRelPath?: string;
  title?: string;
  exists: boolean;
}

export interface ProjectUnlinkedMentionItem {
  relPath: string;
  title: string;
  matchedTerm: string;
  lineNumber: number;
  snippet: string;
}

export interface ProjectRelatedNoteItem {
  relPath: string;
  title: string;
  score: number;
  reason: 'semantic' | 'tags_and_links';
  sharedTags?: string[];
}

export interface ProjectFileContextResult {
  relPath: string;
  backlinks: ProjectBacklinkEntry[];
  outgoingLinks: ProjectOutgoingLinkItem[];
  unlinkedMentions: ProjectUnlinkedMentionItem[];
  relatedNotes: ProjectRelatedNoteItem[];
}

export interface ProjectJournalUnfinishedCarryover {
  sourceRelPath: string;
  sourceDate: string;
  tasks: Array<{ lineNumber: number; text: string }>;
}

export interface ProjectJournalOpenResult {
  relPath: string;
  created: boolean;
  date: string;
  prevDate?: string;
  prevRelPath?: string;
  nextDate?: string;
  nextRelPath?: string;
  unfinishedFromPrev?: ProjectJournalUnfinishedCarryover;
}

export interface ProjectJournalNeighborsResult {
  isDailyNote: boolean;
  date?: string;
  prevDate?: string;
  prevRelPath?: string;
  nextDate?: string;
  nextRelPath?: string;
  unfinishedFromPrev?: ProjectJournalUnfinishedCarryover;
}

export interface ProjectTaskAggregateItem {
  sourceSha256?: string;
  relPath: string;
  fileTitle: string;
  lineNumber: number;
  text: string;
  checked: boolean;
  dueDate?: string;
  tags?: string[];
  mtimeMs: number;
}

export interface ProjectTasksListResult {
  totalOpen: number;
  totalDone: number;
  overdueCount: number;
  todayCount: number;
  items: ProjectTaskAggregateItem[];
  truncated: boolean;
}

export interface ProjectPropertySummaryItem {
  key: string;
  inferredType: ProjectPropertyFieldType;
  count: number;
  sampleValues: string[];
}

export interface ProjectPropertiesSummary {
  properties: ProjectPropertySummaryItem[];
  tags: Array<{ tag: string; count: number }>;
  totalIndexedFiles: number;
}

export interface ProjectMemoryFileEntry {
  fileName: string;
  relPath: string;
  isIndex: boolean;
  bytes: number;
  sha256: string;
  updatedAt: number;
  preview: string;
}

export interface ProjectFileCapabilityInfo {
  relPath: string;
  tier: ProjectFileCapabilityTier;
  /** True when the current caller may edit this file inside TideHand. */
  editable: boolean;
  /** True when AI tools are blocked from mutating the source file (companion *.notes.md allowed). */
  aiReadOnly: boolean;
  /** Optional relative path to an existing companion `*.notes.md` file. */
  companionNotesRelPath?: string;
  /** Optional registered Viewer Plugin ID handling inline rendering for this format. */
  viewerPluginId?: string;
  /** True when the file was promoted to text editing/viewing via UTF-8 safe-probe fallback. */
  detectedByTextFallback?: boolean;
  reason?: string;
}

export interface ProjectConversationSummary {
  sessionId: string;
  kind: 'bot' | 'group';
  entityId: string;
  entityName: string;
  title: string;
  titleSource?: import('@tidehand/remote-protocol').SessionTitleSource;
  titleNaming?: boolean;
  updatedAt: number;
  createdAt: number;
  messageCount: number;
  referencedRelPaths: string[];
  rolloverFromSessionId?: string;
  hasHandoffSummary: boolean;
  purpose?: 'chat' | 'schedule' | 'call' | 'channel';
  archived?: boolean;
  pinned?: boolean;
  version?: number;
  forkedFromSessionId?: string;
  matchedSnippet?: string;
  runtimeSummary?: ConversationRuntimeSummary;
}

export interface ProjectRolloverEvaluation {
  shouldRollover: boolean;
  reason?: 'daily_idle' | 'context_threshold';
  idleHours?: number;
  contextRatio?: number;
  turnCount: number;
}

export interface ProjectCrossTopicNudge {
  shouldNudge: boolean;
  currentFocusDir?: string;
  newTargetDir?: string;
  newFileRelPath?: string;
}

export interface ProjectConfigBundle {
  format: 'tidehand-project-config-v1';
  exportedAt: number;
  projectName: string;
  instructionsFileName?: string;
  instructionsContent?: string;
  manifest?: ProjectManifestV1;
  automations?: ProjectAutomationsManifestV1;
  memoryFiles: Array<{ fileName: string; content: string }>;
}

export type ProjectFileFilterKind = 'all' | 'md' | 'pdf' | 'media' | 'sheet';
export type ProjectFileSortMode = 'name' | 'recent';

export interface ProjectFileEntry {
  name: string;
  relPath: string;
  kind: 'file' | 'dir';
  ext: string;
  size: number;
  mtimeMs: number;
  tier: ProjectFileCapabilityTier;
  editable: boolean;
  aiReadOnly: boolean;
  pinned?: boolean;
  companionNotesRelPath?: string;
  hasCompanionNotes?: boolean;
  childCount?: number;
  sha256?: string;
  wordCount?: number;
  frontmatter?: Record<string, string | string[] | number | boolean>;
  title?: string;
}

export interface ProjectWordCountSubdirItem {
  relDir: string;
  words: number;
  fileCount: number;
  targetWords?: number;
}

export interface ProjectWordCountSummary {
  relDir: string;
  totalWords: number;
  totalChars: number;
  fileCount: number;
  targetWords?: number;
  bySubdir: ProjectWordCountSubdirItem[];
}

export type ProjectCompileExportFormat = 'md' | 'html' | 'pdf' | 'docx' | 'epub';

export interface ProjectCompileExportResult {
  format: ProjectCompileExportFormat;
  fileName: string;
  mimeType: string;
  bytes: number;
  totalBytes?: number;
  chapterCount: number;
  outputRelPath?: string;
  contentBase64?: string;
  textContent?: string;
  transferId?: string;
  chunkSize?: number;
  totalChunks?: number;
  sha256?: string;
}

export type ProjectTimelineAxisKind = 'iso_date' | 'narrative';

export interface ProjectTimelineItem {
  relPath: string;
  name: string;
  title: string;
  ext: string;
  mtimeMs: number;
  size: number;
  wordCount?: number;
  frontmatter?: Record<string, ProjectFrontmatterValue>;
  resolvedDate?: string;
  dateFieldUsed: string;
}

export interface ProjectTimelineListResult {
  relDir: string;
  inferredDateField: string;
  availableDateFields: string[];
  axisKind: ProjectTimelineAxisKind;
  items: ProjectTimelineItem[];
  truncated: boolean;
}

export interface ProjectCsvPreview {
  headers: string[];
  rows: string[][];
  totalRows: number;
  truncated: boolean;
}

export interface ProjectFileReadResult {
  relPath: string;
  name: string;
  ext: string;
  size: number;
  mtimeMs: number;
  sha256?: string;
  content?: string;
  binary?: boolean;
  mimeType?: string;
  dataUrl?: string;
  truncated?: boolean;
  frontmatter?: Record<string, string | string[] | number | boolean>;
  csvPreview?: ProjectCsvPreview;
  sidecarSummary?: string;
  capability: ProjectFileCapabilityInfo;
}

export type ProjectScheduleHealthDot = 'ok' | 'quiet' | 'fail' | 'running' | 'empty';

export interface ProjectScheduleItem {
  id: string;
  version?: number;
  kind: 'schedule' | 'watcher';
  name: string;
  enabled: boolean;
  targetKind: 'bot' | 'flow';
  targetId: string;
  targetName: string;
  rhythmLabel: string;
  nextAt?: number;
  recentDots: ProjectScheduleHealthDot[];
  lastStatus: 'ok' | 'quiet' | 'fail' | 'running' | 'idle';
  lastSummary?: string;
  lastRunId?: string;
  lastRanAt?: number;
  hasFailure: boolean;
  archived?: boolean;
  archivedAt?: number;
  archivedReason?: 'completed_once' | 'end_time_reached' | 'max_runs_reached' | 'completed_by_agent' | 'manual';
  maxRuns?: number;
  completedRuns?: number;
  terminalIssue?: {
    kind: 'failed' | 'missed' | 'blocked';
    occurredAt: number;
    occurrenceId?: string;
    runId?: string;
    reason?: string;
  };
}

export interface ProjectSchedulesSummary {
  enabledCount: number;
  executedTodayCount: number;
  failedCount: number;
  nextAt?: number;
  items: ProjectScheduleItem[];
  pendingConsents: ProjectAutomationStatusItem[];
}

export interface ProjectTranscribeProgressEvent {
  relPath: string;
  completedSegments: number;
  totalSegments: number;
  percent: number;
}

export interface ProjectFsDeltaEvent {
  projectId: string;
  /** Normalized POSIX relative paths (max 100 entries; overflow sets `fullRefresh: true`). */
  relPaths: string[];
  fullRefresh: boolean;
  /** True when `.tidehand/project.json` changed on disk. */
  manifestChanged: boolean;
  /** True when `.tidehand/automations.json` changed on disk. */
  automationsChanged: boolean;
  /** True when `.tidehand/memory/*` changed on disk. */
  memoryChanged: boolean;
  /** Optional real-time audio transcription progress broadcast for Desktop & Mobile viewers. */
  transcribeProgress?: ProjectTranscribeProgressEvent;
}

export type ProjectMemoryProposalOperation = 'append' | 'replace_section' | 'upsert_file';
export type ProjectMemoryProposalStatus = 'pending' | 'applied' | 'rejected';

export interface ProjectMemoryProposalRecord extends Item {
  id: string; // 'pmp_...'
  version: number;
  projectId: string;
  targetFileName: string; // 'MEMORY.md' | '<topic>.md'
  operation: ProjectMemoryProposalOperation;
  sectionHeading?: string;
  proposedContent: string;
  rationale: string;
  proposerBotId: string;
  sourceSessionId?: string;
  sourceRunId?: string;
  /** SHA-256 of the target file when proposed (empty string when file did not yet exist). */
  baseSha256: string;
  status: ProjectMemoryProposalStatus;
  createdAt: string;
  resolvedAt?: string;
}

export type ProjectSpreadsheetReadOnlyReason =
  | 'legacy_xls'
  | 'too_large'
  | 'immutable_dir'
  | 'no_write_permission'
  | 'encrypted_or_unsupported'
  | 'corrupt_workbook';

export interface ProjectSpreadsheetCellView {
  /** Formatted display string for rendering in table cells. */
  v: string;
  /** True when the cell stores a formula (`=...`). */
  f?: boolean;
}

export interface ProjectSpreadsheetSheetResult {
  relPath: string;
  name: string;
  ext: string;
  bytes: number;
  sha256: string;
  sheetNames: string[];
  activeSheetIndex: number;
  activeSheetName: string;
  rowCount: number;
  colCount: number;
  /** 0-based starting row index of the returned `rows` window (defaults to 0). */
  rowOffset?: number;
  /** 0-based starting column index of the returned `rows` window (defaults to 0). */
  colOffset?: number;
  truncatedRows: boolean;
  truncatedCols: boolean;
  rows: ProjectSpreadsheetCellView[][];
  editable: boolean;
  readOnlyReason?: ProjectSpreadsheetReadOnlyReason;
}

export interface ProjectSpreadsheetCellReadResult {
  relPath: string;
  sheetIndex: number;
  sheetName: string;
  row: number;
  col: number;
  a1: string;
  input: string;
  displayText: string;
  isFormula: boolean;
  sha256: string;
  editable: boolean;
  readOnlyReason?: ProjectSpreadsheetReadOnlyReason;
}

export interface ProjectSpreadsheetRecalculatedCell {
  sheetIndex: number;
  sheetName: string;
  row: number;
  col: number;
  a1: string;
  displayText: string;
  isFormula: boolean;
}

export interface ProjectSpreadsheetEditCellResult {
  relPath: string;
  sheetIndex: number;
  sheetName: string;
  row: number;
  col: number;
  a1: string;
  applied: boolean;
  input: string;
  displayText: string;
  isFormula: boolean;
  recalculated: ProjectSpreadsheetRecalculatedCell[];
  sha256: string;
  bytes: number;
  snapshotId?: string;
}

export interface ProjectRemovalTombstoneRecord extends Item {
  /** Matches the removed ProjectRecord id. */
  id: string;
  projectId: string;
  rootPath: string;
  /** Case-folded on macOS/Windows for stable directory matching. */
  normalizedRootPath: string;
  name: string;
  icon?: string;
  color?: string;
  leadBotId: string;
  memberBotIds: string[];
  groupChatIds: string[];
  flowIds: string[];
  privacyIsolated?: boolean;
  secondaryLock?: boolean;
  removedAt: number;
}

export interface ProjectDirectoryManifestPreview {
  name?: string;
  icon?: string;
  color?: string;
  templateId?: string;
  templateVersion?: number;
  focusMode?: string;
  privacyIsolated?: boolean;
  secondaryLock?: boolean;
  instructionsFile?: string;
  pinnedFilesCount: number;
  actionsCount: number;
  immutableDirsCount: number;
  dailyNoteEnabled: boolean;
}

export interface ProjectDirectoryReclaimableSummary {
  tombstoneIds: string[];
  previousName: string;
  previousLeadBotId?: string;
  previousLeadBotExists?: boolean;
  conversationCount: number;
  pdfAnnotationFilesCount: number;
  removedAt: number;
}

export interface ProjectDirectoryBoundSummary {
  id: string;
  name: string;
  icon?: string;
  color?: string;
  archived: boolean;
  conversationCount?: number;
  memoryFileCount?: number;
  boundGroupsCount?: number;
  boundFlowsCount?: number;
}

export type ProjectDirectoryInspectionKind = 'active_bound' | 'archived_bound' | 'existing_project' | 'new_folder';

export interface ProjectDirectoryInspectionResult {
  kind: ProjectDirectoryInspectionKind;
  rootPath: string;
  folderLabel: string;
  syncEnvFlags?: ProjectSyncEnvFlags;
  boundProject?: ProjectDirectoryBoundSummary;
  hasManifest: boolean;
  manifestCorruptError?: string;
  manifestReadOnlyHigherVersion?: boolean;
  manifestPreview?: ProjectDirectoryManifestPreview;
  resolvedInstructionsFile?: string;
  memoryFileCount: number;
  automationsCount: number;
  reclaimable?: ProjectDirectoryReclaimableSummary;
}

export interface ProjectReclaimSummary {
  conversations: number;
  pdfAnnotationFiles: number;
}
