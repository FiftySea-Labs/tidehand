import type { ConversationRuntimeSummary } from '@tidehand/composer-kit';
import {
  canCollaborateProject,
  RemoteProtocolError,
  type EffectiveAclView,
  type ProjectGrantMode,
  type RemoteRpcClient,
} from '@tidehand/remote-protocol';
export type { RemoteRpcClient };
import {
  downloadProjectFileChunked,
  uploadProjectFileChunked,
  type MobileProjectFileDownloadResult,
  type MobileProjectFileUploadParams,
  type MobileProjectFileUploadResult,
} from '../media/transferClient';

export const PROJECTS_CAPABILITY = 'projects-v1';
export const PROJECTS_V2_CAPABILITY = 'projects-v2';

export type MobileProjectFrontmatterValue = string | string[] | number | boolean;

export interface MobileProjectCaptureFieldSpec {
  key: string;
  label: string;
  labelKey?: string;
  type: 'text' | 'textarea' | 'select' | 'tags' | 'date' | 'number' | 'boolean';
  options?: string[];
  required?: boolean;
  defaultValue?: MobileProjectFrontmatterValue;
  placement?: 'frontmatter' | 'body';
}

export interface MobileProjectQuickAction {
  id: string;
  label: string;
  labelKey?: string;
  icon?: string;
  kind: 'capture_modal' | 'a2ui_form' | 'run_flow' | 'dispatch_group' | 'prompt_bot' | 'run_automation';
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
  fields?: MobileProjectCaptureFieldSpec[];
}

export interface MobileProjectDocumentTemplate {
  id: string;
  label: string;
  icon?: string;
  defaultDir?: string;
  fileNameTemplate: string;
  onExists?: 'error' | 'open_or_append';
  frontmatter?: Record<string, MobileProjectFrontmatterValue>;
  bodyTemplate: string;
}

export interface MobileProjectSummary {
  id: string;
  version: number;
  name: string;
  icon?: string;
  color?: string;
  templateId?: string;
  folderLabel: string;
  extraReadPaths?: string[];
  syncEnvFlags?: {
    isCloudSynced?: 'icloud' | 'dropbox' | 'onedrive';
    isObsidianVault?: boolean;
    isGitRepo?: boolean;
  };
  leadBotId: string;
  memberBotIds: string[];
  groupChatIds: string[];
  flowIds: string[];
  privacyIsolated?: boolean;
  allowCloudEmbeddingsOnIsolated?: boolean;
  secondaryLock?: boolean;
  archived: boolean;
  lastActivityAt: number;
  pendingConsentCount?: number;
  remoteGrantMode?: ProjectGrantMode;
  inboxDir?: string;
  dailyNoteEnabled?: boolean;
  dailyNotePathTemplate?: string;
}

export interface MobileProjectDetail {
  project: MobileProjectSummary;
  folderLabel: string;
  resolvedInstructionsFile?: string;
  obsidianConfig?: {
    detected: boolean;
    dailyNotesPathTemplate?: string;
    dailyNotesTemplateRelPath?: string;
    templatesDir?: string;
    attachmentFolderPath?: string;
    newFileFolderPath?: string;
  };
  manifest?: {
    schemaVersion: number;
    name?: string;
    templateId?: string;
    focusMode?: string;
    instructionsFile?: string;
    inboxDir?: string;
    assetsDir?: string;
    immutableDirs?: string[];
    pinnedFiles?: string[];
    dailyNote?: {
      enabled?: boolean;
      pathTemplate: string;
      titleTemplate?: string;
      templateId?: string;
      rolloverUnfinishedTasks?: boolean;
    };
    documentTemplates?: MobileProjectDocumentTemplate[];
    actions?: MobileProjectQuickAction[];
    autoRolloverEnabled?: boolean;
    privacyIsolated?: boolean;
    allowCloudEmbeddingsOnIsolated?: boolean;
    secondaryLock?: boolean;
    propertySchemas?: Record<
      string,
      {
        defaultView?: 'list' | 'table' | 'gallery' | 'calendar';
        dateField?: string;
        fields?: Array<{
          key: string;
          type: 'text' | 'tags' | 'date' | 'number' | 'boolean' | 'select';
          label?: string;
          options?: string[];
        }>;
      }
    >;
  };
  automations: Array<{
    key: string;
    kind: 'schedule' | 'watcher';
    name: string;
    sha256: string;
    status: 'approved' | 'pending_consent';
  }>;
  remoteGrantMode?: ProjectGrantMode;
  conversationMode?: 'isolated' | 'shared';
}

