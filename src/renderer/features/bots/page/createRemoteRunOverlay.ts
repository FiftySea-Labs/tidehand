import { isTerminalRunStatus, isValidRunStatus } from '@tidehand/remote-protocol';
import { createEffect, createMemo, createSignal, onCleanup, type Accessor } from 'solid-js';
import type { FlowStepExecutionState } from '../../../../shared/flow-graph';
import type { Run } from '../../../../shared/host';
import { activeRunStatuses, desktopBridge, invoke, refreshHostViews } from '../../../app/host';

type RunStep = NonNullable<Run['steps']>[number];
type RunStepNote = NonNullable<Run['stepNotes']>[number];
type RunUiBlock = NonNullable<Run['uiBlocks']>[number];
type RunSteeredInput = NonNullable<Run['steeredInputs']>[number];

export const SETTLED_OVERLAY_GRACE_MS = 3_000;

export interface RemoteRunTextDelta {
  fromSeq: number;
  seq: number;
  text: string;
}

export interface RemoteRunDeltaOverlay {
  text?: string;
  textDeltas?: RemoteRunTextDelta[];
  textReset?: boolean;
  reasoning?: string;
  reasoningDeltas?: RemoteRunTextDelta[];
  status?: Run['status'];
  steps?: RunStep[];
  stepNotes?: RunStepNote[];
  uiBlocks?: RunUiBlock[];
  stepResults?: Record<string, FlowStepExecutionState>;
  steeredInputs?: RunSteeredInput[];
  settledAt?: number;
  fromSeq?: number;
  lastSeq?: number;
  needsCatchUp?: boolean;
  catchUpTargetSeq?: number;
}

function isStaleOverlaySeq(cur: RemoteRunDeltaOverlay | undefined, seq: number | undefined): boolean {
  return typeof seq === 'number' && typeof cur?.lastSeq === 'number' && seq <= cur.lastSeq;
}

function nextOverlaySeq(cur: RemoteRunDeltaOverlay | undefined, seq: number | undefined): number | undefined {
  if (typeof seq !== 'number') return cur?.lastSeq;
  return typeof cur?.lastSeq === 'number' ? Math.max(cur.lastSeq, seq) : seq;
}

function parseDeltaFromSeq(payload: Record<string, unknown>, seq: number | undefined): number | undefined {
  const raw = payload.fromSeq;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return typeof seq === 'number' ? Math.min(raw, seq) : raw;
  }
  return typeof seq === 'number' ? seq : undefined;
}

function computeOverlayFromSeq(
  textDeltas: readonly RemoteRunTextDelta[] | undefined,
  reasoningDeltas: readonly RemoteRunTextDelta[] | undefined,
): number | undefined {
  let minSeq: number | undefined;
  if (textDeltas && textDeltas.length > 0) {
    minSeq = textDeltas[0]!.fromSeq;
  }
  if (reasoningDeltas && reasoningDeltas.length > 0) {
    const rSeq = reasoningDeltas[0]!.fromSeq;
    minSeq = minSeq === undefined ? rSeq : Math.min(minSeq, rSeq);
  }
  return minSeq;
}

function joinDeltaText(deltas: readonly RemoteRunTextDelta[] | undefined): string | undefined {
  if (!deltas || deltas.length === 0) return undefined;
  return deltas.map((delta) => delta.text).join('');
}

function hasPendingUnmatchedReset(authoritative: Run | undefined, overlay: RemoteRunDeltaOverlay | undefined): boolean {
  const latestOverlayNoteId = overlay?.stepNotes?.at(-1)?.id;
  return Boolean(
    overlay?.textReset &&
      latestOverlayNoteId &&
      !authoritative?.stepNotes?.some((note) => note.id === latestOverlayNoteId),
  );
}

function hasDeltaOverlapWithSeq(deltas: readonly RemoteRunTextDelta[] | undefined, seq: number): boolean {
  if (!deltas || deltas.length === 0) return false;
  return deltas.some((delta) => delta.fromSeq <= seq && delta.seq > seq);
}

/**
 * Reconciles authoritative snapshot text with buffered remote run deltas using exact
 * `(fromSeq, seq)` boundaries rather than fuzzy suffix-overlap heuristics.
 */
function reconcileStreamText(params: {
  baseText: string | undefined;
  baseSeq: number | undefined;
  overlayText: string | undefined;
  deltas: readonly RemoteRunTextDelta[] | undefined;
  overlayFromSeq: number | undefined;
  overlayLastSeq: number | undefined;
  catchUpTargetSeq: number | undefined;
  itemCaughtUpBySeq: boolean;
}): string | undefined {
  const {
    baseText,
    baseSeq,
    overlayText,
    deltas,
    overlayFromSeq,
    overlayLastSeq,
    catchUpTargetSeq,
    itemCaughtUpBySeq,
  } = params;

  if (itemCaughtUpBySeq) return baseText;

  const hasUnresolvedCatchUp =
    typeof catchUpTargetSeq === 'number' && (typeof baseSeq !== 'number' || baseSeq < catchUpTargetSeq);

  if (deltas && deltas.length > 0) {
    let appended = '';
    for (const delta of deltas) {
      if (typeof baseSeq === 'number') {
        if (delta.seq <= baseSeq) continue;
        // Partial overlap (`fromSeq <= baseSeq < seq`): do not fuzzy-guess or corrupt text; wait for catch-up.
        if (delta.fromSeq <= baseSeq) break;
      }
      if (hasUnresolvedCatchUp && delta.fromSeq >= catchUpTargetSeq!) break;
      appended += delta.text;
    }
    if (!appended) return baseText;
    return `${baseText ?? ''}${appended}`;
  }

  if (!overlayText) return baseText;
  if (!baseText) return overlayText;

  if (typeof baseSeq === 'number' && typeof overlayLastSeq === 'number') {
    if (overlayLastSeq <= baseSeq) return baseText;
    if (typeof overlayFromSeq === 'number' && overlayFromSeq <= baseSeq) return baseText;
  }

  return `${baseText}${overlayText}`;
}

