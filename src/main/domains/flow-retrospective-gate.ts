/**
 * Pure zero-token deterministic trigger gate and Stage A fast-path classifier
 * for cumulative Flow failure retrospective.
 */

import { translateForShared, type SupportedLocale } from '@tidehand/i18n';
import type { Run } from '../../shared/host';
import type { Flow } from './flows';
import {
  computeFailureSignature,
  localDateKey,
  RETRO_CONSECUTIVE_FAILURE_THRESHOLD,
  RETRO_MAX_ANALYZED_FAILURES,
  RETRO_MAX_AUTO_GLOBAL_PER_DAY,
  RETRO_MAX_AUTO_PER_FLOW_PER_DAY,
  RETRO_NEW_SIGNATURE_MIN_GAP_MS,
  RETRO_SELF_RECOVERY_SUCCESS_STREAK,
  RETRO_SUSTAINED_TRANSIENT_THRESHOLD,
  RETRO_SUSTAINED_TRANSIENT_WINDOW_MS,
  RETRO_WINDOW_FAILURE_THRESHOLD,
  RETRO_WINDOW_MAX_AGE_MS,
  RETRO_WINDOW_SIZE,
  type FlowOptimizationSuggestion,
  type FlowRetrospectiveEvidenceItem,
  type FlowRetrospectiveRecommendation,
  type FlowRetrospectiveRepairContext,
  type FlowRetrospectiveState,
  type FlowRetrospectiveTriggerReason,
} from './flow-retrospective-model';

export type ClassifiedFlowRunKind =
  | 'excluded_cancelled'
  | 'excluded_neutral'
  | 'excluded_dismissed'
  | 'excluded_host_interrupt'
  | 'transient_noise'
  | 'qualifying_failure'
  | 'qualifying_success';

export interface ClassifiedFlowRun {
  run: Run;
  kind: ClassifiedFlowRunKind;
  failingStepIds: string[];
  errorCodes: string[];
  guardFlags: string[];
}

export interface FlowRetrospectiveGateInput {
  flow: Flow;
  /** Runs for this flow sorted newest-first, already excluding `flow_retrospective` triggers. */
  recentRuns: readonly Run[];
  state: FlowRetrospectiveState;
  pendingSuggestion?: FlowOptimizationSuggestion;
  /** Run IDs explicitly dismissed via Unified Inbox or prior dismissed suggestions. */
  dismissedRunIds: ReadonlySet<string>;
  /** Number of automatic retrospective LLM runs already queued today across the entire host. */
  globalAutoRunsToday: number;
  hasInFlightForFlow: boolean;
  hasGlobalInFlight: boolean;
  nowMs: number;
}

export type FlowRetrospectiveGateDecision =
  | {
      eligible: false;
      reason:
        | 'flow_archived'
        | 'in_flight'
        | 'global_busy'
        | 'backoff'
        | 'daily_flow_cap'
        | 'daily_global_cap'
        | 'threshold_not_met'
        | 'no_new_failure_evidence'
        | 'cooldown'
        | 'signature_dismissed'
        | 'duplicate_pending_signature';
      selfRecovered?: boolean;
    }
  | {
      eligible: true;
      triggerReason: FlowRetrospectiveTriggerReason;
      failureSignature: string;
      triggeringRuns: Run[];
      baselineSuccessRun?: Run;
      failureCount: number;
      windowSize: number;
      latestFailureCreatedAt: number;
    };

export interface StageAFastPathResult {
  rootCauseCategory: 'definition_design' | 'external_dependency';
  confidence: 'high';
  title: string;
  summary: string;
  evidence: FlowRetrospectiveEvidenceItem[];
  recommendations: FlowRetrospectiveRecommendation[];
  repairContext?: FlowRetrospectiveRepairContext;
}

const TRANSIENT_ERROR_RE =
  /\b(?:429|502|503|504|rate[_ -]?limit(?:ed)?|too many requests|quota[_ -]?exceeded|overloaded|bad gateway|service unavailable|gateway timeout|temporarily unavailable|econnreset|etimedout|enotfound|eai_again|socket hang up|tls handshake|fetch failed|i\/o timeout|connection reset)\b/i;

