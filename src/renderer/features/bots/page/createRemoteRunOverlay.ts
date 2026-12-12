import { isTerminalRunStatus, isValidRunStatus } from '@tidehand/remote-protocol';
import { createEffect, createMemo, createSignal, onCleanup, type Accessor } from 'solid-js';
import type { FlowStepExecutionState } from '../../../../shared/flow-graph';
import type { Run } from '../../../../shared/host';
import { activeRunStatuses, desktopBridge, invoke } from '../../../app/host';

type RunStep = NonNullable<Run['steps']>[number];
type RunStepNote = NonNullable<Run['stepNotes']>[number];
type RunUiBlock = NonNullable<Run['uiBlocks']>[number];
type RunSteeredInput = NonNullable<Run['steeredInputs']>[number];

export const SETTLED_OVERLAY_GRACE_MS = 3_000;

export interface RemoteRunDeltaOverlay {
  text?: string;
  textReset?: boolean;
  reasoning?: string;
  status?: Run['status'];
  steps?: RunStep[];
  stepNotes?: RunStepNote[];
  uiBlocks?: RunUiBlock[];
  stepResults?: Record<string, FlowStepExecutionState>;
  steeredInputs?: RunSteeredInput[];
  settledAt?: number;
  lastSeq?: number;
}

function isStaleOverlaySeq(cur: RemoteRunDeltaOverlay | undefined, seq: number | undefined): boolean {
  return typeof seq === 'number' && typeof cur?.lastSeq === 'number' && seq <= cur.lastSeq;
}

function nextOverlaySeq(cur: RemoteRunDeltaOverlay | undefined, seq: number | undefined): number | undefined {
  if (typeof seq !== 'number') return cur?.lastSeq;
  return typeof cur?.lastSeq === 'number' ? Math.max(cur.lastSeq, seq) : seq;
}

function mergeStreamText(base: string | undefined, overlay: string | undefined): string | undefined {
  if (!overlay) return base;
  if (!base) return overlay;
  if (overlay.startsWith(base)) return overlay;
  if (base.startsWith(overlay) || base.endsWith(overlay)) return base;
  const maxOverlap = Math.min(base.length, overlay.length);
  for (let len = maxOverlap; len >= 2; len -= 1) {
    if (base.endsWith(overlay.slice(0, len))) {
      return `${base}${overlay.slice(len)}`;
    }
  }
  return `${base}${overlay}`;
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
  const itemCaughtUpBySeq =
    !pendingUnmatchedReset &&
    typeof item.lastSeq === 'number' &&
    typeof overlay.lastSeq === 'number' &&
    item.lastSeq >= overlay.lastSeq;
  const preserveReset = !itemTerminal && Boolean(overlay.textReset) && !itemCaughtUpToReset && !itemCaughtUpBySeq;
  const mergedText = preserveReset
    ? (overlay.text ?? '')
    : itemCaughtUpBySeq
      ? item.text
      : mergeStreamText(item.text, overlay.text);
  const mergedReasoning = itemCaughtUpBySeq ? item.reasoning : mergeStreamText(item.reasoning, overlay.reasoning);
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
  return {
    ...current,
    [runId]: {
      ...base,
      ...(lastSeq !== undefined ? { lastSeq } : {}),
      ...(resetText ? { text: '', textReset: true } : {}),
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
  return {
    ...current,
    [runId]: {
      ...(cur ?? {}),
      ...(lastSeq !== undefined ? { lastSeq } : {}),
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
      settledAt: nowMs,
    },
  };
}

/**
 * Applies a single remote run stream event (`run.delta`, `run.reasoning`, `run.stepNote`,
 * `run.step`, `run.dagSteps`, `run.uiBlock`, `run.steer`, `run.status`, `run.settled`)
 * onto the ephemeral overlay map while enforcing monotonic `lastSeq` ordering.
 */
export function applyRemoteRunEventOverlay(
  current: Record<string, RemoteRunDeltaOverlay>,
  event: {
    runId: string;
    type: string;
    payload: Record<string, unknown>;
    seq?: number;
    authoritativeStatus?: Run['status'];
    nowMs?: number;
  },
): Record<string, RemoteRunDeltaOverlay> {
  const { runId, type, payload, seq, authoritativeStatus, nowMs } = event;
  const cur = current[runId];
  if (type === 'run.settled') {
    return applySettledOverlay(current, runId, payload, nowMs, seq);
  }
  if (isStaleOverlaySeq(cur, seq)) return current;
  const lastSeq = nextOverlaySeq(cur, seq);
  const seqPatch = lastSeq !== undefined ? { lastSeq } : {};

  if (type === 'run.delta' && typeof payload.text === 'string') {
    return { ...current, [runId]: { ...(cur ?? {}), ...seqPatch, text: (cur?.text ?? '') + payload.text } };
  }
  if (type === 'run.reasoning' && typeof payload.text === 'string') {
    return { ...current, [runId]: { ...(cur ?? {}), ...seqPatch, reasoning: (cur?.reasoning ?? '') + payload.text } };
  }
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
      typeof overlay.lastSeq === 'number' &&
      authoritative.lastSeq >= overlay.lastSeq
    ) {
      const latestOverlayNoteId = overlay.stepNotes?.at(-1)?.id;
      const pendingUnmatchedReset = Boolean(
        overlay.textReset &&
          latestOverlayNoteId &&
          !authoritative.stepNotes?.some((note) => note.id === latestOverlayNoteId),
      );
      if (
        !pendingUnmatchedReset &&
        (overlay.text !== undefined || overlay.reasoning !== undefined || overlay.textReset)
      ) {
        next[runId] = {
          ...overlay,
          text: undefined,
          reasoning: undefined,
          textReset: undefined,
        };
        changed = true;
        continue;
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
}) {
  const [remoteLiveByRun, setRemoteLiveByRun] = createSignal<Record<string, RemoteRunDeltaOverlay>>({});
  const settledTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const settledGraceMs = params.settledGraceMs ?? SETTLED_OVERLAY_GRACE_MS;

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

  // Clear stale overlays whenever switching host, remote mode, or viewed entity.
  createEffect(
    () => `${params.isRemote() ? '1' : '0'}:${params.activeHostId() ?? ''}:${params.scopeKey()}`,
    () => {
      clearAllSettledTimers();
      setRemoteLiveByRun({});
    },
  );

  // Drop settled overlays as soon as the authoritative runs list catches up to terminal state.
  createEffect(
    () => params.runs?.(),
    (authoritativeRuns) => {
      if (!authoritativeRuns) return;
      setRemoteLiveByRun((prev) => {
        const pruned = pruneSettledOverlays(prev, authoritativeRuns, Date.now(), settledGraceMs);
        if (pruned !== prev) {
          for (const runId of Object.keys(prev)) {
            if (!pruned[runId]) clearSettledTimer(runId);
          }
        }
        return pruned;
      });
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
    if (rt.type === 'run.settled') {
      const authoritative = params.runs?.().find((run) => run.id === runId);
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
    const authoritative = rt.type === 'run.status' ? params.runs?.().find((run) => run.id === runId) : undefined;
    setRemoteLiveByRun((prev) =>
      applyRemoteRunEventOverlay(prev, {
        runId,
        type: rt.type ?? '',
        payload,
        seq: rt.seq,
        authoritativeStatus: authoritative?.status,
      }),
    );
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
