import { createEffect, createMemo, createSignal, onCleanup, type Accessor } from 'solid-js';
import type { Run } from '../../../../shared/host';
import { activeRunStatuses, desktopBridge, invoke } from '../../../app/host';

export interface RemoteRunDeltaOverlay {
  text?: string;
  reasoning?: string;
  status?: Run['status'];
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

export function mergeRemoteRunOverlay(item: Run, overlay: RemoteRunDeltaOverlay | undefined): Run {
  if (!overlay) return item;
  const mergedText = mergeStreamText(item.text, overlay.text);
  const mergedReasoning = mergeStreamText(item.reasoning, overlay.reasoning);
  return {
    ...item,
    ...(overlay.status ? { status: overlay.status } : {}),
    text: mergedText ?? '',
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

  // Clear stale overlays whenever switching host, remote mode, or BOT.
  createEffect(
    () => `${params.isRemote() ? '1' : '0'}:${params.activeHostId() ?? ''}:${params.botId()}`,
    () => {
      setRemoteLiveByRun({});
    },
  );

  // Deduplicate topic subscription strings so periodic `runs` refreshes with unchanged active run IDs
  // do not repeatedly invoke `remoteClients.setViewedTopics`.
  const topicsKey = createMemo(() => {
    if (!params.isRemote()) return '';
    const activeRunIds = params
      .runs()
      .filter((r) => activeRunStatuses.has(r.status))
      .slice(0, 4)
      .map((r) => r.id);
    return [`bot:${params.botId()}:sessions`, ...activeRunIds.map((id) => `run:${id}`)].join('\u0000');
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
