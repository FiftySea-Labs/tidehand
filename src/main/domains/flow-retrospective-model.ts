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
  settingsRoute?: 'settings/models' | 'settings/mcp' | 'settings/capabilities';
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

export type FlowRetrospectiveFailureReason =
  | 'run_failed'
  | 'empty_output'
  | 'invalid_json'
  | 'schema_validation_failed';

export interface FlowRetrospectiveLastFailure {
  at: number;
  reason: FlowRetrospectiveFailureReason;
  detail?: string;
  runId?: string;
  flowVersion: number;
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
  lastDiagFailedAt?: number;
  lastDiagFailureReason?: FlowRetrospectiveFailureReason;
  lastDiagFailureDetail?: string;
  lastDiagRunId?: string;
  lastDiagFlowVersion?: number;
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

const optionalNonEmptyString = z.preprocess(
  (value) => (typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined),
  z.string().min(1).optional(),
);

const optionalActionHint = z.preprocess((value) => {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return actionHintEnum.safeParse(trimmed).success ? trimmed : undefined;
}, actionHintEnum.optional());

function softTruncate(value: string, maxChars: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

const patchOpSchema = z
  .object({
    op: z.enum(['add', 'update', 'remove', 'connect', 'disconnect', 'tidy']),
    ref: z.string().trim().min(1).max(120).nullish(),
    id: z.string().trim().min(1).max(120).nullish(),
    stepId: z.string().trim().min(1).max(120).nullish(),
    kind: z.enum(['instruction', 'object_call', 'tool', 'condition', 'approval', 'flow_call', 'map']).nullish(),
    title: z.string().trim().min(1).max(120).nullish(),
    instruction: z.string().trim().min(1).max(4000).nullish(),
    required: z.boolean().nullish(),
    targetBotId: z.string().trim().min(1).max(200).nullish(),
    targetFlowId: z.string().trim().min(1).max(200).nullish(),
    toolName: z.string().trim().min(1).max(200).nullish(),
    repeatable: z.boolean().nullish(),
    conditionExpr: z.string().trim().min(1).max(1000).nullish(),
    approvalPrompt: z.string().trim().min(1).max(1000).nullish(),
    answerSpec: z.string().trim().min(1).max(2000).nullish(),
    maxIterations: z.number().int().min(1).max(10).nullish(),
    mapSource: z.record(z.string(), z.unknown()).nullish(),
    mapConcurrency: z.number().int().min(1).max(4).nullish(),
    mapMaxItems: z.number().int().min(1).max(50).nullish(),
    mapErrorPolicy: z.enum(['continue_on_error', 'fail_fast']).nullish(),
    mapItemRetries: z.number().int().min(0).max(2).nullish(),
    mapOutputKey: z.string().trim().min(1).max(40).nullish(),
    patch: z.record(z.string(), z.unknown()).nullish(),
    edgeId: z.string().trim().min(1).max(180).nullish(),
    from: z.string().trim().min(1).max(120).nullish(),
    to: z.string().trim().min(1).max(120).nullish(),
    branch: z.enum(['yes', 'no']).nullish(),
  })
  .passthrough();

const proposedPatchSchema = z.object({
  summary: z.string().trim().min(1),
  definitionPatch: z.record(z.string(), z.unknown()).nullish(),
  ops: z.array(patchOpSchema).nullish(),
});

const rawOutputSchema = z.object({
  rootCauseCategory: categoryEnum,
  secondaryCategories: z.array(categoryEnum).nullish(),
  confidence: z.preprocess((value) => (value == null ? undefined : value), confidenceEnum.default('medium')),
  title: z.string().trim().min(1),
  summary: z.string().trim().min(1),
  evidence: z
    .array(
      z.object({
        runId: z.string().trim().min(1).max(200),
        stepId: optionalNonEmptyString,
        detail: z.string().trim().min(1),
      }),
    )
    .nullish(),
  recommendations: z
    .array(
      z.object({
        title: z.string().trim().min(1),
        detail: z.string().trim().min(1),
        actionHint: optionalActionHint,
      }),
    )
    .min(1),
  // Validated separately so an empty `{}` or malformed patch degrades gracefully to advisory-only.
  proposedPatch: z.unknown().optional(),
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

export type RetrospectiveParseResult =
  | { ok: true; data: RawRetrospectiveOutput }
  | {
      ok: false;
      reason: 'empty_output' | 'invalid_json' | 'schema_validation_failed';
      detail: string;
    };

function stripNullFields(record: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(record)) {
    if (v !== null && v !== undefined) out[k] = v;
  }
  return out;
}

/**
 * Extracts and validates the structured JSON object from a single-shot diagnostic LLM response,
 * returning structured failure reasons for host logging and UI feedback when parsing fails.
 */
export function parseRetrospectiveOutputWithDiagnostics(rawText: string): RetrospectiveParseResult {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { ok: false, reason: 'empty_output', detail: 'Model returned an empty diagnostic response.' };
  }

  let parsed: unknown;
  let parsedDirectly = false;
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      parsed = JSON.parse(trimmed);
      parsedDirectly = true;
    } catch {
      // Fall back to fence / brace extraction below.
    }
  }

