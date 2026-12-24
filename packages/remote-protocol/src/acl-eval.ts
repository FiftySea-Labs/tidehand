import {
  REMOTE_PRIVILEGE_ELEVATE_CAPABILITY,
  WORKSPACE_SKILL_TRUST_CAPABILITY,
  type BotGrantMode,
  type EffectiveAclView,
  type FlowGrantMode,
  type GroupGrantMode,
  type ProjectGrantMode,
} from './types';

export const OWNER_PRINCIPAL_ID = 'owner';
export const MOBILE_MANAGE_CAPABILITY = 'mobile-manage-v1';
export const ATTACHMENT_DOWNLOAD_CAPABILITY = 'attachment-download-v1';
export const SEARCH_CAPABILITY = 'search-v1';
export const USAGE_CAPABILITY = 'usage-v1';
export const CAPABILITIES_MANAGE_CAPABILITY = 'capabilities-manage-v1';
export const LIBRARY_CAPABILITY = 'library-v1';

/**
 * Platform-agnostic ACL evaluation context shared across Desktop renderer and Mobile.
 *
 * Security invariant (fail-closed):
 * - When `isLocal === true` (Desktop operating against its own local host), owner privileges apply.
 * - When `isLocal === false` and `acl` is `null` or `undefined`, ALL privileged, owner, and
 *   entity-scoped predicates MUST return `false` (and mode resolvers MUST return `'none'`).
 */
export interface AclEvalContext {
  isLocal: boolean;
  acl?: EffectiveAclView | null;
  capabilities?: Iterable<string> | ReadonlySet<string> | null;
}

export interface AclBotTarget {
  id: string;
  archived?: boolean;
  dedicatedPrincipalId?: string;
}

export interface AclGroupTarget {
  id: string;
  archived?: boolean;
  remoteGrantMode?: string;
}

export interface AclSessionTarget {
  ownerPrincipalId?: string;
  archived?: boolean;
}

export interface AclScheduleRuleTarget {
  ownerPrincipalId?: string;
}

export interface AclProjectTarget {
  id?: string;
  archived?: boolean;
  remoteGrantMode?: ProjectGrantMode;
}

/**
 * Computes a complete ACL cache-invalidation signature matching the main-process pool.
 * Includes principalId, grants, capabilities, and elevation flags so cross-principal
 * reassignment with the same aclVersion/preset always wipes client SWR cache.
 */
export function buildEffectiveAclSignature(effectiveAcl: EffectiveAclView | null | undefined): string {
  return JSON.stringify(effectiveAcl ?? null);
}

export function hasAclCapability(
  capabilities: Iterable<string> | ReadonlySet<string> | null | undefined,
  capability: string,
): boolean {
  if (!capabilities) return false;
  if (capabilities instanceof Set) return capabilities.has(capability);
  if (Array.isArray(capabilities)) return capabilities.includes(capability);
  for (const item of capabilities) {
    if (item === capability) return true;
  }
  return false;
}

export function isBotWritableGrantMode(mode: string | undefined): boolean {
  return mode === 'chat_isolated' || mode === 'chat_shared' || mode === 'dedicated';
}

export function isGroupWritableGrantMode(mode: string | undefined): boolean {
  return mode === 'chat_isolated' || mode === 'chat_shared';
}

function resolveSessionOwnerPrincipalId(session: AclSessionTarget): string {
  return typeof session.ownerPrincipalId === 'string' && session.ownerPrincipalId.trim()
    ? session.ownerPrincipalId.trim()
    : OWNER_PRINCIPAL_ID;
}

export function isOwnerEffectiveAcl(ctx: AclEvalContext): boolean {
  if (ctx.isLocal) return true;
  return ctx.acl?.isOwner === true;
}

export function canManageHostSettings(ctx: AclEvalContext): boolean {
  return isOwnerEffectiveAcl(ctx);
}

export function canConfigureHostModels(ctx: AclEvalContext): boolean {
  return isOwnerEffectiveAcl(ctx);
}

export function resolveBotAclMode(ctx: AclEvalContext, botId?: string): BotGrantMode {
  if (ctx.isLocal) return 'dedicated';
  const acl = ctx.acl;
  if (!acl) return 'none';
  if (acl.isOwner) return 'dedicated';
  if (!botId) return 'none';
  return acl.botModes?.[botId] ?? 'none';
}