function upsertRunStep(existing: RunStep[], incoming: RunStep): RunStep[] {
  const index = existing.findIndex((item) => item.id === incoming.id);
  if (index >= 0) {
    return existing.map((item, i) => {
      if (i !== index) return item;
      const merged: RunStep = { ...item, ...incoming };
      if (incoming.status === 'confirmed' && !incoming.error) {
        delete merged.error;
        delete merged.errorDetail;
      }
      return merged;
    });
  }
  return [...existing.slice(-79), incoming];
}

function mergeSteps(base: Run['steps'], overlay: RunStep[] | undefined): Run['steps'] {
  if (!overlay || overlay.length === 0) return base;
  let merged = Array.isArray(base) ? [...base] : [];
  for (const step of overlay) {
    merged = upsertRunStep(merged, step);
  }
  return merged;
}

function mergeStepNotes(base: Run['stepNotes'], overlay: RunStepNote[] | undefined): Run['stepNotes'] {
  if (!overlay || overlay.length === 0) return base;
  const merged = Array.isArray(base) ? [...base] : [];
  for (const note of overlay) {
    if (!merged.some((item) => item.id === note.id)) {
      merged.push(note);
    }
  }
  return merged.slice(-80);
}

function parseOverlayStepNote(payload: Record<string, unknown>, seq?: number): RunStepNote | undefined {
  const raw =
    payload.note && typeof payload.note === 'object' && !Array.isArray(payload.note)
      ? (payload.note as Record<string, unknown>)
      : undefined;
  if (!raw) return undefined;
  const text = typeof raw.text === 'string' ? raw.text.trim() : '';
  if (!text) return undefined;
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : `note-${seq ?? Date.now()}`;
  const createdAt = typeof raw.createdAt === 'number' ? raw.createdAt : Date.now();
  const afterStepCount = typeof raw.afterStepCount === 'number' ? raw.afterStepCount : 0;
  return { id, text, createdAt, afterStepCount };
}

function mergeUiBlocks(base: Run['uiBlocks'], overlay: RunUiBlock[] | undefined): Run['uiBlocks'] {
  if (!overlay || overlay.length === 0) return base;
  const merged = Array.isArray(base) ? [...base] : [];
  for (const block of overlay) {
    const idx = merged.findIndex((item) => item.id === block.id);
    if (idx >= 0) merged[idx] = block;
    else merged.push(block);
  }
  return merged.slice(-12);
}

function mergeSteeredInputs(base: Run['steeredInputs'], overlay: RunSteeredInput[] | undefined): Run['steeredInputs'] {
  if (!overlay || overlay.length === 0) return base;
  const merged = Array.isArray(base) ? [...base] : [];
  for (const entry of overlay) {
    if (!merged.some((item) => item.id === entry.id)) {
      merged.push(entry);
    }
  }
  return merged;
}

function parseOverlayStep(payload: Record<string, unknown>, seq?: number): RunStep | undefined {
  const rawId =
    typeof payload.stepId === 'string' && payload.stepId.trim()
      ? payload.stepId.trim()
      : typeof payload.id === 'string' && payload.id.trim()
        ? payload.id.trim()
        : seq !== undefined
          ? `step-${seq}`
          : '';
  if (!rawId) return undefined;
  const rawStatus = payload.status;
  const status: RunStep['status'] =
    rawStatus === 'running' || rawStatus === 'confirmed' || rawStatus === 'failed' || rawStatus === 'unknown'
      ? rawStatus
      : 'running';
  const label =
    typeof payload.label === 'string' && payload.label.trim()
      ? payload.label.trim()
      : typeof payload.title === 'string' && payload.title.trim()
        ? payload.title.trim()
        : typeof payload.name === 'string' && payload.name.trim()
          ? payload.name.trim()
          : 'Step';
  const name = typeof payload.name === 'string' && payload.name.trim() ? payload.name.trim() : label;
  const kind: RunStep['kind'] = payload.kind === 'child_run' ? 'child_run' : 'tool';
  const startedAt = typeof payload.startedAt === 'number' ? payload.startedAt : Date.now();
  const endedAt = typeof payload.endedAt === 'number' ? payload.endedAt : undefined;
  const summary = typeof payload.summary === 'string' && payload.summary.trim() ? payload.summary.trim() : undefined;
  const error = typeof payload.error === 'string' && payload.error.trim() ? payload.error.trim() : undefined;
  const errorDetail =
    typeof payload.errorDetail === 'string' && payload.errorDetail.trim() ? payload.errorDetail.trim() : undefined;
  return {
    id: rawId,
    kind,
    name,
    label,
    status,
    startedAt,
    ...(endedAt !== undefined ? { endedAt } : {}),
    ...(summary ? { summary } : {}),
    ...(error ? { error } : {}),
    ...(errorDetail ? { errorDetail } : {}),
  };
}

