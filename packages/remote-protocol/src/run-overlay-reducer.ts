import type { FlowStepExecutionState } from './flow-graph';
import {
  buildToolPreparingClearPatch,
  isStaleOverlaySeq,
  mapRawRunEventType,
  mergeOverlaySteeredInputs,
  mergeOverlayStepNotes,
  mergeOverlaySteps,
  nextOverlaySeq,
  parseDeltaFromSeq,
  parseOverlaySteerInput,
  parseOverlayStep,
  parseOverlayStepNote,
  parseOverlayToolPreparing,
  pruneOverlayToolPreparing,
  resolveMergedToolPreparing,
  SETTLED_OVERLAY_GRACE_MS,
  upsertOverlayStep,
  upsertOverlayUiBlocks,
  type OverlayDeltaSegment,
  type OverlayRunStatus,
  type OverlayRunSteeredInput,
  type OverlayRunStep,
  type OverlayRunStepNote,
  type OverlayStepLike,
  type OverlayToolPreparing,
  type OverlayUiBlockLike,
} from './run-overlay-collections';
import { isTerminalRunStatus, isValidRunStatus } from './types';

export * from './run-overlay-collections';

export interface RunOverlayState<
  TStep extends OverlayStepLike = OverlayRunStep,
  TUiBlock extends OverlayUiBlockLike = OverlayUiBlockLike,
> {
  text?: string;
  textFromSeq?: number;
  textLastSeq?: number;
  textSegments?: OverlayDeltaSegment[];
  textReset?: boolean;
  textReplacedSeq?: number;
  reasoning?: string;
  reasoningFromSeq?: number;
  reasoningLastSeq?: number;
  reasoningSegments?: OverlayDeltaSegment[];
  reasoningReplacedSeq?: number;
  status?: OverlayRunStatus;
  steps?: TStep[];
  stepNotes?: OverlayRunStepNote[];
  toolPreparing?: OverlayToolPreparing;
  toolPreparingSeq?: number;
  toolPreparingClearedAtSeq?: number;
  uiBlocks?: TUiBlock[];
  stepResults?: Record<string, FlowStepExecutionState>;
  steeredInputs?: OverlayRunSteeredInput[];
  settledAt?: number;
  lastSeq?: number;
  needsCatchUp?: boolean;
  catchUpTargetSeq?: number;
}

export interface AuthoritativeRunLike<
  TStep extends OverlayStepLike = OverlayRunStep,
  TUiBlock extends OverlayUiBlockLike = OverlayUiBlockLike,
> {
  id: string;
  status: string;
  text?: string;
  reasoning?: string;
  lastSeq?: number;
  steps?: TStep[];
  stepNotes?: OverlayRunStepNote[];
  toolPreparing?: { active: boolean; toolName?: string; targetPath?: string };
  uiBlocks?: TUiBlock[];
  steeredInputs?: OverlayRunSteeredInput[];
  result?: Record<string, unknown>;
}

const CLEAR_TEXT_STREAM = {
  text: undefined,
  textFromSeq: undefined,
  textLastSeq: undefined,
  textSegments: undefined,
  textReplacedSeq: undefined,
} as const;

const CLEAR_REASONING_STREAM = {
  reasoning: undefined,
  reasoningFromSeq: undefined,
  reasoningLastSeq: undefined,
  reasoningSegments: undefined,
  reasoningReplacedSeq: undefined,
} as const;

const CLEAR_CATCH_UP = {
  needsCatchUp: undefined,
  catchUpTargetSeq: undefined,
} as const;

export function trimStreamSegmentsAfterAuthSeq(
  segments: readonly OverlayDeltaSegment[] | undefined,
  authSeq: number,
):
  | { resolved: false }
  | { resolved: true; text: string; fromSeq: number; lastSeq: number; segments: OverlayDeltaSegment[] }
  | { resolved: true; empty: true } {
  if (!segments || segments.length === 0) return { resolved: false };
  // Only trim when every segment in the buffer is an un-coalesced single-seq event (`fromSeq === toSeq`);
  // coalesced multi-seq remote ranges keep exact `runs.events` catch-up semantics.
  for (let i = 0; i < segments.length; i += 1) {
    if (segments[i]!.fromSeq !== segments[i]!.toSeq) return { resolved: false };
  }
  let firstKept = 0;
  while (firstKept < segments.length && segments[firstKept]!.toSeq <= authSeq) {
    firstKept += 1;
  }
  if (firstKept >= segments.length) {
    return { resolved: true, empty: true };
  }
  const head = segments[firstKept]!;
  if (head.fromSeq <= authSeq) {
    return { resolved: false };
  }
  const remaining = segments.slice(firstKept);
  return {
    resolved: true,
    text: remaining.map((s) => s.text).join(''),
    fromSeq: head.fromSeq,
    lastSeq: remaining[remaining.length - 1]!.toSeq,
    segments: remaining,
  };
}

