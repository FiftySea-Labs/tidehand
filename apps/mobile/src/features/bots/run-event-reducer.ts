import { isTerminalRunStatus, isValidRunStatus, type FlowStepExecutionState } from '@tidehand/remote-protocol';
import type { MobileActiveRunStream, MobileRunErrorDetail } from './botChatStore';

/**
 * Pure reducer applying a single host run event (either live topic event or
 * replayed `runs.events` record) onto a mutable `MobileActiveRunStream`.
 */
export function applyRunEventToStream(
  current: MobileActiveRunStream,
  seq: number,
  type: string,
  payload: Record<string, unknown>,
  asErrorDetail: (raw: unknown) => MobileRunErrorDetail | undefined,
): void {
  current.lastSeq = Math.max(current.lastSeq, seq);

  if (type === 'delta' || type === 'run.delta') {
    const chunk =
      typeof payload.text === 'string' ? payload.text : typeof payload.delta === 'string' ? payload.delta : '';
    if (chunk) current.text += chunk;
    const reasoning = typeof payload.reasoning === 'string' ? payload.reasoning : '';
    if (reasoning) current.reasoningText += reasoning;
  } else if (type === 'reasoning_delta' || type === 'run.reasoning') {
    const reasoning = typeof payload.text === 'string' ? payload.text : '';
    if (reasoning) current.reasoningText += reasoning;
  } else if (type === 'step' || type === 'run.step' || type === 'tool_start' || type === 'tool_end') {
    const stepId =
      typeof payload.stepId === 'string' && payload.stepId.trim()
        ? payload.stepId.trim()
        : typeof payload.id === 'string' && payload.id.trim()
          ? payload.id.trim()
          : `step-${seq}`;
    const title =
      typeof payload.label === 'string' && payload.label.trim()
        ? payload.label.trim()
        : typeof payload.title === 'string' && payload.title.trim()
          ? payload.title.trim()
          : typeof payload.name === 'string' && payload.name.trim()
            ? payload.name.trim()
            : 'Step';
    const status =
      typeof payload.status === 'string' ? payload.status : type === 'tool_start' ? 'running' : 'confirmed';
    const summary =
      typeof payload.summary === 'string' && payload.summary.trim()
        ? payload.summary.trim()
        : typeof payload.error === 'string' && payload.error.trim()
          ? payload.error.trim()
          : undefined;
    const idx = current.steps.findIndex((s) => s.id === stepId);
    if (idx >= 0) current.steps[idx] = { id: stepId, title, status, summary };
    else current.steps.push({ id: stepId, title, status, summary });
  } else if (type === 'dag_steps' || type === 'run.dagSteps') {
    const nextStepResults = payload.stepResults;
    if (nextStepResults && typeof nextStepResults === 'object' && !Array.isArray(nextStepResults)) {
      current.stepResults = nextStepResults as Record<string, FlowStepExecutionState>;
    }
  } else if (type === 'ui_block' || type === 'run.uiBlock') {
    const candidate = payload.block ?? payload;
    if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
      const block = candidate as Record<string, unknown>;
      const blockId = typeof block.id === 'string' && block.id.length > 0 ? block.id : undefined;
      if (blockId) {
        const existingBlocks = current.uiBlocks ?? [];
        const idx = existingBlocks.findIndex((item) => item && typeof item === 'object' && item.id === blockId);
        current.uiBlocks =
          idx >= 0 ? existingBlocks.map((item, i) => (i === idx ? block : item)) : [...existingBlocks, block];
      }
    }
  } else if (type === 'settled' || type === 'run.settled') {
    current.status = typeof payload.status === 'string' ? payload.status : 'succeeded';
    if (typeof payload.text === 'string' && payload.text.length > current.text.length) {
      current.text = payload.text;
    }
    if (typeof payload.error === 'string' && payload.error.trim()) {
      current.error = payload.error.trim();
    }
    const detail = asErrorDetail(payload.errorDetail);
    if (detail) {
      current.errorDetail = detail;
    }
    current.endedAt = Date.now();
  } else if (
    type === 'run.status' ||
    type === 'preparing' ||
    type === 'started' ||
    type === 'waiting' ||
    type === 'resumed' ||
    type === 'cancelling' ||
    type === 'attempt_phase'
  ) {
    const candidate =
      payload.runStatus ??
      payload.status ??
      (type === 'started'
        ? 'running'
        : type === 'preparing'
          ? 'preparing'
          : type === 'cancelling'
            ? 'cancelling'
            : undefined);
    if (isValidRunStatus(candidate) && !isTerminalRunStatus(current.status)) {
      current.status = candidate;
    }
  }
}