export interface MobileProjectFileEntry {
  name: string;
  relPath: string;
  kind: 'file' | 'dir';
  ext: string;
  size: number;
  mtimeMs: number;
  tier: 'editable' | 'view_only' | 'external_only';
  editable: boolean;
  aiReadOnly: boolean;
  pinned?: boolean;
  hasCompanionNotes?: boolean;
  companionNotesRelPath?: string;
  childCount?: number;
  sha256?: string;
  wordCount?: number;
  frontmatter?: Record<string, string | string[] | number | boolean>;
  title?: string;
}

export interface MobileProjectDirResponse {
  relDir: string;
  entries: MobileProjectFileEntry[];
  pinnedEntries: MobileProjectFileEntry[];
  aiReadOnlyDir: boolean;
  truncated: boolean;
}

export interface MobileProjectFileReadResult {
  /** Ephemeral view hint, not part of the host response or offline cache. */
  focusNewMarkdown?: boolean;
  relPath: string;
  name: string;
  ext: string;
  size: number;
  mtimeMs: number;
  sha256?: string;
  content?: string;
  truncated?: boolean;
  binary?: boolean;
  mimeType?: string;
  dataUrl?: string;
  frontmatter?: Record<string, MobileProjectFrontmatterValue>;
  csvPreview?: { headers: string[]; rows: string[][]; totalRows: number; truncated: boolean };
  sidecarSummary?: string;
  capability: {
    relPath: string;
    tier: 'editable' | 'view_only' | 'external_only';
    editable: boolean;
    aiReadOnly: boolean;
    companionNotesRelPath?: string;
    viewerPluginId?: string;
  };
}

export interface MobileProjectSearchFileHit {
  relPath: string;
  name: string;
  ext: string;
  title: string;
  snippet: string;
  lineNumber?: number;
  mtimeMs: number;
  size: number;
  frontmatter?: Record<string, MobileProjectFrontmatterValue>;
}

export interface MobileProjectSearchResult {
  query: string;
  files: MobileProjectSearchFileHit[];
  conversations: MobileProjectConversationSummary[];
  totalIndexedFiles: number;
}

export interface MobileProjectBacklinkEntry {
  relPath: string;
  name: string;
  title: string;
  snippet?: string;
  mtimeMs: number;
}

