import type { Run } from '../../shared/host';
import {
  extractPreservedParentOrigin,
  isExternalGroupChannel,
  isInteractiveBotMessage,
  isInteractiveDelegationCall,
  isInteractiveTrustedOwnerRun,
  isNativeGroupChatRun,
  isNonOwnerChannelDm,
  isNonOwnerChannelOrigin,
  isNonOwnerRun,
  isPrivateOwnerNativeGroupChat,
  isTrustedOwnerBypass,
  isUnattendedFailClosedRun,
  PRESERVED_PARENT_ORIGIN_FIELDS,
  requiresConfirmationUnderTrusted,
  resolveGroupLanePolicy,
  resolveTrustedOwnerBypass,
  summarizeGroupSharing,
  TRUSTED_SAFETY_FLOOR_CATEGORIES,
  type GroupLaneDowngradeReason,
  type GroupLanePolicyResolution,
  type GroupSharingSource,
  type GroupSharingSummary,
  type TrustedSafetyFloorCategory,
} from '../policy/trusted-policy';
import { isOwnerPolicy, OWNER_PRINCIPAL_ID, resolveRunPrincipalId, type PrincipalAclPolicy } from '../remote/acl';
import { digest } from './common';

export {
  extractPreservedParentOrigin,
  isExternalGroupChannel,
  isInteractiveBotMessage,
  isInteractiveDelegationCall,
  isInteractiveTrustedOwnerRun,
  isNativeGroupChatRun,
  isNonOwnerChannelDm,
  isNonOwnerChannelOrigin,
  isNonOwnerRun,
  isPrivateOwnerNativeGroupChat,
  isTrustedOwnerBypass,
  isUnattendedFailClosedRun,
  PRESERVED_PARENT_ORIGIN_FIELDS,
  requiresConfirmationUnderTrusted,
  resolveGroupLanePolicy,
  resolveTrustedOwnerBypass,
  summarizeGroupSharing,
  TRUSTED_SAFETY_FLOOR_CATEGORIES,
  type GroupLaneDowngradeReason,
  type GroupLanePolicyResolution,
  type GroupSharingSource,
  type GroupSharingSummary,
  type TrustedSafetyFloorCategory,
};

export interface DelegationScope {
  principalId: string;
  scopeKey: string;
  isIsolatedFromOwner: boolean;
}

/**
 * Resolves the caller isolation scope for cross-BOT delegation sessions and
 * asynchronous task ownership so non-owner principals and external IM chats
 * never read, cancel, or reuse owner delegation state.
 */
export function resolveDelegationScope(run: Run): DelegationScope {
  const principalId = resolveRunPrincipalId(run);
  if (run.request.origin?.kind === 'channel') {
    const isGroup = run.request.origin.chatType === 'group';
    const isOwner = run.request.origin.isOwner === true;
    if (isGroup || !isOwner) {
      const chDigest = digest([
        run.request.origin.channelId ?? '',
        run.request.origin.chatType ?? '',
        run.request.origin.chatId ?? '',
        isOwner ? 'owner' : (run.request.origin.senderId ?? ''),
      ]).slice(0, 16);
      return { principalId, scopeKey: `ch:${chDigest}`, isIsolatedFromOwner: true };
    }
  }
  if (principalId !== OWNER_PRINCIPAL_ID) {
    return { principalId, scopeKey: `p:${principalId}`, isIsolatedFromOwner: true };
  }
  return { principalId: OWNER_PRINCIPAL_ID, scopeKey: 'owner', isIsolatedFromOwner: false };
}

/**
 * Builds the canonical `purposeRef` for a delegated `purpose: 'call'` session.
 * Unattended parent runs (schedules, proactive runs, webhooks, watchers) get an
 * isolated `:unattended` suffix so they never share or pollute interactive
 * delegation sessions or their provider bindings.
 */
export function resolveDelegationSessionRef(callerId: string, scope: DelegationScope, unattended: boolean): string {
  const baseRef = scope.isIsolatedFromOwner ? `${callerId}:${scope.scopeKey}` : callerId;
  return unattended ? `${baseRef}:unattended` : baseRef;
}

/**
 * Formats the display title for a delegated `purpose: 'call'` session so
 * interactive and unattended delegation sessions remain clearly distinguishable
 * in desktop and mobile session pickers.
 */
export function formatDelegationSessionTitle(
  callerKind: 'bot' | 'flow',
  callerName: string,
  unattended: boolean,
): string {
  const baseTitle = callerKind === 'bot' ? `Delegation · ${callerName}` : `Flow · ${callerName}`;
  return unattended ? `${baseTitle} (Auto)` : baseTitle;
}

/**
 * Returns true only for interactive 1:1 host-owner BOT conversations that may
 * manage schedules, proactive check-ins, watchers, webhooks, or event waits.
 */
export function isInteractiveOwnerTurn(run: Run, principalPolicy?: PrincipalAclPolicy): boolean {
  if (run.request.executor.kind !== 'bot') return false;
  if (!isInteractiveBotMessage(run)) return false;
  if (isNonOwnerRun(run, principalPolicy)) return false;
  if (isExternalGroupChannel(run)) return false;
  if (isNativeGroupChatRun(run)) return false;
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
