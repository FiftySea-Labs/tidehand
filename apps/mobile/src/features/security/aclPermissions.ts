import {
  canBrowseWorkspaceTreeAcl,
  canChatInGroup as canChatInGroupShared,
  canChatWithBotAcl,
  canCreateBot,
  canCreateBotSession as canCreateBotSessionShared,
  canDownloadAttachmentsAcl,
  canEditBotConfig,
  canEditFlowConfig,
  canEditScheduleRuleAcl,
  canEditSchedulesAcl,
  canElevateRemotePrivilege as canElevateRemotePrivilegeShared,
  canEnableWorkspaceSkillTrust,
  canInspectCapabilitiesAcl,
  canManageCapabilitiesAcl,
  canManageHostUpdates,
  canManageSchedulesAcl,
  canManageWorkspaceSkillTrust,
  canPreviewOrDownloadLibraryItemAcl,
  canReadBotWorkspace as canReadBotWorkspaceShared,
  canRegenerateSessionTitle,
  canRunFlow as canRunFlowShared,
  canSelectFlowRunModel,
  canStageLibraryToBotAcl,
  canSwitchBotModel as canSwitchBotModelShared,
  canToggleScheduleRuleAcl,
  canUndoBotTurnChanges as canUndoBotTurnChangesShared,
  canUploadBotAttachment as canUploadBotAttachmentShared,
  canWriteBotMemory,
  hasAclCapability,
  isOwnerEffectiveAcl,
  isOwnPersonalScheduleAcl,
  LIBRARY_CAPABILITY,
  RemoteProtocolError,
  resolveBotAclMode,
  resolveFlowAclMode,
  resolveGroupAclMode,
  SEARCH_CAPABILITY,
  USAGE_CAPABILITY,
  type AclEvalContext,
  type EffectiveAclView,
} from '@tidehand/remote-protocol';
import { tMobile, type MobileLanguage } from '../../i18n';

export type MobileBotAclMode = 'none' | 'read_only' | 'chat_isolated' | 'chat_shared' | 'dedicated';
export type MobileGroupAclMode = 'none' | 'read_only' | 'chat_isolated' | 'chat_shared';
export type MobileFlowAclMode = 'none' | 'view_results' | 'run';

function toMobileAclContext(
  acl: EffectiveAclView | null | undefined,
  hostCapabilities?: ReadonlySet<string>,
): AclEvalContext {
  return {
    isLocal: false,
    acl: acl ?? null,
    capabilities: hostCapabilities,
  };
}

export function isOwnerAcl(acl: EffectiveAclView | null | undefined): boolean {
  return isOwnerEffectiveAcl(toMobileAclContext(acl));
}

export function getAclRoleLabel(acl: EffectiveAclView | null | undefined, lang: MobileLanguage): string {
  if (!acl) {
    return tMobile(lang, 'common.state.readOnly');
  }
  if (acl.isOwner) {
    return tMobile(lang, 'mobile.settings.hostOwner');
  }
  const name = acl.displayName?.trim();
  if (name) {
    return tMobile(lang, 'mobile.settings.sharedMember', { name });
  }
  return tMobile(lang, 'mobile.settings.sharedMember2');
}

export function getAclPresetLabel(preset: string | null | undefined, lang: MobileLanguage): string {
  if (preset === 'owner') return tMobile(lang, 'mobile.settings.hostOwner');
  if (preset === 'collaborator') return tMobile(lang, 'mobile.settings.presetCollaborator');
  if (preset === 'viewer') return tMobile(lang, 'common.state.readOnly');
  if (preset === 'custom') return tMobile(lang, 'mobile.settings.presetCustom');
  return tMobile(lang, 'mobile.settings.presetFamily');
}

export function getBotAclMode(acl: EffectiveAclView | null | undefined, botId?: string): MobileBotAclMode {
  return resolveBotAclMode(toMobileAclContext(acl), botId);
}

export function canChatWithBot(acl: EffectiveAclView | null | undefined, botId?: string): boolean {
  return canChatWithBotAcl(toMobileAclContext(acl), botId);
}

export function canCreateBotSession(acl: EffectiveAclView | null | undefined, botId?: string): boolean {
  return canCreateBotSessionShared(toMobileAclContext(acl), botId);
}

export function getGroupAclMode(acl: EffectiveAclView | null | undefined, groupChatId?: string): MobileGroupAclMode {
  return resolveGroupAclMode(toMobileAclContext(acl), groupChatId);
}

