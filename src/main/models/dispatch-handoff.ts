import { createHash } from 'node:crypto';
import type { Data, ModelSelection, PromptMessage, Run, ToolDefinition } from '../../shared/host';
import type { Candidate } from './routes';
import type { CandidateConfig, Connection, Model } from './types';

export type ModelHandoffReason = 'fallback' | 'provider_change';

/**
 * Classifies whether a model handoff approval represents a genuine fallback away from an
 * unavailable primary route candidate (runtime failover or preflight ineligibility) vs.
 * a healthy cross-provider switch (direct change or healthy non-order routing strategy).
 */
export function classifyModelHandoffReason(params: {
  attemptedCount: number;
  selectionKind: ModelSelection['kind'];
  effectiveCandidates?: readonly CandidateConfig[];
  snapshotCandidates?: readonly Candidate[];
  targetConnectionId: string;
  roleSlotFallback?: boolean;
}): ModelHandoffReason {
  if (params.attemptedCount > 1 || params.roleSlotFallback === true) return 'fallback';
  if (params.selectionKind !== 'direct') {
    const primaryConfig = params.effectiveCandidates?.find((item) => item.enabled);
    if (primaryConfig && params.targetConnectionId !== primaryConfig.connectionId) {
      const primaryKey = JSON.stringify([primaryConfig.connectionId, primaryConfig.modelId ?? null]);
      const primaryCandidate = params.snapshotCandidates?.find((candidate) => candidate.key === primaryKey);
      if (primaryCandidate?.status === 'ineligible') return 'fallback';
    }
  }
  return 'provider_change';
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