/**
 * Reconciles authoritative snapshot text with a compact `[fromSeq, lastSeq]` buffered overlay
 * using exact sequence boundaries (and discrete segment boundaries when available) rather
 * than fuzzy suffix-overlap heuristics.
 */
export function reconcileTextSegment(
  baseText: string | undefined,
  baseSeq: number | undefined,
  overlayText: string | undefined,
  fromSeq: number | undefined,
  lastSeq: number | undefined,
  segments?: readonly OverlayDeltaSegment[],
): string | undefined {
  if (!overlayText) return baseText;
  if (typeof baseSeq === 'number' && typeof lastSeq === 'number') {
    if (baseSeq >= lastSeq) return baseText;
    // Snapshot straddles inside [fromSeq, lastSeq]: trim strictly persisted prefix segments if discrete,
    // otherwise wait for catch-up instead of duplicating or corrupting.
    if (typeof fromSeq === 'number' && baseSeq >= fromSeq) {
      const trimmed = trimStreamSegmentsAfterAuthSeq(segments, baseSeq);
      if (trimmed.resolved) {
        if ('empty' in trimmed) return baseText;
        return baseText ? `${baseText}${trimmed.text}` : trimmed.text;
      }
      return baseText;
    }
  }
  return baseText ? `${baseText}${overlayText}` : overlayText;
}

export type DeltaSegmentResult =
  | { kind: 'overlap'; baselineSeq: number; targetSeq: number }
  | {
      kind: 'applied';
      text?: string;
      fromSeq?: number;
      lastSeq?: number;
      segments?: OverlayDeltaSegment[];
      replacedSeq?: number;
      hasContent: boolean;
    };

/**
 * Applies a single `[fromSeq, seq]` text or reasoning delta against existing stream state.
 * Detects partial overlaps (`fromSeq <= baselineSeq < seq`) so callers trigger catch-up
 * rather than concatenating corrupt overlapping chunks.
 */
export function applyDeltaSegment(params: {
  chunk: string;
  replace: boolean;
  seq?: number;
  fromSeq?: number;
  currentText?: string;
  currentFromSeq?: number;
  currentLastSeq?: number;
  currentSegments?: readonly OverlayDeltaSegment[];
  cursorSeq?: number;
  authoritativeLastSeq?: number;
}): DeltaSegmentResult {
  const {
    chunk,
    replace,
    seq,
    fromSeq,
    currentText,
    currentFromSeq,
    currentLastSeq,
    currentSegments,
    cursorSeq,
    authoritativeLastSeq,
  } = params;
  const baselineSeq =
    cursorSeq !== undefined && authoritativeLastSeq !== undefined
      ? Math.max(cursorSeq, authoritativeLastSeq)
      : (cursorSeq ?? authoritativeLastSeq);

  if (
    !replace &&
    typeof baselineSeq === 'number' &&
    baselineSeq > 0 &&
    typeof fromSeq === 'number' &&
    typeof seq === 'number' &&
    fromSeq <= baselineSeq &&
    seq > baselineSeq
  ) {
    return { kind: 'overlap', baselineSeq, targetSeq: seq };
  }

  const alreadyPersisted =
    authoritativeLastSeq !== undefined && currentLastSeq !== undefined && authoritativeLastSeq >= currentLastSeq;
  const prevContent = replace || alreadyPersisted ? '' : (currentText ?? '');
  const prevSegments = replace || alreadyPersisted ? undefined : currentSegments;
  const nextFromSeq = (replace || alreadyPersisted ? undefined : currentFromSeq) ?? fromSeq;
  const nextSegment = fromSeq !== undefined && seq !== undefined ? { fromSeq, toSeq: seq, text: chunk } : undefined;
  const nextSegments = nextSegment
    ? [...(prevSegments ?? []), nextSegment]
    : prevSegments
      ? [...prevSegments]
      : undefined;
  const replaceSeq = seq ?? (cursorSeq ?? 0) + 1;

  if (!replace && chunk.length === 0) {
    return { kind: 'applied', hasContent: false };
  }
  return {
    kind: 'applied',
    hasContent: true,
    text: replace ? chunk : prevContent + chunk,
    ...(replace ? { replacedSeq: replaceSeq } : {}),
    ...(nextFromSeq !== undefined ? { fromSeq: nextFromSeq } : {}),
    ...(seq !== undefined ? { lastSeq: seq } : {}),
    ...(nextSegments ? { segments: nextSegments } : {}),
  };
}

/**
 * Reconciles `settled` / `run.settled` text onto accumulated streamed text.
 * Supports retroactive Vault secret redaction: a non-stale settled payload carrying
 * shorter redacted text MUST replace the longer unredacted buffer (recording `textReplacedSeq`)
 * rather than being dropped by a naive `incoming.length > current.length` guard.
 */
