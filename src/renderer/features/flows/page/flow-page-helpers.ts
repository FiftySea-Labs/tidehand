import type { FlowStepExecutionState } from '../../../../shared/flow-graph';
import type { Run } from '../../../../shared/host';

export function buildExportFlowFileName(flowName: string): string {
  const slug = flowName.replace(/[^a-zA-Z0-9_-]+/g, '-').toLowerCase();
  return `${slug || 'flow'}.flow.json`;
}

export function computeActiveRunProgress(
  stepResults: Record<string, FlowStepExecutionState> | undefined,
  totalSteps: number,
): { done: number; total: number } {
  const total = Math.max(0, totalSteps);
  if (!stepResults) return { done: 0, total };
  let done = 0;
  for (const st of Object.values(stepResults)) {
    if (st.status === 'succeeded' || st.status === 'cached' || st.status === 'skipped') {
      done += 1;
    }
  }
  return { done, total };
}

export function hasFlowRetrospectiveCandidate(runs: readonly Run[], flowVersion: number): boolean {
  return runs.some(
    (run) =>
      (run.result?.definitionVersion ?? flowVersion) === flowVersion &&
      (run.status === 'failed' ||
        run.status === 'partial' ||
        run.status === 'interrupted' ||
        Boolean(run.result?.browserAuthRequired) ||
        Boolean(run.result?.unattendedBlocked)),
  );
}

export function formatFlowStepBackLabel(
  steps: readonly { id: string; title?: string; instruction: string }[],
  selectedStepId: string,
  fallbackLabel: string,
): string {
  const idx = steps.findIndex((step) => step.id === selectedStepId);
  if (idx < 0) return fallbackLabel;
  const step = steps[idx]!;
  return `${idx + 1}. ${step.title?.trim() || step.instruction}`;
}

export function needsRequiredFlowInputPrompt(
  inputFields: readonly { name: string; required?: boolean; defaultValue?: unknown }[],
  priorInput: Record<string, unknown> | undefined,
): boolean {
  return inputFields.some((field) => {
    if (!field.required) return false;
    const hasDefault = field.defaultValue !== undefined && field.defaultValue !== '';
    if (hasDefault) return false;
    const priorVal = priorInput?.[field.name];
    if (priorVal === undefined || priorVal === null || priorVal === '') return true;
    if (Array.isArray(priorVal) && priorVal.length === 0) return true;
    return false;
  });
}
