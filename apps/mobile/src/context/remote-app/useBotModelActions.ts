import type React from 'react';
import { useCallback, useMemo, useRef } from 'react';
import { MODEL_PICKER_PREFS_CAPABILITY } from '@tidehand/remote-protocol';
import type {
  createBotChatController,
  MobileBotSummary,
  MobileConversationItem,
  MobileModelCatalog,
  MobileModelPickerPrefs,
} from '../../features/bots/botChatStore';
import {
  buildLocalModelPickerScopeKey,
  recordLocalModelPickerRecent,
  toggleLocalModelPickerFavorite,
} from '../../features/bots/mobileModelPickerPrefsStore';
import { toCanonicalPickerSelection } from '../../features/bots/modelPickerModel';
import { sharedModelSwitchWriteFence } from '../../features/bots/modelSelection';
import { useHostSessionStore } from '../../stores/remoteStores';
import type { PairedHostCredential } from '../../transport/secureStore';
import type { HostAccessRevisionCache, HostAccessRevisionTracker } from './helpers';

export interface BotModelActionDeps {
  chatCtrlRef: React.MutableRefObject<ReturnType<typeof createBotChatController> | null>;
  activeHostRef: React.MutableRefObject<PairedHostCredential | null>;
  hostAccessRevisions: HostAccessRevisionTracker;
  modelCatalogCache: HostAccessRevisionCache<MobileModelCatalog>;
  botsRef: React.MutableRefObject<MobileBotSummary[]>;
  conversationsByBotRef: React.MutableRefObject<Record<string, MobileConversationItem[]>>;
  setBots: React.Dispatch<React.SetStateAction<MobileBotSummary[]>>;
  setConversationsByBot: React.Dispatch<React.SetStateAction<Record<string, MobileConversationItem[]>>>;
}

/**
 * Encapsulates BOT and per-session model selection + catalog reads with a
 * monotonic write fence and per-BOT serialization so rapid option switches
 * never collide on stale `expectedVersion` values or bounce back on out-of-order echoes.
 */
