import { isValidRunStatus } from '@tidehand/remote-protocol';
import { createEffect, createMemo, createSignal, onCleanup, type Accessor } from 'solid-js';
import type { FlowStepExecutionState } from '../../../../shared/flow-graph';
import type { Run } from '../../../../shared/host';
import { activeRunStatuses, desktopBridge, invoke } from '../../../app/host';

type RunStep = NonNullable<Run['steps']>[number];
type RunUiBlock = NonNullable<Run['uiBlocks']>[number];
type RunSteeredInput = NonNullable<Run['steeredInputs']>[number];

export interface RemoteRunDeltaOverlay {
  text?: string;
  reasoning?: string;
  status?: Run['status'];
  steps?: RunStep[];
  uiBlocks?: RunUiBlock[];
  stepResults?: Record<string, FlowStepExecutionState>;
  steeredInputs?: RunSteeredInput[];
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
    return existing.map((item, i) => (i === index ? { ...item, ...incoming } : item));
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
  const error =
    typeof payload.error === 'string' && payload.error.trim()
      ? payload.error.trim()
      : typeof payload.summary === 'string' && payload.summary.trim()
        ? payload.summary.trim()
        : undefined;
  return {
    id: rawId,
    kind,
    name,
    label,
    status,
    startedAt,
    ...(endedAt !== undefined ? { endedAt } : {}),
    ...(error ? { error } : {}),
  };
}

export function mergeRemoteRunOverlay(item: Run, overlay: RemoteRunDeltaOverlay | undefined): Run {
  if (!overlay) return item;
  const mergedText = mergeStreamText(item.text, overlay.text);
  const mergedReasoning = mergeStreamText(item.reasoning, overlay.reasoning);
  const mergedSteps = mergeSteps(item.steps, overlay.steps);
  const mergedUiBlocks = mergeUiBlocks(item.uiBlocks, overlay.uiBlocks);
  const mergedSteered = mergeSteeredInputs(item.steeredInputs, overlay.steeredInputs);
  const mergedResult = overlay.stepResults ? { ...(item.result ?? {}), stepResults: overlay.stepResults } : item.result;
  return {
    ...item,
    ...(overlay.status && isValidRunStatus(overlay.status) ? { status: overlay.status } : {}),
    text: mergedText ?? '',
    ...(mergedReasoning ? { reasoning: mergedReasoning } : {}),
    ...(mergedSteps ? { steps: mergedSteps } : {}),
    ...(mergedUiBlocks ? { uiBlocks: mergedUiBlocks } : {}),
    ...(mergedSteered ? { steeredInputs: mergedSteered } : {}),
    ...(mergedResult ? { result: mergedResult } : {}),
  };
}

/**
 * Shared remote topic subscription and ephemeral streaming overlay hook for
 * BOT, Group Chat, and Flow views when operating against a remote host.
 */
export function createRemoteTopicRunOverlay(params: {
  scopeKey: Accessor<string>;
  topics: Accessor<string[]>;
  isRemote: Accessor<boolean>;
  activeHostId: Accessor<string | undefined>;
}) {
  const [remoteLiveByRun, setRemoteLiveByRun] = createSignal<Record<string, RemoteRunDeltaOverlay>>({});

  // Clear stale overlays whenever switching host, remote mode, or viewed entity.
  createEffect(
    () => `${params.isRemote() ? '1' : '0'}:${params.activeHostId() ?? ''}:${params.scopeKey()}`,
    () => {
      setRemoteLiveByRun({});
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
      setRemoteLiveByRun((prev) => {
        if (!prev[runId]) return prev;
        const next = { ...prev };
        delete next[runId];
        return next;
      });
      return;
    }
    if (rt.type === 'run.delta' && typeof payload.text === 'string') {
      const deltaText = payload.text;
      setRemoteLiveByRun((prev) => {
        const cur = prev[runId] ?? {};
        return { ...prev, [runId]: { ...cur, text: (cur.text ?? '') + deltaText } };
      });
      return;
    }
    if (rt.type === 'run.reasoning' && typeof payload.text === 'string') {
      const deltaReasoning = payload.text;
      setRemoteLiveByRun((prev) => {
        const cur = prev[runId] ?? {};
        return { ...prev, [runId]: { ...cur, reasoning: (cur.reasoning ?? '') + deltaReasoning } };
      });
      return;
    }
    if (rt.type === 'run.step') {
      const step = parseOverlayStep(payload, rt.seq);
      if (!step) return;
      setRemoteLiveByRun((prev) => {
        const cur = prev[runId] ?? {};
        return { ...prev, [runId]: { ...cur, steps: upsertRunStep(cur.steps ?? [], step) } };
      });
      return;
    }
    if (rt.type === 'run.dagSteps' && payload.stepResults && typeof payload.stepResults === 'object') {
      const stepResults = payload.stepResults as Record<string, FlowStepExecutionState>;
      setRemoteLiveByRun((prev) => {
        const cur = prev[runId] ?? {};
        return { ...prev, [runId]: { ...cur, stepResults } };
      });
      return;
    }
    if (rt.type === 'run.uiBlock' && payload.block && typeof payload.block === 'object') {
      const block = payload.block as RunUiBlock;
      if (typeof block.id === 'string' && block.id) {
        setRemoteLiveByRun((prev) => {
          const cur = prev[runId] ?? {};
          const existing = cur.uiBlocks ?? [];
          const idx = existing.findIndex((b) => b.id === block.id);
          const nextBlocks =
            idx >= 0 ? existing.map((b, i) => (i === idx ? block : b)) : [...existing.slice(-11), block];
          return { ...prev, [runId]: { ...cur, uiBlocks: nextBlocks } };
        });
      }
      return;
    }
    if (rt.type === 'run.steer' && typeof payload.text === 'string') {
      const entry: RunSteeredInput = {
        id:
          typeof payload.messageId === 'string' && payload.messageId
            ? payload.messageId
            : `steer-${rt.seq ?? Date.now()}`,
        text: payload.text,
        createdAt: Date.now(),
      };
      setRemoteLiveByRun((prev) => {
        const cur = prev[runId] ?? {};
        return { ...prev, [runId]: { ...cur, steeredInputs: mergeSteeredInputs(cur.steeredInputs, [entry]) } };
      });
      return;
    }
    if (rt.type === 'run.status') {
      const candidate = payload.runStatus ?? payload.status;
      if (!isValidRunStatus(candidate)) return;
      setRemoteLiveByRun((prev) => {
        const cur = prev[runId] ?? {};
        return { ...prev, [runId]: { ...cur, status: candidate } };
      });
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
