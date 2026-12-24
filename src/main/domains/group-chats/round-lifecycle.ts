import { randomUUID } from 'node:crypto';
import type { StructuredContextRef } from '@tidehand/composer-kit';
import type { Data, PreparedRun, Run, Runs, Store } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { consumeRunDeliverableAttachments } from '../attach-file-tool';
import type { Attachments } from '../attachments';
import type { Bot } from '../bots';
import {
  clearRunGroupHandoff,
  consumeRunGroupHandoff,
  dispatchNextGroupHandoffHop,
  effectiveRoundMaxHops,
} from '../group-chat-handoff';
import {
  advanceGroupBotCursor,
  bindGroupMessageDeliverables,
  isNoReplyText,
  type createGroupTurnContextManager,
} from '../group-chat-history';
import {
  GROUP_MESSAGES_TABLE,
  GROUP_ROUNDS_TABLE,
  GROUP_SESSIONS_TABLE,
  type GroupChat,
  type GroupDispatchMode,
  type GroupMessage,
  type GroupRound,
  type GroupRoutingReason,
  type GroupSession,
} from '../group-chat-types';
import type { SessionTitleService } from '../session-title';
import type { GroupChatStoreHelpers } from './store-helpers';

export interface CreateGroupRoundLifecycleDeps {
  store: Store;
  runs: Runs;
  helpers: GroupChatStoreHelpers;
  attachments?: Attachments;
  groupTurnCtx: ReturnType<typeof createGroupTurnContextManager>;
  clockNow: () => number;
  onGroupChanged?: (groupChatId: string, groupSessionId?: string) => void;
  getSessionTitleService?: () => SessionTitleService | undefined;
}

export interface DispatchMemberRunsParams {
  groupChat: GroupChat;
  session: GroupSession;
  triggerMessage: GroupMessage;
  promptText?: string;
  targets: Bot[];
  routingReason: GroupRoutingReason;
  dispatchModeOverride?: GroupDispatchMode;
  handoffInputMeta?: {
    fromBotId?: string;
    hopIndex?: number;
    maxHops?: number;
    handoffNote?: string;
    originalUserMessageId?: string;
    includePriorRoundHops?: boolean;
    visitedBotIds?: string[];
  };
  origin: Data;
  principalId: string;
  requestKeyPrefix: string;
  replyPreview?: string;
  attachmentIds?: string[];
  contextRefs?: StructuredContextRef[];
}

