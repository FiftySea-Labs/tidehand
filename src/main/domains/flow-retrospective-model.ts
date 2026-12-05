/**
 * Domain types, constants, failure signature helpers, and strict LLM output parsing
 * for cumulative Flow failure retrospective and optimization suggestions.
 */

import type {
  FlowOptimizationConfidence,
  FlowOptimizationDiffItem,
  FlowOptimizationRootCauseCategory,
} from '@tidehand/remote-protocol';
import { z } from 'zod';
import type { FlowGraphOp } from '../../shared/flow-graph';
import type { Data, Item } from '../../shared/host';
import { digest } from './common';

export const FLOW_RETROSPECTIVE_STATE_TABLE = 'flow_retrospective_state';
export const FLOW_OPTIMIZATION_SUGGESTIONS_TABLE = 'flow_optimization_suggestions';

// Deterministic zero-token trigger thresholds (D1=A)
export const RETRO_CONSECUTIVE_FAILURE_THRESHOLD = 2;
export const RETRO_WINDOW_SIZE = 5;
export const RETRO_WINDOW_FAILURE_THRESHOLD = 3;
export const RETRO_WINDOW_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
export const RETRO_SUSTAINED_TRANSIENT_THRESHOLD = 5;
export const RETRO_SUSTAINED_TRANSIENT_WINDOW_MS = 24 * 60 * 60_000;
export const RETRO_SELF_RECOVERY_SUCCESS_STREAK = 2;

// Cooldown, dismissal silence, backoff, and daily cost caps (D1=A, D2=A)
export const RETRO_COOLDOWN_MS = 6 * 60 * 60_000;
export const RETRO_NEW_SIGNATURE_MIN_GAP_MS = 60 * 60_000;
export const RETRO_DISMISSED_SIGNATURE_TTL_MS = 7 * 24 * 60 * 60_000;
export const RETRO_MAX_DISMISSED_SIGNATURES = 10;
export const RETRO_SUGGESTION_TTL_MS = 14 * 24 * 60 * 60_000;
export const RETRO_FAILURE_BACKOFF_MS = [15 * 60_000, 60 * 60_000, 4 * 60 * 60_000, 12 * 60 * 60_000] as const;
export const RETRO_MAX_AUTO_PER_FLOW_PER_DAY = 2;
export const RETRO_MAX_AUTO_GLOBAL_PER_DAY = 6;
export const RETRO_TICK_INTERVAL_MS = 15 * 60_000;
export const RETRO_HISTORY_LOOKBACK_LIMIT = 12;

// Context pruning and budget ceilings (D2=A)
export const RETRO_TOTAL_EVIDENCE_CHARS_BUDGET = 24_000;
export const RETRO_FLOW_DEF_CHARS_BUDGET = 6_000;
export const RETRO_RUNS_CHARS_BUDGET = 11_000;
export const RETRO_PER_RUN_CHARS_BUDGET = 3_200;
export const RETRO_TOOLS_CHARS_BUDGET = 3_500;
export const RETRO_STATS_CHARS_BUDGET = 1_500;
export const RETRO_MAX_ANALYZED_FAILURES = 3;

export type FlowRetrospectiveTriggerReason =
  | 'consecutive_failures'
  | 'window_failure_rate'
  | 'sustained_transient'
  | 'manual';

export type FlowSuggestionStatus = 'pending' | 'applied' | 'rolled_back' | 'dismissed' | 'handed_off' | 'superseded';

export type FlowSuggestionSupersededReason =
  | 'flow_version_changed'
  | 'replaced_by_newer'
  | 'self_recovered'
  | 'flow_archived';

export type FlowSuggestionActionHint =
  | 'apply_patch'
  | 'open_browser_profile'
  | 'open_model_settings'
  | 'open_mcp_settings'
  | 'handoff_bot';

export interface FlowRetrospectiveEvidenceItem {
  runId: string;
  stepId?: string;
  stepLabel?: string;
  errorCode?: string;
  detail: string;
}

export interface FlowRetrospectiveRecommendation {
  title: string;
  detail: string;
  actionHint?: FlowSuggestionActionHint;
}

export interface FlowRetrospectiveProposedPatch {
  summary: string;
  definitionPatch?: Data;
  ops?: FlowGraphOp[];
  diffItems: FlowOptimizationDiffItem[];
  changedCount: number;
}

