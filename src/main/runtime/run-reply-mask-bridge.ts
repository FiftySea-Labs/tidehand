import { shouldHoldQuietStreamingStart } from '@tidehand/remote-protocol';
import type { Run } from '../../shared/host';

export function shouldHoldSilentAutomatedRunDelta(run: Run, type: 'delta' | 'reasoning_delta'): boolean {
  if (type !== 'delta' || run.request.input?.silentByDefault !== true) return false;
  const t = run.request.trigger;
  if (t !== 'schedule' && t !== 'proactive' && run.request.origin?.kind !== 'webhook') return false;
  return shouldHoldQuietStreamingStart(run.text ?? '');
}
import {
  buildSecretAutomaton,
  maskTextWithAutomaton,
  ReplyMaskLane,
  type ReplyMaskProvider,
} from '../policy/reply-mask';
import * as stepNotes from './step-notes';

export interface RunStreamMaskStep {
  readonly cappedText: string;
  readonly deltaText: string;
  readonly replace: boolean;
}

export interface RunReplyMaskController {
  readonly maskText: (input: string) => string;
  maskStructuredData: <T>(value: T) => T;
  flushReasoning: (rawChunk: string, final: boolean, prevLen: number) => RunStreamMaskStep | null;
  flushText: (rawChunk: string, final: boolean, prevLen: number) => RunStreamMaskStep | null;
  buildDeltaPayload: (isFollowUp: boolean, step: RunStreamMaskStep) => Record<string, unknown>;
  flushToRun: (params: {
    runId: string;
    final: boolean;
    rawText: string;
    rawReasoning: string;
    isFollowUp: boolean;
    getRun: (id: string) => Run | undefined;
    isTerminal: (status: Run['status']) => boolean;
    emitDelta: (
      id: string,
      type: 'delta' | 'reasoning_delta',
      patch: Partial<Run>,
      payload: Record<string, unknown>,
    ) => void;
  }) => void;
  prepareMaskedArchiveUpdate: (params: {
    current: Run;
    pendingBuffer: string;
    explicitText?: string;
    createdAt: number;
    isFollowUp: boolean;
  }) => ReturnType<typeof stepNotes.prepareStepNoteUpdate>;
  resetText: () => void;
  maskStepNotes: (notes: Run['stepNotes']) => Run['stepNotes'];
  resolveMaskedSettled: (params: {
    resultText: string | undefined;
    runText: string;
    lastArchivedNarration: string;
    stepNotes: Run['stepNotes'];
    resolver: (args: {
      resultText: string | undefined;
      runText: string;
      lastArchivedNarration: string;
      stepNotes: Run['stepNotes'];
    }) => { text: string; stepNotes?: Run['stepNotes'] };
  }) => { text: string; stepNotes?: Run['stepNotes'] };
}

export function resolveReplyMaskProvider(override?: ReplyMaskProvider): ReplyMaskProvider {
  if (override) return override;
  const staticAutomaton = buildSecretAutomaton([]);
  return {
    getAutomaton: () => staticAutomaton,
    maskText: (input: string) => maskTextWithAutomaton(staticAutomaton, input),
    createLane: () => new ReplyMaskLane(() => staticAutomaton),
  };
}