export function createGroupRoundLifecycle(deps: CreateGroupRoundLifecycleDeps) {
  const { store, runs, helpers, attachments, groupTurnCtx, clockNow, onGroupChanged, getSessionTitleService } = deps;
  const { writeGroupMessage, resolveCallerPolicy, refreshRoundState } = helpers;

  function settle(run: Run, prepared: PreparedRun | undefined) {
    const groupChatId = run.request.target.groupChatId;
    const groupSessionId = run.request.target.groupSessionId ?? run.request.target.sessionId;
    const groupRoundId = run.request.target.groupRoundId;
    const session = groupSessionId ? store.get<GroupSession>(GROUP_SESSIONS_TABLE, groupSessionId) : undefined;
    const bot = store.get<Bot>(STORE_TABLES.bots, run.request.executor.id);
    if (!groupChatId || !groupSessionId || !session || session.groupChatId !== groupChatId || !bot) {
      clearRunGroupHandoff(store, run.id);
      groupTurnCtx.settle(run.id, 'failed');
      if (groupRoundId) refreshRoundState(groupRoundId);
      return;
    }

    const msgId = `run:${run.id}`;
    const stagedAttachments = consumeRunDeliverableAttachments(store, run.id);
    const stagedHandoff = consumeRunGroupHandoff(store, run.id);
    const hasContent = Boolean(run.text?.trim() || (run.uiBlocks?.length ?? 0) > 0 || stagedAttachments.length > 0);
    const isDeliveredTurn = run.status === 'succeeded' || (run.status === 'partial' && hasContent);
    groupTurnCtx.settle(run.id, isDeliveredTurn ? run.status : 'failed');
    const silent = Boolean(run.text && isNoReplyText(run.text) && !run.uiBlocks?.length && !stagedAttachments.length);
    let writtenMessage: GroupMessage | undefined;
    let writtenReplySeq: number | undefined;
    if (isDeliveredTurn && hasContent && !store.get<GroupMessage>(GROUP_MESSAGES_TABLE, msgId)) {
      const routingReason = (prepared?.metadata?.routingReason ??
        run.request.input?.routingReason ??
        'lead') as GroupRoutingReason;
      const fromBotId =
        typeof (prepared?.metadata?.fromBotId ?? run.request.input?.fromBotId) === 'string'
          ? String(prepared?.metadata?.fromBotId ?? run.request.input?.fromBotId)
          : undefined;
      const hopIndex =
        typeof (prepared?.metadata?.hopIndex ?? run.request.input?.hopIndex) === 'number'
          ? Number(prepared?.metadata?.hopIndex ?? run.request.input?.hopIndex)
          : undefined;
      const maxHops =
        typeof (prepared?.metadata?.maxHops ?? run.request.input?.maxHops) === 'number'
          ? Number(prepared?.metadata?.maxHops ?? run.request.input?.maxHops)
          : undefined;
      const handoffNote =
        typeof (prepared?.metadata?.handoffNote ?? run.request.input?.handoffNote) === 'string'
          ? String(prepared?.metadata?.handoffNote ?? run.request.input?.handoffNote)
          : undefined;
      bindGroupMessageDeliverables(attachments, stagedAttachments, groupChatId, groupSessionId, msgId);
      const written = writeGroupMessage(
        session,
        { kind: 'bot', botId: bot.id, displayName: bot.name },
        silent ? '' : run.text,
        {
          id: msgId,
          roundId: groupRoundId,
          runId: run.id,
          routingMeta: {
            reason: routingReason,
            ...(fromBotId ? { fromBotId } : {}),
            ...(hopIndex !== undefined ? { hopIndex } : {}),
            ...(maxHops !== undefined ? { maxHops } : {}),
            ...(handoffNote ? { handoffNote } : {}),
          },
          ...(run.uiBlocks?.length ? { uiBlocks: run.uiBlocks } : {}),
          ...(stagedAttachments.length ? { attachments: stagedAttachments } : {}),
          ...(silent ? { hiddenNoReply: true } : {}),
        },
      );
      writtenMessage = written;
      if (!silent) writtenReplySeq = written.seq;
    }

    // Advance this BOT's incremental delivery cursor ONLY on delivered turns (never on failed/cancelled/interrupted runs).
    const freshSession = isDeliveredTurn ? store.get<GroupSession>(GROUP_SESSIONS_TABLE, groupSessionId) : undefined;
    if (freshSession) {
      store.put<GroupSession>(GROUP_SESSIONS_TABLE, {
        ...freshSession,
        ...(hasContent && !silent ? { lastBotMessageAt: Date.now() } : {}),
        botCursors: {
          ...(freshSession.botCursors ?? {}),
          [bot.id]: advanceGroupBotCursor(freshSession.botCursors?.[bot.id], prepared?.metadata, writtenReplySeq),
        },
      });
      if (hasContent && !silent) {
        void getSessionTitleService?.()?.scheduleGroupTitleRefinement(groupChatId, groupSessionId);
      }
    }

    const canDispatchNextHop = Boolean(run.status === 'succeeded' && !silent && writtenMessage && groupRoundId);
    if (!canDispatchNextHop && groupRoundId) {
      const stalledRound = store.get<GroupRound>(GROUP_ROUNDS_TABLE, groupRoundId);
      if (stalledRound && (stalledRound.pendingBotIds?.length ?? 0) > 0) {
        store.put<GroupRound>(GROUP_ROUNDS_TABLE, {
          ...stalledRound,
          pendingBotIds: [],
          updatedAt: clockNow(),
        });
      }
    }
    if (groupRoundId) refreshRoundState(groupRoundId);

    if (canDispatchNextHop && groupRoundId && writtenMessage) {
      const settledMsg = writtenMessage;
      const scheduleNextHop = () =>
        dispatchNextGroupHandoffHop({
          store,
          runs,
          groupChatId,
          groupSessionId,
          groupRoundId,
          settledRun: run,
          settledMessage: settledMsg,
          stagedHandoff,
          resolveCallerPolicy,
          writeSystemMessage: (sess, msgText, extra) =>
            writeGroupMessage(sess, { kind: 'system', displayName: 'System' }, msgText, extra),
          refreshRoundState,
          onGroupChanged,
          nowMs: clockNow(),
        });
      if (typeof store.afterCommit === 'function') store.afterCommit(scheduleNextHop);
      else scheduleNextHop();
    }

    onGroupChanged?.(groupChatId, groupSessionId);
  }

  function dispatchMemberRuns(params: DispatchMemberRunsParams): { round?: GroupRound; runIds: string[] } {
    if (params.targets.length === 0) return { runIds: [] };
    const now = Date.now();
    const roundId = `ground_${randomUUID()}`;
    const effectiveMode: GroupDispatchMode = params.dispatchModeOverride ?? params.groupChat.dispatchMode ?? 'parallel';
    const roundMaxHops = effectiveRoundMaxHops(undefined, params.groupChat);
    const isSequentialPipeline = effectiveMode === 'sequential' && params.targets.length > 1;
    const immediateTargets = isSequentialPipeline ? [params.targets[0]!] : params.targets;
    const pendingBotIds = isSequentialPipeline ? params.targets.slice(1).map((b) => b.id) : [];
    const displayMaxHops = isSequentialPipeline
      ? params.groupChat.allowHandoff
        ? roundMaxHops
        : Math.min(params.targets.length, roundMaxHops)
      : params.handoffInputMeta?.maxHops;
    const runIds: string[] = [];
    const runBotIds: Record<string, string> = {};

    for (const bot of immediateTargets) {
      const run = runs.start({
        requestId: `${params.requestKeyPrefix}:${bot.id}`,
        trigger: 'group_message',
        executor: { kind: 'bot', id: bot.id },
        target: {
          sessionId: params.session.id,
          groupChatId: params.groupChat.id,
          groupSessionId: params.session.id,
          groupRoundId: roundId,
        },
        input: {
          text: params.promptText ?? params.triggerMessage.text,
          messageId: params.triggerMessage.id,
          routingReason: params.routingReason,
          ...(isSequentialPipeline ? { hopIndex: 1, maxHops: displayMaxHops } : {}),
          ...(params.handoffInputMeta?.fromBotId ? { fromBotId: params.handoffInputMeta.fromBotId } : {}),
          ...(params.handoffInputMeta?.hopIndex !== undefined ? { hopIndex: params.handoffInputMeta.hopIndex } : {}),
          ...(params.handoffInputMeta?.maxHops !== undefined ? { maxHops: params.handoffInputMeta.maxHops } : {}),
          ...(params.handoffInputMeta?.handoffNote ? { handoffNote: params.handoffInputMeta.handoffNote } : {}),
          ...(params.handoffInputMeta?.originalUserMessageId
            ? { originalUserMessageId: params.handoffInputMeta.originalUserMessageId }
            : {}),
          ...(params.handoffInputMeta?.includePriorRoundHops ? { includePriorRoundHops: true } : {}),
          ...(params.contextRefs?.length ? { contextRefs: params.contextRefs } : {}),
          ...(params.replyPreview ? { replyPreview: params.replyPreview } : {}),
        },
        inputRefs: params.attachmentIds?.length ? params.attachmentIds : undefined,
        origin: {
          ...params.origin,
          principalId: params.principalId,
          isGroupChat: true,
          groupChatId: params.groupChat.id,
          groupChatName: params.groupChat.name,
          groupSessionId: params.session.id,
          groupRoundId: roundId,
        },
      });
      runIds.push(run.id);
      runBotIds[run.id] = bot.id;
    }

    const initialVisitedBotIds = params.handoffInputMeta?.visitedBotIds?.length
      ? [...new Set([...params.handoffInputMeta.visitedBotIds, ...immediateTargets.map((b) => b.id)])]
      : immediateTargets.map((b) => b.id);

    const round = store.put<GroupRound>(GROUP_ROUNDS_TABLE, {
      id: roundId,
      groupChatId: params.groupChat.id,
      groupSessionId: params.session.id,
      triggerMessageId: params.handoffInputMeta?.originalUserMessageId ?? params.triggerMessage.id,
      originPrincipalId: params.principalId,
      status: 'running',
      dispatchMode: effectiveMode,
      targetBotIds: params.targets.map((b) => b.id),
      activeRunIds: runIds,
      completedRunIds: [],
      runBotIds,
      pendingBotIds,
      visitedBotIds: initialVisitedBotIds,
      hopCount: params.handoffInputMeta?.hopIndex ?? 1,
      maxHops: roundMaxHops,
      replyCount: 0,
      cancelled: false,
      createdAt: now,
      updatedAt: now,
    });

    return { round, runIds };
  }

  return { settle, dispatchMemberRuns };
}
