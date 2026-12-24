import type React from 'react';
import type { RemoteRpcClient, RemoteTopic } from '@tidehand/remote-protocol';
import type {
  createBotChatController,
  MobileActiveRunStream,
  MobileHydratedActiveRun,
} from '../../features/bots/botChatStore';
import { isRunStatusActive, shouldApplyRunSnapshot, useRunStreamStore } from '../../stores/remoteStores';
import { reconcileStaleActiveRunsAgainstSnapshot } from './activeRunSyncHelpers';
import { mergeHydratedPausedQueuedRuns } from './helpers';
import type { QueuedSessionRun } from './types';

export function partitionHydratedBotRuns(
  botId: string,
  runs: readonly MobileHydratedActiveRun[],
  fallbackSessionId: string | undefined,
  ctrl: ReturnType<typeof createBotChatController> | null,
  registerRunTarget: (runId: string, target: { kind: 'bot'; botId: string; sessionId: string }) => void,
  clearRunTarget: (runId: string) => void,
  isActive: (status: string) => boolean,
): {
  seeded: MobileActiveRunStream[];
  pausedQueuedBySession: Map<
    string,
    Array<{ runId: string; text: string; restorePaused?: boolean; userPaused?: boolean }>
  >;
  topicsToSubscribe: RemoteTopic[];
  topicsToUnsubscribe: RemoteTopic[];
} {
  const seeded: MobileActiveRunStream[] = [];
  const pausedQueuedBySession = new Map<
    string,
    Array<{ runId: string; text: string; restorePaused?: boolean; userPaused?: boolean }>
  >();
  const topicsToSubscribe: RemoteTopic[] = [];
  const topicsToUnsubscribe: RemoteTopic[] = [];
  for (const item of runs) {
    const sid = item.sessionId ?? fallbackSessionId;
    if (!item.runId || !sid) continue;
    if (item.status === 'queued' && (item.restorePaused === true || item.userPaused === true)) {
      registerRunTarget(item.runId, { kind: 'bot', botId, sessionId: sid });
      const list = pausedQueuedBySession.get(sid) ?? [];
      list.push({
        runId: item.runId,
        text: item.queuedText ?? '',
        ...(item.restorePaused ? { restorePaused: true } : {}),
        ...(item.userPaused ? { userPaused: true } : {}),
      });
      pausedQueuedBySession.set(sid, list);
      topicsToSubscribe.push(`run:${item.runId}` as RemoteTopic);
      continue;
    }
    const {
      sessionId: _omitSessionId,
      restorePaused: _omitRestorePaused,
      userPaused: _omitUserPaused,
      queuedText: _omitQueuedText,
      ...snapshot
    } = item;
    const merged = ctrl ? ctrl.seedActiveRun(snapshot) : snapshot;
    if (merged.endedAt !== undefined || !isActive(merged.status)) {
      clearRunTarget(item.runId);
      topicsToUnsubscribe.push(`run:${item.runId}` as RemoteTopic);
      continue;
    }
    registerRunTarget(item.runId, { kind: 'bot', botId, sessionId: sid });
    seeded.push(merged);
    topicsToSubscribe.push(`run:${item.runId}` as RemoteTopic);
  }
  return { seeded, pausedQueuedBySession, topicsToSubscribe, topicsToUnsubscribe };
}

export interface HydrateBotActiveRunsDeps {
  ctrl: ReturnType<typeof createBotChatController> | null;
  rpc: RemoteRpcClient | null;
  registerRunTarget: (runId: string, target: { kind: 'bot'; botId: string; sessionId: string }) => void;
  clearRunTarget: (runId: string) => void;
  deleteBatchedRun?: (runId: string) => void;
  setQueuedBySession: React.Dispatch<React.SetStateAction<Record<string, QueuedSessionRun[]>>>;
}

export interface HydrateBotActiveRunsOptions {
  reconcilePausedQueue?: boolean;
  /** Active local run IDs for `botId` captured before bot hydration started, reconciled against `runs`. */
  preExistingBotRunIds?: readonly string[];
}

/**
 * Reconciles hydrated BOT active/paused runs into the local stream and queued stores
 * and updates topic subscriptions for the active host RPC client.
 */
export function applyHydratedBotActiveRuns(
  deps: HydrateBotActiveRunsDeps,
  botId: string,
  runs: readonly MobileHydratedActiveRun[] | undefined,
  fallbackSessionId?: string,
  options?: HydrateBotActiveRunsOptions,
): void {
  if (!runs) return;
  const shouldReconcilePaused = options?.reconcilePausedQueue !== false;
  const reconciled = fallbackSessionId ? [fallbackSessionId] : undefined;
  const preExistingBotRunIds = options?.preExistingBotRunIds;
  if (preExistingBotRunIds && preExistingBotRunIds.length > 0) {
    const hydratedActiveIds = new Set(
      runs.filter((item) => item.runId && isRunStatusActive(item.status)).map((item) => item.runId),
    );
    reconcileStaleActiveRunsAgainstSnapshot({
      preSnapshotRunIds: preExistingBotRunIds,
      authoritativeActiveRunIds: hydratedActiveIds,
      chatCtrl: deps.ctrl,
      rpc: deps.rpc,
      deleteBatchedRun: deps.deleteBatchedRun,
      clearRunTarget: deps.clearRunTarget,
    });
  }
  if (runs.length === 0) {
    if (shouldReconcilePaused && reconciled) {
      deps.setQueuedBySession((prev) => mergeHydratedPausedQueuedRuns(prev, new Map(), reconciled));
    }
    return;
  }
  const { seeded, pausedQueuedBySession, topicsToSubscribe, topicsToUnsubscribe } = partitionHydratedBotRuns(
    botId,
    runs,
    fallbackSessionId,
    deps.ctrl,
    deps.registerRunTarget,
    deps.clearRunTarget,
    isRunStatusActive,
  );
  if (shouldReconcilePaused && (pausedQueuedBySession.size > 0 || reconciled)) {
    deps.setQueuedBySession((prev) => mergeHydratedPausedQueuedRuns(prev, pausedQueuedBySession, reconciled));
  }
  if (seeded.length > 0) {
    useRunStreamStore.getState().updateActiveRuns((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const snap of seeded) {
        const existing = next[snap.runId];
        if (!existing || shouldApplyRunSnapshot(existing, snap)) {
          next[snap.runId] = snap;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }
  if (deps.rpc && topicsToUnsubscribe.length > 0) {
    void deps.rpc.unsubscribe(topicsToUnsubscribe).catch(() => undefined);
  }
  if (deps.rpc && topicsToSubscribe.length > 0) {
    void deps.rpc.subscribe(topicsToSubscribe).catch(() => undefined);
  }
}
