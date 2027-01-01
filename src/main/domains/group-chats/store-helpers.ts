import { randomUUID } from 'node:crypto';
import type { SessionTitleSource } from '@tidehand/remote-protocol';
import { HostError, type Run, type Store } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import {
  filterAuthorizedGroupMembers,
  OWNER_PRINCIPAL_ID,
  type PrincipalAclPolicy,
  type RemoteAclStore,
} from '../../remote/acl';
import { queryGroupSessionMessages } from '../../storage/indexed-queries';
import type { Bot } from '../bots';
import { terminal } from '../common';
import type { createGroupTurnContextManager, GroupBotCursor } from '../group-chat-history';
import { collectActiveSpeakingBotIds, normalizeGroupMembers } from '../group-chat-member-utils';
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

export const MAX_GROUP_MEMBERS = 8;
export const MAX_GROUP_NAME_CHARS = 80;
export const MAX_GROUP_SUMMARY_CHARS = 240;
export const MAX_GROUP_INSTRUCTIONS_CHARS = 4_000;
export const MAX_TRANSCRIPT_MESSAGES = 30;
export const MAX_TRANSCRIPT_CHARS = 30_000;

export interface CreateGroupChatStoreHelpersDeps {
  store: Store;
  clockNow: () => number;
  aclStore?: RemoteAclStore;
  groupTurnCtx: ReturnType<typeof createGroupTurnContextManager>;
}