export function canChatInGroup(acl: EffectiveAclView | null | undefined, groupChatId?: string): boolean {
  return canChatInGroupShared(toMobileAclContext(acl), groupChatId);
}

export function canUploadBotAttachment(acl: EffectiveAclView | null | undefined, botId?: string): boolean {
  return canUploadBotAttachmentShared(toMobileAclContext(acl), botId);
}

export function canSwitchBotModel(
  acl: EffectiveAclView | null | undefined,
  botId?: string,
  session?: { ownerPrincipalId?: string; archived?: boolean },
): boolean {
  return canSwitchBotModelShared(toMobileAclContext(acl), botId ?? '', session);
}

export function canReadBotWorkspace(acl: EffectiveAclView | null | undefined, botId?: string): boolean {
  return canReadBotWorkspaceShared(toMobileAclContext(acl), botId);
}

export function canUndoBotTurnChanges(acl: EffectiveAclView | null | undefined, botId?: string): boolean {
  return canUndoBotTurnChangesShared(toMobileAclContext(acl), botId);
}

export function getFlowAclMode(acl: EffectiveAclView | null | undefined, flowId?: string): MobileFlowAclMode {
  return resolveFlowAclMode(toMobileAclContext(acl), flowId);
}

export function canRunFlow(acl: EffectiveAclView | null | undefined, flowId?: string): boolean {
  return canRunFlowShared(toMobileAclContext(acl), flowId);
}

export function canSelectFlowModel(acl: EffectiveAclView | null | undefined, flowId?: string): boolean {
  return canSelectFlowRunModel(toMobileAclContext(acl), flowId ?? '');
}

export function canManageSchedules(acl: EffectiveAclView | null | undefined): boolean {
  return canManageSchedulesAcl(toMobileAclContext(acl));
}

export function isOwnPersonalSchedule(
  acl: EffectiveAclView | null | undefined,
  rule: { ownerPrincipalId?: string } | null | undefined,
): boolean {
  return isOwnPersonalScheduleAcl(toMobileAclContext(acl), rule);
}

export function canToggleScheduleRule(
  acl: EffectiveAclView | null | undefined,
  rule: { ownerPrincipalId?: string } | null | undefined,
): boolean {
  return canToggleScheduleRuleAcl(toMobileAclContext(acl), rule);
}

export function canTriggerScheduleTrial(acl: EffectiveAclView | null | undefined): boolean {
  return canManageSchedules(acl);
}

export function canTrialScheduleRule(
  acl: EffectiveAclView | null | undefined,
  rule: { ownerPrincipalId?: string } | null | undefined,
): boolean {
  return canToggleScheduleRule(acl, rule);
}

export function canEditScheduleRule(
  acl: EffectiveAclView | null | undefined,
  rule: { ownerPrincipalId?: string } | null | undefined,
  hostCapabilities: ReadonlySet<string>,
): boolean {
  return canEditScheduleRuleAcl(toMobileAclContext(acl, hostCapabilities), rule, { requireManageCapability: true });
}

export function canCreateBotOnHost(
  acl: EffectiveAclView | null | undefined,
  hostCapabilities: ReadonlySet<string>,
): boolean {
  return canCreateBot(toMobileAclContext(acl, hostCapabilities), { requireManageCapability: true });
}

export function canEditBotOnHost(
  acl: EffectiveAclView | null | undefined,
  bot: { id: string; archived?: boolean; dedicatedPrincipalId?: string } | undefined,
  hostCapabilities: ReadonlySet<string>,
): boolean {
  if (!bot) return false;
  return canEditBotConfig(toMobileAclContext(acl, hostCapabilities), bot, { requireManageCapability: true });
}

export function canRegenerateSessionTitleOnHost(
  acl: EffectiveAclView | null | undefined,
  session?: { ownerPrincipalId?: string; archived?: boolean },
): boolean {
  return canRegenerateSessionTitle(toMobileAclContext(acl), session);
}

export function canRegenerateMobileBotSessionTitle(
  acl: EffectiveAclView | null | undefined,
  botArchived: boolean | undefined,
  conv: {
    ownerPrincipalId?: string;
    archived?: boolean;
    titleSource?: string;
    lastAssistantMessageAt?: number;
    runtimeSummary?: { state?: string; queuedCount?: number };
  },
): boolean {
  if (botArchived || !canRegenerateSessionTitleOnHost(acl, conv)) return false;
  const looksEmpty =
    conv.titleSource === 'default' &&
    !conv.lastAssistantMessageAt &&
    conv.runtimeSummary?.state !== 'running' &&
    conv.runtimeSummary?.state !== 'awaiting' &&
    (conv.runtimeSummary?.queuedCount ?? 0) === 0;
  return !looksEmpty;
}

