import type { ProjectGrantMode } from '../live-types';

export type ProjectSettingsSectionId = 'general' | 'members' | 'memory' | 'workflow' | 'access' | 'advanced';

export type ProjectSettingsAccessRole = 'owner' | 'manager' | 'member_readonly';

export interface ProjectSettingsAccess {
  role: ProjectSettingsAccessRole;
  isOwner: boolean;
  isLocalHost: boolean;
  grantMode?: ProjectGrantMode;
  canEditGeneral: boolean;
  canEditMembers: boolean;
  canEditMemory: boolean;
  canEditWorkflow: boolean;
  canApplyScenarioPack: boolean;
  canEditOwnerSecurity: boolean;
  canEditExtraReadPaths: boolean;
  canManageSharing: boolean;
  canRebuildIndex: boolean;
  canExportImport: boolean;
  canArchive: boolean;
  canDelete: boolean;
  visibleSections: readonly ProjectSettingsSectionId[];
}

export function resolveProjectSettingsAccess(params: {
  isRemote: boolean;
  activeHostIsOwner?: boolean;
  canManageProp: boolean;
  grantMode?: ProjectGrantMode;
}): ProjectSettingsAccess {
  const isLocalHost = !params.isRemote;
  const isOwner = isLocalHost || params.activeHostIsOwner === true;
  const isManager =
    !isOwner && (params.grantMode === 'manage' || (params.grantMode === undefined && params.canManageProp === true));

  if (isOwner) {
    return {
      role: 'owner',
      isOwner: true,
      isLocalHost,
      grantMode: params.grantMode,
      canEditGeneral: true,
      canEditMembers: true,
      canEditMemory: true,
      canEditWorkflow: true,
      canApplyScenarioPack: true,
      canEditOwnerSecurity: true,
      canEditExtraReadPaths: isLocalHost,
      canManageSharing: isLocalHost,
      canRebuildIndex: true,
      canExportImport: true,
      canArchive: true,
      canDelete: true,
      visibleSections: ['general', 'members', 'memory', 'workflow', 'access', 'advanced'],
    };
  }

  if (isManager) {
    return {
      role: 'manager',
      isOwner: false,
      isLocalHost: false,
      grantMode: params.grantMode ?? 'manage',
      canEditGeneral: true,
      canEditMembers: true,
      canEditMemory: true,
      canEditWorkflow: true,
      canApplyScenarioPack: false,
      canEditOwnerSecurity: false,
      canEditExtraReadPaths: false,
      canManageSharing: false,
      canRebuildIndex: true,
      canExportImport: false,
      canArchive: true,
      canDelete: false,
      visibleSections: ['general', 'members', 'memory', 'workflow', 'access', 'advanced'],
    };
  }

  return {
    role: 'member_readonly',
    isOwner: false,
    isLocalHost: false,
    grantMode: params.grantMode,
    canEditGeneral: false,
    canEditMembers: false,
    canEditMemory: false,
    canEditWorkflow: false,
    canApplyScenarioPack: false,
    canEditOwnerSecurity: false,
    canEditExtraReadPaths: false,
    canManageSharing: false,
    canRebuildIndex: false,
    canExportImport: false,
    canArchive: false,
    canDelete: false,
    visibleSections: ['general', 'members', 'memory', 'access'],
  };
}