export function mergeRemoteRunOverlay(item: Run, overlay: RemoteRunDeltaOverlay | undefined): Run {
  if (!overlay) return item;
  const itemTerminal = isTerminalRunStatus(item.status);
  // Never regress an authoritative terminal run status back to an active status from a stale overlay.
  const overlayStatus =
    !itemTerminal && overlay.status && isValidRunStatus(overlay.status) ? overlay.status : undefined;
  const mergedStepNotes = mergeStepNotes(item.stepNotes, overlay.stepNotes);
  const latestOverlayNoteId = overlay.stepNotes?.at(-1)?.id;
  const itemCaughtUpToReset =
    Boolean(latestOverlayNoteId) && Boolean(item.stepNotes?.some((note) => note.id === latestOverlayNoteId));
  const pendingUnmatchedReset = Boolean(overlay.textReset && latestOverlayNoteId && !itemCaughtUpToReset);
  const overlayHighWaterSeq =
    typeof overlay.lastSeq === 'number' && typeof overlay.catchUpTargetSeq === 'number'
      ? Math.max(overlay.lastSeq, overlay.catchUpTargetSeq)
      : (overlay.lastSeq ?? overlay.catchUpTargetSeq);
  const itemCaughtUpBySeq =
    !pendingUnmatchedReset &&
    typeof item.lastSeq === 'number' &&
    typeof overlayHighWaterSeq === 'number' &&
    item.lastSeq >= overlayHighWaterSeq;
  const preserveReset = !itemTerminal && Boolean(overlay.textReset) && !itemCaughtUpToReset && !itemCaughtUpBySeq;
  const mergedText = itemTerminal
    ? item.text
    : preserveReset
      ? (overlay.text ?? '')
      : reconcileStreamText({
          baseText: item.text,
          baseSeq: item.lastSeq,
          overlayText: overlay.text,
          deltas: overlay.textDeltas,
          overlayFromSeq: overlay.fromSeq,
          overlayLastSeq: overlay.lastSeq,
          catchUpTargetSeq: overlay.catchUpTargetSeq,
          itemCaughtUpBySeq,
        });
  const mergedReasoning = itemTerminal
    ? item.reasoning
    : reconcileStreamText({
        baseText: item.reasoning,
        baseSeq: item.lastSeq,
        overlayText: overlay.reasoning,
        deltas: overlay.reasoningDeltas,
        overlayFromSeq: overlay.fromSeq,
        overlayLastSeq: overlay.lastSeq,
        catchUpTargetSeq: overlay.catchUpTargetSeq,
        itemCaughtUpBySeq,
      });
  const mergedSteps = mergeSteps(item.steps, overlay.steps);
  const mergedUiBlocks = mergeUiBlocks(item.uiBlocks, overlay.uiBlocks);
  const mergedSteered = mergeSteeredInputs(item.steeredInputs, overlay.steeredInputs);
  const mergedResult = overlay.stepResults ? { ...(item.result ?? {}), stepResults: overlay.stepResults } : item.result;
  return {
    ...item,
    ...(overlayStatus ? { status: overlayStatus } : {}),
    text: mergedText ?? '',
    ...(mergedReasoning ? { reasoning: mergedReasoning } : {}),
    ...(mergedSteps ? { steps: mergedSteps } : {}),
    ...(mergedStepNotes ? { stepNotes: mergedStepNotes } : {}),
    ...(mergedUiBlocks ? { uiBlocks: mergedUiBlocks } : {}),
    ...(mergedSteered ? { steeredInputs: mergedSteered } : {}),
    ...(mergedResult ? { result: mergedResult } : {}),
  };
}

/**
 * Applies a `run.stepNote` remote stream event onto the ephemeral overlay map,
 * archiving the narration note and resetting pre-tool streaming text when requested.
 */
export function applyStepNoteOverlay(
  current: Record<string, RemoteRunDeltaOverlay>,
  runId: string,
  payload: Record<string, unknown>,
  seq?: number,
): Record<string, RemoteRunDeltaOverlay> {
  const cur = current[runId];
  if (isStaleOverlaySeq(cur, seq)) return current;
  const note = parseOverlayStepNote(payload, seq);
  const resetText = payload.resetText === true;
  if (!note && !resetText) return current;
  const base = cur ?? {};
  const lastSeq = nextOverlaySeq(base, seq);
  const catchUpResolved =
    base.needsCatchUp &&
    typeof lastSeq === 'number' &&
    (base.catchUpTargetSeq === undefined || lastSeq >= base.catchUpTargetSeq);
  return {
    ...current,
    [runId]: {
      ...base,
      ...(lastSeq !== undefined ? { lastSeq } : {}),
      ...(resetText
        ? {
            text: '',
            textDeltas: undefined,
            textReset: true,
            fromSeq: computeOverlayFromSeq(undefined, base.reasoningDeltas),
          }
        : {}),
      ...(catchUpResolved ? { needsCatchUp: undefined, catchUpTargetSeq: undefined } : {}),
      ...(note ? { stepNotes: mergeStepNotes(base.stepNotes, [note]) } : {}),
    },
  };
}

/**
 * Applies an incoming `run.status` delta while ignoring late out-of-order non-terminal
 * transitions once a run overlay or authoritative record has already settled.
 */
