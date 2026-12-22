import { NON_TRUSTED_UPGRADEABLE_APPROVAL_REASONS } from '@tidehand/remote-protocol';
import type { Data, ExecutorPermissionPolicy, Run } from '../../shared/host';
import { isInteractiveBotMessage, isInteractiveDelegationCall, isUnattendedFailClosedRun } from './run-origin';

export { isInteractiveBotMessage, isInteractiveDelegationCall, isUnattendedFailClosedRun };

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
 * Returns true when a run originated from an external IM channel and the sender
 * is NOT the bound channel owner (covers BOTH non-owner DMs and non-owner group turns).
 */
export function isNonOwnerChannelOrigin(origin: Data | undefined): boolean {
  return origin?.kind === 'channel' && origin?.isOwner !== true;
}

/**
 * Returns true when a run belongs to a native multi-BOT group chat.
 */
export function isNativeGroupChatRun(run: Run): boolean {
  return (
    run.request.trigger === 'group_message' ||
    run.request.origin?.isGroupChat === true ||
    Boolean(run.request.target?.groupChatId)
  );
}

/**
 * Returns true when a run originated from a non-owner external IM direct message.
 */
export function isNonOwnerChannelDm(run: Run): boolean {
  return isNonOwnerChannelOrigin(run.request.origin) && run.request.origin?.chatType !== 'group';
}

/**
 * Unified SEC-03 non-owner determination covering both remote ACL principals
 * and all non-owner external IM channel turns (both DM and group).
 */
