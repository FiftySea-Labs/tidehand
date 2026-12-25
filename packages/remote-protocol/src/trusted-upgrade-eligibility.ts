/**
 * Single source of truth for whether a pending tool approval card can be
 * legitimately resolved by upgrading the owning BOT or Flow to `trusted` mode.
 *
 * Shared across the host backend (`settleExecutorApprovalsOnTrustedUpgrade` and
 * unattended block provenance), Desktop (`AttentionCardView`), and Mobile
 * (`canUpgradeAttentionToTrusted`) so UI affordances and mid-turn settlement
 * never drift.
 */

/**
 * Approval types representing explicit human handoffs or explicit Flow approval
 * steps that remain gated even after the executor is upgraded to `trusted`.
 */
export const NON_TRUSTED_UPGRADEABLE_APPROVAL_TYPES: ReadonlySet<string> = new Set([
  'browser_handoff',
  'secret_handoff',
  'mcp_setup',
  'model_handoff',
  'flow_approval',
]);

/**
 * Approval reason codes that remain gated even after upgrading the owning
 * executor to `trusted` mode:
 * - Privilege escalation safety floor (self/cross-entity widening, high-privilege creation)
 * - SEC-03 multi-party / external group boundaries
 * - Explicit human browser handoff
 * - Untrusted workspace skills and explicit skill-learning proposals
 * - Per-call high-risk confirmations (full process env dump, sensitive credential reads)
 */
export const NON_TRUSTED_UPGRADEABLE_APPROVAL_REASONS: ReadonlySet<string> = new Set([
  'FLOW_PERMISSION_WIDEN_CONFIRMATION',
  'BOT_PERMISSION_WIDEN_CONFIRMATION',
  'BOT_CREATE_HIGH_PRIVILEGE',
  'FLOW_CREATE_HIGH_PRIVILEGE',
  'EXTERNAL_GROUP_WORKSPACE_READ',
  'GROUP_CHAT_MUTATION_APPROVAL',
  'BROWSER_HANDOFF_REQUEST',
  'UNTRUSTED_WORKSPACE_SKILL_READ',
  'SKILL_LEARNING_CONFIRMATION',
  'OS_PERMISSION_PROMPT',
  'FLOW_CHILD_PRIVILEGE_DRIFT',
  'ENV_DUMP_CONFIRM',
  'SENSITIVE_CREDENTIAL_PROMPT_EACH_TIME',
]);

/**
 * Returns true when upgrading the owning BOT or Flow to `trusted` mode will
 * legitimately allow this approval without bypassing any hard security floor.
 */
export function isTrustedUpgradeEligibleApprovalDetails(details: Record<string, unknown> | undefined): boolean {
  if (!details) return false;
  if (typeof details.safetyFloorCategory === 'string' && details.safetyFloorCategory.trim().length > 0) {
    return false;
  }
  if (details.nonBypassableOnTrustedUpgrade === true) return false;
  if (details.osPermission && typeof details.osPermission === 'object') return false;
  if (details.secretHandoff === true || details.ephemeralPrivacy === true) return false;
  if (details.workspaceSkillTrustEligible === true) return false;
  if (details.groupChatId || details.rootGroupChatId) {
    if (details.privateOwnerGroup !== true) return false;
    const toolName = typeof details.toolName === 'string' ? details.toolName.trim().toLowerCase() : '';
    if (toolName.startsWith('cua_')) return false;
  }
  if (details.approvalRoute === 'owner_dm_only' || details.ownerDmOnly === true || details.requesterOnly === true) {
    return false;
  }
  if (typeof details.type === 'string' && NON_TRUSTED_UPGRADEABLE_APPROVAL_TYPES.has(details.type)) {
    return false;
  }
  if (typeof details.approvalType === 'string' && NON_TRUSTED_UPGRADEABLE_APPROVAL_TYPES.has(details.approvalType)) {
    return false;
  }
  if (typeof details.reason === 'string' && NON_TRUSTED_UPGRADEABLE_APPROVAL_REASONS.has(details.reason)) {
    return false;
  }
  if (
    typeof details.sensitiveReason === 'string' &&
    NON_TRUSTED_UPGRADEABLE_APPROVAL_REASONS.has(details.sensitiveReason)
  ) {
    return false;
  }
  return true;
}