export interface MobileProjectConversationSummary {
  sessionId: string;
  kind: 'bot' | 'group';
  entityId: string;
  entityName: string;
  title: string;
  titleSource?: import('@tidehand/remote-protocol').SessionTitleSource;
  titleNaming?: boolean;
  updatedAt: number;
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

export interface MobileProjectCrossTopicNudge {
  shouldNudge: boolean;
  currentFocusDir?: string;
  newTargetDir?: string;
  newFileRelPath?: string;
}

export interface MobileProjectScheduleItem {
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
  recentDots: Array<'ok' | 'quiet' | 'fail' | 'running' | 'empty'>;
  lastStatus: 'ok' | 'quiet' | 'fail' | 'running' | 'idle';
  lastSummary?: string;
  hasFailure: boolean;
  archived?: boolean;
  archivedAt?: number;
  archivedReason?: 'completed_once' | 'end_time_reached' | 'max_runs_reached' | 'completed_by_agent' | 'manual';
  terminalIssue?: {
    kind: 'failed' | 'missed' | 'blocked';
    occurredAt: number;
    occurrenceId?: string;
    runId?: string;
    reason?: string;
  };
}

export interface MobileProjectSchedulesSummary {
  enabledCount: number;
  executedTodayCount: number;
  failedCount: number;
  nextAt?: number;
  items: MobileProjectScheduleItem[];
  pendingConsents: Array<{
    key: string;
    kind: 'schedule' | 'watcher';
    name: string;
    sha256: string;
    status: 'approved' | 'pending_consent';
  }>;
}

export interface MobileProjectChangeFileSummary {
  path: string;
  status: 'added' | 'modified' | 'deleted';
  additions: number;
  deletions: number;
}

export interface MobileProjectChangeSummary {
  id: string;
  botId: string;
  sessionId: string;
  runId: string;
  workspaceState: 'applied' | 'undone';
  isReversible: boolean;
  files: MobileProjectChangeFileSummary[];
  fileCount: number;
  additions: number;
  deletions: number;
  createdAt: number;
}

export interface MobileProjectChangeFileDiff extends MobileProjectChangeFileSummary {
  unifiedDiff: string;
  hunks: Array<{
    header: string;
    lines: Array<{ type: 'context' | 'add' | 'del'; oldLine?: number; newLine?: number; text: string }>;
  }>;
}

export interface MobileProjectChangeDetail extends MobileProjectChangeSummary {
  unifiedDiff: string;
  diffs: MobileProjectChangeFileDiff[];
}

export type MobileCapabilitiesCollection = ReadonlySet<string> | readonly string[];

export function hostSupportsProjects(hostCapabilities: MobileCapabilitiesCollection): boolean {
  return hostCapabilities instanceof Set
    ? hostCapabilities.has(PROJECTS_CAPABILITY)
    : Array.isArray(hostCapabilities) && hostCapabilities.includes(PROJECTS_CAPABILITY);
}

export function hostSupportsProjectsV2(hostCapabilities: MobileCapabilitiesCollection): boolean {
  return hostCapabilities instanceof Set
    ? hostCapabilities.has(PROJECTS_V2_CAPABILITY)
    : Array.isArray(hostCapabilities) && hostCapabilities.includes(PROJECTS_V2_CAPABILITY);
}

export function canEditProjectRemotely(
  acl: EffectiveAclView | null | undefined,
  grantMode?: ProjectGrantMode,
  projectId?: string,
): boolean {
  return canCollaborateProject({ isLocal: false, acl }, { id: projectId, remoteGrantMode: grantMode });
}

export function assertProjectsSupported(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
): RemoteRpcClient {
  if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
  if (!hostSupportsProjects(hostCapabilities)) {
    throw new RemoteProtocolError('CAPABILITY_UNSUPPORTED');
  }
  return rpc;
}

export function assertProjectsV2Supported(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
): RemoteRpcClient {
  const active = assertProjectsSupported(rpc, hostCapabilities);
  if (!hostSupportsProjectsV2(hostCapabilities)) {
    throw new RemoteProtocolError('CAPABILITY_UNSUPPORTED');
  }
  return active;
}

export async function listRemoteProjects(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
): Promise<MobileProjectSummary[]> {
  const active = assertProjectsSupported(rpc, hostCapabilities);
  const res = await active.invoke<{ projects?: MobileProjectSummary[] }>('projects.list', { includeArchived: true });
  return Array.isArray(res?.projects) ? res.projects : [];
}

export async function getRemoteProject(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  projectId: string,
): Promise<MobileProjectDetail> {
  const active = assertProjectsSupported(rpc, hostCapabilities);
  return active.invoke<MobileProjectDetail>('projects.get', { projectId });
}

export async function listRemoteProjectDir(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  params: {
    projectId: string;
    relDir?: string;
    filter?: 'all' | 'md' | 'pdf' | 'media' | 'sheet';
    sort?: 'name' | 'recent';
    includeFrontmatter?: boolean;
  },
): Promise<MobileProjectDirResponse> {
  const active = assertProjectsSupported(rpc, hostCapabilities);
  return active.invoke<MobileProjectDirResponse>('projects.files.listDir', params);
}

export async function readRemoteProjectFile(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  projectId: string,
  relPath: string,
): Promise<MobileProjectFileReadResult> {
  const active = assertProjectsSupported(rpc, hostCapabilities);
  return active.invoke<MobileProjectFileReadResult>('projects.files.read', { projectId, relPath });
}

export async function writeRemoteProjectFile(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  params: {
    clientMutationId?: string;
    projectId: string;
    relPath: string;
    content: string;
    expectedSha256?: string;
    autoTouchFrontmatter?: boolean;
  },
): Promise<{ operationId?: string; relPath: string; sha256: string; bytes: number; mtimeMs: number }> {
  const active = assertProjectsSupported(rpc, hostCapabilities);
  return active.invoke('projects.files.write', params);
}

export async function appendRemoteProjectFile(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  params: {
    projectId: string;
    relPath: string;
    content: string;
    sectionHeading?: string;
    createIfMissing?: boolean;
    initialTitle?: string;
    initialFrontmatter?: Record<string, MobileProjectFrontmatterValue>;
    clientMutationId?: string;
  },
): Promise<{
  operationId?: string;
  relPath: string;
  sha256: string;
  bytes: number;
  mtimeMs: number;
  created?: boolean;
  deduplicated?: boolean;
}> {
  const active = assertProjectsSupported(rpc, hostCapabilities);
  const supportsV5 =
    hostCapabilities instanceof Set
      ? hostCapabilities.has('projects-v5')
      : Array.isArray(hostCapabilities) && hostCapabilities.includes('projects-v5');
  if (supportsV5) {
    return active.invoke('projects.files.append', params);
  }
  // Fallback for pre-projects-v5 hosts: expand date placeholders locally + Read-Modify-Write with conflict retries.
  const now = new Date();
  const YYYY = String(now.getFullYear());
  const MM = String(now.getMonth() + 1).padStart(2, '0');
  const DD = String(now.getDate()).padStart(2, '0');
  const resolvedRelPath = params.relPath
    .replace(/\{\{\s*YYYY-MM-DD\s*\}\}/g, `${YYYY}-${MM}-${DD}`)
    .replace(/\{\{\s*YYYY-MM\s*\}\}/g, `${YYYY}-${MM}`)
    .replace(/\{\{\s*date\s*\}\}/g, `${YYYY}-${MM}-${DD}`)
    .replace(/\{\{\s*YYYY\s*\}\}/g, YYYY)
    .replace(/\{\{\s*MM\s*\}\}/g, MM)
    .replace(/\{\{\s*DD\s*\}\}/g, DD);
  const block = params.sectionHeading?.trim()
    ? `${params.sectionHeading.trim()}\n\n${params.content.trim()}\n`
    : `${params.content.trim()}\n`;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const current = await readRemoteProjectFile(active, hostCapabilities, params.projectId, resolvedRelPath);
      if (current.binary || current.truncated) {
        throw new RemoteProtocolError('FILE_NOT_EDITABLE');
      }
      const prev = current.content ?? '';
      const sep = prev.length === 0 ? '' : prev.endsWith('\n\n') ? '' : prev.endsWith('\n') ? '\n' : '\n\n';
      const written = await writeRemoteProjectFile(active, hostCapabilities, {
        projectId: params.projectId,
        relPath: resolvedRelPath,
        content: `${prev}${sep}${block}`,
        expectedSha256: current.sha256,
      });
      return { ...written, created: false };
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code === 'FILE_NOT_FOUND' && params.createIfMissing !== false) {
        const segs = resolvedRelPath.split('/').filter(Boolean);
        const fileName = segs.pop() ?? 'note.md';
        const parentRelDir = segs.join('/');
        const title = params.initialTitle?.trim() || fileName.replace(/\.(md|markdown)$/i, '');
        const fmLines: string[] = [];
        if (params.initialFrontmatter) {
          for (const [k, v] of Object.entries(params.initialFrontmatter)) {
            if (!/^[a-zA-Z0-9_-]{1,64}$/.test(k)) continue;
            if (Array.isArray(v)) fmLines.push(`${k}: [${v.map((x) => JSON.stringify(String(x))).join(', ')}]`);
            else if (typeof v === 'string') fmLines.push(`${k}: ${JSON.stringify(v)}`);
            else fmLines.push(`${k}: ${String(v)}`);
          }
        }
        const initialContent =
          fmLines.length > 0 ? `---\n${fmLines.join('\n')}\n---\n\n# ${title}\n\n${block}` : `# ${title}\n\n${block}`;
        try {
          const created = await createRemoteProjectEntry(active, hostCapabilities, {
            projectId: params.projectId,
            parentRelDir,
            name: fileName,
            kind: 'md',
            initialContent,
          });
          return {
            relPath: created.relPath,
            sha256: created.sha256 ?? '',
            bytes: new TextEncoder().encode(initialContent).byteLength,
            mtimeMs: Date.now(),
            created: true,
          };
        } catch (createErr) {
          if ((createErr as { code?: string })?.code === 'FILE_ALREADY_EXISTS' && attempt < 2) continue;
          throw createErr;
        }
      }
      if (code === 'FILE_CONFLICT' && attempt < 2) continue;
      throw err;
    }
  }
  throw new Error('Failed to append project file after retries.');
}