export function canChatWithBotAcl(ctx: AclEvalContext, bot?: string | AclBotTarget): boolean {
  if (typeof bot === 'object' && bot?.archived) return false;
  if (ctx.isLocal) return true;
  const acl = ctx.acl;
  if (!acl) return false;
  if (acl.isOwner) return true;
  const botId = typeof bot === 'string' ? bot : bot?.id;
  if (!botId) return false;
  return isBotWritableGrantMode(acl.botModes?.[botId]);
}

export function canCreateBotSession(ctx: AclEvalContext, bot?: string | AclBotTarget): boolean {
  return canChatWithBotAcl(ctx, bot);
}

export function canCreateBot(ctx: AclEvalContext, options?: { requireManageCapability?: boolean }): boolean {
  if (ctx.isLocal) return true;
  if (options?.requireManageCapability && !hasAclCapability(ctx.capabilities, MOBILE_MANAGE_CAPABILITY)) {
    return false;
  }
  const acl = ctx.acl;
  if (!acl) return false;
  if (acl.isOwner) return true;
  if (!acl.capabilities?.canCreateDedicatedBot) return false;
  if (typeof acl.capabilities.remainingDedicatedBotSlots === 'number') {
    return acl.capabilities.remainingDedicatedBotSlots > 0;
  }
  return true;
}

export function canEditBotConfig(
  ctx: AclEvalContext,
  bot?: AclBotTarget,
  options?: { requireManageCapability?: boolean },
): boolean {
  if (bot?.archived) return false;
  if (ctx.isLocal) return true;
  if (options?.requireManageCapability && !hasAclCapability(ctx.capabilities, MOBILE_MANAGE_CAPABILITY)) {
    return false;
  }
  const acl = ctx.acl;
  if (!acl) return false;
  if (acl.isOwner) return true;
  if (!bot) return false;
  const mode = acl.botModes?.[bot.id];
  return Boolean(
    isBotWritableGrantMode(mode) && bot.dedicatedPrincipalId && bot.dedicatedPrincipalId === acl.principalId,
  );
}

export function canEditBotAvatar(ctx: AclEvalContext, bot?: AclBotTarget): boolean {
  if (bot?.archived) return false;
  if (ctx.isLocal) return true;
  const acl = ctx.acl;
  if (!acl) return false;
  if (acl.isOwner) return true;
  if (!bot) return acl.capabilities?.canCreateDedicatedBot === true;
  return canEditBotConfig(ctx, bot);
}

export function canDeleteOrArchiveBot(
  ctx: AclEvalContext,
  bot?: AclBotTarget,
  options?: { requireManageCapability?: boolean },
): boolean {
  if (ctx.isLocal) return true;
  if (options?.requireManageCapability && !hasAclCapability(ctx.capabilities, MOBILE_MANAGE_CAPABILITY)) {
    return false;
  }
  const acl = ctx.acl;
  if (!acl) return false;
  if (acl.isOwner) return true;
  if (!bot) return false;
  const mode = acl.botModes?.[bot.id];
  return Boolean(
    isBotWritableGrantMode(mode) && bot.dedicatedPrincipalId && bot.dedicatedPrincipalId === acl.principalId,
  );
}

/**
 * Whether the active principal may switch the session model override for a BOT conversation.
 * Mirrors server-side `conversations.setModelOverride` ACL, including `SESSION_OWNER_REQUIRED`
 * when viewing a persisted session owned by another principal (e.g., an owner-created `chat_shared` session).
 */
export function canSwitchBotModel(
  ctx: AclEvalContext,
  bot?: string | AclBotTarget,
  session?: AclSessionTarget,
): boolean {
  if (typeof bot === 'object' && bot?.archived) return false;
  if (session?.archived === true) return false;
  if (ctx.isLocal) return true;
  const acl = ctx.acl;
  if (!acl) return false;
  if (acl.isOwner) return true;
  if (typeof bot === 'string') {
    if (!bot || !isBotWritableGrantMode(acl.botModes?.[bot])) return false;
  } else if (bot !== undefined) {
    if (!bot.id || !isBotWritableGrantMode(acl.botModes?.[bot.id])) return false;
  }
  if (acl.capabilities?.canSelectBotModel !== true) return false;
  if (session && resolveSessionOwnerPrincipalId(session) !== acl.principalId) return false;
  return true;
}

export function canEditBotDefaultModel(ctx: AclEvalContext, bot?: AclBotTarget): boolean {
  return canEditBotConfig(ctx, bot) && canSwitchBotModel(ctx, bot);
}

