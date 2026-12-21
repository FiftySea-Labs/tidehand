import { isTerminalRunStatus, isValidRunStatus } from '@tidehand/remote-protocol';
import { createEffect, createMemo, createSignal, onCleanup, type Accessor } from 'solid-js';
import type { FlowStepExecutionState } from '../../../../shared/flow-graph';
import type { Run } from '../../../../shared/host';
import type { RunStepSubagentMeta, SubagentPreset, SubagentToolProfile } from '../../../../shared/subagents';
import { activeRunStatuses, desktopBridge, invoke, refreshHostViews } from '../../../app/host';

type RunStep = NonNullable<Run['steps']>[number];
type RunStepNote = NonNullable<Run['stepNotes']>[number];
type RunUiBlock = NonNullable<Run['uiBlocks']>[number];
type RunSteeredInput = NonNullable<Run['steeredInputs']>[number];

export const SETTLED_OVERLAY_GRACE_MS = 3_000;

export interface RemoteRunDeltaSegment {
  fromSeq: number;
  toSeq: number;
  text: string;
}

export interface RemoteRunDeltaOverlay {
  text?: string;
  textFromSeq?: number;
  textLastSeq?: number;
  textSegments?: RemoteRunDeltaSegment[];
  textReset?: boolean;
  textReplacedSeq?: number;
  reasoning?: string;
  reasoningFromSeq?: number;
  reasoningLastSeq?: number;
  reasoningSegments?: RemoteRunDeltaSegment[];
  reasoningReplacedSeq?: number;
  status?: Run['status'];
  steps?: RunStep[];
  stepNotes?: RunStepNote[];
  uiBlocks?: RunUiBlock[];
  stepResults?: Record<string, FlowStepExecutionState>;
  steeredInputs?: RunSteeredInput[];
  settledAt?: number;
  lastSeq?: number;
  needsCatchUp?: boolean;
  catchUpTargetSeq?: number;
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
const CLEAR_CATCH_UP = { needsCatchUp: undefined, catchUpTargetSeq: undefined } as const;

const RAW_EVENT_TYPE_MAP: Record<string, string> = {
  delta: 'run.delta',
  reasoning_delta: 'run.reasoning',
  step_note: 'run.stepNote',
  step: 'run.step',
  tool_start: 'run.step',
  tool_end: 'run.step',
  dag_steps: 'run.dagSteps',
  ui_block: 'run.uiBlock',
  steer_injected: 'run.steer',
  settled: 'run.settled',
};

const RAW_DEFAULT_STATUS_MAP: Record<string, Run['status']> = {
  preparing: 'preparing',
  started: 'running',
  waiting: 'waiting_approval',
  resumed: 'running',
  cancelling: 'cancelling',
};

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

function isResetMatchedByAuthoritative(
  authoritative: Run | undefined,
  overlay: RemoteRunDeltaOverlay | undefined,
): boolean {
  const latestOverlayNoteId = overlay?.stepNotes?.at(-1)?.id;
  return Boolean(latestOverlayNoteId && authoritative?.stepNotes?.some((note) => note.id === latestOverlayNoteId));
}

function hasPendingUnmatchedReset(authoritative: Run | undefined, overlay: RemoteRunDeltaOverlay | undefined): boolean {
  const latestOverlayNoteId = overlay?.stepNotes?.at(-1)?.id;
  return Boolean(overlay?.textReset && latestOverlayNoteId && !isResetMatchedByAuthoritative(authoritative, overlay));
}

function resolveSeqPatch(
  cur: RemoteRunDeltaOverlay | undefined,
  seq: number | undefined,
  isCatchUpReplay: boolean,
): Partial<RemoteRunDeltaOverlay> {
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

function holdOverlayForCatchUp(
  current: Record<string, RemoteRunDeltaOverlay>,
  runId: string,
  cur: RemoteRunDeltaOverlay,
  seq: number | undefined,
  onCatchUpNeeded?: (runId: string) => void,
): Record<string, RemoteRunDeltaOverlay> {
  const nextTarget = typeof seq === 'number' ? Math.max(cur.catchUpTargetSeq ?? 0, seq) : cur.catchUpTargetSeq;
  onCatchUpNeeded?.(runId);
  if (nextTarget === cur.catchUpTargetSeq) return current;
  return { ...current, [runId]: { ...cur, catchUpTargetSeq: nextTarget } };
}

function trimStreamSegmentsAfterAuthSeq(
  segments: readonly RemoteRunDeltaSegment[] | undefined,
  authSeq: number,
):
  | { resolved: false }
  | { resolved: true; text: string; fromSeq: number; lastSeq: number; segments: RemoteRunDeltaSegment[] }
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
function reconcileStreamText(
  baseText: string | undefined,
  baseSeq: number | undefined,
  overlayText: string | undefined,
  fromSeq: number | undefined,
  lastSeq: number | undefined,
  segments?: readonly RemoteRunDeltaSegment[],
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

function upsertRunStep(existing: RunStep[], incoming: RunStep): RunStep[] {
  const index = existing.findIndex((item) => item.id === incoming.id);
  if (index >= 0) {
    return existing.map((item, i) => {
      if (i !== index) return item;
      const merged: RunStep = {
        ...item,
        ...incoming,
        ...(incoming.subagent
          ? { subagent: { ...(item.subagent ?? {}), ...incoming.subagent } }
          : item.subagent
            ? { subagent: item.subagent }
            : {}),
      };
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
  for (const step of overlay) merged = upsertRunStep(merged, step);
  return merged;
}

function mergeStepNotes(base: Run['stepNotes'], overlay: RunStepNote[] | undefined): Run['stepNotes'] {
  if (!overlay || overlay.length === 0) return base;
  const merged = Array.isArray(base) ? [...base] : [];
  for (const note of overlay) {
    if (!merged.some((item) => item.id === note.id)) merged.push(note);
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
    if (!merged.some((item) => item.id === entry.id)) merged.push(entry);
  }
  return merged;
}

function parseOverlaySubagentMeta(raw: unknown): RunStepSubagentMeta | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const subagentId = typeof rec.subagentId === 'string' && rec.subagentId.trim() ? rec.subagentId.trim() : '';
  const childRunId = typeof rec.childRunId === 'string' && rec.childRunId.trim() ? rec.childRunId.trim() : '';
  const role = typeof rec.role === 'string' && rec.role.trim() ? rec.role.trim() : '';
  if (!subagentId || !childRunId || !role) return undefined;
  const batchId = typeof rec.batchId === 'string' && rec.batchId.trim() ? rec.batchId.trim() : subagentId;
  const toolProfile = (
    typeof rec.toolProfile === 'string' && rec.toolProfile.trim() ? rec.toolProfile.trim() : 'research'
  ) as SubagentToolProfile;
  const mode = rec.mode === 'async' ? 'async' : 'sync';
  const preset =
    rec.preset === 'researcher' || rec.preset === 'reviewer' || rec.preset === 'planner' || rec.preset === 'worker'
      ? (rec.preset as SubagentPreset)
      : undefined;
  return {
    subagentId,
    batchId,
    childRunId,
    role,
    ...(preset ? { preset } : {}),
    toolProfile,
    mode,
    readOnly: rec.readOnly === true,
    ...(typeof rec.maxSteps === 'number' ? { maxSteps: rec.maxSteps } : {}),
    ...(typeof rec.stepsCount === 'number' ? { stepsCount: rec.stepsCount } : {}),
    ...(typeof rec.modelId === 'string' && rec.modelId.trim() ? { modelId: rec.modelId.trim() } : {}),
    ...(typeof rec.latestActivity === 'string' && rec.latestActivity.trim()
      ? { latestActivity: rec.latestActivity.trim() }
      : {}),
    ...(rec.stepLimitReached === true ? { stepLimitReached: true } : {}),
    ...(rec.timedOut === true ? { timedOut: true } : {}),
  };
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
  const subagent = parseOverlaySubagentMeta(payload.subagent);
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
    ...(subagent ? { subagent } : {}),
  };
}

function mapRawRunEvent(
  rawType: string,
  payload: Record<string, unknown>,
): { type: string; payload: Record<string, unknown> } | null {
  if (rawType.startsWith('run.')) return { type: rawType, payload };
  const mapped = RAW_EVENT_TYPE_MAP[rawType];
  if (mapped) return { type: mapped, payload };
  const defaultStatus = RAW_DEFAULT_STATUS_MAP[rawType];
  if (defaultStatus || (rawType === 'attempt_phase' && typeof payload.runStatus === 'string')) {
    const hasExplicitStatus = isValidRunStatus(payload.runStatus) || isValidRunStatus(payload.status);
    return {
      type: 'run.status',
      payload: hasExplicitStatus || !defaultStatus ? payload : { ...payload, status: defaultStatus },
    };
  }
  return null;
}

export function mergeRemoteRunOverlay(item: Run, overlay: RemoteRunDeltaOverlay | undefined): Run {
  if (!overlay) return item;
  const itemTerminal = isTerminalRunStatus(item.status);
  // Never regress an authoritative terminal run status back to an active status from a stale overlay.
  const overlayStatus =
    !itemTerminal && overlay.status && isValidRunStatus(overlay.status) ? overlay.status : undefined;
  const mergedStepNotes = mergeStepNotes(item.stepNotes, overlay.stepNotes);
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
      : reconcileStreamText(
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
      : reconcileStreamText(
          item.reasoning,
          item.lastSeq,
          overlay.reasoning,
          overlay.reasoningFromSeq,
          overlay.reasoningLastSeq ?? overlay.lastSeq,
          overlay.reasoningSegments,
        );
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
  isCatchUpReplay = false,
): Record<string, RemoteRunDeltaOverlay> {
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
  isCatchUpReplay = false,
): Record<string, RemoteRunDeltaOverlay> {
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
  return {
    ...current,
    [runId]: {
      ...(cur ?? {}),
      ...resolveSeqPatch(cur, seq, isCatchUpReplay),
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
  if (!existing || isStaleOverlaySeq(existing, seq)) return current;
  const candidateStatus = payload.runStatus ?? payload.status;
  const lastSeq = nextOverlaySeq(existing, seq);
  return {
    ...current,
    [runId]: {
      ...existing,
      ...(lastSeq !== undefined ? { lastSeq } : {}),
      ...(isValidRunStatus(candidateStatus) ? { status: candidateStatus } : {}),
      ...CLEAR_CATCH_UP,
      settledAt: nowMs,
    },
  };
}

/**
 * Applies a single remote run stream event onto the ephemeral overlay map while enforcing
 * monotonic `lastSeq` ordering and exact `[fromSeq, lastSeq]` delta reconciliation.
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
  const { runId, type, payload, seq, authoritativeStatus, authoritativeLastSeq, nowMs, onCatchUpNeeded } = event;
  const isCatchUpReplay = Boolean(event.isCatchUpReplay);
  const cur = current[runId];
  if (type === 'run.settled') return applySettledOverlay(current, runId, payload, nowMs, seq);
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

  if ((type === 'run.delta' || type === 'run.reasoning') && typeof payload.text === 'string') {
    const fromSeq = parseDeltaFromSeq(payload, seq);
    const curSeq = typeof cur?.lastSeq === 'number' ? cur.lastSeq : undefined;
    const baselineSeq = curSeq !== undefined && authSeq !== undefined ? Math.max(curSeq, authSeq) : (curSeq ?? authSeq);

    // Partial overlap (`fromSeq <= baselineSeq < seq`): do not concatenate or fuzzy-merge; trigger catch-up.
    if (
      typeof baselineSeq === 'number' &&
      baselineSeq > 0 &&
      typeof fromSeq === 'number' &&
      typeof seq === 'number' &&
      fromSeq <= baselineSeq &&
      seq > baselineSeq
    ) {
      onCatchUpNeeded?.(runId);
      return {
        ...current,
        [runId]: {
          ...(cur ?? {}),
          ...(cur?.textLastSeq !== undefined && baselineSeq > cur.textLastSeq ? CLEAR_TEXT_STREAM : {}),
          ...(cur?.reasoningLastSeq !== undefined && baselineSeq > cur.reasoningLastSeq ? CLEAR_REASONING_STREAM : {}),
          lastSeq: baselineSeq,
          needsCatchUp: true,
          catchUpTargetSeq: Math.max(cur?.catchUpTargetSeq ?? 0, seq),
        },
      };
    }

    const isText = type === 'run.delta';
    const isReplace = payload.replace === true;
    const prevLast = isText ? cur?.textLastSeq : cur?.reasoningLastSeq;
    const alreadyPersisted = authSeq !== undefined && prevLast !== undefined && authSeq >= prevLast;
    const prevContent = isReplace || alreadyPersisted ? '' : ((isText ? cur?.text : cur?.reasoning) ?? '');
    const prevSegments =
      isReplace || alreadyPersisted ? undefined : isText ? cur?.textSegments : cur?.reasoningSegments;
    const nextFromSeq =
      (isReplace || alreadyPersisted ? undefined : isText ? cur?.textFromSeq : cur?.reasoningFromSeq) ?? fromSeq;
    const nextSegment =
      fromSeq !== undefined && seq !== undefined ? { fromSeq, toSeq: seq, text: payload.text } : undefined;
    const nextSegments = nextSegment ? [...(prevSegments ?? []), nextSegment] : prevSegments;
    const replaceSeq = seq ?? (cur?.lastSeq ?? 0) + 1;
    const contentPatch =
      isReplace || payload.text.length > 0
        ? isText
          ? {
              text: isReplace ? payload.text : prevContent + payload.text,
              ...(isReplace ? { textReplacedSeq: replaceSeq } : {}),
              ...(nextFromSeq !== undefined ? { textFromSeq: nextFromSeq } : {}),
              ...(seq !== undefined ? { textLastSeq: seq } : {}),
              ...(nextSegments ? { textSegments: nextSegments } : {}),
            }
          : {
              reasoning: isReplace ? payload.text : prevContent + payload.text,
              ...(isReplace ? { reasoningReplacedSeq: replaceSeq } : {}),
              ...(nextFromSeq !== undefined ? { reasoningFromSeq: nextFromSeq } : {}),
              ...(seq !== undefined ? { reasoningLastSeq: seq } : {}),
              ...(nextSegments ? { reasoningSegments: nextSegments } : {}),
            }
        : {};
    return { ...current, [runId]: { ...(cur ?? {}), ...seqPatch, ...contentPatch } };
  }

  if (type === 'run.stepNote') return applyStepNoteOverlay(current, runId, payload, seq, isCatchUpReplay);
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
    return applyStatusOverlay(
      current,
      runId,
      payload.runStatus ?? payload.status,
      authoritativeStatus,
      seq,
      isCatchUpReplay,
    );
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
    const payload = item.payload && typeof item.payload === 'object' ? item.payload : {};
    const mapped = mapRawRunEvent(typeof item.type === 'string' ? item.type : '', payload);
    if (!mapped) continue;
    next = applyRemoteRunEventOverlay(next, {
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

/**
 * Shared remote topic subscription and ephemeral streaming overlay hook for
 * BOT, Group Chat, and Flow views when operating against a remote host.
 */
export interface LocalRunEventScope {
  executorKind?: string;
  executorId?: string;
  groupChatId?: string;
  flowId?: string;
}

export function createRemoteTopicRunOverlay(params: {
  scopeKey: Accessor<string>;
  topics: Accessor<string[]>;
  runs?: Accessor<Run[]>;
  isRemote: Accessor<boolean>;
  activeHostId: Accessor<string | undefined>;
  matchLocalEvent?: (scope: LocalRunEventScope) => boolean;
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
        .finally(() => inFlightCatchUps.delete(runId));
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
        if (remoteLiveByRun()[runId]?.needsCatchUp) refreshHostViews();
      })
      .catch(() => {
        if (token === scopeToken) refreshHostViews();
      })
      .finally(() => inFlightCatchUps.delete(runId));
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
            if (entry.needsCatchUp && !prev[runId]?.needsCatchUp) catchUpIds.push(runId);
          }
        }
        return pruned;
      });
      for (const runId of catchUpIds) triggerCatchUp(runId);
    },
  );

