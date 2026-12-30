import { resolveBotAvatar, resolveFlowAvatar, type EntityAvatarConfig } from '@tidehand/avatar-kit';
import { isReadonlyDelegatedApproval } from '@tidehand/remote-protocol';
import { useEffect } from 'react';
import { cacheLiveActivityAvatarImage, type LiveActivityEntityKind } from '../../modules/tidehand-live-activity';
import { subscribeEffectiveAppState } from '../context/remote-app/appForegroundState';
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
    // Bounded LRU map aligned with the 48-file native App Group / Android disk cache.
    const cachedAvatarLru = new Map<string, string>();
    const inflightAvatars = new Set<string>();
    const failedAvatarUntilMs = new Map<string, number>();

    const controller = createLiveActivityController({
      isEnabled: getLiveActivityEnabled,
    });

    const recordCachedAvatar = (cacheKey: string, fileName: string) => {
      cachedAvatarLru.delete(cacheKey);
      cachedAvatarLru.set(cacheKey, fileName);
      while (cachedAvatarLru.size > MAX_CACHED_AVATAR_ENTRIES) {
        const oldestKey = cachedAvatarLru.keys().next().value;
        if (oldestKey === undefined) break;
        cachedAvatarLru.delete(oldestKey);
      }
    };

    const warmEntityAvatar = (
      config: EntityAvatarConfig,
      entityKind: LiveActivityEntityKind,
      entityName: string,
      onCached: () => void,
    ) => {
      const cacheKey = buildLiveActivityAvatarCacheKey(config);
      const fileName = buildLiveActivityAvatarFileName(config);
      if (!cacheKey || !fileName || inflightAvatars.has(cacheKey)) return;
      const existing = cachedAvatarLru.get(cacheKey);
      if (existing) {
        // Refresh LRU recency on hit so JS eviction order matches active usage.
        recordCachedAvatar(cacheKey, existing);
        return;
      }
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
            onCached();
          } else {
            failedAvatarUntilMs.set(cacheKey, Date.now() + AVATAR_RETRY_COOLDOWN_MS);
          }
        } catch {
          failedAvatarUntilMs.set(cacheKey, Date.now() + AVATAR_RETRY_COOLDOWN_MS);
        } finally {
          inflightAvatars.delete(cacheKey);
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
          if (bot) {
            warmEntityAvatar(resolveBotAvatar(bot), 'bot', bot.name || 'BOT', () => scheduler.flushNow());
          }
        } else if (target?.kind === 'flow') {
          const flowItem = flow.flows.find((f) => f.id === target.flowId);
          if (flowItem) {
            warmEntityAvatar(resolveFlowAvatar(flowItem), 'flow', flowItem.name || 'Flow', () => scheduler.flushNow());
          }
        }
      };

      // Lazily rasterize/cache preset & custom avatars for active runs AND pending attention entities.
      for (const [runId, stream] of Object.entries(runs.activeRuns)) {
        if (!isRunStatusActive(stream.status)) continue;
        warmForTarget(runs.runTargets[runId]);
      }
      const pendingFromAll = attention.allPendingAttentions.filter((a) => a.status === 'pending');
      const pendingFromActive = attention.attentions.filter((a) => a.status === 'pending');
      const pendingAttentions = pendingFromAll.length > 0 ? pendingFromAll : pendingFromActive;
      for (const att of pendingAttentions) {
        if (isReadonlyDelegatedApproval(att)) continue;
        if (att.runId && runs.runTargets[att.runId]) {
          warmForTarget(runs.runTargets[att.runId]);
          continue;
        }
        const details = att.details;
        const fallbackName =
          (typeof details?.entityName === 'string' && details.entityName) ||
          (typeof details?.botName === 'string' && details.botName) ||
          (typeof details?.flowName === 'string' && details.flowName) ||
          '';
        if (!fallbackName) continue;
        const matchedBot = roster.bots.find((b) => b.name === fallbackName);
        if (matchedBot) {
          warmEntityAvatar(resolveBotAvatar(matchedBot), 'bot', matchedBot.name || 'BOT', () => scheduler.flushNow());
          continue;
        }
        const matchedFlow = flow.flows.find((f) => f.name === fallbackName);
        if (matchedFlow) {
          warmEntityAvatar(resolveFlowAvatar(matchedFlow), 'flow', matchedFlow.name || 'Flow', () =>
            scheduler.flushNow(),
          );
        }
      }

      const avatarFilesByKey: Record<string, string> = {};
      const avatarFilesByAssetId: Record<string, string> = {};
      for (const [cacheKey, fileName] of cachedAvatarLru.entries()) {
        avatarFilesByKey[cacheKey] = fileName;
        if (cacheKey.startsWith('image:')) {
          avatarFilesByAssetId[cacheKey.slice(6)] = fileName;
        }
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
        avatarFilesByKey,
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