export function isNonOwnerRun(run: Run, principalPolicy?: PolicyPrincipalLike): boolean {
  const isNonOwnerPrincipal = Boolean(
    principalPolicy && (principalPolicy.id !== 'owner' || principalPolicy.preset !== 'owner'),
  );
  return isNonOwnerPrincipal || isNonOwnerChannelOrigin(run.request.origin);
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
  'bindingEpoch',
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
  'maxPermissionPolicyRank',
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
export const TRUSTED_SAFETY_FLOOR_CATEGORIES = ['privilege_escalation'] as const;

export type TrustedSafetyFloorCategory = (typeof TRUSTED_SAFETY_FLOOR_CATEGORIES)[number];

/**
 * Shared authoritative set of high-risk approval reason codes that must never
 * be auto-remembered in session/rule approvals under `ask` or `workspace_auto`.
 */
export const HIGH_RISK_SENSITIVE_REASONS: ReadonlySet<string> = new Set([
  'SHELL_DANGEROUS_COMMAND_REVIEW',
  'SHELL_NETWORK_ACCESS_REVIEW',
  'SHELL_UNSANDBOXED_REVIEW',
  'SHELL_VAULT_ENV_REVIEW',
  'VAULT_HTTP_INJECTION_REVIEW',
  'HTTP_MUTATING_REQUEST_REVIEW',
  'SENSITIVE_DESKTOP_APP',
  'FRONTMOST_APP_UNVERIFIED',
  'PASSWORD_FIELD',
  'PAYMENT_FIELD',
  'PAYMENT_ACTION',
  'BROWSER_EVAL_PASSWORD_ACCESS',
  'BROWSER_EVAL_PAYMENT_ACCESS',
  'BROWSER_EVAL_PAYMENT_PAGE',
  'DELETE_ACTION',
  'OAUTH_AUTHORIZE_PAGE',
  'LOCALHOST_ACCESS_REVIEW',
  'PRIVATE_NETWORK_REVIEW',
  'SCHEDULE_DELETE_CONFIRMATION',
  'FLOW_DELETE_CONFIRMATION',
  'FLOW_PERMISSION_WIDEN_CONFIRMATION',
  'BOT_ARCHIVE_CONFIRMATION',
  'BOT_PERMISSION_WIDEN_CONFIRMATION',
  'BOT_CROSS_OR_ROLE_EDIT_CONFIRMATION',
  'BOT_CREATE_HIGH_PRIVILEGE',
  'FLOW_CREATE_HIGH_PRIVILEGE',
  'EXTERNAL_SKILL_INSTALL_REVIEW',
  'SKILL_EXTERNAL_LOCAL_INSTALL',
  'SKILL_PACKAGE_CONTAINS_SCRIPTS',
  'EXTERNAL_FILE_WRITE_REVIEW',
  'EXTERNAL_GROUP_WORKSPACE_READ',
  'UNKNOWN_NATIVE_TOOL_REVIEW',
  'MCP_DEFINITION_DRIFT',
  'MCP_RISK_ESCALATION_DESTRUCTIVE',
]);

/**
 * Single authoritative normalization for persisted executor permission policies.
 * Legacy/unset BOTs default to `'workspace_auto'`; legacy/unset Flows fail closed to `'ask'`.
 */
export function normalizeExecutorPermissionPolicy(kind: 'bot' | 'flow', policy: unknown): ExecutorPermissionPolicy {
  if (policy === 'ask' || policy === 'workspace_auto' || policy === 'trusted') return policy;
  return kind === 'flow' ? 'ask' : 'workspace_auto';
}

/**
 * Monotonic rank for permission policies (`ask` < `workspace_auto` < `trusted`).
 */
export function permissionPolicyRank(policy: string | undefined, kind: 'bot' | 'flow' = 'bot'): number {
  const normalized = normalizeExecutorPermissionPolicy(kind, policy);
  return normalized === 'trusted' ? 2 : normalized === 'workspace_auto' ? 1 : 0;
}

/**
 * Single authoritative resolver for an executor's effective permission policy during a run,
 * applying optional parent-Flow ceiling clamps (`origin.maxPermissionPolicyRank`).
 */
export function resolveEffectiveExecutorPolicy(
  kind: 'bot' | 'flow',
  rawPolicy: unknown,
  origin?: Data,
): ExecutorPermissionPolicy {
  const base = normalizeExecutorPermissionPolicy(kind, rawPolicy);
  const rawMaxRank = origin?.maxPermissionPolicyRank;
  if (typeof rawMaxRank === 'number' && Number.isInteger(rawMaxRank) && rawMaxRank >= 0 && rawMaxRank <= 2) {
    const currentRank = base === 'trusted' ? 2 : base === 'workspace_auto' ? 1 : 0;
    if (currentRank > rawMaxRank) {
      return rawMaxRank === 0 ? 'ask' : 'workspace_auto';
    }
  }
  return base;
}

/**
 * Returns true when a sensitive action belongs to the safety floor that
 * cannot be bypassed by `trusted` mode auto-approval.
 */
export function requiresConfirmationUnderTrusted(category: TrustedSafetyFloorCategory): boolean {
  return TRUSTED_SAFETY_FLOOR_CATEGORIES.includes(category);
}

/**
 * Single source of truth for whether a run qualifies for `trusted` default-allow
 * auto-approval. External IM groups, native multi-BOT groups, and non-owner runs
 * are strictly excluded.
 */
export function isTrustedOwnerBypass(
  policy: ExecutorPermissionPolicy,
  context: {
    isGroupChannel: boolean;
    nonOwnerRun: boolean;
    isNativeGroupChat?: boolean;
    allowNonOwnerTrusted?: boolean;
  },
): boolean {
  if (policy !== 'trusted') return false;
  if (context.isGroupChannel || context.isNativeGroupChat === true) return false;
  if (context.nonOwnerRun && context.allowNonOwnerTrusted !== true) return false;
  return true;
}

/**
 * Unattended block reason codes that remain gated even after upgrading the
 * blocked executor to `trusted` mode. Shared with interactive approval upgrade
 * eligibility via `@tidehand/remote-protocol` so host and clients stay aligned.
 */
export const NON_TRUSTED_UPGRADEABLE_BLOCK_REASONS: ReadonlySet<string> = NON_TRUSTED_UPGRADEABLE_APPROVAL_REASONS;

/**
 * Host-authoritative decision for whether upgrading the blocked executor to
 * `trusted` mode would actually resolve an unattended fast-fail approval block.
 * Never returns true for safety-floor, group-channel, non-owner, or already-trusted runs.
 */
export function canResolveUnattendedBlockViaTrustedUpgrade(params: {
  currentPolicy: ExecutorPermissionPolicy;
  isSafetyFloor: boolean;
  nonBypassableOnTrustedUpgrade: boolean;
  destructive: boolean;
  isGroupChannel: boolean;
  nonOwnerRun: boolean;
  sensitiveReason?: string;
}): boolean {
  if (params.currentPolicy === 'trusted') return false;
  if (params.isSafetyFloor || params.nonBypassableOnTrustedUpgrade) return false;
  if (params.isGroupChannel || params.nonOwnerRun) return false;
  if (params.sensitiveReason && NON_TRUSTED_UPGRADEABLE_BLOCK_REASONS.has(params.sensitiveReason)) {
    return false;
  }
  return true;
}
