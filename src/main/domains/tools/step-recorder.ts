import type { Data, Execution } from '../../../shared/host';
import { buildRedactedInputPreview, formatToolStepSummary } from '../../tools/redaction';
import { formatToolStepLabel } from '../../tools/step-labels';
import { crossTools } from './types';

export function isProjectMemoryCall(name: string, input: Data): boolean {
  return (
    name === 'project_memory_read' ||
    (name === 'run_shell' &&
      [input.command, input.cwd].some((value) => typeof value === 'string' && /\.tidehand[\\/]memory\b/iu.test(value)))
  );
}

// Defer the first event until the host selects the actual read or shell route.
// Never persist a memory command, file name or body in step previews.
export function createToolStepRecorder(
  execution: Execution,
  key: string,
  effectiveName: string,
  effectiveInput: Data,
  serverName?: string,
  toolName?: string,
) {
  const sensitiveRead = isProjectMemoryCall(effectiveName, effectiveInput);
  const startedAt = Date.now();
  const inputPreview = sensitiveRead ? undefined : buildRedactedInputPreview(effectiveInput);
  const baseStep = {
    id: key,
    kind: (sensitiveRead ? 'memory' : crossTools.has(effectiveName) ? 'child_run' : 'tool') as
      | 'memory'
      | 'tool'
      | 'child_run',
    name: effectiveName,
    label: formatToolStepLabel(effectiveName, sensitiveRead ? {} : effectiveInput, serverName, toolName),
    startedAt,
    summary: sensitiveRead ? undefined : formatToolStepSummary(effectiveName, effectiveInput),
    ...(inputPreview ? { inputPreview } : {}),
  };

  let started = false;
  const startStep = (memory = false) => {
    if (started) return;
    started = true;
    if (memory) {
      baseStep.name = 'project_memory_read';
      baseStep.label = formatToolStepLabel(baseStep.name, {});
    }
    execution.recordStep?.({ ...baseStep, status: 'running' });
  };
  if (!(sensitiveRead && effectiveName === 'run_shell')) startStep();

  return { baseStep, startStep };
}