export function canUploadBotAttachment(ctx: AclEvalContext, bot?: string | AclBotTarget): boolean {
  if (typeof bot === 'object' && bot?.archived) return false;
  if (ctx.isLocal) return true;
  const acl = ctx.acl;
  if (!acl) return false;
  if (acl.isOwner) return true;
  if (!canChatWithBotAcl(ctx, bot)) return false;
  return acl.capabilities?.attachmentUpload === true;
}

export function canReadBotWorkspace(ctx: AclEvalContext, botId?: string): boolean {
  if (ctx.isLocal) return true;
  const acl = ctx.acl;
  if (!acl) return false;
  if (acl.isOwner) return true;
  if (resolveBotAclMode(ctx, botId) === 'none') return false;
  return acl.capabilities?.workspaceBrowseAndDiff === true;
}

export function canUndoBotTurnChanges(ctx: AclEvalContext, botId?: string): boolean {
  if (ctx.isLocal) return true;
  const acl = ctx.acl;
  if (!acl) return false;
  if (acl.isOwner) return true;
  if (!canChatWithBotAcl(ctx, botId)) return false;
  return acl.capabilities?.workspaceApplyUndo === true;
}

export function canWriteBotMemory(
  ctx: AclEvalContext,
  botId?: string,
  options?: { requireManageCapability?: boolean },
): boolean {
  if (!botId) return false;
  if (ctx.isLocal) return true;
  if (options?.requireManageCapability && !hasAclCapability(ctx.capabilities, MOBILE_MANAGE_CAPABILITY)) {
    return false;
  }
  const acl = ctx.acl;
  if (!acl) return false;
  if (acl.isOwner) return true;
  const access = acl.capabilities?.memoryAccess;
  if (access === 'full' || access === 'member_isolated') return canChatWithBotAcl(ctx, botId);
  if (access === 'dedicated_only') return resolveBotAclMode(ctx, botId) === 'dedicated';
  return false;
}

export function resolveGroupAclMode(ctx: AclEvalContext, groupChatId?: string): GroupGrantMode {
  if (ctx.isLocal) return 'chat_shared';
  const acl = ctx.acl;
  if (!acl) return 'none';
  if (acl.isOwner) return 'chat_shared';
  if (!groupChatId) return 'none';
  return acl.groupModes?.[groupChatId] ?? 'none';
}

export function canChatInGroup(ctx: AclEvalContext, groupChat?: string | AclGroupTarget): boolean {
  if (typeof groupChat === 'object' && groupChat?.archived) return false;
  if (typeof groupChat === 'object' && groupChat?.remoteGrantMode === 'read_only') return false;
  if (ctx.isLocal) return true;
  const acl = ctx.acl;
  if (!acl) return false;
  if (acl.isOwner) return true;
  const groupChatId = typeof groupChat === 'string' ? groupChat : groupChat?.id;
  if (!groupChatId) return false;
  const mode =
    acl.groupModes !== undefined
      ? (acl.groupModes[groupChatId] ?? 'none')
      : typeof groupChat === 'object'
        ? groupChat.remoteGrantMode
        : undefined;
  return isGroupWritableGrantMode(mode);
}

export function canCreateGroupSession(ctx: AclEvalContext, groupChat?: string | AclGroupTarget): boolean {
  return canChatInGroup(ctx, groupChat);
}

export function resolveFlowAclMode(ctx: AclEvalContext, flowId?: string): FlowGrantMode {
  if (ctx.isLocal) return 'run';
  const acl = ctx.acl;
  if (!acl) return 'none';
  if (acl.isOwner) return 'run';
  if (!flowId) return 'none';
  return acl.flowModes?.[flowId] ?? 'none';
}

export function canRunFlow(ctx: AclEvalContext, flowId?: string): boolean {
  return resolveFlowAclMode(ctx, flowId) === 'run';
}

export function canEditFlowConfig(ctx: AclEvalContext, options?: { requireManageCapability?: boolean }): boolean {
  if (ctx.isLocal) return true;
  if (options?.requireManageCapability && !hasAclCapability(ctx.capabilities, MOBILE_MANAGE_CAPABILITY)) {
    return false;
  }
  const acl = ctx.acl;
  if (!acl) return false;
  return acl.isOwner === true || acl.capabilities?.canManageFlows === true;
}

export function canSelectFlowRunModel(ctx: AclEvalContext, flowId?: string): boolean {
  if (ctx.isLocal) return true;
  const acl = ctx.acl;
  if (!acl) return false;
  if (acl.isOwner) return true;
  if (flowId !== undefined && acl.flowModes?.[flowId] !== 'run') return false;
  return acl.capabilities?.canSelectBotModel === true;
}