  // Deduplicate topic subscription strings so periodic refreshes with unchanged active run IDs
  // do not repeatedly invoke `remoteClients.setViewedTopics`.
  const topicsKey = createMemo(() => {
    if (!params.isRemote()) return '';
    return Array.from(new Set(params.topics().filter((topic) => topic.length > 0))).join('\u0000');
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
          executorKind?: string;
          executorId?: string;
          groupChatId?: string;
          flowId?: string;
          payload?: Record<string, unknown>;
        }
      | undefined;
    const isRemoteEvent = rt?.kind === 'remote_run_event';
    const isLocalEvent = rt?.kind === 'local_run_event';
    if (!isRemoteEvent && !isLocalEvent) return;
    if (isRemoteEvent) {
      if (!params.isRemote()) return;
      if (rt.hostId && rt.hostId !== params.activeHostId()) return;
    } else {
      if (params.isRemote()) return;
      if (
        params.matchLocalEvent &&
        !params.matchLocalEvent({
          executorKind: rt.executorKind,
          executorId: rt.executorId,
          groupChatId: rt.groupChatId,
          flowId: rt.flowId,
        })
      ) {
        return;
      }
    }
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
    if (catchUpRunId) triggerCatchUp(catchUpRunId);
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
    matchLocalEvent: (scope) =>
      scope.executorKind === 'bot' && scope.executorId === params.botId() && !scope.groupChatId,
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
    matchLocalEvent: (scope) => scope.groupChatId === params.groupChatId(),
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
        if (!matched || activeRunStatuses.has(matched.status)) ids.add(viewed);
      }
      return ['flows:overview', ...Array.from(ids).map((id) => `run:${id}`)];
    },
    isRemote: params.isRemote,
    activeHostId: params.activeHostId,
    matchLocalEvent: (scope) =>
      scope.executorKind === 'flow' && (scope.flowId === params.flowId() || scope.executorId === params.flowId()),
  });
}
