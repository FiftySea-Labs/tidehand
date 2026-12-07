import type { Data, ExecutorPermissionPolicy, Run } from '../../shared/host';
import { isInteractiveBotMessage, isUnattendedFailClosedRun } from './run-origin';

export { isInteractiveBotMessage, isUnattendedFailClosedRun };

export interface PolicyPrincipalLike {
  readonly id?: string;
  readonly preset?: string;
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
export function isNonOwnerRun(run: Run, principalPolicy?: PolicyPrincipalLike): boolean {
  const isNonOwnerPrincipal = Boolean(
    principalPolicy && (principalPolicy.id !== 'owner' || principalPolicy.preset !== 'owner'),
  );
  return isNonOwnerPrincipal || isNonOwnerChannelDm(run);
}

/**
 * Security-relevant origin provenance fields that must always be propagated
 * from a parent run to child runs (`delegate_to_bot`, `invoke_flow`,
 * `invoke_bot`, `start_bot_task`, `start_side_task`) so child executors never
 * escape SEC-03 external group-channel or non-owner boundaries.
 */
export const PRESERVED_PARENT_ORIGIN_FIELDS = [
  'principalId',
  'deviceId',
  'deviceName',
  'platform',
  'aclVersion',
  'kind',
  'channelId',
  'chatId',
  'chatType',
  'threadId',
  'senderName',
  'senderId',
  'isOwner',
  'externalChat',
  'isGroupChat',
  'groupChatId',
  'groupChatName',
  'unattended',
  'readOnlyOnly',
] as const;

/**
 * Extracts security and channel provenance fields from a parent run's origin
 * so cross-object delegations preserve external group and non-owner boundaries.
 */
export function extractPreservedParentOrigin(parentOrigin: Data | undefined): Data {
  const out: Data = {};
  if (!parentOrigin) return out;
  for (const field of PRESERVED_PARENT_ORIGIN_FIELDS) {
    if (parentOrigin[field] !== undefined) out[field] = parentOrigin[field];
  }
  return out;
}

/**
 * Authoritative safety floor categories that ALWAYS require explicit owner
 * confirmation even when `trusted` mode auto-approval is active.
 */
export const TRUSTED_SAFETY_FLOOR_CATEGORIES = [
  'catastrophic_shell',
  'sensitive_desktop_app',
  'sensitive_browser',
  'privilege_escalation',
  'cross_bot_or_self_role_edit',
  'archive_bot',
  'delete_flow',
  'executable_skill',
  'destructive_mcp',
  'mcp_risk_escalation_destructive',
] as const;

export type TrustedSafetyFloorCategory = (typeof TRUSTED_SAFETY_FLOOR_CATEGORIES)[number];

/**
 * Returns true when a sensitive action belongs to the safety floor that
 * cannot be bypassed by `trusted` mode auto-approval.
 */
export function requiresConfirmationUnderTrusted(category: TrustedSafetyFloorCategory): boolean {
  return TRUSTED_SAFETY_FLOOR_CATEGORIES.includes(category);
}

/**
 * Single source of truth for whether a run qualifies for `trusted` default-allow
 * auto-approval. External group chats and non-owner runs are strictly excluded.
 */
export function isTrustedOwnerBypass(
  policy: ExecutorPermissionPolicy,
  context: { isGroupChannel: boolean; nonOwnerRun: boolean },
): boolean {
  return policy === 'trusted' && !context.nonOwnerRun && !context.isGroupChannel;
}
