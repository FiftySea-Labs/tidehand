import { HostError, type Handlers, type Item, type Runs, type Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import type { RunCapabilityProbes } from '../capabilities/evaluate-run';
import type { MemorySnapshot } from '../context/memory-helpers';
import type { RemoteAclStore } from '../remote/acl';
import type { Attachments } from './attachments';
import type { CompactionSummarizer } from './context';
import { createGroupAutoCompactor, type GroupBotCompaction } from './group-chat-compaction';
import { GROUP_HANDOFF_DEFAULT_MAX_HOPS, normalizeGroupMaxHops } from './group-chat-handoff';
import {
  createGroupTurnContextManager,
  resolveGroupUserDisplayName,
  type GroupBotCursor,
  type GroupDeliveredTurn,
} from './group-chat-history';
import { createGroupChatSessionHandlers } from './group-chat-session-handlers';
import {
  GROUP_CHATS_TABLE,
  GROUP_MESSAGES_TABLE,
  GROUP_REQUESTS_TABLE,
  GROUP_ROUNDS_TABLE,
  GROUP_SESSIONS_TABLE,
  type GroupChat,
  type GroupDefaultResponder,
  type GroupDispatchMode,
  type GroupMessage,
  type GroupRound,
  type GroupRoutingReason,
  type GroupSession,
} from './group-chat-types';
import { createGroupChatCrudHandlers } from './group-chats/crud-handlers';
import { createGroupChatMessageHandlers } from './group-chats/message-handlers';
import { createGroupChatPreparer } from './group-chats/prepare';
import { createGroupRoundLifecycle } from './group-chats/round-lifecycle';
import { createGroupChatStoreHelpers } from './group-chats/store-helpers';
import type { SessionTitleService } from './session-title';

export {
  GROUP_CHATS_TABLE,
  GROUP_MESSAGES_TABLE,
  GROUP_REQUESTS_TABLE,
  GROUP_ROUNDS_TABLE,
  GROUP_SESSIONS_TABLE,
  resolveGroupUserDisplayName,
  type GroupBotCompaction,
  type GroupBotCursor,
  type GroupChat,
  type GroupDefaultResponder,
  type GroupDeliveredTurn,
  type GroupDispatchMode,
  type GroupMessage,
  type GroupRound,
  type GroupRoutingReason,
  type GroupSession,
};

const GROUP_BOT_MENTIONS_MIGRATION_ID = 'group-bot-mentions-v1';

/**
 * Native Multi-BOT Group Chat domain.
 *
 * Keeps multi-BOT rooms decoupled from 1:1 `bot_sessions` invariants while reusing
 * `runs.ts` concurrency/workspace locks, `dispatch.ts` per-(botId, sessionRef)
 * harness isolation, approvals, and host ACL enforcement.
 */
export function createGroupChats(
  store: Store,
  runs: Runs,
  memory: (botId: string) => MemorySnapshot,
  attachments?: Attachments,
  extras?: {
    aclStore?: RemoteAclStore;
    onGroupChanged?: (groupChatId: string, groupSessionId?: string) => void;
    getCapabilityProbes?: () => RunCapabilityProbes | undefined;
    getCompactionSummarizer?: () => CompactionSummarizer | undefined;
    getSessionTitleService?: () => SessionTitleService | undefined;
    now?: () => number;
  },
) {
  const clockNow = extras?.now ?? Date.now;
  const groupTurnCtx = createGroupTurnContextManager(store);
  const groupAutoCompactor = createGroupAutoCompactor(store, extras?.getCompactionSummarizer);

  const helpers = createGroupChatStoreHelpers({
    store,
    clockNow,
    aclStore: extras?.aclStore,
    groupTurnCtx,
  });

  // One-time idempotent upgrade for legacy group chats: enable BOT-to-BOT `@mention` relay
  // by default and unify default routing (`lead`) & dispatch (`parallel`) while preserving
  // any subsequent explicit user opt-outs.
  if (!store.get<Item>(STORE_TABLES.host_migrations, GROUP_BOT_MENTIONS_MIGRATION_ID)) {
    const migratedAt = clockNow();
    store.transaction(() => {
      for (const gc of store.list<GroupChat>(GROUP_CHATS_TABLE)) {
        const nextMaxHops =
          typeof gc.maxHops === 'number' && Number.isFinite(gc.maxHops) && gc.maxHops >= 2
            ? normalizeGroupMaxHops(gc.maxHops, GROUP_HANDOFF_DEFAULT_MAX_HOPS)
            : GROUP_HANDOFF_DEFAULT_MAX_HOPS;
        const needsUpdate =
          gc.defaultResponder !== 'lead' ||
          gc.dispatchMode !== 'parallel' ||
          gc.allowHandoff !== true ||
          gc.maxHops !== nextMaxHops;
        if (!needsUpdate) continue;
        store.put<GroupChat>(GROUP_CHATS_TABLE, {
          ...gc,
          defaultResponder: 'lead',
          dispatchMode: 'parallel',
          allowHandoff: true,
          maxHops: nextMaxHops,
          version: gc.version + 1,
          updatedAt: migratedAt,
        });
        helpers.bumpSessionEpochs(gc.id);
      }
      store.put(STORE_TABLES.host_migrations, {
        id: GROUP_BOT_MENTIONS_MIGRATION_ID,
        appliedAt: migratedAt,
      });
    });
  }

  const { prepare, validateActiveSecurity, validatePrepared } = createGroupChatPreparer({
    store,
    helpers,
    memory,
    attachments,
    groupTurnCtx,
    groupAutoCompactor,
    aclStore: extras?.aclStore,
    getCapabilityProbes: extras?.getCapabilityProbes,
  });

  const { settle, dispatchMemberRuns } = createGroupRoundLifecycle({
    store,
    runs,
    helpers,
    attachments,
    groupTurnCtx,
    clockNow,
    onGroupChanged: extras?.onGroupChanged,
    getSessionTitleService: extras?.getSessionTitleService,
  });

  const handlers: Handlers = {
    ...createGroupChatCrudHandlers({
      store,
      helpers,
      attachments,
      groupTurnCtx,
      onGroupChanged: extras?.onGroupChanged,
    }),

    ...createGroupChatSessionHandlers({
      store,
      attachments,
      getGroupChat: helpers.getGroupChat,
      getActiveGroupChat: helpers.getActiveGroupChat,
      getGroupSession: helpers.getGroupSession,
      listSessionMessages: helpers.listSessionMessages,
      createSessionRecord: helpers.createSessionRecord,
      resolveCallerPolicy: helpers.resolveCallerPolicy,
      clearTurnContextSession: (groupChatId, groupSessionId) => groupTurnCtx.clearSession(groupChatId, groupSessionId),
      onGroupChanged: extras?.onGroupChanged,
      onSessionRenamed: (groupSessionId) => extras?.getSessionTitleService?.()?.cancel(groupSessionId),
      onSessionDeleted: (groupSessionId) => extras?.getSessionTitleService?.()?.cancel(groupSessionId),
      isSessionNaming: (groupSessionId) => Boolean(extras?.getSessionTitleService?.()?.isNaming(groupSessionId)),
      regenerateSessionTitle: (groupChatId, groupSessionId) => {
        const svc = extras?.getSessionTitleService?.();
        if (!svc) throw new HostError('SESSION_TITLE_UNAVAILABLE');
        return svc.regenerateGroupSessionTitle(groupChatId, groupSessionId);
      },
    }),

    ...createGroupChatMessageHandlers({
      store,
      runs,
      helpers,
      attachments,
      dispatchMemberRuns,
      clockNow,
      onGroupChanged: extras?.onGroupChanged,
      getSessionTitleService: extras?.getSessionTitleService,
    }),
  };

  return {
    getGroupChat: helpers.getGroupChat,
    getGroupSession: helpers.getGroupSession,
    prepare,
    validatePrepared,
    validateActiveSecurity,
    settle,
    handlers,
    onBotDeleted: (botId: string) => groupTurnCtx.clearBot(botId),
  };
}

export type GroupChatsDomain = ReturnType<typeof createGroupChats>;
