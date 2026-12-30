import {
  buildEffectiveAclSignature,
  canChatWithBotAcl,
  canConfigureHostModels,
  canCreateBotSession,
  canCreateGroupSession,
  canEditBotAvatar,
  canEditBotConfig,
  canEditBotDefaultModel,
  canEditFlowConfig,
  canElevateRemotePrivilege,
  canEnableWorkspaceSkillTrust,
  canManageWorkspaceSkillTrust,
  canRegenerateSessionTitle,
  canSelectFlowRunModel,
  canSwitchBotModel,
  type AclEvalContext,
  type EffectiveAclView,
} from '@tidehand/remote-protocol';
import type { RemoteHostPublicEntry } from '../features/remote/remote-clients-types';

function toHostAclContext(host: RemoteHostPublicEntry | undefined): AclEvalContext {
  return {
    isLocal: !host,
    acl: host?.effectiveAcl ?? null,
    capabilities: host?.capabilities,
  };
}

/**
 * Computes a complete ACL cache-invalidation signature matching the main-process pool.
 * Includes principalId, grants, capabilities, and elevation flags so cross-principal
 * reassignment with the same aclVersion/preset always wipes renderer SWR cache.
 */
export function buildRemoteHostAclSignature(effectiveAcl: EffectiveAclView | null | undefined): string {
  return buildEffectiveAclSignature(effectiveAcl);
}

export function canChatWithBotForHost(
  host: RemoteHostPublicEntry | undefined,
  bot: { id: string; archived?: boolean },
) {
  return canChatWithBotAcl(toHostAclContext(host), bot);
}

/**
 * Whether the active user may create a new conversation for a BOT on the active host.
 * Mirrors Mobile `canCreateBotSession` and backend `evalConversationCreatePolicy`.
 */
export function canCreateBotSessionForHost(
  host: RemoteHostPublicEntry | undefined,
  bot?: { id: string; archived?: boolean },
): boolean {
  return canCreateBotSession(toHostAclContext(host), bot);
}

/**
 * Whether the active user may create a new topic session in a Multi-BOT Group Chat.
 */
export function canCreateGroupSessionForHost(
  host: RemoteHostPublicEntry | undefined,
  groupChat?: { id: string; archived?: boolean; remoteGrantMode?: string },
): boolean {
  return canCreateGroupSession(toHostAclContext(host), groupChat);
}

export function canEditBotAvatarForHost(
  host: RemoteHostPublicEntry | undefined,
  bot?: { id: string; archived: boolean; dedicatedPrincipalId?: string },
): boolean {
  return canEditBotAvatar(toHostAclContext(host), bot);
}

/**
 * Whether the active user may edit BOT-level configuration (such as permission policy,
 * instructions, or default model) on the active host.
 */
export function canEditBotConfigForHost(
  host: RemoteHostPublicEntry | undefined,
  bot?: { id: string; archived?: boolean; dedicatedPrincipalId?: string },
): boolean {
  return canEditBotConfig(toHostAclContext(host), bot);
}

/**
 * Whether the active user may switch the session model override for a BOT conversation.
 */
export function canSwitchBotModelForHost(
  host: RemoteHostPublicEntry | undefined,
  bot?: { id: string; archived?: boolean },
  session?: { ownerPrincipalId?: string; archived?: boolean },
): boolean {
  return canSwitchBotModel(toHostAclContext(host), bot, session);
}

/**
 * Whether the active user may modify a BOT's persisted default model (`bot.selection`).
 */
export function canEditBotDefaultModelForHost(
  host: RemoteHostPublicEntry | undefined,
  bot?: { id: string; archived?: boolean; dedicatedPrincipalId?: string },
): boolean {
  return canEditBotDefaultModel(toHostAclContext(host), bot);
}

/**
 * Whether the active user may edit Flow-level configuration (model, permission policy, steps)
 * on the active host.
 */
export function canEditFlowConfigForHost(host: RemoteHostPublicEntry | undefined): boolean {
  return canEditFlowConfig(toHostAclContext(host));
}

/**
 * Whether the active user may specify a per-run model override when starting/rerunning a Flow.
 */
export function canSelectFlowRunModelForHost(host: RemoteHostPublicEntry | undefined, flowId?: string): boolean {
  return canSelectFlowRunModel(toHostAclContext(host), flowId);
}

/**
 * Whether host-level model settings / routing pages are accessible for the active host.
 */
export function canConfigureHostModelsForHost(host: RemoteHostPublicEntry | undefined): boolean {
  return canConfigureHostModels(toHostAclContext(host));
}

export function canElevatePrivilegeForHost(host: RemoteHostPublicEntry | undefined, canManage: boolean): boolean {
  return canElevateRemotePrivilege(toHostAclContext(host), { canManage });
}

/**
 * Whether the workspace-skill trust toggle should be shown and revoking an already-trusted
 * workspace is permitted.
 */
export function canManageWorkspaceSkillTrustForHost(
  host: RemoteHostPublicEntry | undefined,
  canManage: boolean,
): boolean {
  return canManageWorkspaceSkillTrust(toHostAclContext(host), { canManage });
}

/**
 * Whether enabling trust (false -> true) for an untrusted workspace is permitted remotely.
 */
export function canEnableWorkspaceSkillTrustForHost(
  host: RemoteHostPublicEntry | undefined,
  canManage: boolean,
): boolean {
  return canEnableWorkspaceSkillTrust(toHostAclContext(host), { canManage });
}

/**
 * Whether the active user may regenerate an AI title for a BOT or Group Chat session.
 */
export function canRegenerateSessionTitleForHost(
  host: RemoteHostPublicEntry | undefined,
  session?: { ownerPrincipalId?: string; archived?: boolean },
): boolean {
  return canRegenerateSessionTitle(toHostAclContext(host), session);
}
