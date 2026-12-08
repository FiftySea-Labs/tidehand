const NON_UPGRADEABLE_APPROVAL_TYPES = new Set([
  'external_write',
  'browser_handoff',
  'secret_handoff',
  'mcp_setup',
  'model_handoff',
  'settings_action',
  'computer_use',
  'bot_lifecycle',
  'flow_lifecycle',
  'flow_approval',
  'schedule_lifecycle',
]);

const NON_UPGRADEABLE_APPROVAL_REASONS = new Set([
  'EXTERNAL_FILE_WRITE_REVIEW',
  'BROWSER_HANDOFF_REQUEST',
  'SKILL_EXTERNAL_LOCAL_INSTALL',
  'SKILL_PACKAGE_CONTAINS_SCRIPTS',
  'BOT_CREATE_HIGH_PRIVILEGE',
  'FLOW_CREATE_HIGH_PRIVILEGE',
  'BOT_PERMISSION_WIDEN_CONFIRMATION',
  'SENSITIVE_DESKTOP_APP',
  'SHELL_DANGEROUS_COMMAND_REVIEW',
  'GROUP_CHAT_MUTATION_APPROVAL',
]);

/**
 * Determines whether a pending approval card may offer a one-tap "Trust & allow"
 * quick-elevation action, mirroring the desktop InlineAttentionCard safety floor.
 */
export function canUpgradeAttentionToTrusted(params: {
  hasUpgradeHandler: boolean;
  kind: string;
  highRisk: boolean;
  isSwitchOffer: boolean;
  isLocationRequest: boolean;
  delegatedToOwner: boolean;
  category: string;
  details: Record<string, unknown>;
}): boolean {
  const { details } = params;
  const approvalKind =
    typeof details.type === 'string'
      ? details.type
      : typeof details.approvalType === 'string'
        ? details.approvalType
        : undefined;
  const reasonCode =
    typeof details.reason === 'string'
      ? details.reason
      : typeof details.sensitiveReason === 'string'
        ? details.sensitiveReason
        : undefined;
  return Boolean(
    params.hasUpgradeHandler &&
      params.kind === 'approval' &&
      !params.highRisk &&
      !params.isSwitchOffer &&
      !params.isLocationRequest &&
      !params.delegatedToOwner &&
      params.category !== 'model_handoff' &&
      !(typeof details.safetyFloorCategory === 'string' && details.safetyFloorCategory.length > 0) &&
      details.nonBypassableOnTrustedUpgrade !== true &&
      details.destructive !== true &&
      details.shellCatastrophic !== true &&
      details.external !== true &&
      !details.groupChatId &&
      !details.rootGroupChatId &&
      details.approvalRoute !== 'owner_dm_only' &&
      details.ownerDmOnly !== true &&
      details.requesterOnly !== true &&
      !(approvalKind && NON_UPGRADEABLE_APPROVAL_TYPES.has(approvalKind)) &&
      !(reasonCode && NON_UPGRADEABLE_APPROVAL_REASONS.has(reasonCode)),
  );
}
