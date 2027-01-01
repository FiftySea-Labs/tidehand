import {
  PROJECT_IMPORT_LIFECYCLE_CAPABILITY,
  RemoteProtocolError,
  type ProjectConversationMode,
  type ProjectGrantMode,
} from '@tidehand/remote-protocol';
import {
  assertProjectsSupported,
  type MobileCapabilitiesCollection,
  type MobileProjectSummary,
  type RemoteRpcClient,
} from './projectClient';

export const PROJECTS_V3_CAPABILITY = 'projects-v3';
export const PROJECT_IMPORT_CAPABILITY = PROJECT_IMPORT_LIFECYCLE_CAPABILITY;

export function hostSupportsProjectImportLifecycle(capabilities: MobileCapabilitiesCollection): boolean {
  if (!capabilities) return false;
  if ('has' in capabilities && typeof capabilities.has === 'function') {
    return capabilities.has(PROJECT_IMPORT_CAPABILITY);
  }
  return (capabilities as readonly string[]).includes(PROJECT_IMPORT_CAPABILITY);
}

export function hostSupportsProjectsV3(capabilities: MobileCapabilitiesCollection): boolean {
  if (!capabilities) return false;
  if ('has' in capabilities && typeof capabilities.has === 'function') {
    return capabilities.has(PROJECTS_V3_CAPABILITY);
  }
  return (capabilities as readonly string[]).includes(PROJECTS_V3_CAPABILITY);
}

export function assertProjectsV3Supported(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
): RemoteRpcClient {
  const active = assertProjectsSupported(rpc, hostCapabilities);
  if (!hostSupportsProjectsV3(hostCapabilities)) {
    throw new RemoteProtocolError('CAPABILITY_UNSUPPORTED');
  }
  return active;
}

export interface MobileHostDirEntry {
  name: string;
  path: string;
  hasGit: boolean;
  isObsidian: boolean;
  alreadyBoundProjectId?: string;
  archivedProjectId?: string;
  archivedProjectName?: string;
  hasTidehandManifest?: boolean;
  manifestName?: string;
  manifestIcon?: string;
  manifestColor?: string;
  reclaimableConversationCount?: number;
  canBind: boolean;
}

export interface MobileProjectDirectoryInspection {
  kind: 'active_bound' | 'archived_bound' | 'existing_project' | 'new_folder';
  rootPath: string;
  folderLabel: string;
  boundProject?: {
    id: string;
    name: string;
    icon?: string;
    color?: string;
    archived: boolean;
    conversationCount?: number;
    memoryFileCount?: number;
  };
  hasManifest: boolean;
  manifestCorruptError?: string;
  manifestReadOnlyHigherVersion?: boolean;
  manifestPreview?: {
    name?: string;
    icon?: string;
    color?: string;
    templateId?: string;
    privacyIsolated?: boolean;
    secondaryLock?: boolean;
    actionsCount: number;
  };
  resolvedInstructionsFile?: string;
  memoryFileCount: number;
  automationsCount: number;
  reclaimable?: {
    tombstoneIds: string[];
    previousName: string;
    previousLeadBotId?: string;
    previousLeadBotExists?: boolean;
    conversationCount: number;
    pdfAnnotationFilesCount: number;
    removedAt: number;
  };
}

export interface MobileHostDirListResult {
  currentPath: string;
  parentPath: string | null;
  canBindCurrent: boolean;
  roots: Array<{ name: string; path: string }>;
  entries: MobileHostDirEntry[];
}

export interface MobileProjectTemplateFocusMode {
  id: string;
  label: string;
  labelKey?: string;
  description?: string;
  descriptionKey?: string;
  isDefault?: boolean;
  privacyIsolated?: boolean;
}

export interface MobileProjectTemplateItem {
  id: string;
  category?: string;
  name: string;
  nameKey?: string;
  description?: string;
  descriptionKey?: string;
  icon?: string;
  color?: string;
  directories?: string[];
  defaultImmutableDirs?: string[];
  automationsCount?: number;
  focusModes?: MobileProjectTemplateFocusMode[];
  recommendedPlugins?: string[];
}

export interface MobileProjectSharingMember {
  principalId: string;
  displayName: string;
  preset: string;
  version: number;
  mode: ProjectGrantMode;
  conversationMode: ProjectConversationMode;
  excludedSubdirs: string[];
  missingBoundExecutorsCount: number;
}

export async function listRemoteHostDirs(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  params?: { path?: string; showHidden?: boolean },
): Promise<MobileHostDirListResult> {
  const active = assertProjectsV3Supported(rpc, hostCapabilities);
  return active.invoke('projects.hostDirs.list', params ?? {});
}

export async function createRemoteHostDir(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  params: { parentPath: string; name: string },
): Promise<{ entry: MobileHostDirEntry }> {
  const active = assertProjectsV3Supported(rpc, hostCapabilities);
  return active.invoke('projects.hostDirs.create', params);
}

export async function listRemoteProjectTemplates(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
): Promise<MobileProjectTemplateItem[]> {
  const active = assertProjectsSupported(rpc, hostCapabilities);
  const res = await active.invoke<{ templates?: MobileProjectTemplateItem[] }>('projects.templates.list', {});
  return Array.isArray(res?.templates) ? res.templates : [];
}

export async function inspectRemoteProjectDirectory(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  rootPath: string,
): Promise<MobileProjectDirectoryInspection | null> {
  if (!rpc || !hostSupportsProjectImportLifecycle(hostCapabilities)) return null;
  return rpc.invoke<MobileProjectDirectoryInspection>('projects.inspectDirectory', { rootPath });
}

export async function createRemoteProject(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  params: {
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
  },
): Promise<{ project: MobileProjectSummary; reclaimed?: { conversations: number; pdfAnnotationFiles: number } }> {
  const active = assertProjectsSupported(rpc, hostCapabilities);
  return active.invoke('projects.create', params);
}

export async function listRemoteProjectSharing(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  projectId: string,
): Promise<{ projectId: string; members: MobileProjectSharingMember[] }> {
  const active = assertProjectsV3Supported(rpc, hostCapabilities);
  return active.invoke('projects.sharing.list', { projectId });
}

export async function updateRemoteProjectSharing(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  params: {
    projectId: string;
    principalId: string;
    expectedVersion?: number;
    mode: 'none' | 'view_only' | 'collaborate';
    conversationMode?: ProjectConversationMode;
    excludedSubdirs?: string[];
    syncBaseExecutors?: boolean;
    confirmSharePrivacyIsolated?: boolean;
  },
): Promise<{ member: MobileProjectSharingMember }> {
  const active = assertProjectsV3Supported(rpc, hostCapabilities);
  return active.invoke('projects.sharing.update', params);
}
