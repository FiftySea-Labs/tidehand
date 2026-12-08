import { createHash } from 'node:crypto';
import type { Data, ModelSelection, PromptMessage, Run, ToolDefinition } from '../../shared/host';
import type { CandidateConfig, Connection, Model } from './types';

export type ModelHandoffReason = 'fallback' | 'provider_change';

/**
 * Classifies whether a model handoff approval represents a genuine fallback away from the
 * primary route candidate (runtime failover or preflight skip) vs. a direct provider switch.
 */
export function classifyModelHandoffReason(params: {
  attemptedCount: number;
  selectionKind: ModelSelection['kind'];
  effectiveCandidates?: readonly CandidateConfig[];
  targetConnectionId: string;
}): ModelHandoffReason {
  const primaryConfiguredConnectionId = params.effectiveCandidates?.find((item) => item.enabled)?.connectionId;
  const isFallbackHandoff =
    params.attemptedCount > 1 ||
    (params.selectionKind !== 'direct' &&
      Boolean(primaryConfiguredConnectionId) &&
      params.targetConnectionId !== primaryConfiguredConnectionId);
  return isFallbackHandoff ? 'fallback' : 'provider_change';
}

/** Builds the structured `model_handoff` approval request payload for `execution.ask`. */
export function buildModelHandoffApprovalDetails(params: {
  handoffReason: ModelHandoffReason;
  fromConnectionId?: string;
  fromConnectionName?: string;
  connection: Connection;
  model: Model;
  canRememberHandoff: boolean;
  executorKind: Run['request']['executor']['kind'];
  messages: readonly PromptMessage[];
  tools: readonly ToolDefinition[];
}): Data {
  const payloadDigest = createHash('sha256')
    .update(JSON.stringify([params.messages, params.tools]))
    .digest('hex');
  return {
    type: 'model_handoff',
    riskLevel: 'low',
    handoffReason: params.handoffReason,
    from: params.fromConnectionId,
    ...(params.fromConnectionName ? { fromName: params.fromConnectionName } : {}),
    destination: {
      connectionId: params.connection.id,
      name: params.connection.name,
      identityEpoch: params.connection.identityEpoch,
      modelId: params.model.modelId,
    },
    ...(params.canRememberHandoff ? { sessionApprovalEligible: true, sessionScopeLabel: params.connection.name } : {}),
    data: {
      categories: [
        params.executorKind === 'flow' ? 'flow_definition' : 'bot_identity',
        'current_input',
        ...(params.tools.length ? ['tool_descriptions'] : []),
      ],
      messages: params.messages.length,
      digest: payloadDigest,
    },
  };
}