export function applyStatusOverlay(
  current: Record<string, RemoteRunDeltaOverlay>,
  runId: string,
  candidate: unknown,
  authoritativeStatus?: Run['status'],
  seq?: number,
): Record<string, RemoteRunDeltaOverlay> {
  if (!isValidRunStatus(candidate)) return current;
  if (authoritativeStatus && isTerminalRunStatus(authoritativeStatus) && !isTerminalRunStatus(candidate)) {
    return current;
  }
  const cur = current[runId];
  if (isStaleOverlaySeq(cur, seq)) return current;
  if (cur && (cur.settledAt !== undefined || isTerminalRunStatus(cur.status)) && !isTerminalRunStatus(candidate)) {
    return current;
  }
  const lastSeq = nextOverlaySeq(cur, seq);
  const catchUpResolved =
    cur?.needsCatchUp &&
    typeof lastSeq === 'number' &&
    (cur.catchUpTargetSeq === undefined || lastSeq >= cur.catchUpTargetSeq);
  return {
    ...current,
    [runId]: {
      ...(cur ?? {}),
      ...(lastSeq !== undefined ? { lastSeq } : {}),
      ...(catchUpResolved ? { needsCatchUp: undefined, catchUpTargetSeq: undefined } : {}),
      status: candidate,
    },
  };
}

/**
 * Marks an existing streaming overlay as settled without immediately dropping it,
 * preventing high-latency Relay visual flashes while the authoritative run list catches up.
 */
export function applySettledOverlay(
  current: Record<string, RemoteRunDeltaOverlay>,
  runId: string,
  payload: Record<string, unknown>,
  nowMs = Date.now(),
  seq?: number,
): Record<string, RemoteRunDeltaOverlay> {
  const existing = current[runId];
  if (!existing) return current;
  if (isStaleOverlaySeq(existing, seq)) return current;
  const candidateStatus = payload.runStatus ?? payload.status;
  const lastSeq = nextOverlaySeq(existing, seq);
  return {
    ...current,
    [runId]: {
      ...existing,
      ...(lastSeq !== undefined ? { lastSeq } : {}),
      ...(isValidRunStatus(candidateStatus) ? { status: candidateStatus } : {}),
      needsCatchUp: undefined,
      catchUpTargetSeq: undefined,
      settledAt: nowMs,
    },
  };
}

function mapRawRunEventType(rawType: string, payload: Record<string, unknown>): string | null {
  if (rawType.startsWith('run.')) return rawType;
  if (rawType === 'delta') return 'run.delta';
  if (rawType === 'reasoning_delta') return 'run.reasoning';
  if (rawType === 'step_note') return 'run.stepNote';
  if (rawType === 'step' || rawType === 'tool_start' || rawType === 'tool_end') return 'run.step';
  if (rawType === 'dag_steps') return 'run.dagSteps';
  if (rawType === 'ui_block') return 'run.uiBlock';
  if (rawType === 'steer_injected') return 'run.steer';
  if (rawType === 'settled') return 'run.settled';
  if (
    rawType === 'preparing' ||
    rawType === 'started' ||
    rawType === 'waiting' ||
    rawType === 'resumed' ||
    rawType === 'cancelling' ||
    (rawType === 'attempt_phase' && typeof payload.runStatus === 'string')
  ) {
    return 'run.status';
  }
  return null;
}

/**
 * Applies a single remote run stream event (`run.delta`, `run.reasoning`, `run.stepNote`,
 * `run.step`, `run.dagSteps`, `run.uiBlock`, `run.steer`, `run.status`, `run.settled`)
 * onto the ephemeral overlay map while enforcing monotonic `lastSeq` ordering and exact
 * `(fromSeq, seq)` delta reconciliation.
 */