export function createRunReplyMaskController(provider: ReplyMaskProvider): RunReplyMaskController {
  const textLane = provider.createLane();
  const reasoningLane = provider.createLane();

  function stepLane(
    lane: ReplyMaskLane,
    rawChunk: string,
    final: boolean,
    prevLen: number,
    maxChars: number,
  ): RunStreamMaskStep | null {
    if (!rawChunk && !final) return null;
    const step = rawChunk ? lane.append(rawChunk) : null;
    const end = final ? lane.finish() : null;
    const replace = Boolean(step?.replace || end?.replace);
    const visible = (end ?? step)?.visibleText ?? lane.getVisibleText();
    const cappedText = visible.slice(0, maxChars);
    const deltaText = replace ? cappedText : cappedText.slice(prevLen);
    if (!replace && !deltaText) return null;
    return { cappedText, deltaText, replace };
  }

  const maskStepNotes = (notes: Run['stepNotes']): Run['stepNotes'] =>
    notes?.map((note) => ({ ...note, text: provider.maskText(note.text) }));

  function maskStructuredValue(value: unknown, depth: number): unknown {
    if (depth > 12 || value === null || value === undefined) return value;
    if (typeof value === 'string') return provider.maskText(value);
    if (typeof value !== 'object') return value;
    if (Array.isArray(value)) {
      let changed = false;
      const mapped = value.map((item) => {
        const next = maskStructuredValue(item, depth + 1);
        if (next !== item) changed = true;
        return next;
      });
      return changed ? mapped : value;
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
    const record = value as Record<string, unknown>;
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(record)) {
      const next = maskStructuredValue(v, depth + 1);
      if (next !== v) changed = true;
      out[k] = next;
    }
    return changed ? out : value;
  }

  return {
    maskText: provider.maskText,
    maskStructuredData: <T>(value: T): T => maskStructuredValue(value, 0) as T,
    flushReasoning: (rawChunk, final, prevLen) => stepLane(reasoningLane, rawChunk, final, prevLen, 512_000),
    flushText: (rawChunk, final, prevLen) => stepLane(textLane, rawChunk, final, prevLen, 2_000_000),
    buildDeltaPayload: (isFollowUp, step) =>
      isFollowUp ? {} : { text: step.deltaText, ...(step.replace ? { replace: true } : {}) },
    flushToRun({ runId, final, rawText, rawReasoning, isFollowUp, getRun, isTerminal, emitDelta }) {
      const current = getRun(runId);
      if (!current || isTerminal(current.status)) return;
      const rStep = stepLane(reasoningLane, rawReasoning, final, current.reasoning?.length ?? 0, 512_000);
      if (rStep) {
        emitDelta(
          runId,
          'reasoning_delta',
          { reasoning: rStep.cappedText },
          isFollowUp ? {} : { text: rStep.deltaText, ...(rStep.replace ? { replace: true } : {}) },
        );
      }
      const refreshed = getRun(runId);
      const tStep =
        refreshed && !isTerminal(refreshed.status)
          ? stepLane(textLane, rawText, final, refreshed.text.length, 2_000_000)
          : null;
      if (tStep) {
        emitDelta(
          runId,
          'delta',
          { text: tStep.cappedText },
          isFollowUp ? {} : { text: tStep.deltaText, ...(tStep.replace ? { replace: true } : {}) },
        );
      }
    },
    prepareMaskedArchiveUpdate({ current, pendingBuffer, explicitText, createdAt, isFollowUp }) {
      if (pendingBuffer) textLane.append(pendingBuffer);
      const end = textLane.finish();
      const safeCurrent = provider.maskText(end.visibleText);
      return stepNotes.prepareStepNoteUpdate({
        currentText: safeCurrent,
        buffer: '',
        explicitText: typeof explicitText === 'string' ? provider.maskText(explicitText) : undefined,
        existing: current.stepNotes,
        stepCount: current.totalStepCount ?? current.steps?.length ?? 0,
        createdAt,
        isFollowUp,
      });
    },
    resetText: () => textLane.reset(),
    maskStepNotes,
    resolveMaskedSettled(params) {
      const settled = params.resolver({
        resultText: typeof params.resultText === 'string' ? provider.maskText(params.resultText) : params.resultText,
        runText: provider.maskText(params.runText),
        lastArchivedNarration: params.lastArchivedNarration ? provider.maskText(params.lastArchivedNarration) : '',
        stepNotes: maskStepNotes(params.stepNotes),
      });
      return {
        text: provider.maskText(settled.text),
        ...(settled.stepNotes !== undefined ? { stepNotes: maskStepNotes(settled.stepNotes) } : {}),
      };
    },
  };
}
