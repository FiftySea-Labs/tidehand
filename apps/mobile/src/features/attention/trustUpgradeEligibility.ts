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
 * Verifies that a pending approval item actually belongs to the target BOT or Flow
 * before offering a one-tap "Trust & allow" elevation, preventing cross-entity
 * delegations (BOT -> Flow, BOT -> sub-BOT, Flow -> object_call BOT / flow_call sub-Flow)
 * from elevating the wrong outer entity.
 */
export function matchesAttentionUpgradeTarget(
  details: Record<string, unknown> | undefined,
  target: { kind: 'bot' | 'flow'; id: string },
): boolean {
  if (!details || !target.id) return false;
  const executor =
    details.executor && typeof details.executor === 'object' && !Array.isArray(details.executor)
      ? (details.executor as Record<string, unknown>)
      : undefined;
  if (
    executor &&
    (executor.kind === 'bot' || executor.kind === 'flow') &&
    typeof executor.id === 'string' &&
    executor.id.trim()
  ) {
    return executor.kind === target.kind && executor.id.trim() === target.id;
  }
  const detailFlowId = typeof details.flowId === 'string' && details.flowId.trim() ? details.flowId.trim() : undefined;
  const detailBotId = typeof details.botId === 'string' && details.botId.trim() ? details.botId.trim() : undefined;
  if (target.kind === 'bot') {
    if (detailFlowId) return false;
    return !detailBotId || detailBotId === target.id;
  }
  if (detailBotId) return false;
  return !detailFlowId || detailFlowId === target.id;
}

/**
 * Resolves the concrete BOT id that should be elevated for a BOT-chat approval card,
 * supporting both direct approvals for `fallbackBotId` and delegated child-BOT approvals
 * (matching Desktop InlineAttentionCard) while excluding Flow-owned approvals.
 */
export function resolveBotAttentionUpgradeTargetId(
  details: Record<string, unknown> | undefined,
  fallbackBotId: string,
): string | undefined {
  if (!fallbackBotId) return undefined;
  if (!details) return fallbackBotId;
  const executor =
    details.executor && typeof details.executor === 'object' && !Array.isArray(details.executor)
      ? (details.executor as Record<string, unknown>)
      : undefined;
  if (
    executor &&
    (executor.kind === 'bot' || executor.kind === 'flow') &&
    typeof executor.id === 'string' &&
    executor.id.trim()
  ) {
    return executor.kind === 'bot' ? executor.id.trim() : undefined;
  }
  const detailFlowId = typeof details.flowId === 'string' && details.flowId.trim() ? details.flowId.trim() : undefined;
  if (detailFlowId) return undefined;
  const detailBotId = typeof details.botId === 'string' && details.botId.trim() ? details.botId.trim() : undefined;
  return detailBotId ?? fallbackBotId;
}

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
