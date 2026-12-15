import { useEffect } from 'react';
import {
  createLiveActivityController,
  getLiveActivityEnabled,
  subscribeLiveActivityEnabled,
} from '../features/notifications/liveActivityController';
import {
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
        language: host.language,
      });
    };

    const unsubRuns = useRunStreamStore.subscribe(syncNow);
    const unsubAttention = useAttentionStore.subscribe(syncNow);
    const unsubRoster = useRosterStore.subscribe(syncNow);
    const unsubFlow = useFlowStore.subscribe(syncNow);
    const unsubHost = useHostSessionStore.subscribe(syncNow);
    const unsubPref = subscribeLiveActivityEnabled(() => {
      controller.setEnabled(getLiveActivityEnabled());
      syncNow();
    });

    syncNow();

    return () => {
      unsubRuns();
      unsubAttention();
      unsubRoster();
      unsubFlow();
      unsubHost();
      unsubPref();
      controller.dispose();
    };
  }, []);

  return null;
}
