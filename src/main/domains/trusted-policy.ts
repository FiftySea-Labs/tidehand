import type { Run } from '../../shared/host';
import { isInteractiveBotMessage, isUnattendedFailClosedRun } from '../policy/run-origin';
import {
  extractPreservedParentOrigin,
  isTrustedOwnerBypass,
  PRESERVED_PARENT_ORIGIN_FIELDS,
  requiresConfirmationUnderTrusted,
  TRUSTED_SAFETY_FLOOR_CATEGORIES,
  type TrustedSafetyFloorCategory,
} from '../policy/trusted-policy';
import { isOwnerPolicy, type PrincipalAclPolicy } from '../remote/acl';

export {
  extractPreservedParentOrigin,
  isInteractiveBotMessage,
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
  if (run.request.origin?.isGroupChat === true || Boolean(run.request.target.groupChatId)) return false;
  return true;
}

/**
 * Returns true when a run originated from an external IM group channel (e.g. Feishu,
 * Telegram, Slack, Discord group), which must never inherit `trusted` auto-approval.
 */
export function isExternalGroupChannel(run: Run): boolean {
  return run.request.origin?.kind === 'channel' && run.request.origin?.chatType === 'group';
}

/**
 * Returns true when a run originated from a non-owner external IM direct message.
 */
export function isNonOwnerChannelDm(run: Run): boolean {
  return (
    run.request.origin?.kind === 'channel' &&
    run.request.origin?.chatType !== 'group' &&
    run.request.origin?.isOwner !== true
  );
}

/**
 * Unified SEC-03 non-owner determination covering both remote ACL principals
 * and non-owner external IM channel direct messages.
 */
export function isNonOwnerRun(run: Run, principalPolicy?: PrincipalAclPolicy): boolean {
  return Boolean((principalPolicy && !isOwnerPolicy(principalPolicy)) || isNonOwnerChannelDm(run));
}

/**
 * Returns the explicit non-owner remote ACL policy when present, or `undefined`
 * for owner policies (preventing external IM non-owner DMs from accidentally
 * inheriting the local host owner fallback policy's grants).
 */
export function resolveNonOwnerAclPolicy(principalPolicy?: PrincipalAclPolicy): PrincipalAclPolicy | undefined {
  return principalPolicy && !isOwnerPolicy(principalPolicy) ? principalPolicy : undefined;
}
