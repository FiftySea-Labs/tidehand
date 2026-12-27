import { randomUUID } from 'node:crypto';
import { HostError, type Handlers, type Run, type Runs, type Store } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { getGroupGrantMode, OWNER_PRINCIPAL_ID, resolveRunPrincipalId } from '../../remote/acl';
import type { Attachments } from '../attachments';
import type { Bot } from '../bots';
import { optionalText, requestId, terminal, text } from '../common';
import { assertGroupRetryEligible } from '../group-chat-compaction';
import { normalizeGroupDispatchMode } from '../group-chat-handoff';
import {
  bindGroupUserAttachments,
  buildGroupSendFingerprint,
  parseGroupContextRefs,
  parseGroupSendInputs,
  readGroupLaneCursor,
  resolveGroupReplyTarget,
  resolveGroupSessionLane,
  resolveGroupUserDisplayName,
  resolveOriginData,
  resolveOriginPrincipal,
} from '../group-chat-history';
import {
  GROUP_MESSAGES_TABLE,
  GROUP_REQUESTS_TABLE,
  GROUP_ROUNDS_TABLE,
  GROUP_SESSIONS_TABLE,
  type GroupMessage,
  type GroupRequestReceipt,
  type GroupRound,
  type GroupRoutingReason,
  type GroupSession,
} from '../group-chat-types';
import { parseGroupMentions } from '../group-mentions';
import { maybeAutoRolloverGroupSession, validateExplicitProjectSessionCreate } from '../projects/rollover';
import { applyGroupSendSessionTitle, type SessionTitleService } from '../session-title';
import type { DispatchMemberRunsParams } from './round-lifecycle';
import type { GroupChatStoreHelpers } from './store-helpers';

export interface CreateGroupChatMessageHandlersDeps {
  store: Store;
  runs: Runs;
  helpers: GroupChatStoreHelpers;
  attachments?: Attachments;
  dispatchMemberRuns: (params: DispatchMemberRunsParams) => { round?: GroupRound; runIds: string[] };
  clockNow: () => number;
  onGroupChanged?: (groupChatId: string, groupSessionId?: string) => void;
  getSessionTitleService?: () => SessionTitleService | undefined;
}

