import { createEffect, createSignal, onCleanup, type Accessor } from 'solid-js';
import type { Run } from '../../../../shared/host';
import { activeRunStatuses, desktopBridge, invoke } from '../../../app/host';

export interface RemoteRunDeltaOverlay {
  text?: string;
  reasoning?: string;
  status?: Run['status'];
}

export function mergeRemoteRunOverlay(item: Run, overlay: RemoteRunDeltaOverlay | undefined): Run {
  if (!overlay) return item;
  const mergedText = overlay.text
    ? item.text && overlay.text.startsWith(item.text)
      ? overlay.text
      : `${item.text ?? ''}${overlay.text}`
    : item.text;
  const mergedReasoning = overlay.reasoning
    ? item.reasoning && overlay.reasoning.startsWith(item.reasoning)
      ? overlay.reasoning
      : `${item.reasoning ?? ''}${overlay.reasoning}`
    : item.reasoning;
  return {
    ...item,
    ...(overlay.status ? { status: overlay.status } : {}),
    text: mergedText,
    ...(mergedReasoning ? { reasoning: mergedReasoning } : {}),
  };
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
  const [remoteLiveByRun, setRemoteLiveByRun] = createSignal<Record<string, RemoteRunDeltaOverlay>>({});

  createEffect(
    () => ({
      isRemote: params.isRemote(),
      hostId: params.activeHostId(),
      botId: params.botId(),
      activeRunIds: params
        .runs()
        .filter((r) => activeRunStatuses.has(r.status))
        .slice(0, 4)
        .map((r) => r.id),
    }),
    ({ isRemote, botId, activeRunIds }) => {
      if (!isRemote || !desktopBridge()) return;
      const topics = [`bot:${botId}:sessions`, ...activeRunIds.map((id) => `run:${id}`)];
      void invoke('remoteClients.setViewedTopics', { topics }).catch(() => {});
    },
  );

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
          type?: string;
          payload?: Record<string, unknown>;
        }
      | undefined;
    if (rt?.kind !== 'remote_run_event') return;
    if (rt.hostId && rt.hostId !== params.activeHostId()) return;
    const runId = typeof rt.payload?.runId === 'string' ? rt.payload.runId : '';
    if (!runId) return;
    if (rt.type === 'run.settled') {
      setRemoteLiveByRun((prev) => {
        if (!prev[runId]) return prev;
        const next = { ...prev };
        delete next[runId];
        return next;
      });
      return;
    }
    if (rt.type === 'run.delta' && typeof rt.payload?.text === 'string') {
      const deltaText = rt.payload.text;
      setRemoteLiveByRun((prev) => {
        const cur = prev[runId] ?? {};
        return { ...prev, [runId]: { ...cur, text: (cur.text ?? '') + deltaText } };
      });
      return;
    }
    if (rt.type === 'run.reasoning' && typeof rt.payload?.text === 'string') {
      const deltaReasoning = rt.payload.text;
      setRemoteLiveByRun((prev) => {
        const cur = prev[runId] ?? {};
        return { ...prev, [runId]: { ...cur, reasoning: (cur.reasoning ?? '') + deltaReasoning } };
      });
      return;
    }
    if (rt.type === 'run.status' && typeof rt.payload?.status === 'string') {
      const nextStatus = rt.payload.status as Run['status'];
      setRemoteLiveByRun((prev) => {
        const cur = prev[runId] ?? {};
        return { ...prev, [runId]: { ...cur, status: nextStatus } };
      });
    }
  });
  onCleanup(() => unsubRemoteRunStream?.());

  return { remoteLiveByRun };
}
