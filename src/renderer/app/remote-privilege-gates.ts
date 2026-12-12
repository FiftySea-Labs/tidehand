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
    mode && mode !== 'read_only' && bot.dedicatedPrincipalId && bot.dedicatedPrincipalId === acl.principalId,
  );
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