export function createGroupChatMessageHandlers(deps: CreateGroupChatMessageHandlersDeps): Handlers {
  const { store, runs, helpers, attachments, dispatchMemberRuns, clockNow, onGroupChanged, getSessionTitleService } =
    deps;
  const {
    getActiveBot,
    getActiveGroupChat,
    getGroupSession,
    listSessionMessages,
    createSessionRecord,
    writeGroupMessage,
    resolveCallerPolicy,
    eligibleMembersForPrincipal,
    latestActiveSessionForPrincipal,
    refreshRoundState,
  } = helpers;

  return {
    'groupChats.send': (input) => {
      const groupChatId = text(input.groupChatId ?? input.id, 'groupChatId', 200);
      const rawText = text(input.text, 'text');
      const reqId = requestId(input);
      const origin = resolveOriginData(input.origin, { kind: 'desktop' });
      const principalId = resolveOriginPrincipal(origin);
      const callerPolicy = resolveCallerPolicy(principalId);
      const groupMode = callerPolicy ? getGroupGrantMode(callerPolicy, groupChatId) : 'chat_shared';
      const senderDisplayName = resolveGroupUserDisplayName(callerPolicy, origin);
      const replyToMessageId = optionalText(input.replyToMessageId, 'replyToMessageId', 200);
      const { cardAction, attachmentIds } = parseGroupSendInputs(input);
      const dispatchModeOverride = Object.hasOwn(input, 'dispatchMode')
        ? normalizeGroupDispatchMode(input.dispatchMode, 'parallel')
        : undefined;

      const result = store.transaction(() => {
        const groupChat = getActiveGroupChat(groupChatId);
        const requestedSessionId = optionalText(input.groupSessionId ?? input.sessionId, 'groupSessionId', 200);

        const receiptKey = `${groupChatId}:${principalId}:${reqId}`;
        const fingerprint = buildGroupSendFingerprint({
          groupSessionId: requestedSessionId ?? '',
          rawText,
          replyToMessageId,
          attachmentIds,
          cardAction,
          ...(dispatchModeOverride ? { dispatchMode: dispatchModeOverride } : {}),
        });
        const previous = store.get<GroupRequestReceipt>(GROUP_REQUESTS_TABLE, receiptKey);
        if (previous) {
          if (previous.fingerprint !== fingerprint) throw new HostError('REQUEST_CONFLICT');
          return {
            groupChatId: previous.groupChatId,
            groupSessionId: previous.groupSessionId,
            sessionId: previous.groupSessionId,
            messageId: previous.messageId,
            roundId: previous.roundId,
            runIds: previous.runIds,
            ...(previous.rolledOverFromSessionId ? { rolledOverFromSessionId: previous.rolledOverFromSessionId } : {}),
            ...(previous.rolloverReason ? { rolloverReason: previous.rolloverReason } : {}),
          };
        }

        const defaultVisibility: 'private' | 'shared' =
          principalId === OWNER_PRINCIPAL_ID || groupMode === 'chat_shared' ? 'shared' : 'private';
        const explicitProjectId = optionalText(input.projectId, 'projectId', 200);
        const existingSession = requestedSessionId
          ? getGroupSession(groupChatId, requestedSessionId, true)
          : latestActiveSessionForPrincipal(groupChatId, principalId, groupMode, explicitProjectId);
        const { nextTitle, nextTitleSource, updatedExisting } = applyGroupSendSessionTitle({
          store,
          titleService: getSessionTitleService?.(),
          groupChat,
          existingSession,
          rawText,
          attachmentIds,
          cardAction,
        });
        const resolvedCreateProject =
          !existingSession && explicitProjectId
            ? validateExplicitProjectSessionCreate({
                store,
                projectId: explicitProjectId,
                targetKind: 'group',
                targetId: groupChatId,
                callerPolicy,
                defaultCanCreateShared: defaultVisibility === 'shared',
              })
            : undefined;
        const createProjectId = resolvedCreateProject?.projectId;
        const initialSession =
          updatedExisting ??
          createSessionRecord(groupChatId, nextTitle, principalId, defaultVisibility, {
            ...(createProjectId ? { projectId: createProjectId } : {}),
            titleSource: nextTitleSource,
          });
        const rollover = maybeAutoRolloverGroupSession({
          store,
          groupChat,
          existingSession,
          session: initialSession,
          input,
          replyToMessageId,
          principalId,
          callerPolicy,
          defaultVisibility,
          newSessionTitle: nextTitle,
          nowMs: clockNow(),
          listMessages: (sid) => listSessionMessages(groupChatId, sid),
          createSessionRecord,
          writeHandoffMessage: (s, summary) =>
            writeGroupMessage(s, { kind: 'system', displayName: 'Handoff' }, summary, { systemEvent: 'handoff' }),
          reloadSession: (sid) => getGroupSession(groupChatId, sid, true),
        });
        const session = rollover.session;
        const { rolledOverFromSessionId, rolloverReason } = rollover;

        // Resolve eligible members (enforcing M18 Confused-Deputy filtering for non-owners).
        const eligibleMembers = eligibleMembersForPrincipal(groupChat, callerPolicy, true);
        if (eligibleMembers.length === 0) throw new HostError('GROUP_NO_ELIGIBLE_MEMBERS');

        // Parse explicit @mentions and reject ambiguous hand-typed names rather than guessing.
        const parsedMentions = parseGroupMentions(rawText, eligibleMembers);
        if (parsedMentions.ambiguousNames.length > 0) {
          throw new HostError('AMBIGUOUS_BOT_MENTION', { names: parsedMentions.ambiguousNames });
        }

        const { replyTargetMessage, replyPreview } = resolveGroupReplyTarget(
          store,
          groupChatId,
          session.id,
          replyToMessageId,
        );

        // Deterministic routing precedence (DEC-02 & DEC-03).
        let targets: Bot[] = [];
        let routingReason: GroupRoutingReason = 'lead';
        const eligibleById = new Map(eligibleMembers.map((b) => [b.id, b]));

        if (parsedMentions.mentionedBotIds.length > 0) {
          targets = parsedMentions.mentionedBotIds
            .map((id) => eligibleById.get(id))
            .filter((b): b is Bot => Boolean(b));
          routingReason = parsedMentions.mentionedAll ? 'mention_all' : 'mention';
        } else if (
          replyTargetMessage?.sender.kind === 'bot' &&
          replyTargetMessage.sender.botId &&
          eligibleById.has(replyTargetMessage.sender.botId)
        ) {
          targets = [eligibleById.get(replyTargetMessage.sender.botId)!];
          routingReason = 'reply';
        } else {
          // Always route unmentioned user messages to the Lead BOT (or first eligible active member).
          const lead = eligibleById.get(groupChat.leadBotId) ?? eligibleMembers[0]!;
          targets = [lead];
          routingReason = 'lead';
        }

        const messageId = `gmsg_${randomUUID()}`;
        const boundAttachments = bindGroupUserAttachments(attachments, {
          groupChatId,
          groupSessionId: session.id,
          memberBotIds: groupChat.memberBotIds,
          attachmentIds,
          principalId,
          messageId,
        });
        const userMsg = writeGroupMessage(
          session,
          { kind: 'user', principalId, displayName: senderDisplayName },
          rawText,
          {
            id: messageId,
            ...(parsedMentions.mentionedBotIds.length > 0 ? { mentionedBotIds: parsedMentions.mentionedBotIds } : {}),
            ...(parsedMentions.mentionedAll ? { mentionedAll: true } : {}),
            ...(replyTargetMessage ? { replyToMessageId: replyTargetMessage.id, replyPreview } : {}),
            ...(boundAttachments.length ? { attachments: boundAttachments } : {}),
            ...(cardAction ? { cardAction } : {}),
          },
        );

        const contextRefs = parseGroupContextRefs(input.contextRefs);

        const { round, runIds } = dispatchMemberRuns({
          groupChat,
          session: store.get<GroupSession>(GROUP_SESSIONS_TABLE, session.id) ?? session,
          triggerMessage: userMsg,
          targets,
          routingReason,
          ...(dispatchModeOverride ? { dispatchModeOverride } : {}),
          origin,
          principalId,
          requestKeyPrefix: `group:${groupChatId}:${reqId}`,
          replyPreview,
          attachmentIds: boundAttachments.length ? boundAttachments.map((a) => a.id) : attachmentIds,
          ...(contextRefs.length ? { contextRefs } : {}),
        });

        const output = {
          groupChatId,
          groupSessionId: session.id,
          sessionId: session.id,
          messageId: userMsg.id,
          ...(round ? { roundId: round.id } : {}),
          runIds,
          ...(rolledOverFromSessionId ? { rolledOverFromSessionId } : {}),
          ...(rolloverReason ? { rolloverReason } : {}),
        };
        store.put<GroupRequestReceipt>(GROUP_REQUESTS_TABLE, { id: receiptKey, fingerprint, ...output });
        return output;
      });

      onGroupChanged?.(result.groupChatId, result.groupSessionId);
      return result;
    },

    'groupChats.cancelRound': (input) => {
      const roundId = text(input.roundId ?? input.id, 'roundId', 200);
      // Atomically mark cancelled and clear pendingBotIds BEFORE cancelling runs so no next hop can race in.
      const round = store.transaction(() => {
        const found = store.get<GroupRound>(GROUP_ROUNDS_TABLE, roundId);
        if (!found) throw new HostError('ROUND_NOT_FOUND');
        return store.put<GroupRound>(GROUP_ROUNDS_TABLE, {
          ...found,
          cancelled: true,
          pendingBotIds: [],
          status: 'cancelled',
          updatedAt: clockNow(),
        });
      });
      for (const runId of round.activeRunIds) {
        const run = store.get<Run>(STORE_TABLES.runs, runId);
        if (run && !terminal.has(run.status)) {
          try {
            runs.cancel(runId);
          } catch {
            // Continue cancelling sibling runs even if one already settled.
          }
        }
      }
      refreshRoundState(roundId);
      onGroupChanged?.(round.groupChatId, round.groupSessionId);
      return store.get<GroupRound>(GROUP_ROUNDS_TABLE, roundId) ?? round;
    },

    'groupChats.cancelMemberRun': (input) => {
      const runId = text(input.runId ?? input.id, 'runId', 200);
      const run = store.get<Run>(STORE_TABLES.runs, runId);
      if (run?.request.trigger !== 'group_message') throw new HostError('RUN_NOT_FOUND');
      const cancelled = runs.cancel(runId);
      if (run.request.target.groupRoundId) {
        refreshRoundState(run.request.target.groupRoundId);
      }
      if (run.request.target.groupChatId) {
        onGroupChanged?.(run.request.target.groupChatId, run.request.target.groupSessionId);
      }
      return cancelled;
    },

    'groupChats.retry': (input) => {
      const failedRunId = text(input.runId, 'runId', 200);
      const failedRun = store.get<Run>(STORE_TABLES.runs, failedRunId);
      if (failedRun?.request.trigger !== 'group_message') throw new HostError('RUN_NOT_FOUND');
      const groupChatId = failedRun.request.target.groupChatId;
      const groupSessionId = failedRun.request.target.groupSessionId;
      const triggerMessageId =
        typeof failedRun.request.input?.messageId === 'string' ? failedRun.request.input.messageId : undefined;
      if (!groupChatId || !groupSessionId || !triggerMessageId) throw new HostError('RUN_NOT_FOUND');

      const origin = resolveOriginData(input.origin, { kind: 'desktop' });
      const principalId = resolveOriginPrincipal(origin);
      // Fail-closed cross-lane boundary: never allow any principal (including Owner) to retry
      // another principal's failed group run under a different execution lane.
      if (resolveRunPrincipalId(failedRun) !== principalId) {
        throw new HostError('ACL_FORBIDDEN');
      }
      const reqId = requestId(input);

      const retried = store.transaction(() => {
        const groupChat = getActiveGroupChat(groupChatId);
        const session = getGroupSession(groupChatId, groupSessionId, true);
        const triggerMessage = store.get<GroupMessage>(GROUP_MESSAGES_TABLE, triggerMessageId);
        if (!triggerMessage || triggerMessage.groupSessionId !== groupSessionId) {
          throw new HostError('MESSAGE_NOT_FOUND');
        }
        const bot = getActiveBot(failedRun.request.executor.id);
        if (!groupChat.memberBotIds.includes(bot.id)) throw new HostError('BOT_NOT_IN_GROUP');
        const laneInfo = resolveGroupSessionLane(principalId, resolveCallerPolicy(principalId));
        assertGroupRetryEligible(failedRun, triggerMessage, readGroupLaneCursor(session, bot.id, laneInfo));
        const reason = (failedRun.request.input?.routingReason as GroupRoutingReason | undefined) ?? 'lead';
        const contextRefs = parseGroupContextRefs(failedRun.request.input?.contextRefs);
        const originalUserMessageId =
          typeof failedRun.request.input?.originalUserMessageId === 'string'
            ? failedRun.request.input.originalUserMessageId
            : undefined;
        const originalUserMessage = originalUserMessageId
          ? store.get<GroupMessage>(GROUP_MESSAGES_TABLE, originalUserMessageId)
          : triggerMessage;
        const retryAttachments = failedRun.request.inputRefs?.length
          ? failedRun.request.inputRefs
          : originalUserMessage?.attachments?.map((a) => a.id);
        const retryReplyPreview =
          typeof failedRun.request.input?.replyPreview === 'string'
            ? failedRun.request.input.replyPreview
            : originalUserMessage?.replyPreview;
        const origRoundId = failedRun.request.target.groupRoundId;
        const origRound = origRoundId ? store.get<GroupRound>(GROUP_ROUNDS_TABLE, origRoundId) : undefined;
        const fromBotId =
          typeof failedRun.request.input?.fromBotId === 'string' ? failedRun.request.input.fromBotId : undefined;
        const preservedVisitedBotIds = [...(origRound?.visitedBotIds ?? [])];
        if (fromBotId && !preservedVisitedBotIds.includes(fromBotId)) preservedVisitedBotIds.push(fromBotId);
        if (!preservedVisitedBotIds.includes(bot.id)) preservedVisitedBotIds.push(bot.id);
        const preservedTurnCounts: Record<string, number> = { ...(origRound?.botTurnCounts ?? {}) };
        if ((preservedTurnCounts[bot.id] ?? 0) < 1) preservedTurnCounts[bot.id] = 1;
        const { round, runIds } = dispatchMemberRuns({
          groupChat,
          session,
          triggerMessage,
          promptText:
            typeof failedRun.request.input?.text === 'string'
              ? failedRun.request.input.text
              : originalUserMessage?.text,
          targets: [bot],
          routingReason: reason,
          dispatchModeOverride: 'parallel',
          handoffInputMeta: {
            ...(fromBotId ? { fromBotId } : {}),
            ...(typeof failedRun.request.input?.hopIndex === 'number'
              ? { hopIndex: failedRun.request.input.hopIndex }
              : {}),
            ...(typeof failedRun.request.input?.maxHops === 'number'
              ? { maxHops: failedRun.request.input.maxHops }
              : {}),
            ...(typeof failedRun.request.input?.handoffNote === 'string'
              ? { handoffNote: failedRun.request.input.handoffNote }
              : {}),
            ...(originalUserMessageId ? { originalUserMessageId } : {}),
            ...(failedRun.request.input?.includePriorRoundHops === true ? { includePriorRoundHops: true } : {}),
            visitedBotIds: preservedVisitedBotIds,
            botTurnCounts: preservedTurnCounts,
          },
          origin,
          principalId,
          requestKeyPrefix: `group-retry:${groupChatId}:${reqId}`,
          ...(retryReplyPreview ? { replyPreview: retryReplyPreview } : {}),
          ...(retryAttachments?.length ? { attachmentIds: retryAttachments } : {}),
          ...(contextRefs.length ? { contextRefs } : {}),
        });
        return {
          groupChatId,
          groupSessionId,
          roundId: round?.id,
          runId: runIds[0],
        };
      });
      onGroupChanged?.(groupChatId, groupSessionId);
      return retried;
    },
  };
}
