import { RemoteProtocolError, type ProjectConversationMode, type ProjectGrantMode } from '@tidehand/remote-protocol';
import {
  assertProjectsSupported,
  type MobileCapabilitiesCollection,
  type MobileProjectSummary,
  type RemoteRpcClient,
} from './projectClient';

export const PROJECTS_V3_CAPABILITY = 'projects-v3';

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
  canBind: boolean;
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

export async function createRemoteProject(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  params: {
    name: string;
    rootPath: string;
    leadBotId: string;
    templateId?: string;
    focusMode?: string;
    privacyIsolated?: boolean;
    icon?: string;
    color?: string;
  },
): Promise<{ project: MobileProjectSummary }> {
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