export async function patchRemoteProjectFrontmatter(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  params: {
    projectId: string;
    relPath: string;
    patch: Record<string, MobileProjectFrontmatterValue | null>;
    expectedSha256?: string;
  },
): Promise<{
  relPath: string;
  sha256: string;
  bytes: number;
  mtimeMs: number;
  frontmatter?: Record<string, MobileProjectFrontmatterValue>;
}> {
  const active = assertProjectsSupported(rpc, hostCapabilities);
  return active.invoke('projects.files.patchFrontmatter', params);
}

export async function updateRemoteProjectFrontmatter(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  params: {
    projectId: string;
    relPath: string;
    patch: Record<string, MobileProjectFrontmatterValue | null>;
    expectedSha256?: string;
  },
): Promise<{
  relPath: string;
  sha256: string;
  content: string;
  frontmatter?: Record<string, MobileProjectFrontmatterValue>;
}> {
  const active = assertProjectsV2Supported(rpc, hostCapabilities);
  return active.invoke('projects.files.updateFrontmatter', params);
}

export async function createRemoteProjectEntry(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  params: {
    clientMutationId?: string;
    projectId: string;
    parentRelDir?: string;
    name: string;
    kind: 'md' | 'thesis' | 'csv' | 'folder';
    initialContent?: string;
    templateId?: string;
    templateVars?: Record<string, string>;
    onExists?: 'error' | 'open_or_append';
  },
): Promise<{ operationId?: string; relPath: string; kind: 'file' | 'dir'; sha256?: string; existed?: boolean }> {
  const active = assertProjectsSupported(rpc, hostCapabilities);
  return active.invoke('projects.files.createEntry', params);
}