export function canManageHostUpdates(ctx: AclEvalContext): boolean {
  if (ctx.isLocal) return true;
  const acl = ctx.acl;
  if (!acl) return false;
  return acl.isOwner === true || acl.capabilities?.allowHostUpdates === true;
}

export function canElevateRemotePrivilege(ctx: AclEvalContext, options?: { canManage?: boolean }): boolean {
  if (ctx.isLocal) return true;
  const acl = ctx.acl;
  if (!acl) return false;
  const manageAllowed = options?.canManage ?? acl.isOwner === true;
  return (
    manageAllowed &&
    acl.allowRemotePrivilegeElevation !== false &&
    hasAclCapability(ctx.capabilities, REMOTE_PRIVILEGE_ELEVATE_CAPABILITY)
  );
}

/**
 * Whether managing workspace-skill trust (including monotonic revoking `trusted -> false`)
 * is permitted. Revoking stays allowed even when host disables remote privilege elevation.
 */
export function canManageWorkspaceSkillTrust(ctx: AclEvalContext, options?: { canManage?: boolean }): boolean {
  if (ctx.isLocal) return true;
  const acl = ctx.acl;
  if (!acl) return false;
  const manageAllowed = options?.canManage ?? acl.isOwner === true;
  return manageAllowed && hasAclCapability(ctx.capabilities, WORKSPACE_SKILL_TRUST_CAPABILITY);
}

/**
 * Whether enabling trust (`false -> true`) for an untrusted workspace is permitted remotely.
 */
export function canEnableWorkspaceSkillTrust(ctx: AclEvalContext, options?: { canManage?: boolean }): boolean {
  if (ctx.isLocal) return true;
  return canManageWorkspaceSkillTrust(ctx, options) && ctx.acl?.allowRemotePrivilegeElevation !== false;
}

/**
 * Whether the active principal may trigger AI title regeneration for a BOT or Group session.
 * Mirrors server-side `SESSION_OWNER_REQUIRED` on `conversations.regenerateTitle` and
 * `groupChats.sessions.regenerateTitle`.
 */
export function canRegenerateSessionTitle(ctx: AclEvalContext, session?: AclSessionTarget): boolean {
  if (session?.archived) return false;
  if (ctx.isLocal) return true;
  const acl = ctx.acl;
  if (!acl) return false;
  if (acl.isOwner) return true;
  if (!session) return false;
  return resolveSessionOwnerPrincipalId(session) === acl.principalId;
}

export function resolveProjectAclMode(ctx: AclEvalContext, project?: AclProjectTarget): ProjectGrantMode {
  if (ctx.isLocal) return 'manage';
  const acl = ctx.acl;
  if (!acl) return 'none';
  if (acl.isOwner) return 'manage';
  if (project?.id && acl.projectModes !== undefined) {
    return acl.projectModes[project.id] ?? 'none';
  }
  return project?.remoteGrantMode ?? 'none';
}

/**
 * Whether the active principal may collaborate inside a Project (edit files, quick capture,
 * upload attachments, or write project content). Mirrors server-side project write policies
 * (`collaborate` or `manage`).
 */
export function canCollaborateProject(ctx: AclEvalContext, project?: AclProjectTarget): boolean {
  if (project?.archived) return false;
  if (ctx.isLocal) return true;
  const acl = ctx.acl;
  if (!acl) return false;
  if (acl.isOwner) return true;
  const mode = resolveProjectAclMode(ctx, project);
  return mode === 'collaborate' || mode === 'manage';
}

/**
 * Whether the active principal may edit Project Settings / manifest configuration (`projects.update`).
 * Strictly mirrors server-side `evalDelegatedProjectManagePolicy`: owner OR
 * (`acl.capabilities.canManageProjects === true` AND project grant mode === `'manage'`).
 */
export function canEditProjectConfig(ctx: AclEvalContext, project?: AclProjectTarget): boolean {
  if (project?.archived) return false;
  if (ctx.isLocal) return true;
  const acl = ctx.acl;
  if (!acl) return false;
  if (acl.isOwner) return true;
  if (acl.capabilities?.canManageProjects !== true) return false;
  return resolveProjectAclMode(ctx, project) === 'manage';
}

export function canManageSchedulesAcl(ctx: AclEvalContext): boolean {
  if (ctx.isLocal) return true;
  const acl = ctx.acl;
  if (!acl) return false;
  return Boolean(acl.isOwner || acl.capabilities?.canToggleSchedules || acl.capabilities?.canManageSchedules);
}

