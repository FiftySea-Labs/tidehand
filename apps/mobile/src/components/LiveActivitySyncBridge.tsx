import { useEffect } from 'react';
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
 * and the Live Activity user toggle to drive iOS Live Activities and
 * Android Live Updates cleanly with zero UI overhead.
 */
export function LiveActivitySyncBridge() {
  useEffect(() => {
    const controller = createLiveActivityController({
      isEnabled: getLiveActivityEnabled,
    });

    const syncNow = () => {
      const runs = useRunStreamStore.getState();
      const attention = useAttentionStore.getState();
      const roster = useRosterStore.getState();
      const flow = useFlowStore.getState();
      const host = useHostSessionStore.getState();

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
