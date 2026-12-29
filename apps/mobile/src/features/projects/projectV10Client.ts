import { RemoteProtocolError, type RemoteRpcClient } from '@tidehand/remote-protocol';

export const PROJECTS_V10_CAPABILITY = 'projects-v10';
export const DEFAULT_MOBILE_DAILY_NOTE_PATH_TEMPLATE = '01-Daily/{{YYYY}}/{{YYYY-MM}}/{{YYYY-MM-DD}}.md';

type CapabilitiesCollection = ReadonlySet<string> | readonly string[] | null | undefined;

export function hasProjectsV10Capability(hostCapabilities: CapabilitiesCollection): boolean {
  if (!hostCapabilities) return false;
  return hostCapabilities instanceof Set
    ? hostCapabilities.has(PROJECTS_V10_CAPABILITY)
    : Array.isArray(hostCapabilities) && hostCapabilities.includes(PROJECTS_V10_CAPABILITY);
}

export function isMobileProjectDailyNoteEnabled(
  dailyNote?: { enabled?: boolean; pathTemplate?: string } | null,
): boolean {
  if (!dailyNote) return false;
  if (dailyNote.enabled === false) return false;
  if (dailyNote.enabled === true) return true;
  return Boolean(dailyNote.pathTemplate?.trim());
}

export interface MobileProjectJournalOpenResult {
  relPath: string;
  created: boolean;
  date: string;
  prevDate?: string;
  prevRelPath?: string;
  nextDate?: string;
  nextRelPath?: string;
  unfinishedFromPrev?: {
    sourceRelPath: string;
    sourceDate: string;
    tasks: Array<{ lineNumber: number; text: string }>;
  };
}

export interface MobileProjectJournalNeighborsResult {
  isDailyNote: boolean;
  date?: string;
  prevDate?: string;
  prevRelPath?: string;
  nextDate?: string;
  nextRelPath?: string;
  unfinishedFromPrev?: {
    sourceRelPath: string;
    sourceDate: string;
    tasks: Array<{ lineNumber: number; text: string }>;
  };
}

export interface MobileProjectFileContextResult {
  relPath: string;
  backlinks: Array<{ relPath: string; name: string; title: string; snippet?: string; mtimeMs: number }>;
  outgoingLinks: Array<{ rawTarget: string; resolvedRelPath?: string; title?: string; exists: boolean }>;
  unlinkedMentions: Array<{ relPath: string; title: string; matchedTerm: string; lineNumber: number; snippet: string }>;
  relatedNotes: Array<{ relPath: string; title: string; score: number; reason: string; sharedTags?: string[] }>;
}

export interface MobileProjectTaskItem {
  relPath: string;
  fileTitle: string;
  lineNumber: number;
  text: string;
  checked: boolean;
  dueDate?: string;
  tags?: string[];
  mtimeMs: number;
}

export interface MobileProjectTasksListResult {
  totalOpen: number;
  totalDone: number;
  overdueCount: number;
  todayCount: number;
  items: MobileProjectTaskItem[];
  truncated: boolean;
}

function assertV10(rpc: RemoteRpcClient | null, caps: CapabilitiesCollection): RemoteRpcClient {
  if (!rpc) throw new RemoteProtocolError('NOT_CONNECTED', { reason: 'Host is not connected.' });
  if (!hasProjectsV10Capability(caps)) {
    throw new RemoteProtocolError('HOST_UPGRADE_REQUIRED', {
      reason: 'Paired host does not support projects-v10 yet.',
    });
  }
  return rpc;
}

export async function openOrCreateRemoteProjectJournal(
  rpc: RemoteRpcClient | null,
  caps: CapabilitiesCollection,
  params: { projectId: string; date?: string },
): Promise<MobileProjectJournalOpenResult> {
  return assertV10(rpc, caps).invoke('projects.journal.openOrCreate', params);
}

export async function getRemoteProjectJournalNeighbors(
  rpc: RemoteRpcClient | null,
  caps: CapabilitiesCollection,
  params: { projectId: string; relPath: string },
): Promise<MobileProjectJournalNeighborsResult> {
  return assertV10(rpc, caps).invoke('projects.journal.neighbors', params);
}

export async function rolloverRemoteProjectJournalTasks(
  rpc: RemoteRpcClient | null,
  caps: CapabilitiesCollection,
  params: { projectId: string; targetRelPath: string; sourceDate?: string; tasks: string[] },
): Promise<{ relPath: string; addedCount: number }> {
  return assertV10(rpc, caps).invoke('projects.journal.rolloverTasks', params);
}

export async function getRemoteProjectFileContext(
  rpc: RemoteRpcClient | null,
  caps: CapabilitiesCollection,
  params: { projectId: string; relPath: string },
): Promise<MobileProjectFileContextResult> {
  return assertV10(rpc, caps).invoke('projects.files.context', params);
}

export async function linkRemoteProjectMention(
  rpc: RemoteRpcClient | null,
  caps: CapabilitiesCollection,
  params: { projectId: string; sourceRelPath: string; lineNumber: number; matchedTerm: string; targetLink: string },
): Promise<{ relPath: string }> {
  return assertV10(rpc, caps).invoke('projects.files.linkMention', params);
}

export async function listRemoteProjectTasks(
  rpc: RemoteRpcClient | null,
  caps: CapabilitiesCollection,
  params: { projectId: string; status?: 'open' | 'done' | 'all'; relDir?: string; tag?: string; limit?: number },
): Promise<MobileProjectTasksListResult> {
  return assertV10(rpc, caps).invoke('projects.tasks.list', params);
}

export async function toggleRemoteProjectTask(
  rpc: RemoteRpcClient | null,
  caps: CapabilitiesCollection,
  params: { projectId: string; relPath: string; lineNumber: number; expectedChecked?: boolean },
): Promise<{ relPath: string; lineNumber: number; checked: boolean }> {
  return assertV10(rpc, caps).invoke('projects.tasks.toggle', params);
}
