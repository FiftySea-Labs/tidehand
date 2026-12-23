import { isReadonlyDelegatedApproval } from '@tidehand/remote-protocol';
import { useEffect } from 'react';
import { cacheLiveActivityAvatarImage } from '../../modules/tidehand-live-activity';
import { subscribeEffectiveAppState } from '../context/remote-app/appForegroundState';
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

const MAX_CACHED_AVATAR_ENTRIES = 24;
const AVATAR_RETRY_COOLDOWN_MS = 30_000;

/**
 * Headless runtime bridge subscribing to run streams, pending attentions,
 * entity rosters, and the Live Activity user toggle to drive iOS Live Activities
 * and Android Live Updates cleanly with zero UI overhead.
 */
export function LiveActivitySyncBridge() {
  useEffect(() => {
    let disposed = false;
    // Bounded LRU map aligned with the 24-file native App Group disk cache.
    const cachedAvatarLru = new Map<string, string>();
    const inflightAvatars = new Set<string>();
    const failedAvatarUntilMs = new Map<string, number>();

    const controller = createLiveActivityController({
      isEnabled: getLiveActivityEnabled,
    });

    const recordCachedAvatar = (assetId: string, fileName: string) => {
      cachedAvatarLru.delete(assetId);
      cachedAvatarLru.set(assetId, fileName);
      while (cachedAvatarLru.size > MAX_CACHED_AVATAR_ENTRIES) {
        const oldestKey = cachedAvatarLru.keys().next().value;
        if (oldestKey === undefined) break;
        cachedAvatarLru.delete(oldestKey);
      }
    };

    const warmAvatarImage = (assetId: string, onCached: () => void) => {
      const normalized = assetId.trim().toLowerCase();
      if (!normalized || inflightAvatars.has(normalized)) return;
      const existing = cachedAvatarLru.get(normalized);
      if (existing) {
        // Refresh LRU recency on hit so JS eviction order matches active usage.
        recordCachedAvatar(normalized, existing);
        return;
      }
      const cooldownUntil = failedAvatarUntilMs.get(normalized) ?? 0;
      if (Date.now() < cooldownUntil) return;

      inflightAvatars.add(normalized);
      void (async () => {
        try {
          const uri = await resolveMobileAvatarImageUri(normalized);
          if (!uri || disposed) {
            failedAvatarUntilMs.set(normalized, Date.now() + AVATAR_RETRY_COOLDOWN_MS);
            return;
          }
          const fileName = `avatar-${normalized.slice(0, 16)}.png`;
          const saved = await cacheLiveActivityAvatarImage(fileName, uri);
          if (saved && !disposed) {
            failedAvatarUntilMs.delete(normalized);
            recordCachedAvatar(normalized, saved);
            onCached();
          } else {
            failedAvatarUntilMs.set(normalized, Date.now() + AVATAR_RETRY_COOLDOWN_MS);
          }
        } catch {
          failedAvatarUntilMs.set(normalized, Date.now() + AVATAR_RETRY_COOLDOWN_MS);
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

      const warmForTarget = (target: (typeof runs.runTargets)[string] | undefined) => {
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
      };

      // Lazily mirror custom avatar images for active runs AND pending attention entities.
      for (const [runId, stream] of Object.entries(runs.activeRuns)) {
        if (!isRunStatusActive(stream.status)) continue;
        warmForTarget(runs.runTargets[runId]);
      }
      const pendingAttentions =
        attention.allPendingAttentions.length > 0 ? attention.allPendingAttentions : attention.attentions;
      for (const att of pendingAttentions) {
        if (att.status !== 'pending' || isReadonlyDelegatedApproval(att)) continue;
        if (att.runId && runs.runTargets[att.runId]) {
          warmForTarget(runs.runTargets[att.runId]);
          continue;
        }
        const details = att.details;
        const botName =
          (typeof details?.botName === 'string' && details.botName) ||
          (typeof details?.entityName === 'string' && details.entityName) ||
          '';
        if (botName) {
          const matchedBot = roster.bots.find((b) => b.name === botName);
          if (matchedBot?.avatar?.kind === 'image') {
            warmAvatarImage(matchedBot.avatar.assetId, () => scheduler.flushNow());
          }
        }
        const flowName = typeof details?.flowName === 'string' ? details.flowName : '';
        if (flowName) {
          const matchedFlow = flow.flows.find((f) => f.name === flowName);
          if (matchedFlow?.avatar?.kind === 'image') {
            warmAvatarImage(matchedFlow.avatar.assetId, () => scheduler.flushNow());
          }
        }
      }

      const avatarFilesByAssetId: Record<string, string> = {};
      for (const [assetId, fileName] of cachedAvatarLru.entries()) {
        avatarFilesByAssetId[assetId] = fileName;
      }

      const activePoolEntry = host.activeHost
        ? host.hostPoolEntries.find((entry) => entry.profile.hostId === host.activeHost?.hostId)
        : undefined;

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
        effectiveAcl: host.effectiveAcl,
        connectionState: host.connectionState,
        subscriptionMode: activePoolEntry?.subscriptionMode,
        language: host.language,
        avatarFilesByAssetId,
      });
    };

    const scheduler = createLiveActivitySyncScheduler({
      throttleMs: LIVE_ACTIVITY_RUNNING_THROTTLE_MS,
      onFlush: syncNow,
    });

    const onRunStoreChanged = () => {
      const runs = useRunStreamStore.getState();
      const host = useHostSessionStore.getState();
      const activePoolEntry = host.activeHost
        ? host.hostPoolEntries.find((entry) => entry.profile.hostId === host.activeHost?.hostId)
        : undefined;
      if (isDisconnectedForLiveActivity(host.connectionState, activePoolEntry?.subscriptionMode)) {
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
    const unsubAppState = subscribeEffectiveAppState((nextState) => {
      if (nextState === 'active') {
        controller.sweepOrphanIfIdle();
        scheduler.flushNow();
      }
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
      unsubAppState();
      scheduler.dispose();
      controller.dispose();
    };
  }, []);

  return null;
}
