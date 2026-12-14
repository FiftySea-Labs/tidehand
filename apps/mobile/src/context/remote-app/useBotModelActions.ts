import type React from 'react';
import { useCallback, useMemo } from 'react';
import type {
  createBotChatController,
  MobileBotSummary,
  MobileConversationItem,
  MobileModelCatalog,
} from '../../features/bots/botChatStore';
import { sharedModelSwitchWriteFence } from '../../features/bots/modelSelection';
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
 * monotonic write fence so older RPC/snapshot echoes never clobber rapid switches.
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

  const setConversationModelOverride = useCallback(
    async (botId: string, sessionId: string, selection: Record<string, unknown> | null) => {
      const ctrl = chatCtrlRef.current;
      if (!ctrl) return undefined;
      const hostId = activeHostRef.current?.hostId ?? '';
      const prevConv = (conversationsByBotRef.current[botId] ?? []).find((c) => c.id === sessionId);
      const previousOverride = prevConv?.modelOverride;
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
      try {
        const updated = await ctrl.setConversationModelOverride(botId, sessionId, selection);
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
                  modelOverride: updated ? updated.modelOverride : optimisticSelection,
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
                    modelOverride: previousOverride,
                  }
                : c,
            ),
          }));
        }
        throw err;
      }
    },
    [activeHostRef, chatCtrlRef, conversationsByBotRef, setConversationsByBot],
  );

  const listModels = useCallback(async (): Promise<MobileModelCatalog> => {
    const empty: MobileModelCatalog = { connections: [], models: [], routes: [] };
    const hostId = activeHostRef.current?.hostId;
    if (!hostId || !chatCtrlRef.current || hostAccessRevisions.isRevoked(hostId)) return empty;
    const cached = modelCatalogCache.get(hostId);
    if (cached) return cached;
    const capturedRevision = hostAccessRevisions.getRevision(hostId);
    const catalog = await chatCtrlRef.current.listModels();
    // Discard stale in-flight responses if host switched, disconnected, or was revoked mid-fetch.
    if (activeHostRef.current?.hostId !== hostId || !hostAccessRevisions.isCurrent(hostId, capturedRevision)) {
      modelCatalogCache.invalidateHost(hostId);
      return empty;
    }
    modelCatalogCache.set(hostId, catalog, capturedRevision);
    return catalog;
  }, [activeHostRef, chatCtrlRef, hostAccessRevisions, modelCatalogCache]);

  const selectBotModel = useCallback(
    async (botId: string, selection: Record<string, unknown>) => {
      if (!chatCtrlRef.current) return;
      const hostId = activeHostRef.current?.hostId ?? '';
      const bot = botsRef.current.find((b) => b.id === botId);
      const previousSelection = bot?.selection;
      const token = sharedModelSwitchWriteFence.beginWrite(`bot:${botId}`, selection, hostId);
      setBots((prev) => prev.map((b) => (b.id === botId ? { ...b, selection } : b)));
      try {
        await chatCtrlRef.current.selectModel(botId, selection, bot?.version);
        if (hostId) {
          hostAccessRevisions.bumpHost(hostId);
          modelCatalogCache.invalidateHost(hostId);
        }
        const isLatest = sharedModelSwitchWriteFence.finishWrite(token, true);
        if (!isLatest || (activeHostRef.current?.hostId ?? '') !== hostId) return;
        const updated = await chatCtrlRef.current.listBots().catch(() => null);
        if (updated && (activeHostRef.current?.hostId ?? '') === hostId) {
          setBots(sharedModelSwitchWriteFence.reconcileBotList(updated, hostId));
        }
      } catch (err) {
        const isLatest = sharedModelSwitchWriteFence.finishWrite(token, false);
        if (isLatest && (activeHostRef.current?.hostId ?? '') === hostId) {
          setBots((prev) => prev.map((b) => (b.id === botId ? { ...b, selection: previousSelection } : b)));
        }
        throw err;
      }
    },
    [activeHostRef, botsRef, chatCtrlRef, hostAccessRevisions, modelCatalogCache, setBots],
  );

  return useMemo(
    () => ({
      setConversationModelOverride,
      listModels,
      selectBotModel,
    }),
    [listModels, selectBotModel, setConversationModelOverride],
  );
}