export async function uploadRemoteProjectFile(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  params: MobileProjectFileUploadParams,
): Promise<MobileProjectFileUploadResult> {
  const active = assertProjectsSupported(rpc, hostCapabilities);
  return uploadProjectFileChunked(active, params);
}

export async function downloadRemoteProjectFile(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  params: {
    projectId: string;
    relPath: string;
    transport?: string;
    signal?: AbortSignal;
    onProgress?: (percent: number) => void;
  },
): Promise<MobileProjectFileDownloadResult> {
  const active = assertProjectsSupported(rpc, hostCapabilities);
  return downloadProjectFileChunked(active, params);
}

export async function renameRemoteProjectEntry(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  params: { projectId: string; relPath: string; newName: string },
): Promise<{ oldRelPath: string; newRelPath: string }> {
  const active = assertProjectsSupported(rpc, hostCapabilities);
  return active.invoke('projects.files.rename', params);
}

export async function moveRemoteProjectEntry(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  params: { projectId: string; relPath: string; targetParentRelDir?: string },
): Promise<{ oldRelPath: string; newRelPath: string }> {
  const active = assertProjectsV2Supported(rpc, hostCapabilities);
  return active.invoke('projects.files.move', params);
}

export async function trashRemoteProjectEntry(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  params: { projectId: string; relPath: string },
): Promise<{ relPath: string; trashed: true }> {
  const active = assertProjectsSupported(rpc, hostCapabilities);
  return active.invoke('projects.files.trash', params);
}