export interface FlowRetrospectiveRepairContext {
  browserProfileKey?: string;
  browserProfileName?: string;
  browserDomain?: string;
  settingsRoute?: 'settings/models' | 'settings/capabilities';
}

export interface FlowOptimizationSuggestion extends Item {
  id: string;
  version: number;
  flowId: string;
  flowName: string;
  baseFlowVersion: number;
  status: FlowSuggestionStatus;
  supersededReason?: FlowSuggestionSupersededReason;
  triggerReason: FlowRetrospectiveTriggerReason;
  failureSignature: string;
  analyzedRunIds: string[];
  failureCount: number;
  windowSize: number;
  diagnosisRunId?: string;
  rootCauseCategory: FlowOptimizationRootCauseCategory;
  secondaryCategories?: FlowOptimizationRootCauseCategory[];
  confidence: FlowOptimizationConfidence;
  title: string;
  summary: string;
  evidence: FlowRetrospectiveEvidenceItem[];
  recommendations: FlowRetrospectiveRecommendation[];
  proposedPatch?: FlowRetrospectiveProposedPatch;
  patchRejectedReasons?: string[];
  repairContext?: FlowRetrospectiveRepairContext;
  appliedFlowVersion?: number;
  appliedAt?: number;
  rolledBackFlowVersion?: number;
  rolledBackAt?: number;
  handedOffBotId?: string;
  handedOffSessionId?: string;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
}

export interface FlowRetrospectiveState extends Item {
  id: string; // flowId
  flowId: string;
  version: number;
  lastEvaluatedRunId?: string;
  lastEvaluatedRunCreatedAt?: number;
  lastAnalyzedVersion?: number;
  lastAnalyzedRunCreatedAt?: number;
  lastAnalyzedAt?: number;
  lastFailureSignature?: string;
  cooldownUntil?: number;
  dismissedSignatures?: Record<string, number>;
  consecutiveDiagFailures: number;
  backoffUntil?: number;
  autoRunsTodayDate?: string;
  autoRunsTodayCount?: number;
  updatedAt: number;
}

export interface RawRetrospectiveOutput {
  rootCauseCategory: FlowOptimizationRootCauseCategory;
  secondaryCategories?: FlowOptimizationRootCauseCategory[];
  confidence: FlowOptimizationConfidence;
  title: string;
  summary: string;
  evidence: Array<{
    runId: string;
    stepId?: string;
    detail: string;
  }>;
  recommendations: Array<{
    title: string;
    detail: string;
    actionHint?: FlowSuggestionActionHint;
  }>;
  proposedPatch?: {
    summary: string;
    definitionPatch?: Data;
    ops?: FlowGraphOp[];
  };
}

const categoryEnum = z.enum(['definition_design', 'external_dependency', 'model_routing']);
const confidenceEnum = z.enum(['high', 'medium', 'low']);
const actionHintEnum = z.enum([
  'apply_patch',
  'open_browser_profile',
  'open_model_settings',
  'open_mcp_settings',
  'handoff_bot',
]);

const patchOpSchema = z
  .object({
    op: z.enum(['add', 'update', 'remove', 'connect', 'disconnect', 'tidy']),
    ref: z.string().trim().min(1).max(120).optional(),
    id: z.string().trim().min(1).max(120).optional(),
    stepId: z.string().trim().min(1).max(120).optional(),
    kind: z.enum(['instruction', 'object_call', 'tool', 'condition', 'approval', 'flow_call']).optional(),
    title: z.string().trim().min(1).max(120).optional(),
    instruction: z.string().trim().min(1).max(4000).optional(),
    required: z.boolean().optional(),
    targetBotId: z.string().trim().min(1).max(200).optional(),
    targetFlowId: z.string().trim().min(1).max(200).optional(),
    toolName: z.string().trim().min(1).max(200).optional(),
    repeatable: z.boolean().optional(),
    conditionExpr: z.string().trim().min(1).max(1000).optional(),
    approvalPrompt: z.string().trim().min(1).max(1000).optional(),
    answerSpec: z.string().trim().min(1).max(2000).optional(),
    maxIterations: z.number().int().min(1).max(10).optional(),
    patch: z.record(z.string(), z.unknown()).optional(),
    edgeId: z.string().trim().min(1).max(180).optional(),
    from: z.string().trim().min(1).max(120).optional(),
    to: z.string().trim().min(1).max(120).optional(),
    branch: z.enum(['yes', 'no']).optional(),
  })
  .passthrough();

