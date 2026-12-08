import type React from 'react';
import type { RemoteRpcClient } from '@tidehand/remote-protocol';
import type { createBotChatController, MobileHydratedActiveRun } from '../../features/bots/botChatStore';
import { isRunStatusActive, shouldApplyRunSnapshot, useRunStreamStore } from '../../stores/remoteStores';
import { mergeHydratedPausedQueuedRuns, partitionHydratedBotRuns } from './hydrateHostSnapshot';
import type { QueuedSessionRun } from './types';

export interface HydrateBotActiveRunsDeps {
  ctrl: ReturnType<typeof createBotChatController> | null;
  rpc: RemoteRpcClient | null;
  registerRunTarget: (runId: string, target: { kind: 'bot'; botId: string; sessionId: string }) => void;
  clearRunTarget: (runId: string) => void;
  setQueuedBySession: React.Dispatch<React.SetStateAction<Record<string, QueuedSessionRun[]>>>;
}

export interface HydrateBotActiveRunsOptions {
  reconcilePausedQueue?: boolean;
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
