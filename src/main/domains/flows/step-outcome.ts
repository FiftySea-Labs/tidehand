import type { PreparedRun } from '../../../shared/host';

const isFailureStepStatus = (status: string): boolean =>
  status === 'failed' || status === 'cancelled' || status === 'partial';

export function recordFlowStep(
  prepared: PreparedRun,
  stepId: string,
  required: boolean,
  status: string,
  error?: string,
) {
  const metadata = prepared.metadata ?? {};
  const results = {
    ...(metadata.stepResults as Record<string, { status: string; required: boolean; error?: string }> | undefined),
    [stepId]: { status, required, error },
  };
  const always = Array.isArray(metadata.requiredEffectSteps) ? (metadata.requiredEffectSteps as string[]) : [];
  const conditionalGroups = Array.isArray(metadata.conditionalEffectGroups)
    ? (metadata.conditionalEffectGroups as string[][])
    : [];
  const earlyExitRecorded = metadata.earlyExitRecorded === true;
  const failure = Object.values(results).find((result) => result.required && isFailureStepStatus(result.status));
  const partial = Object.values(results).find((result) => !result.required && isFailureStepStatus(result.status));
  const missingUnconditional = !earlyExitRecorded && always.some((id) => !Object.hasOwn(results, id));
  const missingConditionalGroup =
    !earlyExitRecorded &&
    conditionalGroups.some(
      (group) =>
        group.length > 0 &&
        !group.some((id) => results[id]?.status === 'succeeded' || results[id]?.status === 'skipped'),
    );
  const stepOutcome = failure
    ? { status: 'failed', error: failure.error ?? 'FLOW_STEP_FAILED' }
    : missingUnconditional || missingConditionalGroup
      ? { status: 'failed', error: 'FLOW_REQUIRED_STEP_NOT_RUN' }
      : partial
        ? { status: 'partial', error: partial.error ?? 'FLOW_STEP_FAILED' }
        : undefined;
  prepared.metadata = { ...metadata, stepResults: results, stepOutcome };
}

/**
 * Records a legitimate business early-exit (e.g. zero new items to process or upstream auth
 * wall reported via `flow_report_no_update`), clearing `FLOW_REQUIRED_STEP_NOT_RUN` for
 * unexecuted downstream steps while preserving any real required-step execution failure.
 */
export function markFlowEarlyExit(prepared: PreparedRun, reason?: string) {
  const metadata = prepared.metadata ?? {};
  const existing =
    (metadata.stepResults as Record<string, { status: string; required: boolean; error?: string }> | undefined) ?? {};
  const hasRealRequiredFailure = Object.values(existing).some(
    (result) => result.required && isFailureStepStatus(result.status),
  );
  if (hasRealRequiredFailure) {
    return;
  }
  const results = { ...existing };
  const always = Array.isArray(metadata.requiredEffectSteps) ? (metadata.requiredEffectSteps as string[]) : [];
  for (const stepId of always) {
    if (!Object.hasOwn(results, stepId)) {
      results[stepId] = { status: 'skipped', required: true, ...(reason ? { error: reason } : {}) };
    }
  }
  const conditionalGroups = Array.isArray(metadata.conditionalEffectGroups)
    ? (metadata.conditionalEffectGroups as string[][])
    : [];
  for (const group of conditionalGroups) {
    if (group.length > 0 && !group.some((stepId) => results[stepId]?.status === 'succeeded')) {
      for (const stepId of group) {
        if (!Object.hasOwn(results, stepId)) {
          results[stepId] = { status: 'skipped', required: true, ...(reason ? { error: reason } : {}) };
        }
      }
    }
  }
  const currentOutcome = metadata.stepOutcome as { status?: string; error?: string } | undefined;
  const nextOutcome = currentOutcome?.error === 'FLOW_REQUIRED_STEP_NOT_RUN' ? undefined : currentOutcome;
  prepared.metadata = {
    ...metadata,
    stepResults: results,
    stepOutcome: nextOutcome,
    earlyExitRecorded: true,
    ...(reason ? { earlyExitReason: reason } : {}),
  };
}