export function useBotModelActions(deps: BotModelActionDeps) {
  const {
    chatCtrlRef,
    activeHostRef,
    hostAccessRevisions,
    modelCatalogCache,
    botsRef,
    conversationsByBotRef,
    setBots,
    setConversationsByBot,
  } = deps;

  const botSelectQueueRef = useRef<Map<string, Promise<void>>>(new Map());
  const sessionSelectQueueRef = useRef<Map<string, Promise<void>>>(new Map());
  const sessionLastCommittedOverrideRef = useRef<Map<string, Record<string, unknown> | undefined>>(new Map());
  const botVersionFloorRef = useRef<Map<string, number>>(new Map());
  const pickerPrefsMutationEpochRef = useRef<Map<string, number>>(new Map());
  const latestCommittedPickerPrefsRef = useRef<Map<string, MobileModelPickerPrefs>>(new Map());
  const inFlightListModelsRef = useRef<Map<string, Promise<MobileModelCatalog>>>(new Map());
  const pickerPrefsWriteQueueRef = useRef<Map<string, Promise<void>>>(new Map());

  const setConversationModelOverride = useCallback(
    async (botId: string, sessionId: string, selection: Record<string, unknown> | null) => {
      if (!chatCtrlRef.current) return undefined;
      const hostId = activeHostRef.current?.hostId ?? '';
      const queueKey = `${hostId}:${botId}:${sessionId}`;
      const optimisticSelection = selection ?? undefined;
      const token = sharedModelSwitchWriteFence.beginWrite(
        `session:${botId}:${sessionId}`,
        optimisticSelection,
        hostId,
      );
      setConversationsByBot((prev) => ({
        ...prev,
        [botId]: (prev[botId] ?? []).map((c) =>
          c.id === sessionId
            ? {
                ...c,
                modelOverride: optimisticSelection,
                modelOverrideUpdatedAt: Date.now(),
              }
            : c,
        ),
      }));
      const prevQueue = sessionSelectQueueRef.current.get(queueKey) ?? Promise.resolve();
      let releaseQueue!: () => void;
      const nextQueue = new Promise<void>((resolve) => {
        releaseQueue = resolve;
      });
      sessionSelectQueueRef.current.set(queueKey, nextQueue);
      await prevQueue;
      const fallbackOverride = sessionLastCommittedOverrideRef.current.has(queueKey)
        ? sessionLastCommittedOverrideRef.current.get(queueKey)
        : (conversationsByBotRef.current[botId] ?? []).find((c) => c.id === sessionId)?.modelOverride;
      try {
        const activeCtrl = chatCtrlRef.current;
        if (!activeCtrl || (activeHostRef.current?.hostId ?? '') !== hostId) {
          sharedModelSwitchWriteFence.finishWrite(token, false);
          return undefined;
        }
        const updated = await activeCtrl.setConversationModelOverride(botId, sessionId, selection);
        const committedOverride = updated ? updated.modelOverride : optimisticSelection;
        sessionLastCommittedOverrideRef.current.set(queueKey, committedOverride);
        const isLatest = sharedModelSwitchWriteFence.finishWrite(token, true);
        if (!isLatest || (activeHostRef.current?.hostId ?? '') !== hostId) return updated;
        setConversationsByBot((prev) => ({
          ...prev,
          [botId]: (prev[botId] ?? []).map((c) =>
            c.id === sessionId
              ? {
                  ...c,
                  ...(updated
                    ? { version: updated.version ?? c.version, updatedAt: updated.updatedAt ?? c.updatedAt }
                    : {}),
                  modelOverride: committedOverride,
                  modelOverrideUpdatedAt: updated?.modelOverrideUpdatedAt ?? Date.now(),
                }
              : c,
          ),
        }));
        return updated;
      } catch (err) {
        const isLatest = sharedModelSwitchWriteFence.finishWrite(token, false);
        if (isLatest && (activeHostRef.current?.hostId ?? '') === hostId) {
          setConversationsByBot((prev) => ({
            ...prev,
            [botId]: (prev[botId] ?? []).map((c) =>
              c.id === sessionId
                ? {
                    ...c,
                    modelOverride: fallbackOverride,
                  }
                : c,
            ),
          }));
        }
        throw err;
      } finally {
        releaseQueue();
        if (sessionSelectQueueRef.current.get(queueKey) === nextQueue) {
          sessionSelectQueueRef.current.delete(queueKey);
        }
      }
    },
    [activeHostRef, chatCtrlRef, conversationsByBotRef, setConversationsByBot],
  );

  const listModels = useCallback(
    async (options?: { forceRefresh?: boolean }): Promise<MobileModelCatalog> => {
      const empty: MobileModelCatalog = { connections: [], models: [], routes: [] };
      const hostId = activeHostRef.current?.hostId;
      if (!hostId || !chatCtrlRef.current || hostAccessRevisions.isRevoked(hostId)) return empty;
      if (!options?.forceRefresh) {
        const cached = modelCatalogCache.get(hostId);
        if (cached) return cached;
      }
      const inFlight = inFlightListModelsRef.current.get(hostId);
      if (inFlight) return inFlight;

      const capturedRevision = hostAccessRevisions.getRevision(hostId);
      const capturedPrefsEpoch = pickerPrefsMutationEpochRef.current.get(hostId) ?? 0;
      const promise = (async (): Promise<MobileModelCatalog> => {
        const ctrl = chatCtrlRef.current;
        if (!ctrl) return empty;
        const catalog = await ctrl.listModels();
        // Discard stale in-flight responses if host switched, disconnected, or was revoked mid-fetch.
        if (activeHostRef.current?.hostId !== hostId || !hostAccessRevisions.isCurrent(hostId, capturedRevision)) {
          modelCatalogCache.invalidateHost(hostId);
          latestCommittedPickerPrefsRef.current.delete(hostId);
          return empty;
        }
        // If a favorite/recent mutation happened while `models.list` was in flight, never let
        // the older SWR response overwrite newer committed `pickerPrefs` in cache.
        const currentPrefsEpoch = pickerPrefsMutationEpochRef.current.get(hostId) ?? 0;
        const effectiveCatalog =
          currentPrefsEpoch !== capturedPrefsEpoch
            ? {
                ...catalog,
                pickerPrefs:
                  latestCommittedPickerPrefsRef.current.get(hostId) ??
                  modelCatalogCache.get(hostId)?.pickerPrefs ??
                  catalog.pickerPrefs,
              }
            : catalog;
        if (currentPrefsEpoch === capturedPrefsEpoch && catalog.pickerPrefs) {
          latestCommittedPickerPrefsRef.current.set(hostId, catalog.pickerPrefs);
        }
        modelCatalogCache.set(hostId, effectiveCatalog, capturedRevision);
        return effectiveCatalog;
      })().finally(() => {
        if (inFlightListModelsRef.current.get(hostId) === promise) {
          inFlightListModelsRef.current.delete(hostId);
        }
      });
      inFlightListModelsRef.current.set(hostId, promise);
      return promise;
    },
    [activeHostRef, chatCtrlRef, hostAccessRevisions, modelCatalogCache],
  );

  const canSyncHostModelPickerPrefs = useCallback((): boolean => {
    const state = useHostSessionStore.getState();
    const isOwner = state.demoMode || state.effectiveAcl?.isOwner === true;
    return isOwner && state.hostCapabilities.has(MODEL_PICKER_PREFS_CAPABILITY);
  }, []);

  const currentLocalPrefsScopeKey = useCallback((): string => {
    const state = useHostSessionStore.getState();
    return buildLocalModelPickerScopeKey({
      demoMode: state.demoMode,
      hostId: activeHostRef.current?.hostId,
      principalId: state.effectiveAcl?.principalId,
    });
  }, [activeHostRef]);

  const toggleFavoriteModel = useCallback(
    async (
      selection: Record<string, unknown>,
    ): Promise<{ prefs: MobileModelPickerPrefs; syncedToHost: boolean } | null> => {
      const canonical = toCanonicalPickerSelection(selection);
      if (!canonical) return null;
      const hostId = activeHostRef.current?.hostId;
      if (canSyncHostModelPickerPrefs() && hostId && chatCtrlRef.current && !hostAccessRevisions.isRevoked(hostId)) {
        const bumpEpoch = () =>
          pickerPrefsMutationEpochRef.current.set(hostId, (pickerPrefsMutationEpochRef.current.get(hostId) ?? 0) + 1);
        bumpEpoch();
        const prevQueue = pickerPrefsWriteQueueRef.current.get(hostId) ?? Promise.resolve();
        let releaseQueue!: () => void;
        const nextQueue = new Promise<void>((resolve) => {
          releaseQueue = resolve;
        });
        pickerPrefsWriteQueueRef.current.set(hostId, nextQueue);
        await prevQueue;
        try {
          const ctrl = chatCtrlRef.current;
          if (!ctrl || activeHostRef.current?.hostId !== hostId || hostAccessRevisions.isRevoked(hostId)) return null;
          const capturedRevision = hostAccessRevisions.getRevision(hostId);
          const prefs = await ctrl.toggleFavoriteModel(canonical);
          bumpEpoch();
          if (activeHostRef.current?.hostId === hostId && hostAccessRevisions.isCurrent(hostId, capturedRevision)) {
            latestCommittedPickerPrefsRef.current.set(hostId, prefs);
            const cached = modelCatalogCache.get(hostId);
            if (cached) {
              modelCatalogCache.set(hostId, { ...cached, pickerPrefs: prefs }, capturedRevision);
            }
          }
          return { prefs, syncedToHost: true };
        } finally {
          releaseQueue();
          if (pickerPrefsWriteQueueRef.current.get(hostId) === nextQueue) {
            pickerPrefsWriteQueueRef.current.delete(hostId);
          }
        }
      }
      const prefs = toggleLocalModelPickerFavorite(currentLocalPrefsScopeKey(), canonical);
      return { prefs, syncedToHost: false };
    },
    [
      activeHostRef,
      canSyncHostModelPickerPrefs,
      chatCtrlRef,
      currentLocalPrefsScopeKey,
      hostAccessRevisions,
      modelCatalogCache,
    ],
  );

  const recordRecentModel = useCallback(
    async (selection: Record<string, unknown>): Promise<MobileModelPickerPrefs | null> => {
      const canonical = toCanonicalPickerSelection(selection);
      if (!canonical) return null;
      const hostId = activeHostRef.current?.hostId;
      if (canSyncHostModelPickerPrefs() && hostId && chatCtrlRef.current && !hostAccessRevisions.isRevoked(hostId)) {
        const bumpEpoch = () =>
          pickerPrefsMutationEpochRef.current.set(hostId, (pickerPrefsMutationEpochRef.current.get(hostId) ?? 0) + 1);
        bumpEpoch();
        const capturedRevision = hostAccessRevisions.getRevision(hostId);
        const prefs = await chatCtrlRef.current.recordRecentModel(canonical);
        bumpEpoch();
        if (activeHostRef.current?.hostId === hostId && hostAccessRevisions.isCurrent(hostId, capturedRevision)) {
          latestCommittedPickerPrefsRef.current.set(hostId, prefs);
          const cached = modelCatalogCache.get(hostId);
          if (cached) {
            modelCatalogCache.set(hostId, { ...cached, pickerPrefs: prefs }, capturedRevision);
          }
        }
        return prefs;
      }
      return recordLocalModelPickerRecent(currentLocalPrefsScopeKey(), canonical);
    },
    [
      activeHostRef,
      canSyncHostModelPickerPrefs,
      chatCtrlRef,
      currentLocalPrefsScopeKey,
      hostAccessRevisions,
      modelCatalogCache,
    ],
  );

  const selectBotModel = useCallback(
    async (botId: string, selection: Record<string, unknown>): Promise<boolean> => {
      if (!chatCtrlRef.current) return false;
      const hostId = activeHostRef.current?.hostId ?? '';
      const queueKey = `${hostId}\u0000${botId}`;
      const previousSelection = botsRef.current.find((b) => b.id === botId)?.selection;
      const token = sharedModelSwitchWriteFence.beginWrite(`bot:${botId}`, selection, hostId);
      setBots((prev) => prev.map((b) => (b.id === botId ? { ...b, selection } : b)));

      const prevQueue = botSelectQueueRef.current.get(queueKey) ?? Promise.resolve();
      let resolveQueueSlot!: () => void;
      const nextQueue = new Promise<void>((resolve) => {
        resolveQueueSlot = resolve;
      });
      botSelectQueueRef.current.set(queueKey, nextQueue);

      await prevQueue;

      try {
        const ctrl = chatCtrlRef.current;
        if (!ctrl || (activeHostRef.current?.hostId ?? '') !== hostId) {
          const isLatest = sharedModelSwitchWriteFence.finishWrite(token, false);
          if (isLatest && (activeHostRef.current?.hostId ?? '') === hostId) {
            setBots((prev) => prev.map((b) => (b.id === botId ? { ...b, selection: previousSelection } : b)));
          }
          return false;
        }
        const liveBot = botsRef.current.find((b) => b.id === botId);
        const cachedVersion = botVersionFloorRef.current.get(queueKey);
        const expectedVersion =
          liveBot?.version !== undefined || cachedVersion !== undefined
            ? Math.max(liveBot?.version ?? 0, cachedVersion ?? 0)
            : undefined;
        const saved = (await ctrl.selectModel(botId, selection, expectedVersion)) as
          | { version?: number }
          | null
          | undefined;
        const committedVersion =
          typeof saved?.version === 'number'
            ? saved.version
            : expectedVersion !== undefined
              ? expectedVersion + 1
              : undefined;
        if (committedVersion !== undefined) {
          botVersionFloorRef.current.set(queueKey, committedVersion);
          setBots((prev) => prev.map((b) => (b.id === botId ? { ...b, version: committedVersion } : b)));
        }
        if (hostId) {
          hostAccessRevisions.bumpHost(hostId);
          modelCatalogCache.invalidateHost(hostId);
        }
        const isLatest = sharedModelSwitchWriteFence.finishWrite(token, true);
        if (!isLatest || (activeHostRef.current?.hostId ?? '') !== hostId) return true;
        const updated = await ctrl.listBots().catch(() => null);
        if (updated && (activeHostRef.current?.hostId ?? '') === hostId) {
          const reconciled = sharedModelSwitchWriteFence.reconcileBotList(updated, hostId);
          const refreshedBot = reconciled.find((b) => b.id === botId);
          if (typeof refreshedBot?.version === 'number') {
            botVersionFloorRef.current.set(queueKey, refreshedBot.version);
          }
          setBots(reconciled);
        }
        return true;
      } catch (err) {
        const isLatest = sharedModelSwitchWriteFence.finishWrite(token, false);
        if (isLatest && (activeHostRef.current?.hostId ?? '') === hostId) {
          botVersionFloorRef.current.delete(queueKey);
          const refreshed = await chatCtrlRef.current?.listBots().catch(() => null);
          if (refreshed && (activeHostRef.current?.hostId ?? '') === hostId) {
            setBots(sharedModelSwitchWriteFence.reconcileBotList(refreshed, hostId));
          } else {
            setBots((prev) => prev.map((b) => (b.id === botId ? { ...b, selection: previousSelection } : b)));
          }
        }
        throw err;
      } finally {
        if (botSelectQueueRef.current.get(queueKey) === nextQueue) {
          botSelectQueueRef.current.delete(queueKey);
        }
        resolveQueueSlot();
      }
    },
    [activeHostRef, botsRef, chatCtrlRef, hostAccessRevisions, modelCatalogCache, setBots],
  );

  return useMemo(
    () => ({
      setConversationModelOverride,
      listModels,
      toggleFavoriteModel,
      recordRecentModel,
      selectBotModel,
    }),
    [listModels, recordRecentModel, selectBotModel, setConversationModelOverride, toggleFavoriteModel],
  );
}
