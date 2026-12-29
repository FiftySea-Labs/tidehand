import type { AvatarToneId } from '@tidehand/avatar-kit';
import {
  assertProjectsSupported,
  assertProjectsV2Supported,
  type MobileCapabilitiesCollection,
  type MobileProjectDocumentTemplate,
  type MobileProjectSummary,
  type RemoteRpcClient,
} from './projectClient';

export const MOBILE_PROJECT_TONES: readonly AvatarToneId[] = [
  'coral',
  'cobalt',
  'sage',
  'amber',
  'violet',
  'teal',
  'rose',
  'ink',
];

export const MOBILE_PROJECT_ICONS = [
  'folder',
  'chart',
  'compass',
  'sparkles',
  'layers',
  'library',
  'feather',
  'globe',
  'cpu',
  'database',
  'home',
  'inbox',
] as const;

export const PROJECT_MEMORY_HARD_CAP_BYTES = 6 * 1024;

export interface MobileProjectMemoryFileSummary {
  fileName: string;
  bytes: number;
  sha256: string;
  updatedAt?: number;
}

export interface MobileProjectMemoryProposal {
  id: string;
  projectId: string;
  proposerBotId: string;
  proposerSessionId?: string;
  targetFileName: string;
  operation: 'append' | 'replace_section' | 'upsert_file';
  sectionHeading?: string;
  proposedContent: string;
  rationale?: string;
  status: 'pending' | 'applied' | 'rejected';
  baseSha256?: string;
  createdAt: number;
  resolvedAt?: number;
}

export interface MobileProjectPropertiesSummary {
  totalFiles: number;
  properties: Array<{
    key: string;
    inferredType: string;
    count: number;
    sampleValues?: string[];
  }>;
  tags: Array<{ tag: string; count: number }>;
}

export function utf8ByteLength(text: string): number {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(text).length;
  }
  return unescape(encodeURIComponent(text)).length;
}