export function applySettledOverlayText(params: {
  currentText?: string;
  incomingText: unknown;
  currentLastSeq?: number;
  incomingSeq?: number;
  replace?: boolean;
}): { text: string | undefined; replaced: boolean; textReplacedSeq?: number } {
  const { currentText, incomingText, currentLastSeq, incomingSeq, replace } = params;
  if (typeof incomingText !== 'string') {
    return { text: currentText, replaced: false };
  }
  if (typeof incomingSeq === 'number' && typeof currentLastSeq === 'number' && incomingSeq < currentLastSeq) {
    return { text: currentText, replaced: false };
  }
  // Empty string without explicit `replace: true` never wipes already-streamed partial text.
  if (incomingText.length === 0 && replace !== true) {
    return { text: currentText, replaced: false };
  }
  const replacedSeq = incomingSeq ?? (currentLastSeq ?? 0) + 1;
  return {
    text: incomingText,
    replaced: true,
    ...(replacedSeq > 0 ? { textReplacedSeq: replacedSeq } : {}),
  };
}

function isResetMatchedByAuthoritative(
  authoritative: { stepNotes?: readonly OverlayRunStepNote[] } | undefined,
  overlay: { stepNotes?: readonly OverlayRunStepNote[] } | undefined,
): boolean {
  const latestOverlayNoteId = overlay?.stepNotes?.at(-1)?.id;
  return Boolean(latestOverlayNoteId && authoritative?.stepNotes?.some((note) => note.id === latestOverlayNoteId));
}

export function hasPendingUnmatchedReset(
  authoritative: { stepNotes?: readonly OverlayRunStepNote[] } | undefined,
  overlay: { textReset?: boolean; stepNotes?: readonly OverlayRunStepNote[] } | undefined,
): boolean {
  const latestOverlayNoteId = overlay?.stepNotes?.at(-1)?.id;
  return Boolean(overlay?.textReset && latestOverlayNoteId && !isResetMatchedByAuthoritative(authoritative, overlay));
}

function resolveSeqPatch<TStep extends OverlayStepLike, TUiBlock extends OverlayUiBlockLike>(
  cur: RunOverlayState<TStep, TUiBlock> | undefined,
  seq: number | undefined,
  isCatchUpReplay: boolean,
): Partial<RunOverlayState<TStep, TUiBlock>> {
  const lastSeq = nextOverlaySeq(cur, seq);
  const catchUpResolved =
    isCatchUpReplay &&
    Boolean(cur?.needsCatchUp) &&
    typeof lastSeq === 'number' &&
    (cur?.catchUpTargetSeq === undefined || lastSeq >= cur.catchUpTargetSeq);
  return {
    ...(lastSeq !== undefined ? { lastSeq } : {}),
    ...(catchUpResolved ? CLEAR_CATCH_UP : {}),
  };
}

function holdOverlayForCatchUp<TStep extends OverlayStepLike, TUiBlock extends OverlayUiBlockLike>(
  current: Record<string, RunOverlayState<TStep, TUiBlock>>,
  runId: string,
  cur: RunOverlayState<TStep, TUiBlock>,
  seq: number | undefined,
  onCatchUpNeeded?: (runId: string) => void,
): Record<string, RunOverlayState<TStep, TUiBlock>> {
  const nextTarget = typeof seq === 'number' ? Math.max(cur.catchUpTargetSeq ?? 0, seq) : cur.catchUpTargetSeq;
  onCatchUpNeeded?.(runId);
  if (nextTarget === cur.catchUpTargetSeq) return current;
  return { ...current, [runId]: { ...cur, catchUpTargetSeq: nextTarget } };
}

function streamRangeState(
  content: string | undefined,
  fromSeq: number | undefined,
  streamLastSeq: number | undefined,
  fallbackLastSeq: number | undefined,
  authSeq: number,
) {
  const hasAny = content !== undefined || fromSeq !== undefined || streamLastSeq !== undefined;
  const last = streamLastSeq ?? (content !== undefined ? fallbackLastSeq : undefined);
  const straddles = typeof fromSeq === 'number' && typeof last === 'number' && fromSeq <= authSeq && authSeq < last;
  const caughtUp = hasAny && typeof last === 'number' && authSeq >= last;
  return { hasAny, straddles, caughtUp };
}

export function mergeRunWithOverlay<
  TRun extends AuthoritativeRunLike<TStep, TUiBlock>,
  TStep extends OverlayStepLike = OverlayRunStep,
  TUiBlock extends OverlayUiBlockLike = OverlayUiBlockLike,