  if (!parsedDirectly) {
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

    try {
      parsed = JSON.parse(candidate);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'JSON parse error';
      return { ok: false, reason: 'invalid_json', detail: softTruncate(`Invalid diagnostic JSON: ${msg}`, 200) };
    }
  }

  const checked = rawOutputSchema.safeParse(parsed);
  if (!checked.success) {
    const summaryIssues = checked.error.issues
      .slice(0, 3)
      .map((issue) => `${issue.path.join('.') || 'root'}: ${issue.message}`)
      .join('; ');
    return {
      ok: false,
      reason: 'schema_validation_failed',
      detail: softTruncate(`Schema validation failed: ${summaryIssues || 'unexpected output shape'}`, 220),
    };
  }

  const data = checked.data;
  const secondaryCategories = [
    ...new Set((data.secondaryCategories ?? []).filter((c) => c !== data.rootCauseCategory)),
  ].slice(0, 2);
  const evidence = (data.evidence ?? []).slice(0, 6).map((e) => ({
    runId: e.runId,
    ...(e.stepId ? { stepId: softTruncate(e.stepId, 120) } : {}),
    detail: softTruncate(e.detail, 240),
  }));
  const recommendations = data.recommendations.slice(0, 4).map((r) => ({
    title: softTruncate(r.title, 140),
    detail: softTruncate(r.detail, 360),
    ...(r.actionHint ? { actionHint: r.actionHint } : {}),
  }));
  const parsedPatch =
    data.proposedPatch && typeof data.proposedPatch === 'object'
      ? proposedPatchSchema.safeParse(data.proposedPatch)
      : undefined;
  const validPatch = parsedPatch?.success ? parsedPatch.data : undefined;
  const normalizedOps = validPatch?.ops
    ? validPatch.ops.slice(0, 20).map((op) => stripNullFields(op as Record<string, unknown>) as FlowGraphOp)
    : undefined;

  return {
    ok: true,
    data: {
      rootCauseCategory: data.rootCauseCategory,
      ...(secondaryCategories.length > 0 ? { secondaryCategories } : {}),
      confidence: data.confidence,
      title: softTruncate(data.title, 140),
      summary: softTruncate(data.summary, 500),
      evidence,
      recommendations,
      ...(validPatch
        ? {
            proposedPatch: {
              summary: softTruncate(validPatch.summary, 240),
              ...(validPatch.definitionPatch ? { definitionPatch: validPatch.definitionPatch } : {}),
              ...(normalizedOps ? { ops: normalizedOps } : {}),
            },
          }
        : {}),
    },
  };
}

/**
 * Extracts and validates the structured JSON object from a single-shot diagnostic LLM response.
 * Returns undefined when the response cannot be parsed or fails schema validation.
 */
export function parseRetrospectiveOutput(rawText: string): RawRetrospectiveOutput | undefined {
  const result = parseRetrospectiveOutputWithDiagnostics(rawText);
  return result.ok ? result.data : undefined;
}