export function createGroupChatStoreHelpers(deps: CreateGroupChatStoreHelpersDeps) {
  const { store, clockNow, aclStore, groupTurnCtx } = deps;

  function getBot(botId: string): Bot {
    const found = store.get<Bot>(STORE_TABLES.bots, botId);
    if (!found) throw new HostError('BOT_NOT_FOUND');
    return found;
  }

  function getActiveBot(botId: string): Bot {
    const bot = getBot(botId);
    if (bot.archived) throw new HostError('BOT_ARCHIVED');
    return bot;
  }

  function getGroupChat(groupChatId: string): GroupChat {
    const found = store.get<GroupChat>(GROUP_CHATS_TABLE, groupChatId);
    if (!found) throw new HostError('GROUP_NOT_FOUND');
    return found;
  }

  function getActiveGroupChat(groupChatId: string): GroupChat {
    const found = getGroupChat(groupChatId);
    if (found.archived) throw new HostError('GROUP_ARCHIVED');
    return found;
  }

  function getGroupSession(groupChatId: string, groupSessionId: string, requireActive = false): GroupSession {
    const session = store.get<GroupSession>(GROUP_SESSIONS_TABLE, groupSessionId);
    if (!session || session.groupChatId !== groupChatId) throw new HostError('CONVERSATION_NOT_FOUND');
    if (requireActive && session.archived) throw new HostError('CONVERSATION_ARCHIVED');
    return session;
  }

  function listSessionMessages(groupChatId: string, groupSessionId: string): GroupMessage[] {
    return queryGroupSessionMessages<GroupMessage>(store, groupChatId, groupSessionId);
  }

  function createSessionRecord(
    groupChatId: string,
    title: string,
    ownerPrincipalId: string,
    visibility: 'private' | 'shared',
    meta?: {
      projectId?: string;
      rolloverFromSessionId?: string;
      handoffSummary?: string;
      titleSource?: SessionTitleSource;
      titlePrefix?: string;
    },
  ): GroupSession {
    const now = clockNow();
    const projectPrivacyIsolated = meta?.projectId
      ? store.get<{ id: string; privacyIsolated?: boolean }>(STORE_TABLES.projects, meta.projectId)?.privacyIsolated ===
        true
      : false;
    return store.put<GroupSession>(GROUP_SESSIONS_TABLE, {
      id: `gsess_${randomUUID()}`,
      version: 1,
      groupChatId,
      ...(meta?.projectId ? { projectId: meta.projectId } : {}),
      ...(projectPrivacyIsolated ? { privacyIsolated: true } : {}),
      title,
      ...(meta?.titleSource ? { titleSource: meta.titleSource } : {}),
      ...(meta?.titlePrefix ? { titlePrefix: meta.titlePrefix } : {}),
      ownerPrincipalId,
      visibility,
      ...(meta?.rolloverFromSessionId ? { rolloverFromSessionId: meta.rolloverFromSessionId } : {}),
      ...(meta?.handoffSummary ? { handoffSummary: meta.handoffSummary } : {}),
      nextSeq: 0,
      completedSeq: 0,
      botCursors: {},
      archived: false,
      createdAt: now,
      updatedAt: now,
    });
  }

  function writeGroupMessage(
    session: GroupSession,
    sender: GroupMessage['sender'],
    messageText: string,
    extra: Partial<GroupMessage> = {},
  ): GroupMessage {
    const now = clockNow();
    const seq = session.nextSeq + 1;
    const updatedSession: GroupSession = {
      ...session,
      nextSeq: seq,
      completedSeq:
        extra.sender?.kind === 'bot' || sender.kind === 'bot' ? session.completedSeq + 1 : session.completedSeq,
      version: session.version + 1,
      updatedAt: now,
    };
    store.put<GroupSession>(GROUP_SESSIONS_TABLE, updatedSession);
    const message: GroupMessage = {
      id: extra.id ?? `gmsg_${randomUUID()}`,
      groupChatId: session.groupChatId,
      groupSessionId: session.id,
      seq,
      sender,
      text: messageText,
      createdAt: now,
      ...extra,
    };
    store.put<GroupMessage>(GROUP_MESSAGES_TABLE, message);
    const gc = store.get<GroupChat>(GROUP_CHATS_TABLE, session.groupChatId);
    if (gc) {
      store.put<GroupChat>(GROUP_CHATS_TABLE, { ...gc, lastActivityAt: now, updatedAt: now });
    }
    return message;
  }

  const normalizeMembers = (raw: unknown) => normalizeGroupMembers(raw, MAX_GROUP_MEMBERS, getActiveBot);
  const activeSpeakingBotIds = (groupChatId: string) => collectActiveSpeakingBotIds(store, groupChatId);

  function resolveCallerPolicy(principalId: string): PrincipalAclPolicy | undefined {
    if (!aclStore) return undefined;
    return aclStore.resolvePolicy(principalId);
  }

  function eligibleMembersForPrincipal(
    groupChat: GroupChat,
    policy: PrincipalAclPolicy | undefined,
    requireWrite: boolean,
  ): Bot[] {
    const candidateIds = policy
      ? filterAuthorizedGroupMembers(policy, groupChat.memberBotIds, requireWrite)
      : groupChat.memberBotIds;
    const bots: Bot[] = [];
    for (const botId of candidateIds) {
      const bot = store.get<Bot>(STORE_TABLES.bots, botId);
      if (bot && !bot.archived) bots.push(bot);
    }
    return bots;
  }

  function latestActiveSessionForPrincipal(
    groupChatId: string,
    principalId: string,
    groupMode: string,
    projectId?: string,
  ): GroupSession | undefined {
    const sessions = store
      .list<GroupSession>(GROUP_SESSIONS_TABLE)
      .filter((s) => s.groupChatId === groupChatId && !s.archived && (s.projectId ?? undefined) === projectId)
      .sort((a, b) => b.updatedAt - a.updatedAt);
    if (principalId === OWNER_PRINCIPAL_ID) return sessions[0];
    return sessions.find((s) => {
      const owner = s.ownerPrincipalId || OWNER_PRINCIPAL_ID;
      if (owner === principalId) return true;
      return groupMode === 'chat_shared' && s.visibility === 'shared';
    });
  }

  function refreshRoundState(roundId: string) {
    const round = store.get<GroupRound>(GROUP_ROUNDS_TABLE, roundId);
    if (!round) return;
    const allRuns = [...new Set([...round.activeRunIds, ...round.completedRunIds])]
      .map((rid) => store.get<Run>(STORE_TABLES.runs, rid))
      .filter((r): r is Run => Boolean(r));
    const stillActive = allRuns.filter((r) => !terminal.has(r.status)).map((r) => r.id);
    const done = allRuns.filter((r) => terminal.has(r.status)).map((r) => r.id);
    let status: GroupRound['status'] = round.status;
    const hasPendingHops = !round.cancelled && (round.pendingBotIds?.length ?? 0) > 0;
    if (stillActive.length === 0 && !hasPendingHops) {
      if (round.cancelled) {
        status = 'cancelled';
      } else {
        const anySucceeded = allRuns.some((r) => r.status === 'succeeded' || r.status === 'partial');
        const allCancelled = allRuns.length > 0 && allRuns.every((r) => r.status === 'cancelled');
        status = anySucceeded ? 'completed' : allCancelled ? 'cancelled' : 'failed';
      }
    } else {
      status = 'running';
    }
    store.put<GroupRound>(GROUP_ROUNDS_TABLE, {
      ...round,
      status,
      activeRunIds: stillActive,
      completedRunIds: done,
      replyCount: done.length,
      updatedAt: Date.now(),
    });
  }

  function bumpSessionEpochs(groupChatId: string) {
    const now = Date.now();
    groupTurnCtx.clearGroup(groupChatId);
    for (const session of store.list<GroupSession>(GROUP_SESSIONS_TABLE)) {
      if (session.groupChatId !== groupChatId) continue;
      const nextCursors: Record<string, GroupBotCursor> = {};
      for (const [botId, cur] of Object.entries(session.botCursors ?? {})) {
        nextCursors[botId] = {
          lastDeliveredSeq: 0,
          summaryVersion: cur.summaryVersion ?? 0,
          harnessEpoch: (cur.harnessEpoch ?? 0) + 1,
        };
      }
      let nextGuestCursors: Record<string, Record<string, GroupBotCursor>> | undefined;
      if (session.guestBotCursors) {
        nextGuestCursors = {};
        for (const [pid, byBot] of Object.entries(session.guestBotCursors)) {
          const bumpedByBot: Record<string, GroupBotCursor> = {};
          for (const [botId, cur] of Object.entries(byBot ?? {})) {
            bumpedByBot[botId] = {
              lastDeliveredSeq: 0,
              summaryVersion: cur.summaryVersion ?? 0,
              harnessEpoch: (cur.harnessEpoch ?? 0) + 1,
            };
          }
          nextGuestCursors[pid] = bumpedByBot;
        }
      }
      store.put<GroupSession>(GROUP_SESSIONS_TABLE, {
        ...session,
        botCursors: nextCursors,
        botCompactions: undefined,
        ...(nextGuestCursors ? { guestBotCursors: nextGuestCursors } : {}),
        guestBotCompactions: undefined,
        version: session.version + 1,
        updatedAt: now,
      });
    }
  }

  return {
    getBot,
    getActiveBot,
    getGroupChat,
    getActiveGroupChat,
    getGroupSession,
    listSessionMessages,
    createSessionRecord,
    writeGroupMessage,
    normalizeMembers,
    activeSpeakingBotIds,
    resolveCallerPolicy,
    eligibleMembersForPrincipal,
    latestActiveSessionForPrincipal,
    refreshRoundState,
    bumpSessionEpochs,
  };
}

export type GroupChatStoreHelpers = ReturnType<typeof createGroupChatStoreHelpers>;