>(item: TRun, overlay: RunOverlayState<TStep, TUiBlock> | undefined): TRun {
  if (!overlay) {
    if (item.toolPreparing && item.status !== 'running') {
      const { toolPreparing: _omit, ...rest } = item;
      return rest as TRun;
    }
    return item;
  }
  const itemTerminal = isTerminalRunStatus(item.status);
  // Never regress an authoritative terminal run status back to an active status from a stale overlay.
  const overlayStatus =
    !itemTerminal && overlay.status && isValidRunStatus(overlay.status) ? overlay.status : undefined;
  const effectiveStatus = overlayStatus ?? item.status;
  const mergedStepNotes = mergeOverlayStepNotes(item.stepNotes, overlay.stepNotes);
  const itemCaughtUpToReset = isResetMatchedByAuthoritative(item, overlay);
  const pendingUnmatchedReset = hasPendingUnmatchedReset(item, overlay);
  const itemCaughtUpToOverlay =
    typeof item.lastSeq === 'number' && typeof overlay.lastSeq === 'number' && item.lastSeq >= overlay.lastSeq;
  const preserveReset =
    !itemTerminal &&
    Boolean(overlay.textReset) &&
    (pendingUnmatchedReset || (!itemCaughtUpToReset && !itemCaughtUpToOverlay));
  const useReplacedText =
    !itemTerminal &&
    overlay.textReplacedSeq !== undefined &&
    (item.lastSeq === undefined || item.lastSeq < overlay.textReplacedSeq);
  const useReplacedReasoning =
    !itemTerminal &&
    overlay.reasoningReplacedSeq !== undefined &&
    (item.lastSeq === undefined || item.lastSeq < overlay.reasoningReplacedSeq);

  const mergedText = itemTerminal
    ? item.text
    : preserveReset || useReplacedText
      ? (overlay.text ?? '')
      : reconcileTextSegment(
          item.text,
          item.lastSeq,
          overlay.text,
          overlay.textFromSeq,
          overlay.textLastSeq ?? overlay.lastSeq,
          overlay.textSegments,
        );
  const mergedReasoning = itemTerminal
    ? item.reasoning
    : useReplacedReasoning
      ? (overlay.reasoning ?? '')
      : reconcileTextSegment(
          item.reasoning,
          item.lastSeq,
          overlay.reasoning,
          overlay.reasoningFromSeq,
          overlay.reasoningLastSeq ?? overlay.lastSeq,
          overlay.reasoningSegments,
        );
  const mergedSteps = mergeOverlaySteps(item.steps, overlay.steps);
  const mergedUiBlocks = upsertOverlayUiBlocks(item.uiBlocks, overlay.uiBlocks);
  const mergedSteered = mergeOverlaySteeredInputs(item.steeredInputs, overlay.steeredInputs);
  const mergedResult = overlay.stepResults ? { ...(item.result ?? {}), stepResults: overlay.stepResults } : item.result;
  const resolvedToolPreparing = resolveMergedToolPreparing(item, overlay, itemTerminal, effectiveStatus);
  const baseItem =
    'toolPreparing' in item && !resolvedToolPreparing
      ? (({ toolPreparing: _omit, ...rest }) => rest as TRun)(item)
      : item;
  return {
    ...baseItem,
    ...(overlayStatus ? { status: overlayStatus } : {}),
    text: mergedText ?? '',
    ...(mergedReasoning ? { reasoning: mergedReasoning } : {}),
    ...(mergedSteps ? { steps: mergedSteps } : {}),
    ...(mergedStepNotes ? { stepNotes: mergedStepNotes } : {}),
    ...(resolvedToolPreparing ? { toolPreparing: resolvedToolPreparing } : {}),
    ...(mergedUiBlocks ? { uiBlocks: mergedUiBlocks } : {}),
    ...(mergedSteered ? { steeredInputs: mergedSteered } : {}),
    ...(mergedResult ? { result: mergedResult } : {}),
  };
}

export function applyStepNoteToOverlayMap<
  TStep extends OverlayStepLike = OverlayRunStep,
  TUiBlock extends OverlayUiBlockLike = OverlayUiBlockLike,
>(
  current: Record<string, RunOverlayState<TStep, TUiBlock>>,
  runId: string,
  payload: Record<string, unknown>,
  seq?: number,
  isCatchUpReplay = false,
): Record<string, RunOverlayState<TStep, TUiBlock>> {
  const cur = current[runId];
  if (isStaleOverlaySeq(cur, seq)) return current;
  if (!isCatchUpReplay && cur?.needsCatchUp) return holdOverlayForCatchUp(current, runId, cur, seq);
  const note = parseOverlayStepNote(payload, seq);
  const resetText = payload.resetText === true;
  if (!note && !resetText) return current;
  const base = cur ?? {};
  return {
    ...current,
    [runId]: {
      ...base,
      ...resolveSeqPatch(base, seq, isCatchUpReplay),
      ...(resetText ? { ...CLEAR_TEXT_STREAM, text: '', textReset: true } : {}),
      ...(note ? { stepNotes: mergeOverlayStepNotes(base.stepNotes, [note]) } : {}),
    },
  };
}

export function applyStatusToOverlayMap<
  TStep extends OverlayStepLike = OverlayRunStep,
  TUiBlock extends OverlayUiBlockLike = OverlayUiBlockLike,
