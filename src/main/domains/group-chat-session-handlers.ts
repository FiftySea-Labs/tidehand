import type { SessionTitleSource } from '@tidehand/remote-protocol';
import { resolveConversationRuntimeState, type ConversationRuntimeSummary } from '@tidehand/composer-kit';
import { HostError, type Handlers, type Item, type Run, type Store } from '../../shared/host';
import { removeSessionWorkspaceDocSnapshots } from '../context/workspace-instructions-snapshot';
import { isSessionVisibleForActiveProject } from '../policy/project-privacy';
import { getGroupGrantMode, OWNER_PRINCIPAL_ID, type PrincipalAclPolicy } from '../remote/acl';
import { queryPendingAttentionRecords, queryRunsForGroupChat } from '../storage/indexed-queries';
import { queryActiveRunsForGroupChat } from '../storage/domain-indexed-queries';
import type { Attachments } from './attachments';
import { integer, optionalText, terminal, text } from './common';
import * as entityEnrichment from './entity-list-enrichment';
import { resolveOriginData, resolveOriginPrincipal, stripInternalGroupSessionFields } from './group-chat-history';
import {
  GROUP_ROUNDS_TABLE,
  GROUP_SESSIONS_TABLE,
  GROUP_MESSAGES_TABLE,
  type GroupChat,
  type GroupMessage,
  type GroupRound,
  type GroupSession,
} from './group-chat-types';
import { selectGroupSessionFailedRuns } from './group-chats/failed-runs';
import { selectLatestGroupRoundFailedRun } from './inbox-group-and-flow-failures';
import { removeSessionMemorySnapshots } from './memory-prompt';
import { validateExplicitProjectSessionCreate } from './projects/rollover';

export interface GroupSessionHandlersDeps {
  store: Store;
  attachments?: Attachments;
  getGroupChat: (groupChatId: string) => GroupChat;
  getActiveGroupChat: (groupChatId: string) => GroupChat;
  getGroupSession: (groupChatId: string, groupSessionId: string, requireActive?: boolean) => GroupSession;
  listSessionMessages: (groupChatId: string, groupSessionId: string) => GroupMessage[];
  createSessionRecord: (
    groupChatId: string,
    title: string,
    ownerPrincipalId: string,
    visibility: 'private' | 'shared',
    meta?: {
      projectId?: string;
      rolloverFromSessionId?: string;
      handoffSummary?: string;
      titleSource?: SessionTitleSource;
    },
  ) => GroupSession;
  resolveCallerPolicy: (principalId: string) => PrincipalAclPolicy | undefined;
  clearTurnContextSession: (groupChatId: string, groupSessionId: string) => void;
  onGroupChanged?: (groupChatId: string, groupSessionId?: string) => void;
  onSessionRenamed?: (groupSessionId: string) => void;
  onSessionDeleted?: (groupSessionId: string) => void;
  isSessionNaming?: (groupSessionId: string) => boolean;
  regenerateSessionTitle?: (groupChatId: string, groupSessionId: string) => Promise<GroupSession>;
}

/**
 * Cohesive session, message-page, and round-lookup RPC handlers for Multi-BOT Group Chats.
 */
