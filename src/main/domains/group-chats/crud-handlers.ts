import { randomUUID } from 'node:crypto';
import { HostError, type Data, type Handlers, type Item, type Store } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import {
  countActiveRunsForGroupChat,
  countGroupMessagesForGroupChat,
  queryActiveRunsForGroupChat,
  queryGroupMessagesForGroupChat,
} from '../../storage/domain-indexed-queries';
import { querySessionMessagesPage } from '../../storage/indexed-queries';
import { removeSessionWorkspaceDocSnapshots } from '../../context/workspace-instructions-snapshot';
import { summarizeGroupSharing } from '../../policy/trusted-policy';
import { OWNER_PRINCIPAL_ID } from '../../remote/acl';
import type { Attachments } from '../attachments';
import type { Bot, Message as BotMessage, Session as BotSession } from '../bots';
import { optionalText, text, version } from '../common';
import * as entityEnrichment from '../entity-list-enrichment';
import {
  GROUP_HANDOFF_DEFAULT_MAX_HOPS,
  normalizeGroupDispatchMode,
  normalizeGroupMaxHops,
} from '../group-chat-handoff';
import {
  normalizeDefaultResponder,
  resolveOriginPrincipal,
  type createGroupTurnContextManager,
} from '../group-chat-history';
import {
  GROUP_CHATS_TABLE,
  GROUP_MESSAGES_TABLE,
  GROUP_ROUNDS_TABLE,
  GROUP_SESSIONS_TABLE,
  type GroupChat,
  type GroupMessage,
  type GroupRound,
  type GroupSession,
} from '../group-chat-types';
import { removeSessionMemorySnapshots } from '../memory-prompt';
import {
  MAX_GROUP_INSTRUCTIONS_CHARS,
  MAX_GROUP_MEMBERS,
  MAX_GROUP_NAME_CHARS,
  MAX_GROUP_SUMMARY_CHARS,
  type GroupChatStoreHelpers,
} from './store-helpers';

export interface CreateGroupChatCrudHandlersDeps {
  store: Store;
  helpers: GroupChatStoreHelpers;
  attachments?: Attachments;
  groupTurnCtx: ReturnType<typeof createGroupTurnContextManager>;
  onGroupChanged?: (groupChatId: string, groupSessionId?: string) => void;
}