>(
  current: Record<string, RunOverlayState<TStep, TUiBlock>>,
  runId: string,
  candidate: unknown,
  authoritativeStatus?: string,
  seq?: number,
  isCatchUpReplay = false,
): Record<string, RunOverlayState<TStep, TUiBlock>> {
  if (!isValidRunStatus(candidate)) return current;
  if (authoritativeStatus && isTerminalRunStatus(authoritativeStatus) && !isTerminalRunStatus(candidate)) {
    return current;
  }
  const cur = current[runId];
  if (isStaleOverlaySeq(cur, seq)) return current;
  if (!isCatchUpReplay && cur?.needsCatchUp) return holdOverlayForCatchUp(current, runId, cur, seq);
  if (cur && (cur.settledAt !== undefined || isTerminalRunStatus(cur.status)) && !isTerminalRunStatus(candidate)) {
    return current;
  }
  const seqPatch = resolveSeqPatch(cur, seq, isCatchUpReplay);
  return {
    ...current,
    [runId]: {
      ...(cur ?? {}),
      ...seqPatch,
      ...(candidate !== 'running' ? buildToolPreparingClearPatch(seqPatch.lastSeq ?? seq ?? cur?.lastSeq ?? 0) : {}),
      status: candidate,
    },
  };
}

export function applySettledToOverlayMap<
  TStep extends OverlayStepLike = OverlayRunStep,
  TUiBlock extends OverlayUiBlockLike = OverlayUiBlockLike,
>(
  current: Record<string, RunOverlayState<TStep, TUiBlock>>,
  runId: string,
  payload: Record<string, unknown>,
  nowMs = Date.now(),
  seq?: number,
): Record<string, RunOverlayState<TStep, TUiBlock>> {
  const existing = current[runId];
  if (!existing || isStaleOverlaySeq(existing, seq)) return current;
  const candidateStatus = payload.runStatus ?? payload.status;
  const lastSeq = nextOverlaySeq(existing, seq);
  const settledText = applySettledOverlayText({
    currentText: existing.text,
    incomingText: payload.text,
    currentLastSeq: existing.lastSeq,
    incomingSeq: seq,
    replace: payload.replace === true,
  });
  return {
    ...current,
    [runId]: {
      ...existing,
      ...(lastSeq !== undefined ? { lastSeq } : {}),
      ...(isValidRunStatus(candidateStatus) ? { status: candidateStatus } : {}),
      ...(settledText.replaced
        ? {
            ...CLEAR_TEXT_STREAM,
            textReset: undefined,
            text: settledText.text,
            ...(settledText.textReplacedSeq !== undefined
              ? { textReplacedSeq: settledText.textReplacedSeq }
              : lastSeq !== undefined
                ? { textReplacedSeq: lastSeq }
                : {}),
          }
        : {}),
      ...buildToolPreparingClearPatch(lastSeq ?? existing.lastSeq ?? 0),
      ...CLEAR_CATCH_UP,
      settledAt: nowMs,
    },
  };
}

export function applyRunEventToOverlayMap<
  TStep extends OverlayStepLike = OverlayRunStep,
  TUiBlock extends OverlayUiBlockLike = OverlayUiBlockLike,
