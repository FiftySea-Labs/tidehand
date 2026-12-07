import { RemoteProtocolError } from '@tidehand/remote-protocol';
import type { MobileConversationItem } from '../../features/bots/botChatStore';
import { toCacheableConversations } from '../../features/cache/workspaceCacheBridge';

export interface BotConversationsListController {
  listConversations: (botId: string, options?: { subscribe?: boolean }) => Promise<MobileConversationItem[]>;
}

export interface InFlightBotConversationLoad {
  ctrl: BotConversationsListController;
  promise: Promise<MobileConversationItem[]>;
}

export interface BotConversationsLoaderDeps {
  getChatCtrl: () => BotConversationsListController | null;
  getActiveHostId: () => string;
  convListSeqByBot: Map<string, number>;
  inFlightByKey: Map<string, InFlightBotConversationLoad>;
  setProjectedBotConversations: (botId: string, incoming: MobileConversationItem[]) => void;
  runPageCacheWrite: (hostId: string, task: () => Promise<void>) => void;
  saveBotConversationsCache: (
    hostId: string,
    patch: Record<string, ReturnType<typeof toCacheableConversations>>,
  ) => Promise<void>;
}

/**
 * Creates a lightweight read-only BOT conversation list loader with:
 * - zero topic subscription leakage (`{ subscribe: false }`)
 * - explicit `HOST_OFFLINE` rejection when disconnected (never masking offline with stale/empty cache)
 * - `(hostId, ctrl, botId)` in-flight deduplication and reconnect/host-switch commit guards
 * - offline cache synchronization including empty-list cleanup when all sessions are deleted
 */
export function createBotConversationsLoader(deps: BotConversationsLoaderDeps) {
  return async function listBotConversations(botId: string): Promise<MobileConversationItem[]> {
    const trimmedBotId = botId.trim();
    if (!trimmedBotId) return [];

    const ctrl = deps.getChatCtrl();
    const requestHostId = deps.getActiveHostId();
    if (!ctrl) {
      throw new RemoteProtocolError('HOST_OFFLINE');
    }

    const inFlightKey = `${requestHostId}:${trimmedBotId}`;
    const existingInFlight = deps.inFlightByKey.get(inFlightKey);
    if (existingInFlight && existingInFlight.ctrl === ctrl) {
      return existingInFlight.promise;
    }

    const listSeq = (deps.convListSeqByBot.get(trimmedBotId) ?? 0) + 1;
    deps.convListSeqByBot.set(trimmedBotId, listSeq);

    const promise = ctrl
      .listConversations(trimmedBotId, { subscribe: false })
      .then((raw) => {
        const convs = Array.isArray(raw) ? raw : [];
        if (
          deps.getActiveHostId() === requestHostId &&
          deps.getChatCtrl() === ctrl &&
          deps.convListSeqByBot.get(trimmedBotId) === listSeq
        ) {
          deps.setProjectedBotConversations(trimmedBotId, convs);
          if (requestHostId) {
            deps.runPageCacheWrite(requestHostId, () =>
              deps.saveBotConversationsCache(requestHostId, {
                [trimmedBotId]: toCacheableConversations(trimmedBotId, convs),
              }),
            );
          }
        }
        return convs;
      })
      .finally(() => {
        const current = deps.inFlightByKey.get(inFlightKey);
        if (current && current.promise === promise) {
          deps.inFlightByKey.delete(inFlightKey);
        }
      });

    deps.inFlightByKey.set(inFlightKey, { ctrl, promise });
    return promise;
  };
}