export async function togglePinRemoteProjectFile(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  params: { projectId: string; relPath: string },
): Promise<{ relPath: string; pinned: boolean; pinnedFiles: string[] }> {
  const active = assertProjectsSupported(rpc, hostCapabilities);
  return active.invoke('projects.files.togglePin', params);
}

export async function saveRemoteProjectAsset(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  params: { projectId: string; currentRelPath?: string; fileName?: string; dataBase64: string },
): Promise<{ relPath: string; markdownRelPath: string; bytes: number }> {
  const active = assertProjectsV2Supported(rpc, hostCapabilities);
  return active.invoke('projects.files.saveAsset', params);
}

export async function searchRemoteProject(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  params: { projectId: string; query: string; limit?: number },
): Promise<MobileProjectSearchResult> {
  const active = assertProjectsV2Supported(rpc, hostCapabilities);
  return active.invoke('projects.search', params);
}

export async function listRemoteProjectBacklinks(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  projectId: string,
  relPath: string,
): Promise<MobileProjectBacklinkEntry[]> {
  const active = assertProjectsV2Supported(rpc, hostCapabilities);
  const res = await active.invoke<{ backlinks?: MobileProjectBacklinkEntry[] }>('projects.files.backlinks', {
    projectId,
    relPath,
  });
  return Array.isArray(res?.backlinks) ? res.backlinks : [];
}

export async function readRemoteProjectMemory(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  projectId: string,
  fileName?: string,
): Promise<{ content: string; sha256: string; bytes: number }> {
  const active = assertProjectsSupported(rpc, hostCapabilities);
  return active.invoke('projects.memory.get', { projectId, ...(fileName ? { fileName } : {}) });
}

export async function writeRemoteProjectMemory(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  params: { projectId: string; content: string; expectedSha256?: string; fileName?: string },
): Promise<{ sha256: string; bytes: number }> {
  const active = assertProjectsSupported(rpc, hostCapabilities);
  return active.invoke('projects.memory.put', params);
}

export async function listRemoteProjectConversations(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  params: {
    projectId: string;
    relPath?: string;
    entityId?: string;
    query?: string;
    limit?: number;
    includeArchived?: boolean;
  },
): Promise<MobileProjectConversationSummary[]> {
  const active = assertProjectsSupported(rpc, hostCapabilities);
  const res = await active.invoke<{ conversations?: MobileProjectConversationSummary[] }>(
    params.relPath ? 'projects.conversations.forFile' : 'projects.conversations.list',
    params,
  );
  return Array.isArray(res?.conversations) ? res.conversations : [];
}

export async function listRemoteProjectSchedules(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  projectId: string,
): Promise<MobileProjectSchedulesSummary> {
  const active = assertProjectsSupported(rpc, hostCapabilities);
  return active.invoke<MobileProjectSchedulesSummary>('projects.schedules.list', { projectId });
}

export async function approveRemoteProjectAutomation(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  params: { projectId: string; key: string; sha256: string },
): Promise<unknown> {
  const active = assertProjectsSupported(rpc, hostCapabilities);
  return active.invoke('projects.automations.approve', {
    projectId: params.projectId,
    automationKey: params.key,
    sha256: params.sha256,
  });
}

function normalizeRelPathLocal(raw: string): string {
  return raw.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+/g, '/').replace(/\/$/, '');
}

function extractTopicDirectoryKeyLocal(relPath: string): string | undefined {
  const clean = normalizeRelPathLocal(relPath);
  if (!clean) return undefined;
  const parts = clean.split('/').filter(Boolean);
  if (parts.length < 2) return undefined;
  return parts.length >= 3 ? `${parts[0]}/${parts[1]}` : parts[0];
}