const rawOutputSchema = z.object({
  rootCauseCategory: categoryEnum,
  secondaryCategories: z.array(categoryEnum).max(2).optional(),
  confidence: confidenceEnum.default('medium'),
  title: z.string().trim().min(1).max(180),
  summary: z.string().trim().min(1).max(800),
  evidence: z
    .array(
      z.object({
        runId: z.string().trim().min(1).max(200),
        stepId: z.string().trim().min(1).max(120).optional(),
        detail: z.string().trim().min(1).max(240),
      }),
    )
    .max(6)
    .default([]),
  recommendations: z
    .array(
      z.object({
        title: z.string().trim().min(1).max(160),
        detail: z.string().trim().min(1).max(400),
        actionHint: actionHintEnum.optional(),
      }),
    )
    .min(1)
    .max(4),
  proposedPatch: z
    .object({
      summary: z.string().trim().min(1).max(280),
      definitionPatch: z.record(z.string(), z.unknown()).optional(),
      ops: z.array(patchOpSchema).max(20).optional(),
    })
    .optional(),
});

/** Computes a compact deterministic signature for a set of failure traits on a Flow version. */
export function computeFailureSignature(params: {
  flowVersion: number;
  failingStepIds: readonly string[];
  errorCodes: readonly string[];
  guardFlags: readonly string[];
}): string {
  const stepIds = [...new Set(params.failingStepIds.map((s) => s.trim()).filter(Boolean))].sort();
  const codes = [...new Set(params.errorCodes.map((s) => s.trim().toUpperCase()).filter(Boolean))].sort();
  const flags = [...new Set(params.guardFlags.map((s) => s.trim().toLowerCase()).filter(Boolean))].sort();
  return digest([params.flowVersion, stepIds, codes, flags]).slice(0, 16);
}

/** Formats local YYYY-MM-DD for per-day automatic diagnosis quota tracking. */
export function localDateKey(nowMs: number): string {
  const d = new Date(nowMs);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** Returns exponential backoff duration for failed background diagnostic runs. */
export function retrospectiveBackoffMs(consecutiveFailures: number): number {
  const idx = Math.max(0, Math.min(RETRO_FAILURE_BACKOFF_MS.length - 1, consecutiveFailures - 1));
  return RETRO_FAILURE_BACKOFF_MS[idx] ?? RETRO_FAILURE_BACKOFF_MS[RETRO_FAILURE_BACKOFF_MS.length - 1];
}

/**
 * Extracts and validates the structured JSON object from a single-shot diagnostic LLM response.
 * Returns undefined when the response cannot be parsed or fails schema validation.
 */
export function parseRetrospectiveOutput(rawText: string): RawRetrospectiveOutput | undefined {
  const trimmed = rawText.trim();
  if (!trimmed) return undefined;

  let candidate = trimmed;
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fence?.[1]) {
    candidate = fence[1].trim();
  } else {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start !== -1 && end > start) {
      candidate = trimmed.slice(start, end + 1);
    }
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    return undefined;
  }

  const checked = rawOutputSchema.safeParse(parsed);
  if (!checked.success) return undefined;

  const data = checked.data;
  const secondaryCategories = data.secondaryCategories?.filter((c) => c !== data.rootCauseCategory);
  return {
    rootCauseCategory: data.rootCauseCategory,
    ...(secondaryCategories && secondaryCategories.length > 0 ? { secondaryCategories } : {}),
    confidence: data.confidence,
    title: data.title.slice(0, 140),
    summary: data.summary.slice(0, 500),
    evidence: data.evidence.map((e) => ({
      runId: e.runId,
      ...(e.stepId ? { stepId: e.stepId } : {}),
      detail: e.detail.slice(0, 200),
    })),
    recommendations: data.recommendations.map((r) => ({
      title: r.title.slice(0, 140),
      detail: r.detail.slice(0, 320),
      ...(r.actionHint ? { actionHint: r.actionHint } : {}),
    })),
    ...(data.proposedPatch
      ? {
          proposedPatch: {
            summary: data.proposedPatch.summary.slice(0, 240),
            ...(data.proposedPatch.definitionPatch ? { definitionPatch: data.proposedPatch.definitionPatch } : {}),
            ...(data.proposedPatch.ops ? { ops: data.proposedPatch.ops as FlowGraphOp[] } : {}),
          },
        }
      : {}),
  };
}