const PERSISTENT_STEP_ERROR_RE =
  /\b(?:MCP_TOOL_ERROR|FLOW_STEP_ALREADY_STARTED|FLOW_REQUIRED_STEP_NOT_RUN|FLOW_DEFINITION_CHANGED|TOOL_NOT_FOUND|TOOL_APPROVAL_DENIED|TOOL_PERMISSION_REQUIRED|RESOURCE_OUT_OF_SCOPE|UNATTENDED_ACTION_BLOCKED|INVALID_FLOW_INPUT|INVALID_DIRECTORY|MODEL_AUTH_FAILED|validation_error|-32602)\b/i;

const HOST_INTERRUPT_CODES = new Set(['HOST_RESTARTED', 'APP_QUIT', 'EXECUTION_CANCELLED', 'PROCESS_EXITED']);

/** Checks whether a Flow run belongs to the Flow's current semantic definition version. */
export function isRunOnCurrentFlowVersion(run: Run, flow: Flow): boolean {
  const defVer = run.result?.definitionVersion;
  if (typeof defVer === 'number') {
    return defVer === flow.version;
  }
  return run.createdAt >= flow.updatedAt;
}

function collectRunFailureTraits(run: Run): {
  failingStepIds: string[];
  errorCodes: string[];
  guardFlags: string[];
  combinedErrorText: string;
} {
  const failingStepIds: string[] = [];
  const errorCodes: string[] = [];
  const guardFlags: string[] = [];
  const errorTexts: string[] = [];

  if (run.error) {
    errorCodes.push(run.error);
    errorTexts.push(run.error);
  }
  if (run.errorDetail?.reason) errorTexts.push(run.errorDetail.reason);
  if (run.errorDetail?.protocolMessage) errorTexts.push(run.errorDetail.protocolMessage);
  if (typeof run.errorDetail?.protocolCode === 'number') {
    errorCodes.push(String(run.errorDetail.protocolCode));
    errorTexts.push(String(run.errorDetail.protocolCode));
  }

  if (run.result?.browserAuthRequired) {
    const auth = run.result.browserAuthRequired as { domain?: string; profileKey?: string };
    guardFlags.push(`browser_auth:${auth.profileKey ?? 'default'}:${auth.domain ?? ''}`);
    errorCodes.push('BROWSER_AUTH_REQUIRED');
  }
  if (run.result?.unattendedBlocked) {
    const blocked = run.result.unattendedBlocked as { toolName?: string; domain?: string };
    guardFlags.push(`unattended_blocked:${blocked.toolName ?? ''}`);
    errorCodes.push('UNATTENDED_ACTION_BLOCKED');
  }

  const stepResults = run.result?.stepResults as
    | Record<string, { status?: string; required?: boolean; error?: string }>
    | undefined;
  if (stepResults && typeof stepResults === 'object') {
    for (const [stepId, entry] of Object.entries(stepResults)) {
      if (entry && entry.status && entry.status !== 'succeeded' && entry.status !== 'skipped') {
        failingStepIds.push(stepId);
        if (entry.error) {
          errorCodes.push(entry.error);
          errorTexts.push(entry.error);
        }
      }
    }
  }

  if (Array.isArray(run.steps)) {
    for (const step of run.steps) {
      if (step.status === 'failed' || step.status === 'unknown') {
        if (step.error) {
          errorCodes.push(step.error);
          errorTexts.push(step.error);
        }
        if (step.errorDetail) errorTexts.push(step.errorDetail);
      }
    }
  }

  return {
    failingStepIds: [...new Set(failingStepIds)].sort(),
    errorCodes: [...new Set(errorCodes)].sort(),
    guardFlags: [...new Set(guardFlags)].sort(),
    combinedErrorText: errorTexts.join(' | '),
  };
}

