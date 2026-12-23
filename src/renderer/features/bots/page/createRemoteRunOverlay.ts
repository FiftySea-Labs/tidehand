import {
  applyCatchUpEvents,
  applyRunEventToOverlayMap,
  applySettledToOverlayMap,
  applyStatusToOverlayMap,
  applyStepNoteToOverlayMap,
  hasPendingUnmatchedReset,
  isStaleOverlaySeq,
  isTerminalRunStatus,
  mergeRunWithOverlay,
  pruneSettledRunOverlays,
  SETTLED_OVERLAY_GRACE_MS,
  type OverlayDeltaSegment,
  type RunOverlayState,
} from '@tidehand/remote-protocol';
import { createEffect, createMemo, createSignal, onCleanup, type Accessor } from 'solid-js';
import type { Run } from '../../../../shared/host';
import { activeRunStatuses, desktopBridge, invoke, refreshHostViews } from '../../../app/host';

type RunStep = NonNullable<Run['steps']>[number];
type RunUiBlock = NonNullable<Run['uiBlocks']>[number];

export { SETTLED_OVERLAY_GRACE_MS };
export type RemoteRunDeltaSegment = OverlayDeltaSegment;
export type RemoteRunDeltaOverlay = RunOverlayState<RunStep, RunUiBlock>;

export function mergeRemoteRunOverlay(item: Run, overlay: RemoteRunDeltaOverlay | undefined): Run {
  return mergeRunWithOverlay(item, overlay);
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
  return applyStepNoteToOverlayMap(current, runId, payload, seq, isCatchUpReplay);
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
  return applyStatusToOverlayMap(current, runId, candidate, authoritativeStatus, seq, isCatchUpReplay);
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
  return applySettledToOverlayMap(current, runId, payload, nowMs, seq);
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
  return applyRunEventToOverlayMap(current, event);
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
  return applyCatchUpEvents(current, runId, events, options);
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
  return pruneSettledRunOverlays(current, runs, nowMs, graceMs);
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
