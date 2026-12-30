import type { EntityAvatarConfig } from '@tidehand/avatar-kit';
import { useEffect } from 'react';
import { Platform } from 'react-native';
import { cacheLiveActivityAvatarImage, type LiveActivityEntityKind } from '../../modules/tidehand-live-activity';
import { getEffectiveAppState, subscribeEffectiveAppState } from '../context/remote-app/appForegroundState';
import { resolveMobileAvatarImageUri } from '../features/media/avatarCache';
import {
  buildLiveActivityAvatarCacheKey,
  buildLiveActivityAvatarFileName,
  buildLiveActivityAvatarRasterEntry,
  cacheLiveActivityAvatarEntry,
  LIVE_ACTIVITY_AVATAR_CACHE_LIMIT,
} from '../features/notifications/liveActivityAvatar';
import {
  createLiveActivityController,
  createLiveActivitySyncScheduler,
  getLiveActivityEnabled,
  isDisconnectedForLiveActivity,
  LIVE_ACTIVITY_RUNNING_THROTTLE_MS,
  subscribeLiveActivityEnabled,
} from '../features/notifications/liveActivityController';
import { subscribeNotificationAvatarImageCached } from '../features/notifications/notificationAvatarSync';
import {
  isRunStatusActive,
  useAttentionStore,
  useFlowStore,
  useHostSessionStore,
  useRosterStore,
  useRunStreamStore,
} from '../stores/remoteStores';

const MAX_CACHED_AVATAR_ENTRIES = LIVE_ACTIVITY_AVATAR_CACHE_LIMIT;
const AVATAR_RETRY_COOLDOWN_MS = 30_000;

/**
 * Headless runtime bridge subscribing to run streams, pending attentions,
 * entity rosters, and the Live Activity user toggle to drive iOS Live Activities
 * and Android Live Updates cleanly with zero UI overhead.
 */
export function LiveActivitySyncBridge() {
  useEffect(() => {
    let disposed = false;
    // Match native pruning by write time. A memory hit does not touch the file on disk.
    const cachedAvatars = new Map<string, string>();
    const inflightAvatars = new Set<string>();
    const failedAvatarUntilMs = new Map<string, number>();

    const controller = createLiveActivityController({
      isEnabled: getLiveActivityEnabled,
    });

    const recordCachedAvatar = (cacheKey: string, fileName: string) => {
      cachedAvatars.delete(cacheKey);
      cachedAvatars.set(cacheKey, fileName);
      while (cachedAvatars.size > MAX_CACHED_AVATAR_ENTRIES) {
        const oldestKey = cachedAvatars.keys().next().value;
        if (oldestKey === undefined) break;
        cachedAvatars.delete(oldestKey);
      }
    };

    const resolveAvatarFile = (
      config: EntityAvatarConfig,
      entityKind: LiveActivityEntityKind,
      entityName: string,
    ): string | null | undefined => {
      const cacheKey = buildLiveActivityAvatarCacheKey(config);
      if (!cacheKey) return;
      const existing = cachedAvatars.get(cacheKey);
      if (existing) return existing;
      const pending =
        config.kind === 'preset' && Platform.OS === 'ios' && getEffectiveAppState() === 'active' ? null : undefined;
      if (inflightAvatars.has(cacheKey)) return pending;
      const fileName = buildLiveActivityAvatarFileName(config);
      if (!fileName) return;
      const cooldownUntil = failedAvatarUntilMs.get(cacheKey) ?? 0;
      if (Date.now() < cooldownUntil) return;

      inflightAvatars.add(cacheKey);
      void (async () => {
        try {
          let saved: string | null = null;
          if (config.kind === 'image') {
            const uri = await resolveMobileAvatarImageUri(config.assetId);
            if (!uri || disposed) {
              failedAvatarUntilMs.set(cacheKey, Date.now() + AVATAR_RETRY_COOLDOWN_MS);
              return;
            }
            // iOS uses `TideHandLiveActivity.cacheAvatarImage`; Android falls back to
            // `TideHandPushSeal.cacheLiveActivityAvatar` to render circular large icons.
            saved = await cacheLiveActivityAvatarImage(fileName, uri);
            if (!saved && !disposed) {
              const entry = buildLiveActivityAvatarRasterEntry({
                config,
                entityKind,
                entityName,
                imageUri: uri,
              });
              if (entry) {
                saved = await cacheLiveActivityAvatarEntry(fileName, entry);
              }
            }
          } else if (config.kind === 'preset') {
            const entry = buildLiveActivityAvatarRasterEntry({
              config,
              entityKind,
              entityName,
            });
            if (entry) {
              saved = await cacheLiveActivityAvatarEntry(fileName, entry);
            }
          }
          if (saved && !disposed) {
            failedAvatarUntilMs.delete(cacheKey);
            recordCachedAvatar(cacheKey, saved);
            scheduler.flushNow();
          } else {
            failedAvatarUntilMs.set(cacheKey, Date.now() + AVATAR_RETRY_COOLDOWN_MS);
          }
        } catch {
          failedAvatarUntilMs.set(cacheKey, Date.now() + AVATAR_RETRY_COOLDOWN_MS);
        } finally {
          inflightAvatars.delete(cacheKey);
        }
      })();
      return pending;
    };

    const syncNow = () => {
      const runs = useRunStreamStore.getState();
      const attention = useAttentionStore.getState();
      const roster = useRosterStore.getState();
      const flow = useFlowStore.getState();
      const host = useHostSessionStore.getState();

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
        resolveAvatarFile,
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
        controller.onForeground();
        scheduler.flushNow();
      } else {
        controller.flushPendingStart();
      }
    });
    const unsubAvatarDownloaded = subscribeNotificationAvatarImageCached(() => {
      // Clear cooldowns for custom photos so newly cached images warm immediately.
      for (const key of [...failedAvatarUntilMs.keys()]) {
        if (key.startsWith('image:')) {
          failedAvatarUntilMs.delete(key);
        }
      }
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
      unsubAppState();
      unsubAvatarDownloaded();
      scheduler.dispose();
      controller.dispose();
    };
  }, []);

  return null;
}