>(
  current: Record<string, RunOverlayState<TStep, TUiBlock>>,
  event: {
    runId: string;
    type: string;
    payload: Record<string, unknown>;
    seq?: number;
    authoritativeStatus?: string;
    authoritativeLastSeq?: number;
    nowMs?: number;
    onCatchUpNeeded?: (runId: string) => void;
    isCatchUpReplay?: boolean;
  },
): Record<string, RunOverlayState<TStep, TUiBlock>> {
  const { runId, payload, seq, authoritativeStatus, authoritativeLastSeq, nowMs, onCatchUpNeeded } = event;
  const mapped = mapRawRunEventType(event.type, payload);
  const type = mapped ? mapped.type : event.type;
  const effectivePayload = mapped ? mapped.payload : payload;
  const isCatchUpReplay = Boolean(event.isCatchUpReplay);
  const cur = current[runId];

  if (type === 'run.settled') {
    return applySettledToOverlayMap(current, runId, effectivePayload, nowMs, seq);
  }
  if (type === 'run.toolPreparing') {
    if (authoritativeStatus && isTerminalRunStatus(authoritativeStatus)) return current;
    if (cur && (cur.settledAt !== undefined || isTerminalRunStatus(cur.status))) return current;
    if (!isCatchUpReplay && cur?.needsCatchUp) {
      return holdOverlayForCatchUp(current, runId, cur, seq, onCatchUpNeeded);
    }
    if (typeof seq === 'number') {
      if (typeof cur?.lastSeq === 'number' && seq < cur.lastSeq) return current;
      if (typeof authoritativeLastSeq === 'number' && seq < authoritativeLastSeq) return current;
    }
    const nextPreparing = parseOverlayToolPreparing(effectivePayload);
    const effectiveSeq = Math.max(seq ?? 0, cur?.lastSeq ?? 0, authoritativeLastSeq ?? 0);
    if (!nextPreparing) {
      if (!cur?.toolPreparing && (cur?.toolPreparingClearedAtSeq ?? -1) >= effectiveSeq) return current;
      return { ...current, [runId]: { ...(cur ?? {}), ...buildToolPreparingClearPatch(effectiveSeq) } };
    }
    return {
      ...current,
      [runId]: {
        ...(cur ?? {}),
        toolPreparing: nextPreparing,
        toolPreparingSeq: effectiveSeq,
        toolPreparingClearedAtSeq: undefined,
      },
    };
  }
  if (isStaleOverlaySeq(cur, seq)) return current;

  // Hold ALL live non-settled events while catch-up is pending so non-delta events
  // never advance `lastSeq` or clear `needsCatchUp` before missing text is replayed.
  if (!isCatchUpReplay && cur?.needsCatchUp) {
    return holdOverlayForCatchUp(current, runId, cur, seq, onCatchUpNeeded);
  }

  const authSeq =
    !isCatchUpReplay && !cur?.textReset && typeof authoritativeLastSeq === 'number' ? authoritativeLastSeq : undefined;
  if (typeof seq === 'number' && authSeq !== undefined && seq <= authSeq) return current;

  const seqPatch = resolveSeqPatch(cur, seq, isCatchUpReplay);

  if ((type === 'run.delta' || type === 'run.reasoning') && typeof effectivePayload.text === 'string') {
    const isText = type === 'run.delta';
    const fromSeq = parseDeltaFromSeq(effectivePayload, seq);
    const curSeq = typeof cur?.lastSeq === 'number' ? cur.lastSeq : undefined;
    const result = applyDeltaSegment({
      chunk: effectivePayload.text,
      replace: effectivePayload.replace === true,
      seq,
      fromSeq,
      currentText: isText ? cur?.text : cur?.reasoning,
      currentFromSeq: isText ? cur?.textFromSeq : cur?.reasoningFromSeq,
      currentLastSeq: isText ? cur?.textLastSeq : cur?.reasoningLastSeq,
      currentSegments: isText ? cur?.textSegments : cur?.reasoningSegments,
      cursorSeq: curSeq,
      authoritativeLastSeq: authSeq,
    });

    if (result.kind === 'overlap') {
      onCatchUpNeeded?.(runId);
      return {
        ...current,
        [runId]: {
          ...(cur ?? {}),
          ...(cur?.textLastSeq !== undefined && result.baselineSeq > cur.textLastSeq ? CLEAR_TEXT_STREAM : {}),
          ...(cur?.reasoningLastSeq !== undefined && result.baselineSeq > cur.reasoningLastSeq
            ? CLEAR_REASONING_STREAM
            : {}),
          lastSeq: result.baselineSeq,
          needsCatchUp: true,
          catchUpTargetSeq: Math.max(cur?.catchUpTargetSeq ?? 0, result.targetSeq),
        },
      };
    }

    const contentPatch = result.hasContent
      ? isText
        ? {
            ...(result.replacedSeq !== undefined ? CLEAR_TEXT_STREAM : {}),
            text: result.text,
            ...(result.replacedSeq !== undefined ? { textReplacedSeq: result.replacedSeq } : {}),
            ...(result.fromSeq !== undefined ? { textFromSeq: result.fromSeq } : {}),
            ...(result.lastSeq !== undefined ? { textLastSeq: result.lastSeq } : {}),
            ...(result.segments ? { textSegments: result.segments } : {}),
          }
        : {
            ...(result.replacedSeq !== undefined ? CLEAR_REASONING_STREAM : {}),
            reasoning: result.text,
            ...(result.replacedSeq !== undefined ? { reasoningReplacedSeq: result.replacedSeq } : {}),
            ...(result.fromSeq !== undefined ? { reasoningFromSeq: result.fromSeq } : {}),
            ...(result.lastSeq !== undefined ? { reasoningLastSeq: result.lastSeq } : {}),
            ...(result.segments ? { reasoningSegments: result.segments } : {}),
          }
      : {};
    return {
      ...current,
      [runId]: {
        ...(cur ?? {}),
        ...seqPatch,
        ...buildToolPreparingClearPatch(seqPatch.lastSeq ?? seq ?? cur?.lastSeq ?? 0),
        ...contentPatch,
      },
    };
  }

  if (type === 'run.stepNote') return applyStepNoteToOverlayMap(current, runId, effectivePayload, seq, isCatchUpReplay);
  if (type === 'run.step') {
    const step = parseOverlayStep(effectivePayload, seq, { nowMs });
    if (!step) return current;
    return {
      ...current,
      [runId]: {
        ...(cur ?? {}),
        ...seqPatch,
        ...buildToolPreparingClearPatch(seqPatch.lastSeq ?? seq ?? cur?.lastSeq ?? 0),
        steps: upsertOverlayStep((cur?.steps ?? []) as unknown as OverlayRunStep[], step) as unknown as TStep[],
      },
    };
  }
  if (type === 'run.dagSteps' && effectivePayload.stepResults && typeof effectivePayload.stepResults === 'object') {
    const stepResults = effectivePayload.stepResults as Record<string, FlowStepExecutionState>;
    return { ...current, [runId]: { ...(cur ?? {}), ...seqPatch, stepResults } };
  }
  if (type === 'run.uiBlock') {
    const candidate =
      effectivePayload.block && typeof effectivePayload.block === 'object' ? effectivePayload.block : effectivePayload;
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return current;
    const block = candidate as TUiBlock;
    if (typeof block.id !== 'string' || !block.id) return current;
    return {
      ...current,
      [runId]: {
        ...(cur ?? {}),
        ...seqPatch,
        uiBlocks: upsertOverlayUiBlocks(cur?.uiBlocks, block),
      },
    };
  }
  if (type === 'run.steer') {
    const entry = parseOverlaySteerInput(effectivePayload, seq, nowMs);
    if (!entry) return current;
    return {
      ...current,
      [runId]: { ...(cur ?? {}), ...seqPatch, steeredInputs: mergeOverlaySteeredInputs(cur?.steeredInputs, [entry]) },
    };
  }
  if (type === 'run.status') {
    return applyStatusToOverlayMap(
      current,
      runId,
      effectivePayload.runStatus ?? effectivePayload.status,
      authoritativeStatus,
      seq,
      isCatchUpReplay,
    );
  }
  return current;
}

