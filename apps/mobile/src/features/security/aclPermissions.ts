import {
  REMOTE_PRIVILEGE_ELEVATE_CAPABILITY,
  RemoteProtocolError,
  WORKSPACE_SKILL_TRUST_CAPABILITY,
  type EffectiveAclView,
} from '@tidehand/remote-protocol';
import { tMobile, type MobileLanguage } from '../../i18n';

export type MobileBotAclMode = 'none' | 'read_only' | 'chat_isolated' | 'chat_shared' | 'dedicated';
export type MobileGroupAclMode = 'none' | 'read_only' | 'chat_isolated' | 'chat_shared';
export type MobileFlowAclMode = 'none' | 'view_results' | 'run';

export function isOwnerAcl(acl: EffectiveAclView | null | undefined): boolean {
  return !acl || acl.isOwner;
}

export function getAclRoleLabel(acl: EffectiveAclView | null | undefined, lang: MobileLanguage): string {
  if (!acl || acl.isOwner) {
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
  if (!acl || acl.isOwner) return 'dedicated';
  if (!botId) return 'none';
  return acl.botModes?.[botId] ?? 'none';
}

export function canChatWithBot(acl: EffectiveAclView | null | undefined, botId?: string): boolean {
  const mode = getBotAclMode(acl, botId);
  return mode === 'chat_isolated' || mode === 'chat_shared' || mode === 'dedicated';
}

export function canCreateBotSession(acl: EffectiveAclView | null | undefined, botId?: string): boolean {
  return canChatWithBot(acl, botId);
}

export function getGroupAclMode(acl: EffectiveAclView | null | undefined, groupChatId?: string): MobileGroupAclMode {
  if (!acl || acl.isOwner) return 'chat_shared';
  if (!groupChatId) return 'none';
  return acl.groupModes?.[groupChatId] ?? 'none';
}

export function canChatInGroup(acl: EffectiveAclView | null | undefined, groupChatId?: string): boolean {
  const mode = getGroupAclMode(acl, groupChatId);
  return mode === 'chat_isolated' || mode === 'chat_shared';
}

export function canUploadBotAttachment(acl: EffectiveAclView | null | undefined, botId?: string): boolean {
  if (!acl || acl.isOwner) return true;
  if (!canChatWithBot(acl, botId)) return false;
  return Boolean(acl.capabilities?.attachmentUpload);
}

export function canSwitchBotModel(acl: EffectiveAclView | null | undefined, botId?: string): boolean {
  if (!acl || acl.isOwner) return true;
  if (!canChatWithBot(acl, botId)) return false;
  return Boolean(acl.capabilities?.canSelectBotModel);
}

export function canReadBotWorkspace(acl: EffectiveAclView | null | undefined, botId?: string): boolean {
  if (!acl || acl.isOwner) return true;
  if (getBotAclMode(acl, botId) === 'none') return false;
  return Boolean(acl.capabilities?.workspaceBrowseAndDiff);
}

export function canUndoBotTurnChanges(acl: EffectiveAclView | null | undefined, botId?: string): boolean {
  if (!acl || acl.isOwner) return true;
  if (!canChatWithBot(acl, botId)) return false;
  return Boolean(acl.capabilities?.workspaceApplyUndo);
}

export function getFlowAclMode(acl: EffectiveAclView | null | undefined, flowId?: string): MobileFlowAclMode {
  if (!acl || acl.isOwner) return 'run';
  if (!flowId) return 'none';
  return acl.flowModes?.[flowId] ?? 'none';
}

export function canRunFlow(acl: EffectiveAclView | null | undefined, flowId?: string): boolean {
  return getFlowAclMode(acl, flowId) === 'run';
}

export function canSelectFlowModel(acl: EffectiveAclView | null | undefined, flowId?: string): boolean {
  if (!acl || acl.isOwner) return true;
  if (!canRunFlow(acl, flowId)) return false;
  return Boolean(acl.capabilities?.canSelectBotModel);
}

export function canManageSchedules(acl: EffectiveAclView | null | undefined): boolean {
  if (!acl || acl.isOwner) return true;
  return Boolean(acl.capabilities?.canToggleSchedules || acl.capabilities?.canManageSchedules);
}

export function isOwnPersonalSchedule(
  acl: EffectiveAclView | null | undefined,
  rule: { ownerPrincipalId?: string } | null | undefined,
): boolean {
  if (!acl || acl.isOwner) return false;
  return Boolean(rule?.ownerPrincipalId && rule.ownerPrincipalId === acl.principalId);
}

export function canToggleScheduleRule(
  acl: EffectiveAclView | null | undefined,
  rule: { ownerPrincipalId?: string } | null | undefined,
): boolean {
  if (canManageSchedules(acl)) return true;
  return Boolean(acl?.capabilities?.canManagePersonalSchedules && isOwnPersonalSchedule(acl, rule));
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
  if (!hostCapabilities.has('mobile-manage-v1')) return false;
  if (!acl || acl.isOwner || acl.capabilities?.canManageSchedules === true) return true;
  return Boolean(acl.capabilities?.canManagePersonalSchedules && isOwnPersonalSchedule(acl, rule));
}

export function canCreateBotOnHost(
  acl: EffectiveAclView | null | undefined,
  hostCapabilities: ReadonlySet<string>,
): boolean {
  if (!hostCapabilities.has('mobile-manage-v1')) return false;
  if (!acl || acl.isOwner) return true;
  if (!acl.capabilities?.canCreateDedicatedBot) return false;
  if (typeof acl.capabilities.remainingDedicatedBotSlots === 'number') {
    return acl.capabilities.remainingDedicatedBotSlots > 0;
  }
  return true;
}

export function canEditBotOnHost(
  acl: EffectiveAclView | null | undefined,
  bot: { id: string; dedicatedPrincipalId?: string } | undefined,
  hostCapabilities: ReadonlySet<string>,
): boolean {
  if (!bot || !hostCapabilities.has('mobile-manage-v1')) return false;
  if (!acl || acl.isOwner) return true;
  return Boolean(bot.dedicatedPrincipalId && bot.dedicatedPrincipalId === acl.principalId);
}

/**
 * Whether the active user may trigger AI title regeneration for a BOT or Group session.
 * Mirrors server-side `SESSION_OWNER_REQUIRED` on `conversations.regenerateTitle` and
 * `groupChats.sessions.regenerateTitle`.
 */
export function canRegenerateSessionTitleOnHost(
  acl: EffectiveAclView | null | undefined,
  session?: { ownerPrincipalId?: string; archived?: boolean },
): boolean {
  if (session?.archived) return false;
  if (!acl || acl.isOwner) return true;
  if (!session) return false;
  const sessionOwner =
    typeof session.ownerPrincipalId === 'string' && session.ownerPrincipalId.trim()
      ? session.ownerPrincipalId.trim()
      : 'owner';
  return sessionOwner === acl.principalId;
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
  return hostCapabilities.has('mobile-manage-v1') && (isOwnerAcl(acl) || acl?.capabilities?.canManageFlows === true);
}

export function canElevateRemotePrivilege(
  acl: EffectiveAclView | null | undefined,
  hostCapabilities: ReadonlySet<string>,
): boolean {
  return (
    Boolean(acl?.isOwner) &&
    acl?.allowRemotePrivilegeElevation !== false &&
    hostCapabilities.has(REMOTE_PRIVILEGE_ELEVATE_CAPABILITY)
  );
}

export function canEditSchedulesOnHost(
  acl: EffectiveAclView | null | undefined,
  hostCapabilities: ReadonlySet<string>,
): boolean {
  return (
    hostCapabilities.has('mobile-manage-v1') &&
    (isOwnerAcl(acl) ||
      acl?.capabilities?.canManageSchedules === true ||
      acl?.capabilities?.canManagePersonalSchedules === true)
  );
}

export function canManageHostUpdatesOnHost(acl: EffectiveAclView | null | undefined): boolean {
  return isOwnerAcl(acl) || acl?.capabilities?.allowHostUpdates === true;
}

export function canWriteBotMemoryOnHost(
  acl: EffectiveAclView | null | undefined,
  botId: string | undefined,
  hostCapabilities: ReadonlySet<string>,
): boolean {
  if (!botId || !hostCapabilities.has('mobile-manage-v1')) return false;
  if (!acl || acl.isOwner) return true;
  const access = acl.capabilities?.memoryAccess;
  if (access === 'full' || access === 'member_isolated') return canChatWithBot(acl, botId);
  if (access === 'dedicated_only') return getBotAclMode(acl, botId) === 'dedicated';
  return false;
}

export function canDownloadAttachmentsOnHost(
  acl: EffectiveAclView | null | undefined,
  hostCapabilities: ReadonlySet<string>,
): boolean {
  if (!hostCapabilities.has('attachment-download-v1')) return false;
  if (!acl || acl.isOwner) return true;
  return Boolean(acl.capabilities?.artifactDownload);
}

export function canGlobalSearchOnHost(hostCapabilities: ReadonlySet<string>): boolean {
  return hostCapabilities.has('search-v1');
}

export function canViewUsageOnHost(hostCapabilities: ReadonlySet<string>): boolean {
  return hostCapabilities.has('usage-v1');
}

export function canInspectCapabilitiesOnHost(
  acl: EffectiveAclView | null | undefined,
  hostCapabilities: ReadonlySet<string>,
): boolean {
  return hostCapabilities.has('capabilities-manage-v1') && isOwnerAcl(acl);
}

export function canManageCapabilitiesOnHost(
  acl: EffectiveAclView | null | undefined,
  hostCapabilities: ReadonlySet<string>,
): boolean {
  return hostCapabilities.has('capabilities-manage-v1') && isOwnerAcl(acl);
}

export function canTrustWorkspaceSkillsOnHost(
  acl: EffectiveAclView | null | undefined,
  hostCapabilities: ReadonlySet<string>,
): boolean {
  return hostCapabilities.has(WORKSPACE_SKILL_TRUST_CAPABILITY) && isOwnerAcl(acl);
}

export function canEnableWorkspaceSkillTrustOnHost(
  acl: EffectiveAclView | null | undefined,
  hostCapabilities: ReadonlySet<string>,
): boolean {
  return canTrustWorkspaceSkillsOnHost(acl, hostCapabilities) && acl?.allowRemotePrivilegeElevation !== false;
}

export function canBrowseWorkspaceTreeOnHost(
  acl: EffectiveAclView | null | undefined,
  hostCapabilities: ReadonlySet<string>,
): boolean {
  if (!hostCapabilities.has('capabilities-manage-v1')) return false;
  if (!acl || acl.isOwner) return true;
  return Boolean(acl.capabilities?.workspaceBrowseAndDiff);
}

export function canViewLibraryOnHost(hostCapabilities: ReadonlySet<string>): boolean {
  return hostCapabilities.has('library-v1');
}

export function canPreviewOrDownloadLibraryItem(
  acl: EffectiveAclView | null | undefined,
  hostCapabilities: ReadonlySet<string>,
): boolean {
  if (!hostCapabilities.has('library-v1')) return false;
  if (!acl || acl.isOwner) return true;
  return Boolean(acl.capabilities?.artifactDownload);
}

export function canStageLibraryToBot(
  acl: EffectiveAclView | null | undefined,
  botId: string | undefined,
  hostCapabilities: ReadonlySet<string>,
): boolean {
  if (!botId || !hostCapabilities.has('library-v1')) return false;
  if (!canPreviewOrDownloadLibraryItem(acl, hostCapabilities)) return false;
  return canUploadBotAttachment(acl, botId);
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