export function resolveGlobalSearchProjectHref(hit: {
  kind: string;
  id: string;
  path?: string;
  projectId?: string;
  relPath?: string;
}): string | null {
  if (hit.kind === 'project') {
    const pid = hit.projectId || hit.id;
    return pid ? `/projects/${encodeURIComponent(pid)}` : null;
  }
  if (hit.kind === 'project_file') {
    const pid = hit.projectId || (hit.path?.match(/^projects\/([^/?#]+)/)?.[1] ?? '');
    if (!pid) return null;
    const rawFile =
      hit.relPath ||
      (() => {
        const m = hit.path?.match(/[?&]file=([^&]+)/);
        return m?.[1] ? decodeURIComponent(m[1]) : '';
      })();
    return rawFile
      ? `/projects/${encodeURIComponent(pid)}?file=${encodeURIComponent(rawFile)}`
      : `/projects/${encodeURIComponent(pid)}`;
  }
  return null;
}

export interface MobileProjectUpdateParams {
  projectId: string;
  expectedVersion?: number;
  name?: string;
  icon?: string;
  color?: string;
  leadBotId?: string;
  inboxDir?: string | null;
  instructionsFile?: string | null;
  assetsDir?: string | null;
  dailyNote?: {
    enabled?: boolean;
    pathTemplate: string;
    titleTemplate?: string;
    templateId?: string;
    rolloverUnfinishedTasks?: boolean;
  } | null;
  documentTemplates?: MobileProjectDocumentTemplate[] | null;
  immutableDirs?: string[];
  autoRolloverEnabled?: boolean;
  privacyIsolated?: boolean;
  allowCloudEmbeddingsOnIsolated?: boolean;
  revokeExistingShares?: boolean;
  secondaryLock?: boolean;
}

export async function updateRemoteProjectSettings(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  params: MobileProjectUpdateParams,
): Promise<{ project: MobileProjectSummary }> {
  const active = assertProjectsSupported(rpc, hostCapabilities);
  return active.invoke('projects.update', { ...params });
}

export async function applyRemoteProjectTemplate(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  params: { projectId: string; templateId: string; focusMode?: string },
): Promise<{ project?: MobileProjectSummary; applied?: boolean }> {
  const active = assertProjectsSupported(rpc, hostCapabilities);
  return active.invoke('projects.templates.apply', params);
}

export async function exportRemoteProjectScenarioPack(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  projectId: string,
): Promise<{ bundle: Record<string, unknown> }> {
  const active = assertProjectsSupported(rpc, hostCapabilities);
  return active.invoke('projects.templates.exportPack', { projectId });
}

export async function archiveRemoteProject(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  params: { projectId: string; archived: boolean },
): Promise<{ project: MobileProjectSummary }> {
  const active = assertProjectsSupported(rpc, hostCapabilities);
  return active.invoke('projects.archive', params);
}

export async function deleteRemoteProject(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  params: { projectId: string; removeMetadataDir?: boolean },
): Promise<{ deleted: boolean }> {
  const active = assertProjectsSupported(rpc, hostCapabilities);
  return active.invoke('projects.delete', params);
}

export async function linkRemoteProjectEntity(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  params: { projectId: string; kind: 'bot' | 'group' | 'flow'; entityId: string },
): Promise<{ project: MobileProjectSummary }> {
  const active = assertProjectsSupported(rpc, hostCapabilities);
  return active.invoke('projects.linkEntity', params);
}

export async function unlinkRemoteProjectEntity(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  params: { projectId: string; kind: 'bot' | 'group' | 'flow'; entityId: string },
): Promise<{ project: MobileProjectSummary }> {
  const active = assertProjectsSupported(rpc, hostCapabilities);
  return active.invoke('projects.unlinkEntity', params);
}

export async function listRemoteProjectMemoryFiles(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  projectId: string,
): Promise<{ files: MobileProjectMemoryFileSummary[] }> {
  const active = assertProjectsSupported(rpc, hostCapabilities);
  return active.invoke('projects.memory.list', { projectId });
}

export async function deleteRemoteProjectMemoryFile(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  projectId: string,
  fileName: string,
): Promise<{ deleted: boolean }> {
  const active = assertProjectsSupported(rpc, hostCapabilities);
  return active.invoke('projects.memory.delete', { projectId, fileName });
}

export async function listRemoteProjectMemoryProposals(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  projectId: string,
  status: 'pending' | 'applied' | 'rejected' | 'all' = 'pending',
): Promise<{ proposals: MobileProjectMemoryProposal[] }> {
  const active = assertProjectsSupported(rpc, hostCapabilities);
  return active.invoke('projects.memory.proposals.list', { projectId, status, limit: 50 });
}

export async function applyRemoteProjectMemoryProposal(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  params: { projectId: string; proposalId: string; editedContent?: string; forceOverwrite?: boolean },
): Promise<{ applied: boolean; proposal?: MobileProjectMemoryProposal }> {
  const active = assertProjectsSupported(rpc, hostCapabilities);
  return active.invoke('projects.memory.proposals.apply', params);
}

export async function rejectRemoteProjectMemoryProposal(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  params: { projectId: string; proposalId: string },
): Promise<{ rejected: boolean; undoToken?: string }> {
  const active = assertProjectsSupported(rpc, hostCapabilities);
  return active.invoke('projects.memory.proposals.reject', params);
}

export async function exportRemoteProjectConfigBundle(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  projectId: string,
): Promise<{ bundle: Record<string, unknown> }> {
  const active = assertProjectsSupported(rpc, hostCapabilities);
  return active.invoke('projects.config.exportBundle', { projectId });
}

export async function importRemoteProjectConfigBundle(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  params: { projectId: string; bundle: Record<string, unknown> },
): Promise<{ imported: boolean }> {
  const active = assertProjectsSupported(rpc, hostCapabilities);
  return active.invoke('projects.config.importBundle', params);
}

export async function rebuildRemoteProjectIndex(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  projectId: string,
): Promise<{ indexedCount: number; updatedCount: number; removedCount: number }> {
  const active = assertProjectsV2Supported(rpc, hostCapabilities);
  return active.invoke('projects.index.rebuild', { projectId });
}

export async function getRemoteProjectPropertiesSummary(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  projectId: string,
): Promise<MobileProjectPropertiesSummary> {
  const active = assertProjectsV2Supported(rpc, hostCapabilities);
  return active.invoke('projects.files.propertiesSummary', { projectId });
}
