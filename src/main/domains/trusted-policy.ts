import type { Run } from '../../shared/host';
import {
  extractPreservedParentOrigin,
  isExternalGroupChannel,
  isInteractiveBotMessage,
  isNonOwnerChannelDm,
  isNonOwnerRun,
  isTrustedOwnerBypass,
  isUnattendedFailClosedRun,
  PRESERVED_PARENT_ORIGIN_FIELDS,
  requiresConfirmationUnderTrusted,
  TRUSTED_SAFETY_FLOOR_CATEGORIES,
  type TrustedSafetyFloorCategory,
} from '../policy/trusted-policy';
import { isOwnerPolicy, type PrincipalAclPolicy } from '../remote/acl';

export {
  extractPreservedParentOrigin,
  isExternalGroupChannel,
  isInteractiveBotMessage,
  isNonOwnerChannelDm,
  isNonOwnerRun,
  isTrustedOwnerBypass,
  isUnattendedFailClosedRun,
  PRESERVED_PARENT_ORIGIN_FIELDS,
  requiresConfirmationUnderTrusted,
  TRUSTED_SAFETY_FLOOR_CATEGORIES,
  type TrustedSafetyFloorCategory,
};

/**
 * Returns true only for interactive 1:1 host-owner BOT conversations that may
 * manage schedules, proactive check-ins, watchers, webhooks, or event waits.
 */
export function isInteractiveOwnerTurn(run: Run, principalPolicy?: PrincipalAclPolicy): boolean {
  if (run.request.executor.kind !== 'bot') return false;
  if (!isInteractiveBotMessage(run)) return false;
  if (isNonOwnerRun(run, principalPolicy)) return false;
  if (isExternalGroupChannel(run)) return false;
  if (run.request.origin?.isGroupChat === true || run.request.target.groupChatId) return false;
  return true;
}

/**
 * Returns the explicit non-owner remote ACL policy when present, or `undefined`
 * for owner policies (preventing external IM non-owner DMs from accidentally
 * inheriting the local host owner fallback policy's grants).
 */
export function resolveNonOwnerAclPolicy(principalPolicy?: PrincipalAclPolicy): PrincipalAclPolicy | undefined {
  return principalPolicy && !isOwnerPolicy(principalPolicy) ? principalPolicy : undefined;
}