/**
 * Replays exact un-coalesced `runs.events` catch-up records onto an overlay entry
 * after a partial-overlap delta or mid-range snapshot straddle triggered catch-up.
 */
export function applyCatchUpEvents<
  TStep extends OverlayStepLike = OverlayRunStep,
  TUiBlock extends OverlayUiBlockLike = OverlayUiBlockLike,
>(
  current: Record<string, RunOverlayState<TStep, TUiBlock>>,
  runId: string,
  events: ReadonlyArray<{ seq?: number; type?: string; payload?: Record<string, unknown> }>,
  options?: { authoritativeStatus?: string; nowMs?: number },
): Record<string, RunOverlayState<TStep, TUiBlock>> {
  let next = current;
  for (const item of events) {
    const payload = item.payload && typeof item.payload === 'object' ? item.payload : {};
    const mapped = mapRawRunEventType(typeof item.type === 'string' ? item.type : '', payload);
    if (!mapped) continue;
    next = applyRunEventToOverlayMap(next, {
      runId,
      type: mapped.type,
      payload: mapped.payload,
      seq: item.seq,
      authoritativeStatus: options?.authoritativeStatus,
      nowMs: options?.nowMs,
      isCatchUpReplay: true,
    });
  }
  const updated = next[runId];
  if (
    updated?.needsCatchUp &&
    typeof updated.lastSeq === 'number' &&
    (updated.catchUpTargetSeq === undefined || updated.lastSeq >= updated.catchUpTargetSeq)
  ) {
    return { ...next, [runId]: { ...updated, ...CLEAR_CATCH_UP } };
  }
  return next;
}

/**
 * Prunes settled or terminal overlays, clears caught-up streaming text buffers on active runs,
 * and marks `needsCatchUp` whenever an authoritative snapshot straddles a coalesced range.
 */
export function pruneSettledRunOverlays<
  TRun extends AuthoritativeRunLike<TStep, TUiBlock>,
  TStep extends OverlayStepLike = OverlayRunStep,
  TUiBlock extends OverlayUiBlockLike = OverlayUiBlockLike,
