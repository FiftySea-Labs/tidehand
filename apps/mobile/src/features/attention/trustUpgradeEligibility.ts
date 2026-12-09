import { isTrustedUpgradeEligibleApprovalDetails } from '@tidehand/remote-protocol';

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
 * Determines whether a pending approval card may offer a one-tap
 * "Always allow (Trusted)" elevation action, delegating approval-detail checks
 * to the shared `@tidehand/remote-protocol` single source of truth.
 */
export function canUpgradeAttentionToTrusted(params: {
  hasUpgradeHandler: boolean;
  kind: string;
  isSwitchOffer: boolean;
  isLocationRequest: boolean;
  delegatedToOwner: boolean;
  category: string;
  details: Record<string, unknown>;
}): boolean {
  return Boolean(
    params.hasUpgradeHandler &&
      params.kind === 'approval' &&
      !params.isSwitchOffer &&
      !params.isLocationRequest &&
      !params.delegatedToOwner &&
      params.category !== 'model_handoff' &&
      isTrustedUpgradeEligibleApprovalDetails(params.details),
  );
}