export function canRegenerateMobileGroupSessionTitle(
  acl: EffectiveAclView | null | undefined,
  groupArchived: boolean | undefined,
  sess: { ownerPrincipalId?: string; archived?: boolean; completedSeq?: number; nextSeq?: number },
): boolean {
  if (groupArchived || !canRegenerateSessionTitleOnHost(acl, sess)) return false;
  return (sess.completedSeq ?? 0) > 0 || (sess.nextSeq ?? 0) > 0;
}

export function canManageFlowsOnHost(
  acl: EffectiveAclView | null | undefined,
  hostCapabilities: ReadonlySet<string>,
): boolean {
  return canEditFlowConfig(toMobileAclContext(acl, hostCapabilities), { requireManageCapability: true });
}

export function canElevateRemotePrivilege(
  acl: EffectiveAclView | null | undefined,
  hostCapabilities: ReadonlySet<string>,
): boolean {
  return canElevateRemotePrivilegeShared(toMobileAclContext(acl, hostCapabilities));
}

export function canEditSchedulesOnHost(
  acl: EffectiveAclView | null | undefined,
  hostCapabilities: ReadonlySet<string>,
): boolean {
  return canEditSchedulesAcl(toMobileAclContext(acl, hostCapabilities), { requireManageCapability: true });
}

export function canManageHostUpdatesOnHost(acl: EffectiveAclView | null | undefined): boolean {
  return canManageHostUpdates(toMobileAclContext(acl));
}

export function canWriteBotMemoryOnHost(
  acl: EffectiveAclView | null | undefined,
  botId: string | undefined,
  hostCapabilities: ReadonlySet<string>,
): boolean {
  return canWriteBotMemory(toMobileAclContext(acl, hostCapabilities), botId, { requireManageCapability: true });
}

export function canDownloadAttachmentsOnHost(
  acl: EffectiveAclView | null | undefined,
  hostCapabilities: ReadonlySet<string>,
): boolean {
  return canDownloadAttachmentsAcl(toMobileAclContext(acl, hostCapabilities), { requireDownloadCapability: true });
}

export function canGlobalSearchOnHost(hostCapabilities: ReadonlySet<string>): boolean {
  return hasAclCapability(hostCapabilities, SEARCH_CAPABILITY);
}

export function canViewUsageOnHost(hostCapabilities: ReadonlySet<string>): boolean {
  return hasAclCapability(hostCapabilities, USAGE_CAPABILITY);
}

export function canInspectCapabilitiesOnHost(
  acl: EffectiveAclView | null | undefined,
  hostCapabilities: ReadonlySet<string>,
): boolean {
  return canInspectCapabilitiesAcl(toMobileAclContext(acl, hostCapabilities), { requireCapabilitiesManage: true });
}

export function canManageCapabilitiesOnHost(
  acl: EffectiveAclView | null | undefined,
  hostCapabilities: ReadonlySet<string>,
): boolean {
  return canManageCapabilitiesAcl(toMobileAclContext(acl, hostCapabilities), { requireCapabilitiesManage: true });
}

export function canTrustWorkspaceSkillsOnHost(
  acl: EffectiveAclView | null | undefined,
  hostCapabilities: ReadonlySet<string>,
): boolean {
  return canManageWorkspaceSkillTrust(toMobileAclContext(acl, hostCapabilities));
}

export function canEnableWorkspaceSkillTrustOnHost(
  acl: EffectiveAclView | null | undefined,
  hostCapabilities: ReadonlySet<string>,
): boolean {
  return canEnableWorkspaceSkillTrust(toMobileAclContext(acl, hostCapabilities));
}

export function canBrowseWorkspaceTreeOnHost(
  acl: EffectiveAclView | null | undefined,
  hostCapabilities: ReadonlySet<string>,
): boolean {
  return canBrowseWorkspaceTreeAcl(toMobileAclContext(acl, hostCapabilities), { requireCapabilitiesManage: true });
}

export function canViewLibraryOnHost(hostCapabilities: ReadonlySet<string>): boolean {
  return hasAclCapability(hostCapabilities, LIBRARY_CAPABILITY);
}

export function canPreviewOrDownloadLibraryItem(
  acl: EffectiveAclView | null | undefined,
  hostCapabilities: ReadonlySet<string>,
): boolean {
  return canPreviewOrDownloadLibraryItemAcl(toMobileAclContext(acl, hostCapabilities), {
    requireLibraryCapability: true,
  });
}