export function isOwnPersonalScheduleAcl(ctx: AclEvalContext, rule?: AclScheduleRuleTarget | null): boolean {
  if (ctx.isLocal) return false;
  const acl = ctx.acl;
  if (!acl || acl.isOwner) return false;
  return Boolean(rule?.ownerPrincipalId && rule.ownerPrincipalId === acl.principalId);
}

export function canToggleScheduleRuleAcl(ctx: AclEvalContext, rule?: AclScheduleRuleTarget | null): boolean {
  if (canManageSchedulesAcl(ctx)) return true;
  return Boolean(ctx.acl?.capabilities?.canManagePersonalSchedules && isOwnPersonalScheduleAcl(ctx, rule));
}

export function canEditScheduleRuleAcl(
  ctx: AclEvalContext,
  rule?: AclScheduleRuleTarget | null,
  options?: { requireManageCapability?: boolean },
): boolean {
  if (ctx.isLocal) return true;
  if (options?.requireManageCapability && !hasAclCapability(ctx.capabilities, MOBILE_MANAGE_CAPABILITY)) {
    return false;
  }
  const acl = ctx.acl;
  if (!acl) return false;
  if (acl.isOwner || acl.capabilities?.canManageSchedules === true) return true;
  return Boolean(acl.capabilities?.canManagePersonalSchedules && isOwnPersonalScheduleAcl(ctx, rule));
}

export function canEditSchedulesAcl(ctx: AclEvalContext, options?: { requireManageCapability?: boolean }): boolean {
  if (ctx.isLocal) return true;
  if (options?.requireManageCapability && !hasAclCapability(ctx.capabilities, MOBILE_MANAGE_CAPABILITY)) {
    return false;
  }
  const acl = ctx.acl;
  if (!acl) return false;
  return Boolean(
    acl.isOwner ||
      acl.capabilities?.canManageSchedules === true ||
      acl.capabilities?.canManagePersonalSchedules === true,
  );
}

export function canDownloadAttachmentsAcl(
  ctx: AclEvalContext,
  options?: { requireDownloadCapability?: boolean },
): boolean {
  if (ctx.isLocal) return true;
  if (options?.requireDownloadCapability && !hasAclCapability(ctx.capabilities, ATTACHMENT_DOWNLOAD_CAPABILITY)) {
    return false;
  }
  const acl = ctx.acl;
  if (!acl) return false;
  if (acl.isOwner) return true;
  return acl.capabilities?.artifactDownload === true;
}

export function canInspectCapabilitiesAcl(
  ctx: AclEvalContext,
  options?: { requireCapabilitiesManage?: boolean },
): boolean {
  if (ctx.isLocal) return true;
  if (options?.requireCapabilitiesManage && !hasAclCapability(ctx.capabilities, CAPABILITIES_MANAGE_CAPABILITY)) {
    return false;
  }
  return isOwnerEffectiveAcl(ctx);
}

export function canManageCapabilitiesAcl(
  ctx: AclEvalContext,
  options?: { requireCapabilitiesManage?: boolean },
): boolean {
  return canInspectCapabilitiesAcl(ctx, options);
}

export function canBrowseWorkspaceTreeAcl(
  ctx: AclEvalContext,
  options?: { requireCapabilitiesManage?: boolean },
): boolean {
  if (ctx.isLocal) return true;
  if (options?.requireCapabilitiesManage && !hasAclCapability(ctx.capabilities, CAPABILITIES_MANAGE_CAPABILITY)) {
    return false;
  }
  const acl = ctx.acl;
  if (!acl) return false;
  if (acl.isOwner) return true;
  return acl.capabilities?.workspaceBrowseAndDiff === true;
}

export function canPreviewOrDownloadLibraryItemAcl(
  ctx: AclEvalContext,
  options?: { requireLibraryCapability?: boolean },
): boolean {
  if (ctx.isLocal) return true;
  if (options?.requireLibraryCapability && !hasAclCapability(ctx.capabilities, LIBRARY_CAPABILITY)) {
    return false;
  }
  const acl = ctx.acl;
  if (!acl) return false;
  if (acl.isOwner) return true;
  return acl.capabilities?.artifactDownload === true;
}

export function canStageLibraryToBotAcl(
  ctx: AclEvalContext,
  bot?: string | AclBotTarget,
  options?: { requireLibraryCapability?: boolean },
): boolean {
  const botId = typeof bot === 'string' ? bot : bot?.id;
  if (!botId) return false;
  if (!canPreviewOrDownloadLibraryItemAcl(ctx, options)) return false;
  return canUploadBotAttachment(ctx, bot);
}
