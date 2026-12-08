import type { FlowOptimizationDiffItem, FlowOptimizationRootCauseCategory } from '@tidehand/remote-protocol';

export interface FlowOptimizationPayloadView {
  suggestionId: string;
  flowId: string;
  flowName?: string;
  baseFlowVersion: number;
  rootCauseCategory: FlowOptimizationRootCauseCategory;
  failureCount: number;
  title: string;
  summary: string;
  analyzedRunIds: string[];
  evidence?: Array<{ runId: string; stepId?: string; stepLabel?: string; detail: string }>;
  proposedPatch?: {
    summary: string;
    diffItems: FlowOptimizationDiffItem[];
    changedCount: number;
  };
  repairContext?: {
    browserProfileKey?: string;
    browserProfileName?: string;
    browserDomain?: string;
    settingsRoute?: 'settings/models' | 'settings/mcp' | 'settings/capabilities';
  };
}

export interface FlowOptimizationBotOption {
  id: string;
  name: string;
}

/**
 * Extracts a strongly typed view model from a `flow_optimization` Unified Inbox payload
 * or a `flows.retrospective.list` item.
 */
export function parseFlowOptimizationView(
  payload: Record<string, unknown>,
  fallback: { ref: string; flowId: string; flowName?: string; title: string; summary: string },
): FlowOptimizationPayloadView {
  const rawCat = payload.rootCauseCategory;
  const rootCauseCategory: FlowOptimizationRootCauseCategory =
    rawCat === 'external_dependency' || rawCat === 'model_routing' ? rawCat : 'definition_design';
  const rawPatch = payload.proposedPatch as
    | { summary?: string; diffItems?: FlowOptimizationDiffItem[]; changedCount?: number }
    | undefined;
  const diffItems = Array.isArray(rawPatch?.diffItems) ? rawPatch.diffItems : [];
  const analyzedRunIds = Array.isArray(payload.analyzedRunIds)
    ? payload.analyzedRunIds.filter((v): v is string => typeof v === 'string' && v.length > 0)
    : [];
  const evidence = Array.isArray(payload.evidence)
    ? (payload.evidence as Array<{ runId: string; stepId?: string; stepLabel?: string; detail: string }>)
    : undefined;
  const repairContext =
    payload.repairContext && typeof payload.repairContext === 'object'
      ? (payload.repairContext as FlowOptimizationPayloadView['repairContext'])
      : undefined;

  return {
    suggestionId: typeof payload.suggestionId === 'string' ? payload.suggestionId : fallback.ref,
    flowId: typeof payload.flowId === 'string' ? payload.flowId : fallback.flowId,
    flowName: fallback.flowName,
    baseFlowVersion: typeof payload.baseFlowVersion === 'number' ? payload.baseFlowVersion : 1,
    rootCauseCategory,
    failureCount: typeof payload.failureCount === 'number' ? payload.failureCount : Math.max(1, analyzedRunIds.length),
    title: fallback.title,
    summary: fallback.summary,
    analyzedRunIds,
    evidence,
    ...(diffItems.length > 0
      ? {
          proposedPatch: {
            summary: typeof rawPatch?.summary === 'string' ? rawPatch.summary : '',
            diffItems,
            changedCount: typeof rawPatch?.changedCount === 'number' ? rawPatch.changedCount : diffItems.length,
          },
        }
      : {}),
    ...(repairContext ? { repairContext } : {}),
  };
}