export function canStageLibraryToBot(
  acl: EffectiveAclView | null | undefined,
  botId: string | undefined,
  hostCapabilities: ReadonlySet<string>,
): boolean {
  return canStageLibraryToBotAcl(toMobileAclContext(acl, hostCapabilities), botId, {
    requireLibraryCapability: true,
  });
}

export function formatRemoteErrorMessage(error: unknown, lang: MobileLanguage): string {
  const code =
    error instanceof RemoteProtocolError
      ? error.code
      : typeof (error as { code?: unknown } | null)?.code === 'string'
        ? String((error as { code: string }).code)
        : error instanceof Error
          ? error.message
          : '';
  const details =
    error instanceof RemoteProtocolError
      ? error.details
      : error && typeof error === 'object' && 'details' in error
        ? ((error as { details?: Record<string, unknown> }).details ?? undefined)
        : undefined;

  switch (code) {
    case 'QUOTA_EXCEEDED':
      return tMobile(lang, 'mobile.settings.youHaveReachedTheUsage');
    case 'ACL_FORBIDDEN':
      return tMobile(lang, 'mobile.settings.yourSharedAccessRoleDoes');
    case 'SHELL_SANDBOX_REQUIRED':
      return tMobile(lang, 'mobile.settings.shellSandboxRequired');
    case 'HIGH_RISK_CONFIRMATION_REQUIRED':
      return tMobile(lang, 'mobile.settings.thisHighRiskActionRequires');
    case 'HOST_OFFLINE':
      return tMobile(lang, 'mobile.settings.macHostIsCurrentlyOffline');
    case 'REMOTE_PRIVILEGE_REQUIRED':
      if (details?.reason === 'HOST_REMOTE_ELEVATION_DISABLED') {
        return tMobile(lang, 'mobile.settings.remotePrivilegeElevationDisabledOnHost');
      }
      return tMobile(lang, 'mobile.settings.privilegeEscalationAndHostFolder');
    case 'VERSION_CONFLICT':
      return tMobile(lang, 'mobile.settings.updatedElsewhereRefreshAndTry');
    case 'MCP_PROBE_FAILED':
      return tMobile(lang, 'mobile.settings.mcpConnectivityProbeFailedAnd');
    case 'DEVICE_REVOKED':
      return tMobile(lang, 'mobile.settings.thisPhoneHasBeenRemoved');
    case 'FLOW_PAUSED':
      return tMobile(lang, 'mobile.settings.thisFlowIsPausedResume');
    case 'FLOW_EXPORT_SECRET_DETECTED':
      return tMobile(lang, 'mobile.settings.plaintextSecretTokenDetectedIn');
    case 'FLOW_FORMAT_UNSUPPORTED':
      return tMobile(lang, 'mobile.settings.unsupportedFlowJsonFormatVersion');
    case 'LIBRARY_ITEM_NOT_FOUND':
      return tMobile(lang, 'mobile.library.errorNotFound');
    case 'SENSITIVE_PATH_BLOCKED':
    case 'RESOURCE_OUT_OF_SCOPE':
      return tMobile(lang, 'mobile.library.errorSensitivePath');
    case 'RESOURCE_UNREADABLE':
      return tMobile(lang, 'mobile.library.errorUnreadable');
    case 'DEMO_REQUIRES_MAC':
      return tMobile(lang, 'mobile.demo.requiresMacMessage');
    case 'ATTACHMENT_TOO_LARGE': {
      const rawMaxBytes =
        typeof details?.maxBytes === 'number' && details.maxBytes > 0 ? details.maxBytes : 50 * 1024 * 1024;
      const maxMb = Math.max(1, Math.round(rawMaxBytes / (1024 * 1024)));
      return tMobile(lang, 'mobile.bots.attachmentTooLarge', { maxMb });
    }
    case 'ATTACHMENT_EMPTY':
      return tMobile(lang, 'mobile.bots.attachmentEmpty');
    case 'CAMERA_PERMISSION_DENIED':
      return tMobile(lang, 'mobile.bots.cameraPermissionDenied');
    case 'PHOTO_PERMISSION_DENIED':
      return tMobile(lang, 'mobile.bots.photoLibraryPermissionDenied');
    case 'DOCUMENT_PICKER_BUSY':
      return tMobile(lang, 'mobile.bots.documentPickerBusy');
    case 'PICKER_OPEN_FAILED':
      return tMobile(lang, 'mobile.bots.pickerOpenFailed');
    default:
      return code || tMobile(lang, 'mobile.settings.requestFailedPleaseTryAgain');
  }
}