export function applyRemoteRunEventOverlay(
  current: Record<string, RemoteRunDeltaOverlay>,
  event: {
    runId: string;
    type: string;
    payload: Record<string, unknown>;
    seq?: number;
    authoritativeStatus?: Run['status'];
    authoritativeLastSeq?: number;
    nowMs?: number;
    onCatchUpNeeded?: (runId: string) => void;
    /** Internal flag set when replaying un-coalesced `runs.events` catch-up records. */
    isCatchUpReplay?: boolean;
  },
): Record<string, RemoteRunDeltaOverlay> {
  const {
    runId,
    type,
    payload,
    seq,
    authoritativeStatus,
    authoritativeLastSeq,
    nowMs,
    onCatchUpNeeded,
    isCatchUpReplay,
  } = event;
  const cur = current[runId];
  if (type === 'run.settled') {
    return applySettledOverlay(current, runId, payload, nowMs, seq);
  }
  if (isStaleOverlaySeq(cur, seq)) return current;
  if (
    !isCatchUpReplay &&
    !cur?.textReset &&
    typeof seq === 'number' &&
    typeof authoritativeLastSeq === 'number' &&
    seq <= authoritativeLastSeq
  ) {
    return current;
  }

  if ((type === 'run.delta' || type === 'run.reasoning') && typeof payload.text === 'string') {
    const fromSeq = parseDeltaFromSeq(payload, seq);
    const curSeq = typeof cur?.lastSeq === 'number' ? cur.lastSeq : undefined;
    const authSeq =
      !isCatchUpReplay && !cur?.textReset && typeof authoritativeLastSeq === 'number'
        ? authoritativeLastSeq
        : undefined;
    const baselineSeq = curSeq !== undefined && authSeq !== undefined ? Math.max(curSeq, authSeq) : (curSeq ?? authSeq);

    // While waiting on an in-flight catch-up, hold live deltas rather than creating a gap.
    if (!isCatchUpReplay && cur?.needsCatchUp) {
      const nextTarget = typeof seq === 'number' ? Math.max(cur.catchUpTargetSeq ?? 0, seq) : cur.catchUpTargetSeq;
      onCatchUpNeeded?.(runId);
      if (nextTarget === cur.catchUpTargetSeq) return current;
      return {
        ...current,
        [runId]: {
          ...cur,
          catchUpTargetSeq: nextTarget,
        },
      };
    }

    // Partial overlap (`fromSeq <= baselineSeq < seq`): do not concatenate or fuzzy-merge; trigger catch-up.
    if (
      typeof baselineSeq === 'number' &&
      baselineSeq > 0 &&
      typeof fromSeq === 'number' &&
      typeof seq === 'number' &&
      fromSeq <= baselineSeq &&
      seq > baselineSeq
    ) {
      const nextTarget = Math.max(cur?.catchUpTargetSeq ?? 0, seq);
      onCatchUpNeeded?.(runId);
      return {
        ...current,
        [runId]: {
          ...(cur ?? {}),
          lastSeq: baselineSeq,
          needsCatchUp: true,
          catchUpTargetSeq: nextTarget,
        },
      };
    }

    const lastSeq = nextOverlaySeq(cur, seq);
    const seqPatch = lastSeq !== undefined ? { lastSeq } : {};
    const catchUpResolved =
      isCatchUpReplay &&
      cur?.needsCatchUp &&
      typeof lastSeq === 'number' &&
      (cur.catchUpTargetSeq === undefined || lastSeq >= cur.catchUpTargetSeq);
    const catchUpPatch = catchUpResolved ? { needsCatchUp: undefined, catchUpTargetSeq: undefined } : {};

    if (type === 'run.delta') {
      const nextTextDeltas =
        typeof fromSeq === 'number' && typeof seq === 'number' && payload.text.length > 0
          ? [...(cur?.textDeltas ?? []), { fromSeq, seq, text: payload.text }]
          : cur?.textDeltas;
      const nextFromSeq = computeOverlayFromSeq(nextTextDeltas, cur?.reasoningDeltas) ?? cur?.fromSeq;
      return {
        ...current,
        [runId]: {
          ...(cur ?? {}),
          ...seqPatch,
          ...catchUpPatch,
          ...(nextFromSeq !== undefined ? { fromSeq: nextFromSeq } : {}),
          ...(nextTextDeltas ? { textDeltas: nextTextDeltas } : {}),
          text: (cur?.text ?? '') + payload.text,
        },
      };
    }

    const nextReasoningDeltas =
      typeof fromSeq === 'number' && typeof seq === 'number' && payload.text.length > 0
        ? [...(cur?.reasoningDeltas ?? []), { fromSeq, seq, text: payload.text }]
        : cur?.reasoningDeltas;
    const nextFromSeq = computeOverlayFromSeq(cur?.textDeltas, nextReasoningDeltas) ?? cur?.fromSeq;
    return {
      ...current,
      [runId]: {
        ...(cur ?? {}),
        ...seqPatch,
        ...catchUpPatch,
        ...(nextFromSeq !== undefined ? { fromSeq: nextFromSeq } : {}),
        ...(nextReasoningDeltas ? { reasoningDeltas: nextReasoningDeltas } : {}),
        reasoning: (cur?.reasoning ?? '') + payload.text,
      },
    };
  }

  const lastSeq = nextOverlaySeq(cur, seq);
  const catchUpResolved =
    isCatchUpReplay &&
    cur?.needsCatchUp &&
    typeof lastSeq === 'number' &&
    (cur.catchUpTargetSeq === undefined || lastSeq >= cur.catchUpTargetSeq);
  const seqPatch = {
    ...(lastSeq !== undefined ? { lastSeq } : {}),
    ...(catchUpResolved ? { needsCatchUp: undefined, catchUpTargetSeq: undefined } : {}),
  };

  if (type === 'run.stepNote') {
    return applyStepNoteOverlay(current, runId, payload, seq);
  }
  if (type === 'run.step') {
    const step = parseOverlayStep(payload, seq);
    if (!step) return current;
    return { ...current, [runId]: { ...(cur ?? {}), ...seqPatch, steps: upsertRunStep(cur?.steps ?? [], step) } };
  }
  if (type === 'run.dagSteps' && payload.stepResults && typeof payload.stepResults === 'object') {
    const stepResults = payload.stepResults as Record<string, FlowStepExecutionState>;
    return { ...current, [runId]: { ...(cur ?? {}), ...seqPatch, stepResults } };
  }
  if (type === 'run.uiBlock' && payload.block && typeof payload.block === 'object') {
    const block = payload.block as RunUiBlock;
    if (typeof block.id !== 'string' || !block.id) return current;
    const existing = cur?.uiBlocks ?? [];
    const idx = existing.findIndex((b) => b.id === block.id);
    const nextBlocks = idx >= 0 ? existing.map((b, i) => (i === idx ? block : b)) : [...existing.slice(-11), block];
    return { ...current, [runId]: { ...(cur ?? {}), ...seqPatch, uiBlocks: nextBlocks } };
  }
  if (type === 'run.steer' && typeof payload.text === 'string') {
    const entry: RunSteeredInput = {
      id:
        typeof payload.messageId === 'string' && payload.messageId
          ? payload.messageId
          : `steer-${seq ?? nowMs ?? Date.now()}`,
      text: payload.text,
      createdAt: nowMs ?? Date.now(),
    };
    return {
      ...current,
      [runId]: { ...(cur ?? {}), ...seqPatch, steeredInputs: mergeSteeredInputs(cur?.steeredInputs, [entry]) },
    };
  }
  if (type === 'run.status') {
    const candidate = payload.runStatus ?? payload.status;
    return applyStatusOverlay(current, runId, candidate, authoritativeStatus, seq);
  }
  return current;
}

