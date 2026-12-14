import { randomUUID } from 'node:crypto';
import type { Run, RunStepNote } from '../../shared/host';
import { shouldPreserveProseBeforeTool } from '../policy/step-narration-policy';

export type StepToolContext = { toolName: string; input?: Record<string, unknown> };

export function shouldSkipToolArchive(
  currentText: string | undefined,
  pendingBuffer: string,
  toolContext?: StepToolContext,
): boolean {
  if (!toolContext) return false;
  return shouldPreserveProseBeforeTool({
    toolName: toolContext.toolName,
    input: toolContext.input,
    text: (currentText ?? '') + pendingBuffer,
  });
}

const MAX_STEP_NOTE_CHARS = 4_000;
const MAX_STEP_NOTES_PER_RUN = 80;

/**
 * Computes normalized timing telemetry (queue delay, TTFT, total & generation duration,
 * and output throughput) for a settled or interrupted run.
 */
export function buildRunTiming(params: {
  run: Run;
  endedAt: number;
  sendIntentAt?: number;
  firstTokenAt?: number;
  usage?: Run['usage'];
}): Run['timing'] {
  const { run: runNow, endedAt, sendIntentAt, firstTokenAt, usage } = params;
  const started = runNow.startedAt ?? sendIntentAt ?? runNow.createdAt;
  const queuedMs = runNow.startedAt !== undefined ? Math.max(0, runNow.startedAt - runNow.createdAt) : undefined;
  const durationMs = Math.max(0, endedAt - started);
  const ttftMs =
    firstTokenAt !== undefined && sendIntentAt !== undefined && firstTokenAt >= sendIntentAt
      ? firstTokenAt - sendIntentAt
      : undefined;
  const generationMs = firstTokenAt !== undefined && endedAt >= firstTokenAt ? endedAt - firstTokenAt : undefined;
  const outTokens = (usage?.outputTokens ?? 0) + (usage?.reasoningTokens ?? 0);
  const tokensPerSec =
    generationMs !== undefined && generationMs >= 100 && outTokens > 0
      ? Math.round((outTokens / (generationMs / 1000)) * 10) / 10
      : undefined;
  return {
    ...(queuedMs !== undefined ? { queuedMs } : {}),
    ...(ttftMs !== undefined ? { ttftMs } : {}),
    durationMs,
    ...(generationMs !== undefined ? { generationMs } : {}),
    ...(tokensPerSec !== undefined ? { tokensPerSec } : {}),
  };
}

/**
 * Creates a bounded step-narration record anchored at the current tool step count
 * and appends it to the existing step-note window.
 */
export function appendStepNoteRecord(params: {
  existing: readonly RunStepNote[] | undefined;
  text: string;
  createdAt: number;
  afterStepCount: number;
}): { note: RunStepNote; stepNotes: RunStepNote[] } {
  const note: RunStepNote = {
    id: `note:${randomUUID()}`,
    text: params.text.slice(0, MAX_STEP_NOTE_CHARS),
    createdAt: params.createdAt,
    afterStepCount: params.afterStepCount,
  };
  const prev = params.existing ?? [];
  return {
    note,
    stepNotes: [...prev.slice(-(MAX_STEP_NOTES_PER_RUN - 1)), note],
  };
}

export function prepareStepNoteUpdate(params: {
  currentText: string;
  buffer: string;
  explicitText?: string;
  existing: readonly RunStepNote[] | undefined;
  stepCount: number;
  createdAt: number;
  isFollowUp: boolean;
}): {
  combined: string;
  shouldResetText: boolean;
  patch: Partial<Run>;
  payload: Record<string, unknown>;
} | null {
  const buffered = (params.currentText + params.buffer).trim();
  const shouldResetText = buffered.length > 0 || params.currentText.length > 0;
  const combined = buffered || (params.explicitText?.trim() ?? '');
  if (!combined) return null;
  const { note, stepNotes } = appendStepNoteRecord({
    existing: params.existing,
    text: combined,
    createdAt: params.createdAt,
    afterStepCount: params.stepCount,
  });
  return {
    combined,
    shouldResetText,
    patch: shouldResetText ? { text: '', stepNotes } : { stepNotes },
    payload: params.isFollowUp
      ? { ...(shouldResetText ? { resetText: true } : {}) }
      : { note, ...(shouldResetText ? { resetText: true } : {}) },
  };
}

/**
 * Resolves the settled final text and deduplicates the trailing step note when
 * a tool-only turn produced no post-tool prose and fell back to its last archived narration.
 */
export function resolveSettledTextAndStepNotes(params: {
  resultText: string | undefined;
  runText: string;
  lastArchivedNarration: string;
  stepNotes: readonly RunStepNote[] | undefined;
}): { text: string; stepNotes?: RunStepNote[] } {
  const rawFinalText = params.resultText ?? params.runText;
  const usedArchivedFallback = rawFinalText.trim().length === 0 && params.lastArchivedNarration.trim().length > 0;
  const finalText = rawFinalText.trim().length > 0 ? rawFinalText : params.lastArchivedNarration;

  if (
    params.stepNotes &&
    params.stepNotes.length > 0 &&
    (usedArchivedFallback ||
      (params.runText.trim().length === 0 &&
        params.lastArchivedNarration.trim().length > 0 &&
        finalText.trim() === params.lastArchivedNarration.trim()))
  ) {
    const lastNote = params.stepNotes[params.stepNotes.length - 1]!;
    const trimmedLastNote = lastNote.text.trim();
    const trimmedFinal = finalText.trim();
    if (trimmedLastNote === trimmedFinal || trimmedFinal.startsWith(trimmedLastNote)) {
      return { text: finalText, stepNotes: params.stepNotes.slice(0, -1) };
    }
  }
  return { text: finalText };
}
