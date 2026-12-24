import type { ProjectGrantMode } from '@tidehand/remote-protocol';

export type MobileProjectSettingsSectionId = 'general' | 'members' | 'memory' | 'workflow' | 'access' | 'advanced';

export type MobileProjectSettingsRole = 'owner' | 'manager' | 'member_readonly' | 'offline';

export interface MobileProjectSettingsAccess {
  role: MobileProjectSettingsRole;
  isOnline: boolean;
  isOwner: boolean;
  grantMode?: ProjectGrantMode;
  canEditGeneral: boolean;
  canEditMembers: boolean;
  canEditMemory: boolean;
  canEditWorkflow: boolean;
  canApplyScenarioPack: boolean;
  canEditOwnerSecurity: boolean;
  canManageSharing: boolean;
  canRebuildIndex: boolean;
  canExportImport: boolean;
  canArchive: boolean;
  canDelete: boolean;
  visibleSections: readonly MobileProjectSettingsSectionId[];
}

export function resolveMobileProjectSettingsAccess(params: {
  isOnline: boolean;
  isOwner: boolean;
  grantMode?: ProjectGrantMode;
}): MobileProjectSettingsAccess {
  if (!params.isOnline) {
    return {
      role: 'offline',
      isOnline: false,
      isOwner: params.isOwner,
      grantMode: params.grantMode,
      canEditGeneral: false,
      canEditMembers: false,
      canEditMemory: false,
      canEditWorkflow: false,
      canApplyScenarioPack: false,
      canEditOwnerSecurity: false,
      canManageSharing: false,
      canRebuildIndex: false,
      canExportImport: false,
      canArchive: false,
      canDelete: false,
      visibleSections: ['general', 'members', 'access'],
    };
  }

  if (params.isOwner) {
    return {
      role: 'owner',
      isOnline: true,
      isOwner: true,
      grantMode: params.grantMode,
      canEditGeneral: true,
      canEditMembers: true,
      canEditMemory: true,
      canEditWorkflow: true,
      canApplyScenarioPack: true,
      canEditOwnerSecurity: true,
      canManageSharing: true,
      canRebuildIndex: true,
      canExportImport: true,
      canArchive: true,
      canDelete: true,
      visibleSections: ['general', 'members', 'memory', 'workflow', 'access', 'advanced'],
    };
  }

  if (params.grantMode === 'manage') {
    return {
      role: 'manager',
      isOnline: true,
      isOwner: false,
      grantMode: 'manage',
      canEditGeneral: true,
      canEditMembers: true,
      canEditMemory: true,
      canEditWorkflow: true,
      canApplyScenarioPack: false,
      canEditOwnerSecurity: false,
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
    isOnline: true,
    isOwner: false,
    grantMode: params.grantMode,
    canEditGeneral: false,
    canEditMembers: false,
    canEditMemory: false,
    canEditWorkflow: false,
    canApplyScenarioPack: false,
    canEditOwnerSecurity: false,
    canManageSharing: false,
    canRebuildIndex: false,
    canExportImport: false,
    canArchive: false,
    canDelete: false,
    visibleSections: ['general', 'members', 'memory', 'access'],
  };
}
