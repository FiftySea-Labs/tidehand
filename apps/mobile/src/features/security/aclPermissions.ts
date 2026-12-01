import { RemoteProtocolError, type EffectiveAclView } from '@tidehand/remote-protocol';
import type { MobileLanguage } from '../../i18n';

export type MobileBotAclMode = 'none' | 'read_only' | 'chat_isolated' | 'chat_shared' | 'dedicated';
export type MobileGroupAclMode = 'none' | 'read_only' | 'chat_isolated' | 'chat_shared';
export type MobileFlowAclMode = 'none' | 'view_results' | 'run';

export function isOwnerAcl(acl: EffectiveAclView | null | undefined): boolean {
  return !acl || acl.isOwner;
}

export function getAclRoleLabel(acl: EffectiveAclView | null | undefined, lang: MobileLanguage): string {
  if (!acl || acl.isOwner) {
    return lang === 'zh-CN' ? '主机主人' : 'Host owner';
  }
  const name = acl.displayName?.trim();
  if (name) {
    return lang === 'zh-CN' ? `共享成员 · ${name}` : `Shared member · ${name}`;
  }
  return lang === 'zh-CN' ? '共享成员' : 'Shared member';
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

export function canManageSchedules(acl: EffectiveAclView | null | undefined): boolean {
  if (!acl || acl.isOwner) return true;
  return Boolean(acl.capabilities?.canToggleSchedules);
}

export function canTriggerScheduleTrial(acl: EffectiveAclView | null | undefined): boolean {
  if (!acl || acl.isOwner) return true;
  return Boolean(acl.capabilities?.canToggleSchedules);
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

export function canManageFlowsOnHost(
  acl: EffectiveAclView | null | undefined,
  hostCapabilities: ReadonlySet<string>,
): boolean {
  return hostCapabilities.has('mobile-manage-v1') && isOwnerAcl(acl);
}

export function canEditSchedulesOnHost(
  acl: EffectiveAclView | null | undefined,
  hostCapabilities: ReadonlySet<string>,
): boolean {
  return hostCapabilities.has('mobile-manage-v1') && isOwnerAcl(acl);
}

export function canWriteBotMemoryOnHost(
  acl: EffectiveAclView | null | undefined,
  botId: string | undefined,
  hostCapabilities: ReadonlySet<string>,
): boolean {
  if (!botId || !hostCapabilities.has('mobile-manage-v1')) return false;
  if (!acl || acl.isOwner) return true;
  const access = acl.capabilities?.memoryAccess;
  if (access === 'full') return canChatWithBot(acl, botId);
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

export function canBrowseWorkspaceTreeOnHost(
  acl: EffectiveAclView | null | undefined,
  hostCapabilities: ReadonlySet<string>,
): boolean {
  if (!hostCapabilities.has('capabilities-manage-v1')) return false;
  if (!acl || acl.isOwner) return true;
  return Boolean(acl.capabilities?.workspaceBrowseAndDiff);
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

  switch (code) {
    case 'QUOTA_EXCEEDED':
      return lang === 'zh-CN'
        ? '已达到主机主人为你设置的用量配额上限，请稍后再试或联系主机主人调整。'
        : 'You have reached the usage quota set by the host owner. Ask the host owner to adjust it.';
    case 'ACL_FORBIDDEN':
      return lang === 'zh-CN'
        ? '当前账号无权执行此操作，请联系主机主人调整共享权限。'
        : 'Your shared access role does not permit this action on the host.';
    case 'HIGH_RISK_CONFIRMATION_REQUIRED':
      return lang === 'zh-CN'
        ? '此操作为高危动作，需要再次确认后才能执行。'
        : 'This high-risk action requires explicit confirmation.';
    case 'HOST_OFFLINE':
      return lang === 'zh-CN'
        ? '当前 Mac 主机离线，请确认电脑在线后重试。'
        : 'Mac host is currently offline. Retry once it is back online.';
    case 'REMOTE_PRIVILEGE_REQUIRED':
      return lang === 'zh-CN'
        ? '高危提权或宿主机目录配置仅支持在 Mac 桌面端设置。'
        : 'Privilege escalation and host folder paths can only be configured on Mac.';
    case 'VERSION_CONFLICT':
      return lang === 'zh-CN'
        ? '内容已在另一端更新，请刷新后重试。'
        : 'Updated elsewhere — refresh and try again.';
    case 'MCP_PROBE_FAILED':
      return lang === 'zh-CN'
        ? 'MCP 服务连通性探活失败，已自动回滚为关闭状态，请在 Mac 端检查配置。'
        : 'MCP connectivity probe failed and was automatically rolled back. Check its configuration on Mac.';
    case 'DEVICE_REVOKED':
      return lang === 'zh-CN'
        ? '此手机已被 Mac 撤销访问权限，请重新扫码配对。'
        : 'This phone has been removed from the Mac. Pair again to reconnect.';
    case 'FLOW_PAUSED':
      return lang === 'zh-CN'
        ? '该流程已暂停，请先恢复后再运行。'
        : 'This Flow is paused. Resume it before running.';
    case 'FLOW_EXPORT_SECRET_DETECTED':
      return lang === 'zh-CN'
        ? '检测到流程定义中包含疑似明文密钥或 Token，已阻止导出。请先移除敏感信息。'
        : 'Plaintext secret/token detected in this Flow definition. Remove it before exporting.';
    case 'FLOW_FORMAT_UNSUPPORTED':
      return lang === 'zh-CN'
        ? '不支持的 .flow.json 文件版本，请确认文件来源后重试。'
        : 'Unsupported .flow.json format version.';
    default:
      return code || (lang === 'zh-CN' ? '操作未能完成，请稍后重试。' : 'Request failed. Please try again.');
  }
}