export function createGroupChatSessionHandlers(deps: GroupSessionHandlersDeps): Handlers {
  const {
    store,
    attachments,
    getGroupChat,
    getActiveGroupChat,
    getGroupSession,
    listSessionMessages,
    createSessionRecord,
    resolveCallerPolicy,
    clearTurnContextSession,
    onGroupChanged,
    onSessionRenamed,
    onSessionDeleted,
    isSessionNaming,
    regenerateSessionTitle,
  } = deps;

  return {
    'groupChats.sessions.list': (input) => {
      const groupChatId = text(input.groupChatId ?? input.id, 'groupChatId', 200);
      getGroupChat(groupChatId);
      const origin = resolveOriginData(input.origin, {});
      const callerPrincipalId = resolveOriginPrincipal(origin);
      const groupRuns = queryRunsForGroupChat(store, groupChatId);
      const runsBySession = new Map<string, Run[]>();
      for (const r of groupRuns) {
        const sid = r.request.target.groupSessionId ?? r.request.target.sessionId;
        if (!sid) continue;
        const arr = runsBySession.get(sid);
        if (arr) arr.push(r);
        else runsBySession.set(sid, [r]);
      }
      const pendingAttentionByRun = new Map<string, number>();
      for (const att of queryPendingAttentionRecords<Item & { runId?: string; status: string; createdAt: number }>(
        store,
      )) {
        if (typeof att.runId !== 'string') continue;
        pendingAttentionByRun.set(att.runId, (pendingAttentionByRun.get(att.runId) ?? 0) + 1);
      }
      const activeProjectId = optionalText(input.activeProjectId, 'activeProjectId', 200);
      const includePrivacyIsolated = input.includePrivacyIsolated === true;
      return store
        .list<GroupSession>(GROUP_SESSIONS_TABLE)
        .filter(
          (s) =>
            s.groupChatId === groupChatId &&
            (input.includeArchived === true || !s.archived) &&
            (includePrivacyIsolated || isSessionVisibleForActiveProject(store, s, activeProjectId)),
        )
        .map((s) => {
          const sRuns = runsBySession.get(s.id) ?? [];
          const activeRuns = sRuns.filter((r) => !terminal.has(r.status));
          const queuedCount = activeRuns.filter((r) => r.status === 'queued').length;
          const isRunning = activeRuns.length > 0;
          let pendingAttentionCount = 0;
          for (const r of activeRuns) {
            const mapped = pendingAttentionByRun.get(r.id) ?? 0;
            const waitingFallback = r.status === 'waiting_approval' || r.status === 'waiting_input' ? 1 : 0;
            pendingAttentionCount += Math.max(mapped, waitingFallback);
          }
          const principalLastReadAt = entityEnrichment.resolveSessionReadCursor(s, callerPrincipalId);
          const recentFailed = selectLatestGroupRoundFailedRun(sRuns, principalLastReadAt);
          const recentFailedRun = recentFailed?.run;
          const hasRecentError = Boolean(recentFailed);
          const recentFailedRunAt = recentFailed?.errorAt ?? 0;
          const hasUnreadMessage = typeof s.lastBotMessageAt === 'number' && s.lastBotMessageAt > principalLastReadAt;
          const unreadDone = !isRunning && hasUnreadMessage;
          const runtimeSummary: ConversationRuntimeSummary = {
            state: resolveConversationRuntimeState({
              pendingAttentionCount,
              hasRecentError,
              isRunning,
              unreadDone,
            }),
            queuedCount,
            pendingAttentionCount,
            unreadDone,
            hasUnreadMessage,
            readCursorAt: principalLastReadAt,
            ...(s.pinned ? { pinned: true } : {}),
            ...(hasRecentError && recentFailedRun?.error ? { lastError: recentFailedRun.error } : {}),
            ...(hasRecentError && recentFailedRunAt > 0 ? { lastErrorAt: recentFailedRunAt } : {}),
          };
          return {
            ...entityEnrichment.sanitizeSessionReadFieldsForPrincipal(
              stripInternalGroupSessionFields(s),
              callerPrincipalId,
            ),
            runtimeSummary,
            ...(isSessionNaming?.(s.id) ? { titleNaming: true } : {}),
          };
        })
        .sort((a, b) => {
          const pinDiff = (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0);
          if (pinDiff !== 0) return pinDiff;
          return (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
        });
    },

    'groupChats.sessions.rename': (input) => {
      const groupChatId = text(input.groupChatId ?? input.id, 'groupChatId', 200);
      const groupSessionId = text(input.groupSessionId ?? input.sessionId, 'groupSessionId', 200);
      const title = text(input.title, 'title', 120);
      const updated = store.transaction(() => {
        const session = getGroupSession(groupChatId, groupSessionId);
        return store.put<GroupSession>(GROUP_SESSIONS_TABLE, {
          ...session,
          title,
          titleSource: 'user',
          version: session.version + 1,
          updatedAt: Date.now(),
        });
      });
      onSessionRenamed?.(groupSessionId);
      onGroupChanged?.(groupChatId, groupSessionId);
      return stripInternalGroupSessionFields(updated);
    },

    'groupChats.sessions.setPinned': (input) => {
      const groupChatId = text(input.groupChatId ?? input.id, 'groupChatId', 200);
      const groupSessionId = text(input.groupSessionId ?? input.sessionId, 'groupSessionId', 200);
      if (typeof input.pinned !== 'boolean') {
        throw new HostError('INVALID_FIELD', { field: 'pinned', reason: 'Expected boolean.' });
      }
      const updated = store.transaction(() => {
        const session = getGroupSession(groupChatId, groupSessionId);
        return store.put<GroupSession>(GROUP_SESSIONS_TABLE, {
          ...session,
          pinned: input.pinned as boolean,
          version: session.version + 1,
          updatedAt: Date.now(),
        });
      });
      onGroupChanged?.(groupChatId, groupSessionId);
      return stripInternalGroupSessionFields(updated);
    },

    ...entityEnrichment.createGroupSessionReadHandlers(
      store,
      GROUP_SESSIONS_TABLE,
      text,
      getGroupSession,
      stripInternalGroupSessionFields,
      onGroupChanged,
    ),

    'groupChats.sessions.archive': (input) => {
      const groupChatId = text(input.groupChatId ?? input.id, 'groupChatId', 200);
      const groupSessionId = text(input.groupSessionId ?? input.sessionId, 'groupSessionId', 200);
      const updated = store.transaction(() => {
        const session = getGroupSession(groupChatId, groupSessionId);
        return store.put<GroupSession>(GROUP_SESSIONS_TABLE, {
          ...session,
          archived: true,
          pinned: false,
          version: session.version + 1,
          updatedAt: Date.now(),
        });
      });
      onGroupChanged?.(groupChatId, groupSessionId);
      return stripInternalGroupSessionFields(updated);
    },

    'groupChats.sessions.restore': (input) => {
      const groupChatId = text(input.groupChatId ?? input.id, 'groupChatId', 200);
      const groupSessionId = text(input.groupSessionId ?? input.sessionId, 'groupSessionId', 200);
      const updated = store.transaction(() => {
        getActiveGroupChat(groupChatId);
        const session = getGroupSession(groupChatId, groupSessionId);
        return store.put<GroupSession>(GROUP_SESSIONS_TABLE, {
          ...session,
          archived: false,
          version: session.version + 1,
          updatedAt: Date.now(),
        });
      });
      onGroupChanged?.(groupChatId, groupSessionId);
      return stripInternalGroupSessionFields(updated);
    },

    'groupChats.sessions.delete': (input) => {
      const groupChatId = text(input.groupChatId ?? input.id, 'groupChatId', 200);
      const groupSessionId = text(input.groupSessionId ?? input.sessionId, 'groupSessionId', 200);
      if (input.confirmed !== true) throw new HostError('CONFIRM_REQUIRED');
      store.transaction(() => {
        const session = getGroupSession(groupChatId, groupSessionId);
        const activeRuns = queryActiveRunsForGroupChat(store, groupChatId).filter(
          (r) =>
            r.request.trigger === 'group_message' &&
            (r.request.target.groupSessionId === session.id || r.request.target.sessionId === session.id),
        );
        if (activeRuns.length > 0) throw new HostError('CONVERSATION_BUSY');
        for (const msg of listSessionMessages(groupChatId, session.id)) {
          store.remove(GROUP_MESSAGES_TABLE, msg.id);
        }
        for (const round of store.list<GroupRound>(GROUP_ROUNDS_TABLE)) {
          if (round.groupSessionId === session.id) store.remove(GROUP_ROUNDS_TABLE, round.id);
        }
        removeSessionMemorySnapshots(store, session.id);
        removeSessionWorkspaceDocSnapshots(store, session.id);
        clearTurnContextSession(groupChatId, session.id);
        attachments?.removeGroupSessionAttachments(groupChatId, session.id);
        store.remove(GROUP_SESSIONS_TABLE, session.id);
      });
      onSessionDeleted?.(groupSessionId);
      onGroupChanged?.(groupChatId, groupSessionId);
      return { deleted: true, groupSessionId };
    },

    'groupChats.sessions.create': (input) => {
      const groupChatId = text(input.groupChatId ?? input.id, 'groupChatId', 200);
      const gc = getActiveGroupChat(groupChatId);
      const origin = resolveOriginData(input.origin, {});
      const principalId = resolveOriginPrincipal(origin);
      const policy = resolveCallerPolicy(principalId);
      const groupMode = policy ? getGroupGrantMode(policy, groupChatId) : 'chat_shared';
      const { projectId, canCreateShared } = validateExplicitProjectSessionCreate({
        store,
        projectId: optionalText(input.projectId, 'projectId', 200),
        targetKind: 'group',
        targetId: groupChatId,
        callerPolicy: policy,
        defaultCanCreateShared: principalId === OWNER_PRINCIPAL_ID || groupMode === 'chat_shared',
      });
      const explicitTitle = optionalText(input.title, 'title', 120);
      const isDefaultTitle = !explicitTitle || explicitTitle.toLowerCase() === gc.name.toLowerCase();
      const title = isDefaultTitle ? '' : explicitTitle;
      const requestedSource =
        input.titleSource === 'placeholder' || input.titleSource === 'system_sync' || input.titleSource === 'user'
          ? (input.titleSource as SessionTitleSource)
          : undefined;
      const titleSource: SessionTitleSource = isDefaultTitle ? 'default' : (requestedSource ?? 'user');
      const visibility: 'private' | 'shared' =
        principalId === OWNER_PRINCIPAL_ID
          ? input.visibility === 'private'
            ? 'private'
            : 'shared'
          : canCreateShared
            ? 'shared'
            : 'private';
      const titlePrefix = optionalText(input.titlePrefix, 'titlePrefix', 120);
      const created = createSessionRecord(groupChatId, title, principalId, visibility, {
        ...(projectId ? { projectId } : {}),
        titleSource,
        ...(titlePrefix ? { titlePrefix } : {}),
      });
      onGroupChanged?.(groupChatId, created.id);
      return stripInternalGroupSessionFields(created);
    },

    'groupChats.sessions.regenerateTitle': async (input) => {
      const groupChatId = text(input.groupChatId ?? input.id, 'groupChatId', 200);
      const groupSessionId = text(input.groupSessionId ?? input.sessionId, 'groupSessionId', 200);
      if (!regenerateSessionTitle) throw new HostError('SESSION_TITLE_UNAVAILABLE');
      const updated = await regenerateSessionTitle(groupChatId, groupSessionId);
      return stripInternalGroupSessionFields(updated);
    },

    'groupChats.messages.page': (input) => {
      const groupChatId = text(input.groupChatId, 'groupChatId', 200);
      const groupSessionId = text(input.groupSessionId ?? input.sessionId, 'groupSessionId', 200);
      const groupChat = getGroupChat(groupChatId);
      const session = getGroupSession(groupChatId, groupSessionId);
      const before =
        input.beforeSeq === undefined ? undefined : integer(input.beforeSeq, 'beforeSeq', 1, Number.MAX_SAFE_INTEGER);
      const limit = input.limit === undefined ? 50 : integer(input.limit, 'limit', 1, 200);
      const allSessionMessages = listSessionMessages(groupChatId, groupSessionId);
      const all = allSessionMessages.filter((m) => !m.hiddenNoReply && (before === undefined || m.seq < before));
      const items = all.slice(-limit);
      const origin = resolveOriginData(input.origin, {});
      const callerPrincipalId = resolveOriginPrincipal(origin);
      const callerPolicy = resolveCallerPolicy(callerPrincipalId);
      const failedRuns =
        before === undefined
          ? selectGroupSessionFailedRuns({
              store,
              groupChat,
              session,
              sessionMessages: allSessionMessages,
              callerPrincipalId,
              callerPolicy,
            })
          : undefined;
      return {
        items,
        nextBeforeSeq: all.length > items.length ? items[0]?.seq : undefined,
        ...(failedRuns !== undefined ? { failedRuns } : {}),
      };
    },

    'groupChats.rounds.get': (input) => {
      const roundId = text(input.roundId ?? input.id, 'roundId', 200);
      const found = store.get<GroupRound>(GROUP_ROUNDS_TABLE, roundId);
      if (!found) throw new HostError('ROUND_NOT_FOUND');
      return found;
    },
  };
}
