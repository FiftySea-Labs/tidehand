import {
  formatHostError,
  formatToolDenialSummary,
  formatToolLoopSummary,
  HOST_ERROR_CODE_PATTERN,
  type HostErrorDetails,
} from '@tidehand/i18n';
import type { Data, Run, RunErrorDetail } from '../../shared/host';
import { redactText } from '../diagnostics/redact';

export type LastFailedStepSummary = {
  label: string;
  error?: string;
  errorDetail?: string;
};

const MAX_COMPLETED_STEPS_FOR_WAKEUP = 8;

/**
 * Extracts up to `maxItems` sanitized labels of completed steps before failure
 * so parent BOTs know what work already succeeded prior to child run interruption.
 */
export function extractCompletedStepLabels(run?: Run, maxItems = MAX_COMPLETED_STEPS_FOR_WAKEUP): string[] {
  const steps = run?.steps;
  if (!steps?.length || maxItems <= 0) return [];
  const labels: string[] = [];
  for (const step of steps) {
    if (!step) continue;
    if (step.status !== 'confirmed' || step.error) continue;
    const rawLabel = (typeof step.label === 'string' && step.label.trim()) || step.name;
    const sanitized = redactText(rawLabel, { maxLength: 120 }).trim();
    if (!sanitized) continue;
    labels.push(sanitized);
    if (labels.length >= maxItems) break;
  }
  return labels;
}

/**
 * Extracts the latest failed step from a child run's bounded step list,
 * redacting any sensitive strings so it can safely cross BOT delegation boundaries.
 */
export function extractLastFailedStepSummary(run?: Run): LastFailedStepSummary | undefined {
  const steps = run?.steps;
  if (!steps?.length) return undefined;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const step = steps[i];
    if (!step) continue;
    if (step.status !== 'failed' && !step.error) continue;
    const rawLabel = (typeof step.label === 'string' && step.label.trim()) || step.name;
    const label = redactText(rawLabel, { maxLength: 120 });
    const error = typeof step.error === 'string' && step.error.trim() ? step.error.trim().slice(0, 80) : undefined;
    const errorDetail =
      typeof step.errorDetail === 'string' && step.errorDetail.trim()
        ? redactText(step.errorDetail.trim(), { maxLength: 200 })
        : undefined;
    return {
      label,
      ...(error ? { error } : {}),
      ...(errorDetail ? { errorDetail } : {}),
    };
  }
  return undefined;
}

/**
 * Formats a concise, redacted single-paragraph error summary for persisted
 * `delegation_result` system messages when a delegated run fails or is interrupted.
 */
export function formatDelegationSystemErrorSummary(error: string, errorDetail?: RunErrorDetail): string {
  const trimmed = error.trim();
  if (!trimmed) return '';
  if (!HOST_ERROR_CODE_PATTERN.test(trimmed)) {
    return redactText(trimmed, { maxLength: 800 });
  }
  const readable = formatHostError(trimmed, 'en', errorDetail as HostErrorDetails | undefined).message;
  const reason =
    typeof errorDetail?.reason === 'string' && errorDetail.reason.trim() && errorDetail.reason.trim() !== trimmed
      ? redactText(errorDetail.reason.trim(), { maxLength: 120 })
      : undefined;
  const toolLoop = formatToolLoopSummary(errorDetail?.toolLoop);
  const toolDenial = formatToolDenialSummary(errorDetail?.toolDenial);
  const tagParts = [trimmed, reason, toolLoop, toolDenial].filter((part): part is string => Boolean(part));
  return redactText(`${readable} [${tagParts.join(' · ')}]`, { maxLength: 800 });
}

/**
 * Formats a structured, redacted diagnostic block injected into the parent BOT's
 * wakeup instruction when an asynchronous background delegation does not succeed.
 */
export function formatChildRunFailureForWakeup(run: Run, fallbackError?: string): string {
  const error =
    (typeof run.error === 'string' && run.error.trim()) ||
    (typeof fallbackError === 'string' && fallbackError.trim()) ||
    undefined;
  const detail = run.errorDetail;
  const lines: string[] = [];

  if (error) {
    lines.push(`Error: ${redactText(error, { maxLength: 160 })}`);
    if (HOST_ERROR_CODE_PATTERN.test(error)) {
      lines.push(`Summary: ${formatHostError(error, 'en', detail as HostErrorDetails | undefined).message}`);
    }
  } else {
    lines.push(`Task ended with status: ${run.status}`);
  }

  if (detail?.reason?.trim() && detail.reason.trim() !== error) {
    lines.push(`Underlying reason: ${redactText(detail.reason.trim(), { maxLength: 256 })}`);
  }
  const toolLoopSummary = formatToolLoopSummary(detail?.toolLoop);
  if (toolLoopSummary) {
    lines.push(`Tool loop: ${redactText(toolLoopSummary, { maxLength: 180 })}`);
  }
  const toolDenialSummary = formatToolDenialSummary(detail?.toolDenial);
  if (toolDenialSummary) {
    lines.push(`Tool denial: ${redactText(toolDenialSummary, { maxLength: 180 })}`);
  }
  if (detail?.timeoutKind) {
    const secs =
      typeof detail.timeoutMs === 'number' && Number.isFinite(detail.timeoutMs) && detail.timeoutMs > 0
        ? ` (${Math.round(detail.timeoutMs / 1000)}s)`
        : '';
    lines.push(`Timeout: ${detail.timeoutKind}${secs}`);
  }
  if (detail?.protocolMessage?.trim()) {
    lines.push(`Protocol detail: ${redactText(detail.protocolMessage.trim(), { maxLength: 320 })}`);
  }

  const completedSteps = extractCompletedStepLabels(run);
  if (completedSteps.length > 0) {
    lines.push(`Completed steps before failure: ${completedSteps.join('; ')}`);
  }

  const lastFailedStep = extractLastFailedStepSummary(run);
  if (lastFailedStep) {
    const stepParts = [
      lastFailedStep.label,
      lastFailedStep.error ? `— ${lastFailedStep.error}` : undefined,
      lastFailedStep.errorDetail ? `(${lastFailedStep.errorDetail})` : undefined,
    ].filter(Boolean);
    lines.push(`Last failed step: ${stepParts.join(' ')}`);
  }

  if (run.needsVerification) {
    lines.push(
      'Side-effect warning: Earlier external actions may have occurred before interruption; verify external state before retrying.',
    );
  }

  const partialOutput = run.text?.trim();
  if (partialOutput) {
    lines.push('', 'Partial output:', redactText(partialOutput, { maxLength: 2000 }));
  }

  return lines.join('\n');
}

/**
 * Builds sanitized HostError details for synchronous `CHILD_RESULT_UNKNOWN`
 * failures so callers and diagnostic views see why the child run stopped.
 */
export function buildChildResultUnknownDetails(childRun: Run): Data {
  const detail = childRun.errorDetail;
  const lastFailedStep = extractLastFailedStepSummary(childRun);
  return {
    childRunId: childRun.id,
    needsVerification: true,
    ...(childRun.error ? { childError: childRun.error } : {}),
    ...(detail?.reason ? { reason: detail.reason } : {}),
    ...(detail?.toolLoop ? { toolLoop: detail.toolLoop } : {}),
    ...(detail?.toolDenial ? { toolDenial: detail.toolDenial } : {}),
    ...(detail?.protocolMessage ? { protocolMessage: detail.protocolMessage } : {}),
    ...(detail?.errRef ? { childErrRef: detail.errRef } : {}),
    ...(lastFailedStep ? { lastFailedStep } : {}),
  };
}