/**
 * Local zero-LLM fallback matching host `evaluateProjectCrossTopicNudge` so mobile & iPad
 * surface consistent cross-directory topic-shift nudges even on older hosts or offline.
 */
export function evaluateLocalProjectCrossTopicNudge(params: {
  sessionReferencedRelPaths: readonly string[];
  turnCount: number;
  openedFileRelPath: string;
  minTurns?: number;
}): MobileProjectCrossTopicNudge {
  const minTurns = params.minTurns ?? 4;
  if (params.turnCount < minTurns || params.sessionReferencedRelPaths.length === 0) {
    return { shouldNudge: false };
  }
  const targetDir = extractTopicDirectoryKeyLocal(params.openedFileRelPath);
  if (!targetDir) return { shouldNudge: false };
  const dirCounts = new Map<string, number>();
  for (const rel of params.sessionReferencedRelPaths) {
    const key = extractTopicDirectoryKeyLocal(rel);
    if (!key) continue;
    dirCounts.set(key, (dirCounts.get(key) ?? 0) + 1);
  }
  let dominantDir: string | undefined;
  let dominantCount = 0;
  for (const [dir, count] of dirCounts.entries()) {
    if (count > dominantCount) {
      dominantDir = dir;
      dominantCount = count;
    }
  }
  if (!dominantDir || dominantDir.toLowerCase() === targetDir.toLowerCase()) {
    return { shouldNudge: false };
  }
  if (dirCounts.has(targetDir)) return { shouldNudge: false };
  return {
    shouldNudge: true,
    currentFocusDir: dominantDir,
    newTargetDir: targetDir,
    newFileRelPath: normalizeRelPathLocal(params.openedFileRelPath),
  };
}

export async function evaluateRemoteProjectCrossTopicNudge(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  params: {
    sessionReferencedRelPaths: readonly string[];
    turnCount: number;
    openedFileRelPath: string;
  },
): Promise<MobileProjectCrossTopicNudge> {
  if (!rpc || !hostSupportsProjects(hostCapabilities)) {
    return evaluateLocalProjectCrossTopicNudge(params);
  }
  try {
    return await rpc.invoke<MobileProjectCrossTopicNudge>('projects.conversations.evaluateNudge', {
      sessionReferencedRelPaths: [...params.sessionReferencedRelPaths],
      turnCount: params.turnCount,
      openedFileRelPath: params.openedFileRelPath,
    });
  } catch {
    return evaluateLocalProjectCrossTopicNudge(params);
  }
}

export async function listRemoteProjectChanges(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  projectId: string,
  limit = 30,
): Promise<MobileProjectChangeSummary[]> {
  const active = assertProjectsSupported(rpc, hostCapabilities);
  const res = await active.invoke<{ changes?: MobileProjectChangeSummary[] }>('projects.changes.list', {
    projectId,
    limit,
  });
  return Array.isArray(res?.changes) ? res.changes : [];
}

export async function getRemoteProjectChange(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  projectId: string,
  changeSetId: string,
): Promise<MobileProjectChangeDetail> {
  const active = assertProjectsSupported(rpc, hostCapabilities);
  return active.invoke<MobileProjectChangeDetail>('projects.changes.get', { projectId, changeSetId });
}

export async function undoRemoteProjectChange(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  projectId: string,
  changeSetId: string,
): Promise<{ action: 'undo'; changed: boolean; summary: MobileProjectChangeSummary }> {
  const active = assertProjectsSupported(rpc, hostCapabilities);
  return active.invoke('projects.changes.undo', { projectId, changeSetId });
}

export async function reapplyRemoteProjectChange(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  projectId: string,
  changeSetId: string,
): Promise<{ action: 'reapply'; changed: boolean; summary: MobileProjectChangeSummary }> {
  const active = assertProjectsSupported(rpc, hostCapabilities);
  return active.invoke('projects.changes.reapply', { projectId, changeSetId });
}