export function createGroupChatCrudHandlers(deps: CreateGroupChatCrudHandlersDeps): Handlers {
  const { store, helpers, attachments, groupTurnCtx, onGroupChanged } = deps;
  const {
    getActiveBot,
    getGroupChat,
    getActiveGroupChat,
    createSessionRecord,
    writeGroupMessage,
    normalizeMembers,
    activeSpeakingBotIds,
    latestActiveSessionForPrincipal,
    bumpSessionEpochs,
  } = helpers;

  return {
    'groupChats.list': (input) =>
      entityEnrichment.listEnrichedGroupChats<GroupChat>(
        store,
        input.includeArchived === true,
        entityEnrichment.resolveCallerPrincipalId(input),
      ),

    'groupChats.get': (input) => {
      const gc = getGroupChat(text(input.groupChatId ?? input.id, 'groupChatId', 200));
      const callerPrincipalId = entityEnrichment.resolveCallerPrincipalId(input);
      if (callerPrincipalId !== OWNER_PRINCIPAL_ID) return gc;
      return {
        ...gc,
        sharingSummary: summarizeGroupSharing(store, gc.id),
      };
    },

    'groupChats.save': (input) => {
      const saved = store.transaction(() => {
        const existingId = optionalText(input.id ?? input.groupChatId, 'groupChatId', 200);
        const previous = existingId ? getGroupChat(existingId) : undefined;
        if (previous) version(previous, input.expectedVersion);

        const name = text(input.name ?? previous?.name, 'name', MAX_GROUP_NAME_CHARS);
        const summary = Object.hasOwn(input, 'summary')
          ? optionalText(input.summary, 'summary', MAX_GROUP_SUMMARY_CHARS)
          : previous?.summary;
        const instructions = Object.hasOwn(input, 'instructions')
          ? optionalText(input.instructions, 'instructions', MAX_GROUP_INSTRUCTIONS_CHARS)
          : previous?.instructions;
        const groupId = Object.hasOwn(input, 'groupId')
          ? input.groupId === null || input.groupId === ''
            ? undefined
            : optionalText(input.groupId, 'groupId', 200)
          : previous?.groupId;

        const memberBotIds = Object.hasOwn(input, 'memberBotIds')
          ? normalizeMembers(input.memberBotIds)
          : (previous?.memberBotIds ?? []);
        if (memberBotIds.length === 0) throw new HostError('GROUP_MEMBERS_REQUIRED');

        let removedMembers: string[] = [];
        if (previous) {
          const speaking = activeSpeakingBotIds(previous.id);
          removedMembers = previous.memberBotIds.filter((id) => !memberBotIds.includes(id));
          if (removedMembers.some((id) => speaking.has(id))) throw new HostError('GROUP_MEMBER_BUSY');
        }

        const requestedLead = optionalText(input.leadBotId, 'leadBotId', 200);
        const leadBotId =
          requestedLead && memberBotIds.includes(requestedLead)
            ? requestedLead
            : previous?.leadBotId && memberBotIds.includes(previous.leadBotId)
              ? previous.leadBotId
              : memberBotIds[0]!;

        if (Object.hasOwn(input, 'defaultResponder')) {
          normalizeDefaultResponder(input.defaultResponder, 'lead');
        }
        const defaultResponder = 'lead' as const;
        const allowHandoff =
          input.allowHandoff !== undefined && input.allowHandoff !== null
            ? input.allowHandoff === true
            : (previous?.allowHandoff ?? true);
        if (Object.hasOwn(input, 'dispatchMode')) {
          normalizeGroupDispatchMode(input.dispatchMode, 'parallel');
        }
        const dispatchMode = 'parallel' as const;
        const maxHops = Object.hasOwn(input, 'maxHops')
          ? normalizeGroupMaxHops(input.maxHops, previous?.maxHops ?? GROUP_HANDOFF_DEFAULT_MAX_HOPS)
          : (previous?.maxHops ?? GROUP_HANDOFF_DEFAULT_MAX_HOPS);

        const now = Date.now();
        const next: GroupChat = {
          id: previous?.id ?? `gchat_${randomUUID()}`,
          version: (previous?.version ?? 0) + 1,
          name,
          ...(summary !== undefined ? { summary } : {}),
          ...(groupId !== undefined ? { groupId } : {}),
          memberBotIds,
          leadBotId,
          defaultResponder,
          allowHandoff,
          ...(dispatchMode !== undefined ? { dispatchMode } : {}),
          ...(maxHops !== undefined ? { maxHops } : {}),
          ...(instructions !== undefined ? { instructions } : {}),
          archived: previous?.archived ?? false,
          createdAt: previous?.createdAt ?? now,
          updatedAt: now,
          lastActivityAt: previous?.lastActivityAt ?? now,
        };
        store.put<GroupChat>(GROUP_CHATS_TABLE, next);

        if (!previous) {
          const pid = resolveOriginPrincipal(input.origin as Data | undefined);
          createSessionRecord(next.id, name, pid, pid === OWNER_PRINCIPAL_ID ? 'shared' : 'private');
        } else {
          if (
            previous.instructions !== next.instructions ||
            previous.allowHandoff !== next.allowHandoff ||
            previous.dispatchMode !== next.dispatchMode ||
            previous.maxHops !== next.maxHops
          ) {
            bumpSessionEpochs(next.id);
          }
          for (const id of removedMembers) groupTurnCtx.clearMember(next.id, id);
        }
        return next;
      });
      onGroupChanged?.(saved.id);
      return saved;
    },

    'groupChats.updateMembers': (input) => {
      const updated = store.transaction(() => {
        const groupChatId = text(input.groupChatId ?? input.id, 'groupChatId', 200);
        const previous = getActiveGroupChat(groupChatId);
        if (input.expectedVersion !== undefined) version(previous, input.expectedVersion);

        let nextMembers = [...previous.memberBotIds];
        if (Array.isArray(input.addBotIds)) {
          for (const rawId of input.addBotIds) {
            if (typeof rawId !== 'string' || !rawId.trim()) continue;
            const botId = rawId.trim();
            getActiveBot(botId);
            if (!nextMembers.includes(botId)) nextMembers.push(botId);
          }
        }
        if (Array.isArray(input.removeBotIds)) {
          const removeSet = new Set(
            input.removeBotIds.filter((v): v is string => typeof v === 'string').map((v) => v.trim()),
          );
          const speaking = activeSpeakingBotIds(groupChatId);
          for (const botId of removeSet) {
            if (speaking.has(botId)) throw new HostError('GROUP_MEMBER_BUSY', { botId });
          }
          nextMembers = nextMembers.filter((id) => !removeSet.has(id));
        }
        if (nextMembers.length === 0) throw new HostError('GROUP_MEMBERS_REQUIRED');
        if (nextMembers.length > MAX_GROUP_MEMBERS) {
          throw new HostError('GROUP_MEMBER_LIMIT_EXCEEDED', { max: MAX_GROUP_MEMBERS });
        }

        const requestedLead = optionalText(input.leadBotId, 'leadBotId', 200);
        const nextLead =
          requestedLead && nextMembers.includes(requestedLead)
            ? requestedLead
            : nextMembers.includes(previous.leadBotId)
              ? previous.leadBotId
              : nextMembers[0]!;

        const now = Date.now();
        const next = store.put<GroupChat>(GROUP_CHATS_TABLE, {
          ...previous,
          memberBotIds: nextMembers,
          leadBotId: nextLead,
          version: previous.version + 1,
          updatedAt: now,
        });

        const removed = previous.memberBotIds.filter((id) => !nextMembers.includes(id));
        for (const botId of removed) groupTurnCtx.clearMember(groupChatId, botId);
        const session = latestActiveSessionForPrincipal(groupChatId, OWNER_PRINCIPAL_ID, 'chat_shared');
        if (session) {
          const added = nextMembers.filter((id) => !previous.memberBotIds.includes(id));
          for (const botId of added) {
            const name = store.get<Bot>(STORE_TABLES.bots, botId)?.name ?? botId;
            writeGroupMessage(session, { kind: 'system', displayName: 'System' }, `${name} joined the group.`, {
              systemEvent: 'member_joined',
            });
          }
          for (const botId of removed) {
            const name = store.get<Bot>(STORE_TABLES.bots, botId)?.name ?? botId;
            writeGroupMessage(session, { kind: 'system', displayName: 'System' }, `${name} left the group.`, {
              systemEvent: 'member_left',
            });
          }
          if (nextLead !== previous.leadBotId) {
            const leadName = store.get<Bot>(STORE_TABLES.bots, nextLead)?.name ?? nextLead;
            writeGroupMessage(session, { kind: 'system', displayName: 'System' }, `Lead switched to ${leadName}.`, {
              systemEvent: 'lead_changed',
            });
          }
        }
        return next;
      });
      onGroupChanged?.(updated.id);
      return updated;
    },

    'groupChats.createFromBot': (input) => {
      const created = store.transaction(() => {
        const sourceBotId = text(input.sourceBotId ?? input.botId, 'sourceBotId', 200);
        const sourceBot = getActiveBot(sourceBotId);
        const extraBotIds = Array.isArray(input.memberBotIds)
          ? input.memberBotIds
              .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
              .map((v) => v.trim())
          : [];
        const combinedIds = normalizeMembers([sourceBotId, ...extraBotIds]);
        const defaultName = combinedIds
          .slice(0, 3)
          .map((id) => store.get<Bot>(STORE_TABLES.bots, id)?.name ?? id)
          .join(' · ')
          .slice(0, MAX_GROUP_NAME_CHARS);
        const name = optionalText(input.name, 'name', MAX_GROUP_NAME_CHARS) ?? defaultName;
        const instructions = optionalText(input.instructions, 'instructions', MAX_GROUP_INSTRUCTIONS_CHARS);
        const groupId = optionalText(input.groupId, 'groupId', 200) ?? sourceBot.groupId;
        if (Object.hasOwn(input, 'defaultResponder')) {
          normalizeDefaultResponder(input.defaultResponder, 'lead');
        }
        const defaultResponder = 'lead' as const;
        const allowHandoff =
          input.allowHandoff !== undefined && input.allowHandoff !== null ? input.allowHandoff === true : true;
        if (Object.hasOwn(input, 'dispatchMode')) {
          normalizeGroupDispatchMode(input.dispatchMode, 'parallel');
        }
        const dispatchMode = 'parallel' as const;
        const maxHops = Object.hasOwn(input, 'maxHops')
          ? normalizeGroupMaxHops(input.maxHops, GROUP_HANDOFF_DEFAULT_MAX_HOPS)
          : GROUP_HANDOFF_DEFAULT_MAX_HOPS;

        const now = Date.now();
        const groupChat = store.put<GroupChat>(GROUP_CHATS_TABLE, {
          id: `gchat_${randomUUID()}`,
          version: 1,
          name,
          ...(groupId ? { groupId } : {}),
          memberBotIds: combinedIds,
          leadBotId: sourceBotId,
          defaultResponder,
          allowHandoff,
          ...(dispatchMode !== undefined ? { dispatchMode } : {}),
          ...(maxHops !== undefined ? { maxHops } : {}),
          ...(instructions ? { instructions } : {}),
          archived: false,
          createdAt: now,
          updatedAt: now,
          lastActivityAt: now,
        });

        const pid = resolveOriginPrincipal(input.origin as Data | undefined);
        const session = createSessionRecord(groupChat.id, name, pid, pid === OWNER_PRINCIPAL_ID ? 'shared' : 'private');
        const sourceSessionId = optionalText(input.sourceSessionId, 'sourceSessionId', 200);
        if (input.includeRecentSummary === true && sourceSessionId) {
          const origSess = store.get<BotSession>(STORE_TABLES.bot_sessions, sourceSessionId);
          if (origSess && origSess.botId === sourceBotId) {
            const recent = querySessionMessagesPage<BotMessage>(
              store,
              sourceBotId,
              sourceSessionId,
              Number.POSITIVE_INFINITY,
              25,
            )
              .items.filter((m) => m.role !== 'system')
              .slice(-10);
            if (recent.length > 0) {
              const summaryLines = recent.map((m) => {
                const who = m.role === 'user' ? 'User' : sourceBot.name;
                return `${who}: ${m.text.replace(/\s+/g, ' ').slice(0, 260)}`;
              });
              writeGroupMessage(
                session,
                { kind: 'system', displayName: 'Context' },
                `Background from 1:1 chat with ${sourceBot.name}:\n${summaryLines.join('\n')}`,
                { systemEvent: 'context_seed' },
              );
            }
          }
        }
        return { groupChat, session };
      });
      onGroupChanged?.(created.groupChat.id, created.session.id);
      return created;
    },

    'groupChats.archive': (input) => {
      const updated = store.transaction(() => {
        const gc = getGroupChat(text(input.groupChatId ?? input.id, 'groupChatId', 200));
        if (input.expectedVersion !== undefined) version(gc, input.expectedVersion);
        return store.put<GroupChat>(GROUP_CHATS_TABLE, {
          ...gc,
          archived: true,
          version: gc.version + 1,
          updatedAt: Date.now(),
        });
      });
      onGroupChanged?.(updated.id);
      return updated;
    },

    'groupChats.restore': (input) => {
      const updated = store.transaction(() => {
        const gc = getGroupChat(text(input.groupChatId ?? input.id, 'groupChatId', 200));
        if (input.expectedVersion !== undefined) version(gc, input.expectedVersion);
        return store.put<GroupChat>(GROUP_CHATS_TABLE, {
          ...gc,
          archived: false,
          version: gc.version + 1,
          updatedAt: Date.now(),
        });
      });
      onGroupChanged?.(updated.id);
      return updated;
    },

    'groupChats.deletePreview': (input) => {
      const groupChatId = text(input.groupChatId ?? input.id, 'groupChatId', 200);
      const gc = getGroupChat(groupChatId);
      const sessions = store.list<GroupSession>(GROUP_SESSIONS_TABLE).filter((s) => s.groupChatId === groupChatId);
      const messageCount = countGroupMessagesForGroupChat(store, groupChatId);
      const activeRunCount = countActiveRunsForGroupChat(store, groupChatId);
      return {
        groupChatId: gc.id,
        name: gc.name,
        archived: gc.archived,
        sessionCount: sessions.length,
        messageCount,
        activeRunCount,
      };
    },

    'groupChats.delete': (input) => {
      const groupChatId = text(input.groupChatId ?? input.id, 'groupChatId', 200);
      store.transaction(() => {
        const gc = getGroupChat(groupChatId);
        if (input.expectedVersion !== undefined) version(gc, input.expectedVersion);
        if (queryActiveRunsForGroupChat(store, groupChatId).length > 0) {
          throw new HostError('GROUP_BUSY', { id: groupChatId });
        }

        for (const msg of queryGroupMessagesForGroupChat<GroupMessage>(store, groupChatId)) {
          store.remove(GROUP_MESSAGES_TABLE, msg.id);
        }
        for (const sess of store.list<GroupSession>(GROUP_SESSIONS_TABLE)) {
          if (sess.groupChatId === groupChatId) {
            removeSessionMemorySnapshots(store, sess.id);
            removeSessionWorkspaceDocSnapshots(store, sess.id);
            store.remove(GROUP_SESSIONS_TABLE, sess.id);
          }
        }
        groupTurnCtx.clearGroup(groupChatId);
        attachments?.removeGroupAttachments(groupChatId);
        for (const round of store.list<GroupRound>(GROUP_ROUNDS_TABLE)) {
          if (round.groupChatId === groupChatId) store.remove(GROUP_ROUNDS_TABLE, round.id);
        }
        for (const pref of store.list<
          Item & {
            pins?: Array<{ kind?: string; id?: string }>;
            itemOrder?: Array<{ kind?: string; id?: string }>;
            version?: number;
          }
        >(STORE_TABLES.sidebar_prefs)) {
          const nextPins = Array.isArray(pref.pins)
            ? pref.pins.filter((p) => !(p.kind === 'group' && p.id === groupChatId))
            : pref.pins;
          const nextOrder = Array.isArray(pref.itemOrder)
            ? pref.itemOrder.filter((p) => !(p.kind === 'group' && p.id === groupChatId))
            : pref.itemOrder;
          if (nextPins?.length !== pref.pins?.length || nextOrder?.length !== pref.itemOrder?.length) {
            store.put(STORE_TABLES.sidebar_prefs, {
              ...pref,
              ...(nextPins ? { pins: nextPins } : {}),
              ...(nextOrder ? { itemOrder: nextOrder } : {}),
              version: (pref.version ?? 0) + 1,
              updatedAt: Date.now(),
            });
          }
        }
        store.remove(GROUP_CHATS_TABLE, groupChatId);
      });
      onGroupChanged?.(groupChatId);
      return { deleted: true, id: groupChatId };
    },
  };
}