/** Deterministically classifies a single Flow run for cumulative failure gating. */
export function classifyFlowRun(run: Run, dismissedRunIds: ReadonlySet<string>): ClassifiedFlowRun {
  const traits = collectRunFailureTraits(run);
  const base = {
    run,
    failingStepIds: traits.failingStepIds,
    errorCodes: traits.errorCodes,
    guardFlags: traits.guardFlags,
  };

  if (run.status === 'cancelled') {
    return { ...base, kind: 'excluded_cancelled' };
  }

  const hasBrowserAuth = Boolean(run.result?.browserAuthRequired);
  const hasUnattended = Boolean(run.result?.unattendedBlocked);

  if (!hasBrowserAuth && !hasUnattended && (run.result?.preRunSkipped === true || run.result?.noUpdate === true)) {
    return { ...base, kind: 'excluded_neutral' };
  }

  const isFailedStatus = run.status === 'failed' || run.status === 'partial' || run.status === 'interrupted';

  if (run.status === 'succeeded' && !hasBrowserAuth && !hasUnattended) {
    return { ...base, kind: 'qualifying_success' };
  }

  if (!isFailedStatus && !hasBrowserAuth && !hasUnattended) {
    return { ...base, kind: 'excluded_neutral' };
  }

  if (
    run.status === 'interrupted' &&
    run.error &&
    HOST_INTERRUPT_CODES.has(run.error) &&
    !hasBrowserAuth &&
    !hasUnattended
  ) {
    return { ...base, kind: 'excluded_host_interrupt' };
  }

  if (dismissedRunIds.has(run.id)) {
    return { ...base, kind: 'excluded_dismissed' };
  }

  // Pure transient external/upstream rate-limit or network noise without persistent step/guardrail errors.
  const hasPersistentSignal =
    hasBrowserAuth ||
    hasUnattended ||
    PERSISTENT_STEP_ERROR_RE.test(traits.combinedErrorText) ||
    traits.errorCodes.some((c) => PERSISTENT_STEP_ERROR_RE.test(c));
  if (!hasPersistentSignal && TRANSIENT_ERROR_RE.test(traits.combinedErrorText)) {
    return { ...base, kind: 'transient_noise' };
  }

  return { ...base, kind: 'qualifying_failure' };
}

/**
 * Checks if the Flow has self-recovered on its current version (2 consecutive qualifying successes
 * with no failures since the pending suggestion was created).
 */
export function hasFlowSelfRecovered(
  classifiedVersionRuns: readonly ClassifiedFlowRun[],
  pendingSuggestion: FlowOptimizationSuggestion | undefined,
): boolean {
  if (!pendingSuggestion || pendingSuggestion.status !== 'pending') return false;
  let consecutiveSuccesses = 0;
  for (const item of classifiedVersionRuns) {
    if (
      item.kind === 'excluded_cancelled' ||
      item.kind === 'excluded_neutral' ||
      item.kind === 'excluded_host_interrupt'
    ) {
      continue;
    }
    if (item.kind === 'qualifying_success') {
      if (item.run.createdAt >= pendingSuggestion.createdAt) {
        consecutiveSuccesses += 1;
        if (consecutiveSuccesses >= RETRO_SELF_RECOVERY_SUCCESS_STREAK) return true;
      }
      continue;
    }
    break;
  }
  return false;
}

