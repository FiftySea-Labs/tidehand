import { useEffect } from 'react';
import { cacheLiveActivityAvatarImage } from '../../modules/tidehand-live-activity';
import { resolveMobileAvatarImageUri } from '../features/media/avatarCache';
import {
  createLiveActivityController,
  createLiveActivitySyncScheduler,
  getLiveActivityEnabled,
  isDisconnectedForLiveActivity,
  LIVE_ACTIVITY_RUNNING_THROTTLE_MS,
  subscribeLiveActivityEnabled,
} from '../features/notifications/liveActivityController';
import {
  isRunStatusActive,
  useAttentionStore,
  useFlowStore,
  useHostSessionStore,
  useRosterStore,
  useRunStreamStore,
} from '../stores/remoteStores';

/**
 * Headless runtime bridge subscribing to run streams, pending attentions,
 * entity rosters, and the Live Activity user toggle to drive iOS Live Activities
 * and Android Live Updates cleanly with zero UI overhead.
 */
export function LiveActivitySyncBridge() {
  useEffect(() => {
    let disposed = false;
    const cachedAvatarFiles: Record<string, string> = {};
    const inflightAvatars = new Set<string>();

    const controller = createLiveActivityController({
      isEnabled: getLiveActivityEnabled,
    });

    const warmAvatarImage = (assetId: string, onCached: () => void) => {
      const normalized = assetId.trim().toLowerCase();
      if (!normalized || cachedAvatarFiles[normalized] || inflightAvatars.has(normalized)) return;
      inflightAvatars.add(normalized);
      void (async () => {
        try {
          const uri = await resolveMobileAvatarImageUri(normalized);
          if (!uri || disposed) return;
          const fileName = `avatar-${normalized.slice(0, 16)}.png`;
          const saved = await cacheLiveActivityAvatarImage(fileName, uri);
          if (saved && !disposed) {
            cachedAvatarFiles[normalized] = saved;
            onCached();
          }
        } catch {
          // Best-effort App Group cache; WidgetKit falls back smoothly to initials/brand.
        } finally {
          inflightAvatars.delete(normalized);
        }
      })();
    };

    const syncNow = () => {
      const runs = useRunStreamStore.getState();
      const attention = useAttentionStore.getState();
      const roster = useRosterStore.getState();
      const flow = useFlowStore.getState();
      const host = useHostSessionStore.getState();

      // Lazily mirror active entity custom avatar images into the shared App Group cache.
      for (const [runId, stream] of Object.entries(runs.activeRuns)) {
        if (!isRunStatusActive(stream.status)) continue;
        const target = runs.runTargets[runId];
        if (target?.kind === 'bot') {
          const bot = roster.bots.find((b) => b.id === target.botId);
          if (bot?.avatar?.kind === 'image') {
            warmAvatarImage(bot.avatar.assetId, () => scheduler.scheduleRunning());
          }
        } else if (target?.kind === 'flow') {
          const flowItem = flow.flows.find((f) => f.id === target.flowId);
          if (flowItem?.avatar?.kind === 'image') {
            warmAvatarImage(flowItem.avatar.assetId, () => scheduler.scheduleRunning());
          }
        }
      }

      controller.reconcile({
        activeRuns: runs.activeRuns,
        runTargets: runs.runTargets,
        failedRunBySession: runs.failedRunBySession,
        bots: roster.bots,
        flows: flow.flows,
        groupChats: roster.groupChats,
        attentions: attention.attentions,
        allPendingAttentions: attention.allPendingAttentions,
        unifiedInbox: attention.unifiedInbox,
        activeHostId: host.activeHost?.hostId ?? null,
        connectionState: host.connectionState,
        language: host.language,
        avatarFilesByAssetId: cachedAvatarFiles,
      });
    };

    const scheduler = createLiveActivitySyncScheduler({
      throttleMs: LIVE_ACTIVITY_RUNNING_THROTTLE_MS,
      onFlush: syncNow,
    });

    const onRunStoreChanged = () => {
      const runs = useRunStreamStore.getState();
      const host = useHostSessionStore.getState();
      if (isDisconnectedForLiveActivity(host.connectionState)) {
        scheduler.flushNow();
        return;
      }
      let hasRunning = false;
      let hasWaitingAttention = false;
      for (const stream of Object.values(runs.activeRuns)) {
        if (stream.status === 'waiting_approval' || stream.status === 'waiting_input') {
          hasWaitingAttention = true;
          hasRunning = true;
          break;
        }
        if (isRunStatusActive(stream.status)) {
          hasRunning = true;
        }
      }
      // Keep attention and terminal (idle) transitions immediate; throttle routine running stream ticks.
      if (hasWaitingAttention || !hasRunning) {
        scheduler.flushNow();
      } else {
        scheduler.scheduleRunning();
      }
    };

    const unsubRuns = useRunStreamStore.subscribe(onRunStoreChanged);
    const unsubAttention = useAttentionStore.subscribe(() => scheduler.flushNow());
    const unsubRoster = useRosterStore.subscribe(() => scheduler.scheduleRunning());
    const unsubFlow = useFlowStore.subscribe(() => scheduler.scheduleRunning());
    const unsubHost = useHostSessionStore.subscribe(() => scheduler.flushNow());
    const unsubPref = subscribeLiveActivityEnabled(() => {
      controller.setEnabled(getLiveActivityEnabled());
      scheduler.flushNow();
    });

    // Initial cold-start reconcile (also sweeps any orphaned Live Activity when idle).
    scheduler.flushNow();

    return () => {
      disposed = true;
      unsubRuns();
      unsubAttention();
      unsubRoster();
      unsubFlow();
      unsubHost();
      unsubPref();
      scheduler.dispose();
      controller.dispose();
    };
  }, []);

  return null;
}