>(
  current: Record<string, RunOverlayState<TStep, TUiBlock>>,
  runs: readonly TRun[],
  nowMs = Date.now(),
  graceMs = SETTLED_OVERLAY_GRACE_MS,
): Record<string, RunOverlayState<TStep, TUiBlock>> {
  let changed = false;
  const next: Record<string, RunOverlayState<TStep, TUiBlock>> = {};
  const byId = new Map(runs.map((run) => [run.id, run]));
  for (const [runId, rawOverlay] of Object.entries(current)) {
    const authoritative = byId.get(runId);
    if (authoritative && isTerminalRunStatus(authoritative.status)) {
      changed = true;
      continue;
    }
    if (rawOverlay.settledAt !== undefined && nowMs - rawOverlay.settledAt >= graceMs) {
      changed = true;
      continue;
    }
    // Keep settled overlays intact during the grace window so lagging non-terminal
    // snapshots never trim segments or clear redacted text / textReplacedSeq.
    if (rawOverlay.settledAt !== undefined) {
      next[runId] = rawOverlay;
      continue;
    }
    const prunedPreparing = pruneOverlayToolPreparing(rawOverlay, authoritative);
    const overlay = prunedPreparing.overlay;
    if (prunedPreparing.changed) changed = true;
    if (
      authoritative &&
      typeof authoritative.lastSeq === 'number' &&
      !hasPendingUnmatchedReset(authoritative, overlay)
    ) {
      const authSeq = authoritative.lastSeq;
      const overlayMaxSeq = Math.max(overlay.lastSeq ?? -1, overlay.catchUpTargetSeq ?? -1);
      const clearTextReset =
        Boolean(overlay.textReset) &&
        (isResetMatchedByAuthoritative(authoritative, overlay) ||
          (typeof overlay.lastSeq === 'number' && authSeq >= overlay.lastSeq));
      const textState = streamRangeState(
        overlay.text,
        overlay.textFromSeq,
        overlay.textLastSeq,
        overlay.lastSeq,
        authSeq,
      );
      const reasoningState = streamRangeState(
        overlay.reasoning,
        overlay.reasoningFromSeq,
        overlay.reasoningLastSeq,
        overlay.lastSeq,
        authSeq,
      );

      if (overlayMaxSeq >= 0 && authSeq >= overlayMaxSeq) {
        const nextLastSeq = Math.max(overlay.lastSeq ?? 0, authSeq);
        if (
          textState.hasAny ||
          reasoningState.hasAny ||
          overlay.textReset ||
          overlay.needsCatchUp ||
          overlay.catchUpTargetSeq !== undefined ||
          overlay.lastSeq !== nextLastSeq
        ) {
          next[runId] = {
            ...overlay,
            lastSeq: nextLastSeq,
            ...CLEAR_TEXT_STREAM,
            ...CLEAR_REASONING_STREAM,
            textReset: undefined,
            ...CLEAR_CATCH_UP,
          };
          changed = true;
          continue;
        }
      } else if (textState.straddles || reasoningState.straddles) {
        const trimmedText = textState.straddles
          ? trimStreamSegmentsAfterAuthSeq(overlay.textSegments, authSeq)
          : undefined;
        const trimmedReasoning = reasoningState.straddles
          ? trimStreamSegmentsAfterAuthSeq(overlay.reasoningSegments, authSeq)
          : undefined;
        const textResolved = !textState.straddles || Boolean(trimmedText?.resolved);
        const reasoningResolved = !reasoningState.straddles || Boolean(trimmedReasoning?.resolved);

        if (textResolved && reasoningResolved) {
          const textPatch =
            textState.straddles && trimmedText?.resolved
              ? 'empty' in trimmedText
                ? CLEAR_TEXT_STREAM
                : {
                    text: trimmedText.text,
                    textFromSeq: trimmedText.fromSeq,
                    textLastSeq: trimmedText.lastSeq,
                    textSegments: trimmedText.segments,
                  }
              : textState.caughtUp
                ? CLEAR_TEXT_STREAM
                : {};
          const reasoningPatch =
            reasoningState.straddles && trimmedReasoning?.resolved
              ? 'empty' in trimmedReasoning
                ? CLEAR_REASONING_STREAM
                : {
                    reasoning: trimmedReasoning.text,
                    reasoningFromSeq: trimmedReasoning.fromSeq,
                    reasoningLastSeq: trimmedReasoning.lastSeq,
                    reasoningSegments: trimmedReasoning.segments,
                  }
              : reasoningState.caughtUp
                ? CLEAR_REASONING_STREAM
                : {};
          next[runId] = {
            ...overlay,
            ...textPatch,
            ...reasoningPatch,
            ...(clearTextReset ? { textReset: undefined } : {}),
          };
          changed = true;
          continue;
        }

        next[runId] = {
          ...overlay,
          lastSeq: authSeq,
          ...CLEAR_TEXT_STREAM,
          ...CLEAR_REASONING_STREAM,
          ...(clearTextReset ? { textReset: undefined } : {}),
          needsCatchUp: true,
          catchUpTargetSeq: overlayMaxSeq,
        };
        changed = true;
        continue;
      } else {
        const catchUpResolved =
          Boolean(overlay.needsCatchUp) &&
          typeof overlay.catchUpTargetSeq === 'number' &&
          authSeq >= overlay.catchUpTargetSeq;
        if (textState.caughtUp || reasoningState.caughtUp || clearTextReset || catchUpResolved) {
          next[runId] = {
            ...overlay,
            ...(textState.caughtUp ? CLEAR_TEXT_STREAM : {}),
            ...(reasoningState.caughtUp ? CLEAR_REASONING_STREAM : {}),
            ...(clearTextReset ? { textReset: undefined } : {}),
            ...(catchUpResolved ? CLEAR_CATCH_UP : {}),
          };
          changed = true;
          continue;
        }
      }
    }
    next[runId] = overlay;
  }
  return changed ? next : current;
}