/** Evaluates all deterministic zero-token gates before enqueueing a background diagnostic run. */
export function evaluateFlowRetrospectiveGate(input: FlowRetrospectiveGateInput): FlowRetrospectiveGateDecision {
  const { flow, state, pendingSuggestion, dismissedRunIds, nowMs } = input;
  if (flow.archived) return { eligible: false, reason: 'flow_archived' };
  if (input.hasInFlightForFlow) return { eligible: false, reason: 'in_flight' };
  if (input.hasGlobalInFlight) return { eligible: false, reason: 'global_busy' };

  const versionRuns = input.recentRuns
    .filter(
      (run) =>
        run.request.trigger !== 'flow_retrospective' &&
        run.request.trigger !== 'flow_builder' &&
        isRunOnCurrentFlowVersion(run, flow),
    )
    .sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));

  const classified = versionRuns.map((run) => classifyFlowRun(run, dismissedRunIds));

  const selfRecovered = hasFlowSelfRecovered(classified, pendingSuggestion);
  if (selfRecovered) {
    return { eligible: false, reason: 'threshold_not_met', selfRecovered: true };
  }

  // Diagnostic failure exponential backoff applies only within the same version.
  const sameVersionAnalyzed = state.lastAnalyzedVersion === flow.version;
  if (sameVersionAnalyzed && state.backoffUntil && nowMs < state.backoffUntil) {
    return { eligible: false, reason: 'backoff' };
  }

  // Daily auto-run caps.
  const today = localDateKey(nowMs);
  const flowRunsToday = state.autoRunsTodayDate === today ? (state.autoRunsTodayCount ?? 0) : 0;
  if (flowRunsToday >= RETRO_MAX_AUTO_PER_FLOW_PER_DAY) {
    return { eligible: false, reason: 'daily_flow_cap' };
  }
  if (input.globalAutoRunsToday >= RETRO_MAX_AUTO_GLOBAL_PER_DAY) {
    return { eligible: false, reason: 'daily_global_cap' };
  }

  // Effective runs for T1 (consecutive) & T2 (sliding window): drop neutral, cancelled, host interrupt, dismissed, and transient noise.
  const effectiveRuns = classified.filter((c) => c.kind === 'qualifying_failure' || c.kind === 'qualifying_success');

  // Rule T1: Consecutive qualifying failures >= 2
  const consecutiveFailures: ClassifiedFlowRun[] = [];
  for (const item of effectiveRuns) {
    if (item.kind === 'qualifying_failure') consecutiveFailures.push(item);
    else break;
  }

  // Rule T2: Sliding window — >= 3 qualifying failures within last 5 effective runs inside 7 days
  const windowCutoff = nowMs - RETRO_WINDOW_MAX_AGE_MS;
  const recentWindow = effectiveRuns.filter((item) => item.run.createdAt >= windowCutoff).slice(0, RETRO_WINDOW_SIZE);
  const windowFailures = recentWindow.filter((item) => item.kind === 'qualifying_failure');

  // Rule T3: Sustained transient escalation — >= 5 consecutive transient_noise within 24h with 0 qualifying_success in between
  const transientCutoff = nowMs - RETRO_SUSTAINED_TRANSIENT_WINDOW_MS;
  const consecutiveTransients: ClassifiedFlowRun[] = [];
  for (const item of classified) {
    if (
      item.kind === 'excluded_cancelled' ||
      item.kind === 'excluded_neutral' ||
      item.kind === 'excluded_host_interrupt' ||
      item.kind === 'excluded_dismissed'
    ) {
      continue;
    }
    if (item.kind === 'transient_noise' && item.run.createdAt >= transientCutoff) {
      consecutiveTransients.push(item);
      continue;
    }
    break;
  }

  let triggerReason: FlowRetrospectiveTriggerReason | undefined;
  let triggeringClassified: ClassifiedFlowRun[] = [];
  let failureCount = 0;
  let windowSize = 0;

  if (consecutiveFailures.length >= RETRO_CONSECUTIVE_FAILURE_THRESHOLD) {
    triggerReason = 'consecutive_failures';
    triggeringClassified = consecutiveFailures.slice(0, RETRO_MAX_ANALYZED_FAILURES);
    failureCount = consecutiveFailures.length;
    windowSize = consecutiveFailures.length;
  } else if (windowFailures.length >= RETRO_WINDOW_FAILURE_THRESHOLD) {
    triggerReason = 'window_failure_rate';
    triggeringClassified = windowFailures.slice(0, RETRO_MAX_ANALYZED_FAILURES);
    failureCount = windowFailures.length;
    windowSize = recentWindow.length;
  } else if (consecutiveTransients.length >= RETRO_SUSTAINED_TRANSIENT_THRESHOLD) {
    triggerReason = 'sustained_transient';
    triggeringClassified = consecutiveTransients.slice(0, RETRO_MAX_ANALYZED_FAILURES);
    failureCount = consecutiveTransients.length;
    windowSize = consecutiveTransients.length;
  } else {
    return { eligible: false, reason: 'threshold_not_met' };
  }

  const latestFailureCreatedAt = triggeringClassified[0]!.run.createdAt;

  // Minimum new evidence guard (same version).
  if (
    sameVersionAnalyzed &&
    typeof state.lastAnalyzedRunCreatedAt === 'number' &&
    latestFailureCreatedAt <= state.lastAnalyzedRunCreatedAt
  ) {
    return { eligible: false, reason: 'no_new_failure_evidence' };
  }

  const failureSignature = computeFailureSignature({
    flowVersion: flow.version,
    failingStepIds: triggeringClassified.flatMap((c) => c.failingStepIds),
    errorCodes: triggeringClassified.flatMap((c) => c.errorCodes),
    guardFlags: triggeringClassified.flatMap((c) => c.guardFlags),
  });

  // 7-day silence for explicitly dismissed signature on the same version.
  const dismissedUntil = state.dismissedSignatures?.[failureSignature];
  if (sameVersionAnalyzed && typeof dismissedUntil === 'number' && nowMs < dismissedUntil) {
    return { eligible: false, reason: 'signature_dismissed' };
  }

  // Avoid duplicate pending suggestion with identical signature.
  if (
    pendingSuggestion &&
    pendingSuggestion.status === 'pending' &&
    pendingSuggestion.baseFlowVersion === flow.version &&
    pendingSuggestion.failureSignature === failureSignature
  ) {
    return { eligible: false, reason: 'duplicate_pending_signature' };
  }

  // Cooldown within same version: 6h for same signature, or 1h minimum gap for a distinct signature.
  if (sameVersionAnalyzed && typeof state.cooldownUntil === 'number' && nowMs < state.cooldownUntil) {
    const isDistinctSignature = Boolean(state.lastFailureSignature && state.lastFailureSignature !== failureSignature);
    const elapsedSinceLast = typeof state.lastAnalyzedAt === 'number' ? nowMs - state.lastAnalyzedAt : Infinity;
    if (!isDistinctSignature || elapsedSinceLast < RETRO_NEW_SIGNATURE_MIN_GAP_MS) {
      return { eligible: false, reason: 'cooldown' };
    }
  }

  const baselineSuccessRun = effectiveRuns.find((c) => c.kind === 'qualifying_success')?.run;

  return {
    eligible: true,
    triggerReason,
    failureSignature,
    triggeringRuns: triggeringClassified.map((c) => c.run),
    ...(baselineSuccessRun ? { baselineSuccessRun } : {}),
    failureCount,
    windowSize,
    latestFailureCreatedAt,
  };
}

