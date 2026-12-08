import { HostError, type Run } from '../../shared/host';
import {
  canWriteGroupSession,
  filterAuthorizedGroupMembers,
  getGroupGrantMode,
  isGroupWritable,
  isOwnerPolicy,
  resolveEffectiveRunPolicy,
  type PrincipalAclPolicy,
  type RemoteAclStore,
} from '../remote/acl';

/**
 * Resolves the effective ACL policy for a group-chat run and verifies that any
 * non-owner principal still holds active write permission on the group chat,
 * the target group session, and the executing member BOT (used at initial
 * admission and mid-flight).
 */
export function assertGuestGroupWriteAccess(params: {
  aclStore?: RemoteAclStore;
  run: Run;
  groupChat: { id: string; memberBotIds: readonly string[] };
  session: { ownerPrincipalId?: string; visibility?: 'private' | 'shared' };
  botId: string;
}): PrincipalAclPolicy | undefined {
  const callerPolicy = resolveEffectiveRunPolicy(params.aclStore, params.run);
  if (callerPolicy && !isOwnerPolicy(callerPolicy)) {
    const allowedMembers = filterAuthorizedGroupMembers(callerPolicy, params.groupChat.memberBotIds, true);
    const groupMode = getGroupGrantMode(callerPolicy, params.groupChat.id);
    if (
      !allowedMembers.includes(params.botId) ||
      !isGroupWritable(groupMode) ||
      !canWriteGroupSession(callerPolicy, groupMode, params.session)
    ) {
      throw new HostError('ACL_FORBIDDEN');
    }
  }
  return callerPolicy;
}
