import type { Data, ExecutorPermissionPolicy, Run } from '../../shared/host';
import { isOwnerPolicy, type PrincipalAclPolicy } from '../remote/acl';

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
 * Single source of truth for whether a run is executing unattended (scheduled,
 * schedule trial, or webhook-triggered) and must fail closed immediately instead
 * of parking in `waiting_approval` for 24 hours on implicit tool approval gates.
 * Explicit Flow DAG `approval` checkpoint nodes are handled separately.
 */
export function isUnattendedFailClosedRun(run: Run): boolean {
  return (
    run.request.trigger === 'schedule' ||
    run.request.trigger === 'schedule_trial' ||
    run.request.trigger === 'proactive' ||
    run.request.origin?.kind === 'webhook' ||
    run.request.origin?.kind === 'watcher' ||
    run.request.origin?.kind === 'wait_wake' ||
    run.request.origin?.unattended === true
  );
}

/**
 * Returns true only for genuine interactive human-initiated `bot_message` turns
 * (excluding webhook, wait_wake, watcher, schedule, proactive, or unattended runs).
 */
export function isInteractiveBotMessage(run: Run): boolean {
  return run.request.trigger === 'bot_message' && !isUnattendedFailClosedRun(run);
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

/**
 * Authoritative narrow safety floor categories that ALWAYS require explicit owner
 * confirmation even when `trusted` mode auto-approval is active.
 */
export const TRUSTED_SAFETY_FLOOR_CATEGORIES = [
  'catastrophic_shell',
  'sensitive_desktop_app',
  'privilege_escalation',
  'cross_bot_or_self_role_edit',
  'executable_skill',
  'mcp_risk_escalation_destructive',
] as const;

export type TrustedSafetyFloorCategory = (typeof TRUSTED_SAFETY_FLOOR_CATEGORIES)[number];

/**
 * Returns true when a sensitive action belongs to the narrow safety floor that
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