export interface StageAEnvironmentCheck {
  /** Returns true when a referenced bot exists and is not archived. */
  isBotActive: (botId: string) => boolean;
  /** Returns true when a referenced sub-flow exists and is not archived. */
  isFlowActive: (flowId: string) => boolean;
  /** Returns server status for a bound MCP tool name, if the tool looks like an MCP tool. */
  lookupBoundToolStatus: (toolName: string) => {
    exists: boolean;
    serverName?: string;
    serverDisabled?: boolean;
  };
  /**
   * Non-blocking workspace directory availability result (populated via async FS guard).
   * Returns `false` when confirmed missing, `true` when confirmed directory, or `undefined` when unknown.
   */
  workspacePathExists?: (workspacePath: string) => boolean | undefined;
  /** User language preference. */
  language: SupportedLocale;
}

/**
 * Stage A deterministic zero-token fast path for unambiguous host-local environment faults:
 * 1. Repeated identical browser login wall (`browserAuthRequired`)
 * 2. Missing local workspace directory, archived target BOT/Flow, or disabled bound MCP server
 */
export function evaluateStageAFastPath(
  flow: Flow,
  triggeringRuns: readonly Run[],
  env: StageAEnvironmentCheck,
): StageAFastPathResult | undefined {
  if (triggeringRuns.length === 0) return undefined;
  const t = translateForShared(env.language);

  // Case A1: 100% of triggering runs hit `browserAuthRequired` on the same profile + domain.
  const browserAuths = triggeringRuns.map(
    (run) =>
      run.result?.browserAuthRequired as
        | { profileKey?: string; profileName?: string; domain?: string; url?: string }
        | undefined,
  );
  if (browserAuths.every((auth) => Boolean(auth))) {
    const first = browserAuths[0]!;
    const key0 = first.profileKey ?? 'default';
    const domain0 = first.domain ?? '';
    const allSameTarget = browserAuths.every(
      (auth) => (auth?.profileKey ?? 'default') === key0 && (auth?.domain ?? '') === domain0,
    );
    if (allSameTarget) {
      const profileLabel = first.profileName || key0;
      const domainLabel = domain0 || t('domain.flowRetro.browserAuth.targetWebsite');
      return {
        rootCauseCategory: 'external_dependency',
        confidence: 'high',
        title: t('domain.flowRetro.browserAuth.title', { domain: domainLabel, profile: profileLabel }),
        summary: t('domain.flowRetro.browserAuth.summary', {
          count: triggeringRuns.length,
          domain: domainLabel,
        }),
        evidence: triggeringRuns.slice(0, 3).map((run) => ({
          runId: run.id,
          errorCode: 'BROWSER_AUTH_REQUIRED',
          detail: t('domain.flowRetro.browserAuth.evidence', { domain: domainLabel, profile: profileLabel }),
        })),
        recommendations: [
          {
            title: t('domain.flowRetro.browserAuth.recTitle', { profile: profileLabel }),
            detail: t('domain.flowRetro.browserAuth.recDetail', { profile: profileLabel, domain: domainLabel }),
            actionHint: 'open_browser_profile',
          },
        ],
        repairContext: {
          browserProfileKey: key0,
          browserProfileName: profileLabel,
          ...(domain0 ? { browserDomain: domain0 } : {}),
        },
      };
    }
  }

  // Case A2: Flow references a missing workspace directory on disk (non-blocking async probe cache).
  if (flow.workspacePath && env.workspacePathExists) {
    const dirOk = env.workspacePathExists(flow.workspacePath);
    if (dirOk === false) {
      return {
        rootCauseCategory: 'external_dependency',
        confidence: 'high',
        title: t('domain.flowRetro.missingWorkspace.title'),
        summary: t('domain.flowRetro.missingWorkspace.summary', { path: flow.workspacePath }),
        evidence: triggeringRuns.slice(0, 3).map((run) => ({
          runId: run.id,
          errorCode: run.error ?? 'INVALID_DIRECTORY',
          detail: t('domain.flowRetro.missingWorkspace.evidence', { path: flow.workspacePath ?? '' }),
        })),
        recommendations: [
          {
            title: t('domain.flowRetro.missingWorkspace.recTitle'),
            detail: t('domain.flowRetro.missingWorkspace.recDetail'),
            actionHint: 'handoff_bot',
          },
        ],
      };
    }
  }

  // Case A3: Flow step references a deleted/archived BOT or sub-Flow, or a disabled MCP tool server.
  for (const step of flow.steps) {
    const stepLabel = step.title || step.id;
    if (step.kind === 'object_call' && step.targetBotId && !env.isBotActive(step.targetBotId)) {
      return {
        rootCauseCategory: 'definition_design',
        confidence: 'high',
        title: t('domain.flowRetro.missingBot.title', { step: stepLabel }),
        summary: t('domain.flowRetro.missingBot.summary', { stepId: step.id, botId: step.targetBotId }),
        evidence: triggeringRuns.slice(0, 3).map((run) => ({
          runId: run.id,
          stepId: step.id,
          stepLabel,
          errorCode: run.error ?? 'BOT_NOT_FOUND',
          detail: t('domain.flowRetro.missingBot.evidence', { botId: step.targetBotId ?? '' }),
        })),
        recommendations: [
          {
            title: t('domain.flowRetro.missingBot.recTitle'),
            detail: t('domain.flowRetro.missingBot.recDetail', { step: stepLabel }),
            actionHint: 'handoff_bot',
          },
        ],
      };
    }

    if (step.kind === 'flow_call' && step.targetFlowId && !env.isFlowActive(step.targetFlowId)) {
      return {
        rootCauseCategory: 'definition_design',
        confidence: 'high',
        title: t('domain.flowRetro.missingSubFlow.title', { step: stepLabel }),
        summary: t('domain.flowRetro.missingSubFlow.summary', { stepId: step.id, flowId: step.targetFlowId }),
        evidence: triggeringRuns.slice(0, 3).map((run) => ({
          runId: run.id,
          stepId: step.id,
          stepLabel,
          errorCode: run.error ?? 'FLOW_NOT_FOUND',
          detail: t('domain.flowRetro.missingSubFlow.evidence', { flowId: step.targetFlowId ?? '' }),
        })),
        recommendations: [
          {
            title: t('domain.flowRetro.missingSubFlow.recTitle'),
            detail: t('domain.flowRetro.missingSubFlow.recDetail', { step: stepLabel }),
            actionHint: 'handoff_bot',
          },
        ],
      };
    }

    if (step.kind === 'tool' && step.toolName) {
      const status = env.lookupBoundToolStatus(step.toolName);
      if (status.serverDisabled) {
        const srv = status.serverName || step.toolName;
        return {
          rootCauseCategory: 'external_dependency',
          confidence: 'high',
          title: t('domain.flowRetro.disabledMcp.title', { step: stepLabel }),
          summary: t('domain.flowRetro.disabledMcp.summary', { server: srv, stepId: step.id }),
          evidence: triggeringRuns.slice(0, 3).map((run) => ({
            runId: run.id,
            stepId: step.id,
            stepLabel,
            errorCode: run.error ?? 'TOOL_NOT_AVAILABLE',
            detail: t('domain.flowRetro.disabledMcp.evidence', { server: srv }),
          })),
          recommendations: [
            {
              title: t('domain.flowRetro.disabledMcp.recTitle', { server: srv }),
              detail: t('domain.flowRetro.disabledMcp.recDetail'),
              actionHint: 'open_mcp_settings',
            },
          ],
          repairContext: {
            settingsRoute: 'settings/mcp',
          },
        };
      }
    }
  }

  return undefined;
}
