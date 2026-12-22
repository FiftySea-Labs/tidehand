import {
  type EffectiveAclView,
  REMOTE_PRIVILEGE_ELEVATE_CAPABILITY,
  WORKSPACE_SKILL_TRUST_CAPABILITY,
} from '@tidehand/remote-protocol';
import type { RemoteHostPublicEntry } from '../features/remote/remote-clients-types';

/**
 * Computes a complete ACL cache-invalidation signature matching the main-process pool.
 * Includes principalId, grants, capabilities, and elevation flags so cross-principal
 * reassignment with the same aclVersion/preset always wipes renderer SWR cache.
 */
export function buildRemoteHostAclSignature(effectiveAcl: EffectiveAclView | null | undefined): string {
  return JSON.stringify(effectiveAcl ?? null);
}

const OWNER_PRINCIPAL_ID = 'owner';

function isBotWritableGrantMode(mode: string | undefined): boolean {
  return mode === 'chat_isolated' || mode === 'chat_shared' || mode === 'dedicated';
}

/**
 * Whether the active user may create a new conversation for a BOT on the active host.
 * Mirrors Mobile `canCreateBotSession` and backend `evalConversationCreatePolicy`.
 */
export function canCreateBotSessionForHost(
  host: RemoteHostPublicEntry | undefined,
  bot?: { id: string; archived?: boolean },
): boolean {
  if (bot?.archived) return false;
  if (!host) return true;
  const acl = host.effectiveAcl;
  if (!acl) return false;
  if (acl.isOwner) return true;
  if (!bot) return false;
  return isBotWritableGrantMode(acl.botModes[bot.id]);
}

/**
 * Whether the active user may create a new topic session in a Multi-BOT Group Chat.
 */
export function canCreateGroupSessionForHost(
  host: RemoteHostPublicEntry | undefined,
  groupChat?: { id: string; archived?: boolean; remoteGrantMode?: string },
): boolean {
  if (groupChat?.archived) return false;
  if (groupChat?.remoteGrantMode === 'read_only') return false;
  if (!host) return true;
  const acl = host.effectiveAcl;
  if (!acl) return false;
  if (acl.isOwner) return true;
  if (!groupChat) return false;
  const mode = acl.groupModes?.[groupChat.id] ?? groupChat.remoteGrantMode;
  return mode === 'chat_isolated' || mode === 'chat_shared';
}

export function canEditBotAvatarForHost(
  host: RemoteHostPublicEntry | undefined,
  bot?: { id: string; archived: boolean; dedicatedPrincipalId?: string },
): boolean {
  if (bot?.archived) return false;
  if (!host) return true;
  const acl = host.effectiveAcl;
  if (!acl) return false;
  if (acl.isOwner) return true;
  if (!bot) return acl.capabilities.canCreateDedicatedBot === true;
  const mode = acl.botModes[bot.id];
  return Boolean(
    isBotWritableGrantMode(mode) && bot.dedicatedPrincipalId && bot.dedicatedPrincipalId === acl.principalId,
  );
}

/**
 * Whether the active user may edit BOT-level configuration (such as permission policy,
 * instructions, or default model) on the active host.
 * Matches server-side `remote.botUpdate` ACL: owner has full access; non-owners may only
 * mutate their own dedicated BOTs, never shared BOTs. Fails closed when `effectiveAcl` is absent.
 */
export function canEditBotConfigForHost(
  host: RemoteHostPublicEntry | undefined,
  bot?: { id: string; archived?: boolean; dedicatedPrincipalId?: string },
): boolean {
  if (bot?.archived) return false;
  if (!host) return true;
  const acl = host.effectiveAcl;
  if (!acl) return false;
  if (acl.isOwner) return true;
  if (!bot) return false;
  const mode = acl.botModes[bot.id];
  return Boolean(
    isBotWritableGrantMode(mode) && bot.dedicatedPrincipalId && bot.dedicatedPrincipalId === acl.principalId,
  );
}

/**
 * Whether the active user may switch the session model override for a BOT conversation.
 * Mirrors Mobile `canSwitchBotModel` and server-side `conversations.setModelOverride` ACL,
 * including `SESSION_OWNER_REQUIRED` when viewing a persisted session owned by another principal
 * (e.g. a shared session created by the host owner under `chat_shared`).
 */
export function canSwitchBotModelForHost(
  host: RemoteHostPublicEntry | undefined,
  bot?: { id: string; archived?: boolean },
  session?: { ownerPrincipalId?: string },
): boolean {
  if (bot?.archived) return false;
  if (!host) return true;
  const acl = host.effectiveAcl;
  if (!acl) return false;
  if (acl.isOwner) return true;
  if (bot && !isBotWritableGrantMode(acl.botModes[bot.id])) return false;
  if (acl.capabilities.canSelectBotModel !== true) return false;
  if (session) {
    const sessionOwner =
      typeof session.ownerPrincipalId === 'string' && session.ownerPrincipalId.trim()
        ? session.ownerPrincipalId.trim()
        : OWNER_PRINCIPAL_ID;
    if (sessionOwner !== acl.principalId) return false;
  }
  return true;
}