/**
 * Replays exact un-coalesced `runs.events` catch-up records onto an overlay entry
 * after a partial-overlap delta triggered catch-up.
 */
export function applyCatchUpEventsToOverlay(
  current: Record<string, RemoteRunDeltaOverlay>,
  runId: string,
  events: ReadonlyArray<{ seq?: number; type?: string; payload?: Record<string, unknown> }>,
  options?: { authoritativeStatus?: Run['status']; nowMs?: number },
): Record<string, RemoteRunDeltaOverlay> {
  let next = current;
  for (const item of events) {
    const rawType = typeof item.type === 'string' ? item.type : '';
    const payload = item.payload && typeof item.payload === 'object' ? item.payload : {};
    const mappedType = mapRawRunEventType(rawType, payload);
    if (!mappedType) continue;
    next = applyRemoteRunEventOverlay(next, {
      runId,
      type: mappedType,
      payload,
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
    return {
      ...next,
      [runId]: {
        ...updated,
        needsCatchUp: undefined,
        catchUpTargetSeq: undefined,
      },
    };
  }
  return next;
}

/**
 * Drops any overlay whose authoritative `runs` entry has already reached a terminal status
 * (even when `run.settled` was missed during reconnect), once a settled overlay's grace window expires,
 * or trims caught-up streaming text buffers on non-terminal runs so subsequent deltas do not duplicate.
 */
export function pruneSettledOverlays(
  current: Record<string, RemoteRunDeltaOverlay>,
  runs: readonly Run[],
  nowMs = Date.now(),
  graceMs = SETTLED_OVERLAY_GRACE_MS,
): Record<string, RemoteRunDeltaOverlay> {
  let changed = false;
  const next: Record<string, RemoteRunDeltaOverlay> = {};
  const byId = new Map(runs.map((run) => [run.id, run]));
  for (const [runId, overlay] of Object.entries(current)) {
    const authoritative = byId.get(runId);
    if (authoritative && isTerminalRunStatus(authoritative.status)) {
      changed = true;
      continue;
    }
    if (overlay.settledAt !== undefined && nowMs - overlay.settledAt >= graceMs) {
      changed = true;
      continue;
    }
    if (authoritative && typeof authoritative.lastSeq === 'number') {
      const pendingUnmatchedReset = hasPendingUnmatchedReset(authoritative, overlay);
      if (!pendingUnmatchedReset) {
        const authSeq = authoritative.lastSeq;
        const overlayMaxSeq = Math.max(overlay.lastSeq ?? -1, overlay.catchUpTargetSeq ?? -1);
        if (overlayMaxSeq >= 0 && authSeq >= overlayMaxSeq) {
          const nextLastSeq = Math.max(overlay.lastSeq ?? 0, authSeq);
          if (
            overlay.text !== undefined ||
            overlay.textDeltas !== undefined ||
            overlay.reasoning !== undefined ||
            overlay.reasoningDeltas !== undefined ||
            overlay.textReset ||
            overlay.fromSeq !== undefined ||
            overlay.needsCatchUp ||
            overlay.catchUpTargetSeq !== undefined ||
            overlay.lastSeq !== nextLastSeq
          ) {
            next[runId] = {
              ...overlay,
              lastSeq: nextLastSeq,
              fromSeq: undefined,
              text: undefined,
              textDeltas: undefined,
              reasoning: undefined,
              reasoningDeltas: undefined,
              textReset: undefined,
              needsCatchUp: undefined,
              catchUpTargetSeq: undefined,
            };
            changed = true;
            continue;
          }
        } else if (overlayMaxSeq > authSeq) {
          // Check if the snapshot landed inside a coalesced delta range (`fromSeq <= authSeq < seq`).
          const textStraddles = hasDeltaOverlapWithSeq(overlay.textDeltas, authSeq);
          const reasoningStraddles = hasDeltaOverlapWithSeq(overlay.reasoningDeltas, authSeq);
          if (textStraddles || reasoningStraddles) {
            next[runId] = {
              ...overlay,
              lastSeq: authSeq,
              fromSeq: undefined,
              text: undefined,
              textDeltas: undefined,
              reasoning: undefined,
              reasoningDeltas: undefined,
              needsCatchUp: true,
              catchUpTargetSeq: overlayMaxSeq,
            };
            changed = true;
            continue;
          }
          // Trim any leading deltas already persisted in `authoritative`.
          const trimmedTextDeltas = overlay.textDeltas?.filter((d) => d.seq > authSeq);
          const trimmedReasoningDeltas = overlay.reasoningDeltas?.filter((d) => d.seq > authSeq);
          const textTrimmed =
            overlay.textDeltas !== undefined && trimmedTextDeltas!.length !== overlay.textDeltas.length;
          const reasoningTrimmed =
            overlay.reasoningDeltas !== undefined && trimmedReasoningDeltas!.length !== overlay.reasoningDeltas.length;
          const catchUpResolved =
            overlay.needsCatchUp && typeof overlay.catchUpTargetSeq === 'number' && authSeq >= overlay.catchUpTargetSeq;
          if (textTrimmed || reasoningTrimmed || catchUpResolved) {
            const finalTextDeltas = trimmedTextDeltas && trimmedTextDeltas.length > 0 ? trimmedTextDeltas : undefined;
            const finalReasoningDeltas =
              trimmedReasoningDeltas && trimmedReasoningDeltas.length > 0 ? trimmedReasoningDeltas : undefined;
            next[runId] = {
              ...overlay,
              ...(textTrimmed ? { textDeltas: finalTextDeltas, text: joinDeltaText(finalTextDeltas) } : {}),
              ...(reasoningTrimmed
                ? { reasoningDeltas: finalReasoningDeltas, reasoning: joinDeltaText(finalReasoningDeltas) }
                : {}),
              fromSeq: computeOverlayFromSeq(finalTextDeltas, finalReasoningDeltas),
              ...(catchUpResolved ? { needsCatchUp: undefined, catchUpTargetSeq: undefined } : {}),
            };
            changed = true;
            continue;
          }
        }
      }
    }
    next[runId] = overlay;
  }
  return changed ? next : current;
}

/**
 * Shared remote topic subscription and ephemeral streaming overlay hook for
 * BOT, Group Chat, and Flow views when operating against a remote host.
 */
export function createRemoteTopicRunOverlay(params: {
  scopeKey: Accessor<string>;
  topics: Accessor<string[]>;
  runs?: Accessor<Run[]>;
  isRemote: Accessor<boolean>;
  activeHostId: Accessor<string | undefined>;
  settledGraceMs?: number;
  onCatchUpNeeded?: (runId: string) => void | Promise<void>;
}) {
  const [remoteLiveByRun, setRemoteLiveByRun] = createSignal<Record<string, RemoteRunDeltaOverlay>>({});
  const settledTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const inFlightCatchUps = new Set<string>();
  const settledGraceMs = params.settledGraceMs ?? SETTLED_OVERLAY_GRACE_MS;
  let scopeToken = 0;

  const clearSettledTimer = (runId: string) => {
    const timer = settledTimers.get(runId);
    if (timer !== undefined) {
      clearTimeout(timer);
      settledTimers.delete(runId);
    }
  };

  const clearAllSettledTimers = () => {
    for (const timer of settledTimers.values()) clearTimeout(timer);
    settledTimers.clear();
  };

  const triggerCatchUp = (runId: string) => {
    if (inFlightCatchUps.has(runId)) return;
    if (params.onCatchUpNeeded) {
      inFlightCatchUps.add(runId);
      void Promise.resolve(params.onCatchUpNeeded(runId))
        .catch(() => {})
        .finally(() => {
          inFlightCatchUps.delete(runId);
        });
      return;
    }
    if (!desktopBridge()) return;
    inFlightCatchUps.add(runId);
    const token = scopeToken;
    const authoritative = params.runs?.().find((run) => run.id === runId);
    const cur = remoteLiveByRun()[runId];
    const afterSeq = Math.max(authoritative?.lastSeq ?? 0, cur?.lastSeq ?? 0);
    void invoke<Array<{ seq?: number; type?: string; payload?: Record<string, unknown> }>>('runs.events', {
      runId,
      afterSeq,
      limit: 200,
    })
      .then((events) => {
        if (token !== scopeToken) return;
        if (Array.isArray(events) && events.length > 0) {
          setRemoteLiveByRun((prev) =>
            applyCatchUpEventsToOverlay(prev, runId, events, {
              authoritativeStatus: params.runs?.().find((run) => run.id === runId)?.status,
            }),
          );
        }
        if (remoteLiveByRun()[runId]?.needsCatchUp) {
          refreshHostViews();
        }
      })
      .catch(() => {
        if (token !== scopeToken) return;
        refreshHostViews();
      })
      .finally(() => {
        inFlightCatchUps.delete(runId);
      });
  };

  // Clear stale overlays whenever switching host, remote mode, or viewed entity.
  createEffect(
    () => `${params.isRemote() ? '1' : '0'}:${params.activeHostId() ?? ''}:${params.scopeKey()}`,
    () => {
      scopeToken += 1;
      inFlightCatchUps.clear();
      clearAllSettledTimers();
      setRemoteLiveByRun({});
    },
  );

  // Drop settled overlays as soon as the authoritative runs list catches up to terminal state.
  createEffect(
    () => params.runs?.(),
    (authoritativeRuns) => {
      if (!authoritativeRuns) return;
      const catchUpIds: string[] = [];
      setRemoteLiveByRun((prev) => {
        const pruned = pruneSettledOverlays(prev, authoritativeRuns, Date.now(), settledGraceMs);
        if (pruned !== prev) {
          for (const runId of Object.keys(prev)) {
            if (!pruned[runId]) clearSettledTimer(runId);
          }
          for (const [runId, entry] of Object.entries(pruned)) {
            if (entry.needsCatchUp && !prev[runId]?.needsCatchUp) {
              catchUpIds.push(runId);
            }
          }
        }
        return pruned;
      });
      for (const runId of catchUpIds) {
        triggerCatchUp(runId);
      }
    },
  );

  // Deduplicate topic subscription strings so periodic refreshes with unchanged active run IDs
  // do not repeatedly invoke `remoteClients.setViewedTopics`.
  const topicsKey = createMemo(() => {
    if (!params.isRemote()) return '';
    const unique = Array.from(new Set(params.topics().filter((topic) => topic.length > 0)));
    return unique.join('\u0000');
  });

  createEffect(topicsKey, (key) => {
    if (!key || !desktopBridge()) return;
    void invoke('remoteClients.setViewedTopics', { topics: key.split('\u0000') }).catch(() => {});
  });

  onCleanup(() => {
    scopeToken += 1;
    inFlightCatchUps.clear();
    clearAllSettledTimers();
    if (params.isRemote() && desktopBridge()) {
      void invoke('remoteClients.setViewedTopics', { topics: [] }).catch(() => {});
    }
  });

  const unsubRemoteRunStream = desktopBridge()?.subscribe((event) => {
    const rt = event.runtime as
      | {
          kind?: string;
          hostId?: string;
          seq?: number;
          type?: string;
          payload?: Record<string, unknown>;
        }
      | undefined;
    if (rt?.kind !== 'remote_run_event') return;
    if (rt.hostId && rt.hostId !== params.activeHostId()) return;
    const payload = rt.payload;
    const runId = typeof payload?.runId === 'string' ? payload.runId : '';
    if (!runId || !payload) return;
    const authoritative = params.runs?.().find((run) => run.id === runId);
    if (rt.type === 'run.settled') {
      if (authoritative && isTerminalRunStatus(authoritative.status)) {
        clearSettledTimer(runId);
        setRemoteLiveByRun((prev) => {
          if (!prev[runId]) return prev;
          const next = { ...prev };
          delete next[runId];
          return next;
        });
        return;
      }
      setRemoteLiveByRun((prev) => {
        if (!prev[runId] || isStaleOverlaySeq(prev[runId], rt.seq)) return prev;
        clearSettledTimer(runId);
        settledTimers.set(
          runId,
          setTimeout(() => {
            settledTimers.delete(runId);
            setRemoteLiveByRun((latest) => {
              if (!latest[runId] || latest[runId]?.settledAt === undefined) return latest;
              const next = { ...latest };
              delete next[runId];
              return next;
            });
          }, settledGraceMs),
        );
        return applySettledOverlay(prev, runId, payload, Date.now(), rt.seq);
      });
      return;
    }
    let catchUpRunId: string | undefined;
    setRemoteLiveByRun((prev) =>
      applyRemoteRunEventOverlay(prev, {
        runId,
        type: rt.type ?? '',
        payload,
        seq: rt.seq,
        authoritativeStatus: authoritative?.status,
        authoritativeLastSeq: !hasPendingUnmatchedReset(authoritative, prev[runId])
          ? authoritative?.lastSeq
          : undefined,
        onCatchUpNeeded: (id) => {
          catchUpRunId = id;
        },
      }),
    );
    if (catchUpRunId) {
      triggerCatchUp(catchUpRunId);
    }
  });
  onCleanup(() => unsubRemoteRunStream?.());

  return { remoteLiveByRun };
}

/**
 * Subscribes to remote BOT session & active run streaming topics when viewing a remote host
 * and maintains an ephemeral delta overlay without forcing full `runs.list` refetches.
 */
export function createRemoteBotRunOverlay(params: {
  botId: Accessor<string>;
  runs: Accessor<Run[]>;
  isRemote: Accessor<boolean>;
  activeHostId: Accessor<string | undefined>;
}) {
  return createRemoteTopicRunOverlay({
    scopeKey: () => `bot:${params.botId()}`,
    runs: params.runs,
    topics: () => {
      const activeRunIds = params
        .runs()
        .filter((r) => activeRunStatuses.has(r.status))
        .slice(0, 4)
        .map((r) => r.id);
      return [`bot:${params.botId()}:sessions`, ...activeRunIds.map((id) => `run:${id}`)];
    },
    isRemote: params.isRemote,
    activeHostId: params.activeHostId,
  });
}

/**
 * Subscribes to remote Group Chat session & active member run topics so multi-BOT
 * group replies stream smoothly without global `runs.list` polling or truncation.
 */
export function createRemoteGroupRunOverlay(params: {
  groupChatId: Accessor<string>;
  runs: Accessor<Run[]>;
  isRemote: Accessor<boolean>;
  activeHostId: Accessor<string | undefined>;
}) {
  return createRemoteTopicRunOverlay({
    scopeKey: () => `group:${params.groupChatId()}`,
    runs: params.runs,
    topics: () => {
      const activeRunIds = params
        .runs()
        .filter((r) => activeRunStatuses.has(r.status))
        .slice(0, 6)
        .map((r) => r.id);
      return [`group:${params.groupChatId()}:sessions`, ...activeRunIds.map((id) => `run:${id}`)];
    },
    isRemote: params.isRemote,
    activeHostId: params.activeHostId,
  });
}

/**
 * Subscribes to remote `flows:overview` and active/viewed Flow run topics so DAG step progress
 * and status transitions update live in remote desktop mode.
 */
export function createRemoteFlowRunOverlay(params: {
  flowId: Accessor<string>;
  runs: Accessor<Run[]>;
  selectedRunId?: Accessor<string | undefined>;
  isRemote: Accessor<boolean>;
  activeHostId: Accessor<string | undefined>;
}) {
  return createRemoteTopicRunOverlay({
    scopeKey: () => `flow:${params.flowId()}`,
    runs: params.runs,
    topics: () => {
      const ids = new Set<string>();
      for (const r of params.runs()) {
        if (activeRunStatuses.has(r.status)) {
          ids.add(r.id);
          if (ids.size >= 4) break;
        }
      }
      const viewed = params.selectedRunId?.();
      if (viewed) {
        const matched = params.runs().find((r) => r.id === viewed);
        if (!matched || activeRunStatuses.has(matched.status)) {
          ids.add(viewed);
        }
      }
      return ['flows:overview', ...Array.from(ids).map((id) => `run:${id}`)];
    },
    isRemote: params.isRemote,
    activeHostId: params.activeHostId,
  });
}