/**
 * Whether the active user may modify a BOT's persisted default model (`bot.selection`).
 */
export function canEditBotDefaultModelForHost(
  host: RemoteHostPublicEntry | undefined,
  bot?: { id: string; archived?: boolean; dedicatedPrincipalId?: string },
): boolean {
  return canEditBotConfigForHost(host, bot) && canSwitchBotModelForHost(host, bot);
}

/**
 * Whether the active user may edit Flow-level configuration (model, permission policy, steps)
 * on the active host. Matches server-side `remote.flowSave` ACL (Owner or delegated `entityManagement.flows`).
 */
export function canEditFlowConfigForHost(host: RemoteHostPublicEntry | undefined): boolean {
  if (!host) return true;
  const acl = host.effectiveAcl;
  if (!acl) return false;
  return acl.isOwner === true || acl.capabilities.canManageFlows === true;
}

export function canManageHostUpdatesForHost(host: RemoteHostPublicEntry | undefined): boolean {
  if (!host) return true;
  const acl = host.effectiveAcl;
  if (!acl) return false;
  return acl.isOwner === true || acl.capabilities.allowHostUpdates === true;
}

/**
 * Whether the active user may specify a per-run model override when starting/rerunning a Flow.
 * Matches server-side `flows.start` / `flows.rerun` ACL (`run` mode + `canSelectBotModel`).
 */
export function canSelectFlowRunModelForHost(host: RemoteHostPublicEntry | undefined, flowId?: string): boolean {
  if (!host) return true;
  const acl = host.effectiveAcl;
  if (!acl) return false;
  if (acl.isOwner) return true;
  if (flowId && acl.flowModes[flowId] !== 'run') return false;
  return acl.capabilities.canSelectBotModel === true;
}

/**
 * Whether host-level model settings / routing pages are accessible for the active host.
 * Non-owner remote members receive scrubbed provider connections and cannot view or manage
 * host provider/route settings.
 */
export function canConfigureHostModelsForHost(host: RemoteHostPublicEntry | undefined): boolean {
  if (!host) return true;
  return host.effectiveAcl?.isOwner === true;
}

export function canElevatePrivilegeForHost(host: RemoteHostPublicEntry | undefined, canManage: boolean): boolean {
  if (!host) return true;
  return (
    canManage &&
    host.effectiveAcl?.allowRemotePrivilegeElevation !== false &&
    Boolean(host.capabilities?.includes(REMOTE_PRIVILEGE_ELEVATE_CAPABILITY))
  );
}

/**
 * Whether the workspace-skill trust toggle should be shown and revoking an already-trusted
 * workspace is permitted. Monotonic tightening (trusted -> false) stays allowed even when
 * the host disables remote privilege elevation.
 */
export function canManageWorkspaceSkillTrustForHost(
  host: RemoteHostPublicEntry | undefined,
  canManage: boolean,
): boolean {
  if (!host) return true;
  return canManage && Boolean(host.capabilities?.includes(WORKSPACE_SKILL_TRUST_CAPABILITY));
}

/**
 * Whether enabling trust (false -> true) for an untrusted workspace is permitted remotely.
 */
export function canEnableWorkspaceSkillTrustForHost(
  host: RemoteHostPublicEntry | undefined,
  canManage: boolean,
): boolean {
  if (!host) return true;
  return (
    canManageWorkspaceSkillTrustForHost(host, canManage) && host.effectiveAcl?.allowRemotePrivilegeElevation !== false
  );
}

/**
 * Whether the active user may regenerate an AI title for a BOT or Group Chat session.
 * Mirrors server-side `SESSION_OWNER_REQUIRED` on `conversations.regenerateTitle` and
 * `groupChats.sessions.regenerateTitle`.
 */
export function canRegenerateSessionTitleForHost(
  host: RemoteHostPublicEntry | undefined,
  session?: { ownerPrincipalId?: string; archived?: boolean },
): boolean {
  if (session?.archived) return false;
  if (!host) return true;
  const acl = host.effectiveAcl;
  if (!acl) return false;
  if (acl.isOwner) return true;
  if (!session) return false;
  const sessionOwner =
    typeof session.ownerPrincipalId === 'string' && session.ownerPrincipalId.trim()
      ? session.ownerPrincipalId.trim()
      : OWNER_PRINCIPAL_ID;
  return sessionOwner === acl.principalId;
}
