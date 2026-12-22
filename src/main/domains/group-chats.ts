import { randomUUID } from 'node:crypto';
import type { SessionTitleSource } from '@tidehand/remote-protocol';
import { queryGroupSessionMessages } from '../storage/indexed-queries';
import { collectActiveSpeakingBotIds, normalizeGroupMembers } from './group-chat-member-utils';
import { applyGroupSendSessionTitle, type SessionTitleService } from './session-title';
import {
  HostError,
  type Data,
  type Handlers,
  type Item,
  type PreparedRun,
  type Run,
  type Runs,
  type Store,
} from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { savedDefaultSelection } from '../models/settings';
import { resolveExecutorWorkspace } from '../policy/workspace-scope';
import {
  filterAuthorizedGroupMembers,
  getGroupGrantMode,
  isOwnerPolicy,
  isRunMemoryAllowed,
  OWNER_PRINCIPAL_ID,
  type PrincipalAclPolicy,
  type RemoteAclStore,
} from '../remote/acl';
import {
  collectGroupSessionHandoffNotes,
  maybeAutoRolloverGroupSession,
  resolveLinkedProjectForCaller,
  validateExplicitProjectSessionCreate,
} from './projects/rollover';
import type { Attachments } from './attachments';
import { consumeRunDeliverableAttachments } from './attach-file-tool';
import * as entityEnrichment from './entity-list-enrichment';
import { assertGuestGroupWriteAccess } from './group-chat-security';
import { evaluateRunCapabilities, type RunCapabilityProbes } from '../capabilities/evaluate-run';
import { assembleGroupSystemContext } from '../context/assemblers';
import { toPromptMemories, type MemorySnapshot } from '../context/memory-helpers';
import { renderSystemSegments } from '../context/segments';
import { removeSessionWorkspaceDocSnapshots } from '../context/workspace-instructions-snapshot';
import {
  advanceGroupBotCursor,
  bindGroupMessageDeliverables,
  bindGroupUserAttachments,
  buildGroupHistoryTurns,
  buildGroupRosterLines,
  buildGroupSendFingerprint,
  createGroupTurnContextManager,
  freezeGroupTurnSnapshots,
  isNoReplyText,
  normalizeDefaultResponder,
  parseGroupContextRefs,
  parseGroupSendInputs,
  renderGroupUserMessageWithAttachments,
  resolveGroupReplyTarget,
  resolveGroupTurnAttachments,
  resolveGroupUserDisplayName,
  resolveOriginData,
  resolveOriginPrincipal,
  resolveTriggerCardAction,
  selectGroupDeltaWindow,
  type GroupBotCursor,
  type GroupDeliveredTurn,
} from './group-chat-history';
import { assertGroupRetryEligible, createGroupAutoCompactor, type GroupBotCompaction } from './group-chat-compaction';
import { createGroupChatSessionHandlers } from './group-chat-session-handlers';

export { resolveGroupUserDisplayName, type GroupBotCompaction, type GroupBotCursor, type GroupDeliveredTurn };
import type { Bot, Message as BotMessage, Session as BotSession } from './bots';
import { digest, optionalText, requestId, terminal, text, version } from './common';
import { estimateTokens, readWorkspaceInstructions, resolveContextWindow, type CompactionSummarizer } from './context';
import { localDateString } from './memory-model';
import { removeSessionMemorySnapshots } from './memory-prompt';
import type { StructuredContextRef } from '@tidehand/composer-kit';
import { formatGroupTranscriptJsonlRow, neutralizeGroupFence, parseGroupMentions } from './group-mentions';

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
  type GroupRequestReceipt,
  type GroupRound,
  type GroupRoutingReason,
  type GroupSession,
} from './group-chat-types';
import {
  buildGroupHandoffContextGuidance,
  buildGroupHandoffTurnNote,
  clearRunGroupHandoff,
  consumeRunGroupHandoff,
  dispatchNextGroupHandoffHop,
  effectiveRoundMaxHops,
  GROUP_HANDOFF_DEFAULT_MAX_HOPS,
  normalizeGroupDispatchMode,
  normalizeGroupMaxHops,
} from './group-chat-handoff';

export {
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
};

const MAX_GROUP_MEMBERS = 8;
const MAX_GROUP_NAME_CHARS = 80;
const MAX_GROUP_SUMMARY_CHARS = 240;
const MAX_GROUP_INSTRUCTIONS_CHARS = 4_000;
const MAX_TRANSCRIPT_MESSAGES = 30;
const MAX_TRANSCRIPT_CHARS = 30_000;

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

  function getBot(botId: string): Bot {
    const found = store.get<Bot>('bots', botId);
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
    return store.put<GroupSession>(GROUP_SESSIONS_TABLE, {
      id: `gsess_${randomUUID()}`,
      version: 1,
      groupChatId,
      ...(meta?.projectId ? { projectId: meta.projectId } : {}),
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
    if (!extras?.aclStore) return undefined;
    return extras.aclStore.resolvePolicy(principalId);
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
      const bot = store.get<Bot>('bots', botId);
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
      .map((rid) => store.get<Run>('runs', rid))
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
      store.put<GroupSession>(GROUP_SESSIONS_TABLE, {
        ...session,
        botCursors: nextCursors,
        botCompactions: undefined,
        version: session.version + 1,
        updatedAt: now,
      });
    }
  }

  async function prepare(run: Run, options?: { referencedContextBlock?: string }): Promise<PreparedRun> {
    const bot = getActiveBot(run.request.executor.id);
    const groupChatId = text(run.request.target.groupChatId, 'groupChatId', 200);
    const groupSessionId = text(
      run.request.target.groupSessionId ?? run.request.target.sessionId,
      'groupSessionId',
      200,
    );
    const groupRoundId = optionalText(run.request.target.groupRoundId, 'groupRoundId', 200);
    const groupChat = getActiveGroupChat(groupChatId);
    const session = getGroupSession(groupChatId, groupSessionId, true);

    if (!groupChat.memberBotIds.includes(bot.id)) {
      throw new HostError('BOT_NOT_IN_GROUP');
    }

    const callerPolicy = assertGuestGroupWriteAccess({
      aclStore: extras?.aclStore,
      run,
      groupChat,
      session,
      botId: bot.id,
    });
    const nonOwnerRun = Boolean(callerPolicy && !isOwnerPolicy(callerPolicy));

    const visibleMemberBots = eligibleMembersForPrincipal(groupChat, callerPolicy, false);
    const rosterLines = buildGroupRosterLines({
      store,
      visibleMemberBots,
      leadBotId: groupChat.leadBotId,
      selfBotId: bot.id,
    });

    const round = groupRoundId ? store.get<GroupRound>(GROUP_ROUNDS_TABLE, groupRoundId) : undefined;
    const includePriorRoundHops = run.request.input?.includePriorRoundHops === true;
    const handoffTurnNote = buildGroupHandoffTurnNote({ store, runInput: run.request.input });
    const isSequentialTurn = includePriorRoundHops || round?.dispatchMode === 'sequential';
    const siblingTargetIds = isSequentialTurn ? [] : (round?.targetBotIds ?? []).filter((id) => id !== bot.id);
    const siblingNames = siblingTargetIds
      .map((id) => store.get<Bot>('bots', id)?.name)
      .filter((name): name is string => Boolean(name));

    const cursor: GroupBotCursor = session.botCursors?.[bot.id] ?? {
      lastDeliveredSeq: 0,
      summaryVersion: 0,
      harnessEpoch: 0,
    };

    const groupProbes = extras?.getCapabilityProbes?.();
    const effectiveWs = resolveExecutorWorkspace(store, run, callerPolicy, groupProbes?.dataRoot);
    const effectiveWorkspacePath = effectiveWs.workspacePath ?? bot.workspacePath;
    const groupCapabilitySnapshot = evaluateRunCapabilities({
      store,
      run,
      principalPolicy: callerPolicy,
      probes: groupProbes,
    });
    // In a Project-scoped Group Chat, `decorateProjectRun` injects Project instructions; skip BOT's own AGENTS.md.
    const liveWorkspaceDoc = effectiveWs.projectId ? undefined : readWorkspaceInstructions(effectiveWorkspacePath);
    const nowMs = run.createdAt || Date.now();
    // Memory isolation: only owner runs may read this BOT's own essential memory.
    const localToday = localDateString(nowMs);
    const activeSelection = run.request.modelOverride ?? bot.selection;
    const explicitSelection = activeSelection ?? savedDefaultSelection(store, 'bot');
    const windowTokens = resolveContextWindow(store, explicitSelection);
    const remembered = memory(bot.id);
    const memoryAllowed = isRunMemoryAllowed(run, callerPolicy);
    const essentialPool = memoryAllowed
      ? toPromptMemories(
          bot.id,
          remembered.essentialItems ?? remembered.items.filter((item) => item.tier !== 'searchable'),
          nowMs,
        )
      : [];
    const searchableCount = remembered.searchableCount ?? 0;

    const freezeSnapshotsForCursor = (targetCursor: GroupBotCursor) =>
      freezeGroupTurnSnapshots({
        store,
        botId: bot.id,
        groupSessionId,
        cursor: targetCursor,
        workspacePath: effectiveWorkspacePath,
        liveWorkspaceDoc,
        memoryAllowed,
        memoryEpoch: remembered.epoch,
        essentialPool,
        searchableCount,
        windowTokens,
        nowMs,
      });

    let { frozenWorkspaceDoc, frozenGroupMemory } = freezeSnapshotsForCursor(cursor);
    let workspaceDoc = frozenWorkspaceDoc.frozenDoc;

    const allMessages = listSessionMessages(groupChatId, groupSessionId);
    const handoffNotes = collectGroupSessionHandoffNotes(session, allMessages);

    const canUseSharedCompaction = !nonOwnerRun || visibleMemberBots.length >= groupChat.memberBotIds.length;
    const initialCompaction = canUseSharedCompaction ? session.botCompactions?.[bot.id] : undefined;
    const handoffGuidance = buildGroupHandoffContextGuidance({
      groupChat,
      selfBotId: bot.id,
      eligibleMembers: visibleMemberBots,
    });
    const buildGroupSystem = (compactionSummary?: string) =>
      assembleGroupSystemContext({
        botName: bot.name,
        botRole: bot.role,
        groupName: groupChat.name,
        rosterLines,
        snapshot: groupCapabilitySnapshot,
        groupInstructionsXml: groupChat.instructions
          ? `<group_instructions readonly="true">\n${neutralizeGroupFence(groupChat.instructions)}\n</group_instructions>`
          : undefined,
        ...(handoffGuidance ? { handoffGuidance } : {}),
        workspacePath: effectiveWorkspacePath,
        workspaceDoc,
        frozenMemoryBlock: frozenGroupMemory?.snapshot.renderedBlock,
        compactionSummary,
        ...(handoffNotes.length > 0 ? { handoffNotes } : {}),
      });
    let assembledGroup = buildGroupSystem(initialCompaction?.summary);
    let systemSegments = assembledGroup.segments;
    let renderedSystem = renderSystemSegments(systemSegments);
    const handoffSystem = [`You are ${bot.name}.`, bot.role, `Group chat: ${groupChat.name}`].join('\n');

    // Dynamic User Turn Delta (placed in user message to preserve System Prompt cache).
    const triggerMessageId = typeof run.request.input?.messageId === 'string' ? run.request.input.messageId : undefined;
    const triggerMessage = triggerMessageId ? allMessages.find((m) => m.id === triggerMessageId) : undefined;
    const originalUserMessageId =
      typeof run.request.input?.originalUserMessageId === 'string'
        ? run.request.input.originalUserMessageId
        : undefined;
    const originalUserMessage = originalUserMessageId
      ? allMessages.find((m) => m.id === originalUserMessageId)
      : triggerMessage;

    const visibleBotIds = new Set(visibleMemberBots.map((b) => b.id));
    const { windowed, nextCursorSeq } = selectGroupDeltaWindow({
      allMessages,
      cursor,
      botId: bot.id,
      groupRoundId,
      maxSeq: triggerMessage?.seq,
      includePriorRoundHops,
      callerPolicy,
      visibleBotIds,
      maxMessages: MAX_TRANSCRIPT_MESSAGES,
      maxChars: MAX_TRANSCRIPT_CHARS,
    });

    // Exclude the original user request message from `<group_transcript>` since it is rendered
    // directly under `Latest request`, while keeping prior-hop BOT replies visible in sequential rounds.
    const excludedPromptSeq = includePriorRoundHops ? originalUserMessage?.seq : triggerMessage?.seq;
    const transcriptMessages =
      excludedPromptSeq !== undefined ? windowed.filter((m) => m.seq !== excludedPromptSeq) : windowed;
    const transcriptLines = transcriptMessages.map((m) => formatGroupTranscriptJsonlRow(m));
    const rosterFingerprint = digest(rosterLines);
    const rawInstruction =
      typeof run.request.input?.text === 'string' ? run.request.input.text : (originalUserMessage?.text ?? '');
    const { resolved: resolvedAttachments, runReadFilePaths } = resolveGroupTurnAttachments(
      attachments,
      { groupChatId, groupSessionId, botId: bot.id },
      run.request.inputRefs,
      originalUserMessage,
    );
    const buildCurrentUserMessage = (targetCursor: GroupBotCursor) =>
      renderGroupUserMessageWithAttachments({
        lastDeliveredSeq: targetCursor.lastDeliveredSeq,
        transcriptLines,
        siblingNames,
        ...(handoffTurnNote ? { handoffTurnNote } : {}),
        rawInstruction,
        cardAction: resolveTriggerCardAction(originalUserMessage, run.request.input),
        replyPreview: typeof run.request.input?.replyPreview === 'string' ? run.request.input.replyPreview : undefined,
        referencedContextBlock: options?.referencedContextBlock,
        resolvedAttachments,
        turnContextSections: groupTurnCtx.prepare(run.id, {
          botId: bot.id,
          groupChatId,
          groupSessionId,
          cursor: targetCursor,
          frozenSnapshot: frozenGroupMemory?.snapshot,
          currentMemoryEpoch: remembered.epoch,
          localToday,
          essentialPool,
          searchableCount,
          memoryAllowed,
          nowMs,
          rosterLines,
          rosterFingerprint,
          capabilitySnapshot: groupCapabilitySnapshot,
          workspaceInstructionsDeltaLines: frozenWorkspaceDoc.deltaLines,
        }),
      });
    let { current, currentParts } = buildCurrentUserMessage(cursor);

    const compactionCheck = canUseSharedCompaction
      ? await groupAutoCompactor.maybeCompactBeforeTurn({
          groupSessionId,
          botId: bot.id,
          botName: bot.name,
          allowExtendedContextWindow: bot.allowExtendedContextWindow,
          selection: activeSelection,
          windowTokens,
          allMessages,
          callerPolicy,
          visibleBotIds,
          renderedSystem,
          currentUserText: current,
        })
      : { compacted: false, compaction: undefined };
    const compactionChanged =
      canUseSharedCompaction &&
      (compactionCheck.compacted ||
        (compactionCheck.compaction !== undefined &&
          (compactionCheck.compaction.summary !== initialCompaction?.summary ||
            compactionCheck.compaction.coveredUntilSeq !== initialCompaction?.coveredUntilSeq)));
    const refreshedSession = compactionChanged
      ? (store.get<GroupSession>(STORE_TABLES.group_sessions, groupSessionId) ?? session)
      : session;
    const effectiveCursor: GroupBotCursor = refreshedSession.botCursors?.[bot.id] ?? cursor;
    const activeCompaction = canUseSharedCompaction
      ? (compactionCheck.compaction ?? refreshedSession.botCompactions?.[bot.id])
      : undefined;
    if (compactionChanged) {
      // Re-freeze memory and workspace snapshots under the updated harnessEpoch so the
      // compaction turn and subsequent turns share an identical cacheable system prefix.
      if (effectiveCursor.harnessEpoch !== cursor.harnessEpoch) {
        const refrozen = freezeSnapshotsForCursor(effectiveCursor);
        frozenWorkspaceDoc = refrozen.frozenWorkspaceDoc;
        frozenGroupMemory = refrozen.frozenGroupMemory;
        workspaceDoc = frozenWorkspaceDoc.frozenDoc;
        ({ current, currentParts } = buildCurrentUserMessage(effectiveCursor));
      }
      if (activeCompaction?.summary || effectiveCursor.harnessEpoch !== cursor.harnessEpoch) {
        assembledGroup = buildGroupSystem(activeCompaction?.summary);
        systemSegments = assembledGroup.segments;
        renderedSystem = renderSystemSegments(systemSegments);
      }
    }

    const historyTurns = buildGroupHistoryTurns({
      allMessages,
      cursor: effectiveCursor,
      botId: bot.id,
      groupRoundId,
      includePriorRoundHops,
      coveredUntilSeq: activeCompaction?.coveredUntilSeq,
      callerPolicy,
      visibleBotIds,
      renderedSystem,
      currentUserText: current,
      windowTokens,
    });
    const sessionRef = `group:${groupSessionId}:${effectiveCursor.harnessEpoch}`;
    return {
      messages: [
        { role: 'system', content: renderedSystem },
        ...historyTurns,
        { role: 'user', content: current, ...(currentParts ? { parts: currentParts } : {}) },
      ],
      systemSegments,
      selection: activeSelection,
      sessionMode: 'resume_owned',
      sessionRef,
      contextFingerprint: digest({
        kind: 'group_message',
        botId: bot.id,
        botVersion: bot.version,
        groupChatId,
        groupVersion: groupChat.version,
        harnessEpoch: effectiveCursor.harnessEpoch,
        ...(nonOwnerRun ? { nonOwner: true, principalId: callerPolicy?.id } : {}),
      }),
      metadata: {
        botId: bot.id,
        botVersion: bot.version,
        groupChatId,
        groupChatVersion: groupChat.version,
        groupSessionId,
        groupRoundId,
        handoffSystem,
        triggerMessageId,
        nextCursorSeq,
        deliveredSeqs: windowed.map((m) => m.seq),
        deliveredUserContent: current,
        ...(memoryAllowed ? { memoryEpoch: remembered.epoch, memoryDate: localToday } : {}),
        workspaceDocDigest: frozenWorkspaceDoc.currentDigest,
        ...(bot.workspacePath ? { workspacePath: bot.workspacePath } : {}),
        ...(workspaceDoc
          ? {
              workspaceDocMeta: {
                fileName: workspaceDoc.fileName,
                ...(workspaceDoc.realPath ? { realPath: workspaceDoc.realPath } : {}),
              },
            }
          : {}),
        permissionPolicy: groupCapabilitySnapshot.permissionPolicy,
        allowShell: groupCapabilitySnapshot.allowShell,
        computerUseEnabled: groupCapabilitySnapshot.byId.computer_use?.ready === true,
        capabilityFingerprint: groupCapabilitySnapshot.fingerprint,
        capabilitySnapshot: groupCapabilitySnapshot,
        rosterFingerprint,
        ...(nonOwnerRun ? { nonOwner: true } : {}),
        ...(groupProbes?.dataRoot ? { dataRoot: groupProbes.dataRoot } : {}),
        estimatedTokens:
          estimateTokens(renderedSystem + current) +
          historyTurns.reduce((sum, turn) => sum + estimateTokens(turn.content), 0),
        routingReason: run.request.input?.routingReason,
        ...(typeof run.request.input?.fromBotId === 'string' ? { fromBotId: run.request.input.fromBotId } : {}),
        ...(typeof run.request.input?.hopIndex === 'number' ? { hopIndex: run.request.input.hopIndex } : {}),
        ...(typeof run.request.input?.maxHops === 'number' ? { maxHops: run.request.input.maxHops } : {}),
        ...(typeof run.request.input?.handoffNote === 'string' ? { handoffNote: run.request.input.handoffNote } : {}),
        allowWebSearch: true,
        ...(!nonOwnerRun && explicitSelection?.kind === 'direct' ? { explicitModelSwitch: true } : {}),
        ...(resolvedAttachments.hasImages ? { hasImages: true } : {}),
        ...(runReadFilePaths.length ? { runReadFilePaths } : {}),
      },
    };
  }

  function validateActiveSecurity(run: Run): Bot {
    const bot = getActiveBot(run.request.executor.id);
    const gid = text(run.request.target.groupChatId, 'groupChatId', 200);
    const gsid = text(run.request.target.groupSessionId ?? run.request.target.sessionId, 'groupSessionId', 200);
    const session = getGroupSession(gid, gsid, true);
    const groupChat = getActiveGroupChat(gid);
    if (!groupChat.memberBotIds.includes(bot.id)) throw new HostError('BOT_NOT_IN_GROUP');
    assertGuestGroupWriteAccess({ aclStore: extras?.aclStore, run, groupChat, session, botId: bot.id });
    return bot;
  }

  function validatePrepared(run: Run, prepared: PreparedRun) {
    const bot = validateActiveSecurity(run);
    if (prepared.metadata?.botVersion !== bot.version) throw new HostError('BOT_CONTEXT_CHANGED');
  }

  function settle(run: Run, prepared: PreparedRun | undefined) {
    const groupChatId = run.request.target.groupChatId;
    const groupSessionId = run.request.target.groupSessionId ?? run.request.target.sessionId;
    const groupRoundId = run.request.target.groupRoundId;
    const session = groupSessionId ? store.get<GroupSession>(GROUP_SESSIONS_TABLE, groupSessionId) : undefined;
    const bot = store.get<Bot>('bots', run.request.executor.id);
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
        void extras?.getSessionTitleService?.()?.scheduleGroupTitleRefinement(groupChatId, groupSessionId);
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
          onGroupChanged: extras?.onGroupChanged,
          nowMs: clockNow(),
        });
      if (typeof store.afterCommit === 'function') store.afterCommit(scheduleNextHop);
      else scheduleNextHop();
    }

    extras?.onGroupChanged?.(groupChatId, groupSessionId);
  }

  function dispatchMemberRuns(params: {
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
  }): { round?: GroupRound; runIds: string[] } {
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

  const handlers: Handlers = {
    'groupChats.list': (input) =>
      entityEnrichment.listEnrichedGroupChats<GroupChat>(
        store,
        input.includeArchived === true,
        entityEnrichment.resolveCallerPrincipalId(input),
      ),

    'groupChats.get': (input) => getGroupChat(text(input.groupChatId ?? input.id, 'groupChatId', 200)),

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

        const defaultResponder = normalizeDefaultResponder(
          input.defaultResponder,
          previous?.defaultResponder ?? 'lead',
        );
        const allowHandoff = Object.hasOwn(input, 'allowHandoff')
          ? input.allowHandoff === true
          : (previous?.allowHandoff ?? false);
        const dispatchMode = Object.hasOwn(input, 'dispatchMode')
          ? normalizeGroupDispatchMode(input.dispatchMode, previous?.dispatchMode ?? 'parallel')
          : previous?.dispatchMode;
        const maxHops = Object.hasOwn(input, 'maxHops')
          ? normalizeGroupMaxHops(input.maxHops, previous?.maxHops ?? GROUP_HANDOFF_DEFAULT_MAX_HOPS)
          : previous?.maxHops;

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
      extras?.onGroupChanged?.(saved.id);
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
            const name = store.get<Bot>('bots', botId)?.name ?? botId;
            writeGroupMessage(session, { kind: 'system', displayName: 'System' }, `${name} joined the group.`, {
              systemEvent: 'member_joined',
            });
          }
          for (const botId of removed) {
            const name = store.get<Bot>('bots', botId)?.name ?? botId;
            writeGroupMessage(session, { kind: 'system', displayName: 'System' }, `${name} left the group.`, {
              systemEvent: 'member_left',
            });
          }
          if (nextLead !== previous.leadBotId) {
            const leadName = store.get<Bot>('bots', nextLead)?.name ?? nextLead;
            writeGroupMessage(session, { kind: 'system', displayName: 'System' }, `Lead switched to ${leadName}.`, {
              systemEvent: 'lead_changed',
            });
          }
        }
        return next;
      });
      extras?.onGroupChanged?.(updated.id);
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
          .map((id) => store.get<Bot>('bots', id)?.name ?? id)
          .join(' · ')
          .slice(0, MAX_GROUP_NAME_CHARS);
        const name = optionalText(input.name, 'name', MAX_GROUP_NAME_CHARS) ?? defaultName;
        const instructions = optionalText(input.instructions, 'instructions', MAX_GROUP_INSTRUCTIONS_CHARS);
        const groupId = optionalText(input.groupId, 'groupId', 200) ?? sourceBot.groupId;
        const defaultResponder = normalizeDefaultResponder(input.defaultResponder, 'lead');
        const allowHandoff = input.allowHandoff === true;
        const dispatchMode = Object.hasOwn(input, 'dispatchMode')
          ? normalizeGroupDispatchMode(input.dispatchMode, 'parallel')
          : undefined;
        const maxHops = Object.hasOwn(input, 'maxHops')
          ? normalizeGroupMaxHops(input.maxHops, GROUP_HANDOFF_DEFAULT_MAX_HOPS)
          : undefined;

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
          const origSess = store.get<BotSession>('bot_sessions', sourceSessionId);
          if (origSess && origSess.botId === sourceBotId) {
            const recent = store
              .list<BotMessage>('messages')
              .filter((m) => m.botId === sourceBotId && m.sessionId === sourceSessionId && m.role !== 'system')
              .sort((a, b) => a.seq - b.seq)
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
      extras?.onGroupChanged?.(created.groupChat.id, created.session.id);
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
      extras?.onGroupChanged?.(updated.id);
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
      extras?.onGroupChanged?.(updated.id);
      return updated;
    },

    'groupChats.deletePreview': (input) => {
      const groupChatId = text(input.groupChatId ?? input.id, 'groupChatId', 200);
      const gc = getGroupChat(groupChatId);
      const sessions = store.list<GroupSession>(GROUP_SESSIONS_TABLE).filter((s) => s.groupChatId === groupChatId);
      const messages = store.list<GroupMessage>(GROUP_MESSAGES_TABLE).filter((m) => m.groupChatId === groupChatId);
      const activeRunCount = store
        .list<Run>('runs')
        .filter((r) => r.request.target.groupChatId === groupChatId && !terminal.has(r.status)).length;
      return {
        groupChatId: gc.id,
        name: gc.name,
        archived: gc.archived,
        sessionCount: sessions.length,
        messageCount: messages.length,
        activeRunCount,
      };
    },

    'groupChats.delete': (input) => {
      const groupChatId = text(input.groupChatId ?? input.id, 'groupChatId', 200);
      store.transaction(() => {
        const gc = getGroupChat(groupChatId);
        if (input.expectedVersion !== undefined) version(gc, input.expectedVersion);
        const busy = store
          .list<Run>('runs')
          .some((r) => r.request.target.groupChatId === groupChatId && !terminal.has(r.status));
        if (busy) throw new HostError('GROUP_BUSY', { id: groupChatId });

        for (const msg of store.list<GroupMessage>(GROUP_MESSAGES_TABLE)) {
          if (msg.groupChatId === groupChatId) store.remove(GROUP_MESSAGES_TABLE, msg.id);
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
        >('sidebar_prefs')) {
          const nextPins = Array.isArray(pref.pins)
            ? pref.pins.filter((p) => !(p.kind === 'group' && p.id === groupChatId))
            : pref.pins;
          const nextOrder = Array.isArray(pref.itemOrder)
            ? pref.itemOrder.filter((p) => !(p.kind === 'group' && p.id === groupChatId))
            : pref.itemOrder;
          if (nextPins?.length !== pref.pins?.length || nextOrder?.length !== pref.itemOrder?.length) {
            store.put('sidebar_prefs', {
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
      extras?.onGroupChanged?.(groupChatId);
      return { deleted: true, id: groupChatId };
    },

    ...createGroupChatSessionHandlers({
      store,
      attachments,
      getGroupChat,
      getActiveGroupChat,
      getGroupSession,
      listSessionMessages,
      createSessionRecord,
      resolveCallerPolicy,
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
        const linkedProject = resolveLinkedProjectForCaller(store, 'group', groupChatId, callerPolicy);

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
          titleService: extras?.getSessionTitleService?.(),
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
        } else if (groupChat.defaultResponder === 'mentions_only') {
          targets = [];
        } else {
          // 'lead' (default) or P0 fallback for 'auto': route deterministically to leadBotId (or first eligible).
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

      extras?.onGroupChanged?.(result.groupChatId, result.groupSessionId);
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
        const run = store.get<Run>('runs', runId);
        if (run && !terminal.has(run.status)) {
          try {
            runs.cancel(runId);
          } catch {
            // Continue cancelling sibling runs even if one already settled.
          }
        }
      }
      refreshRoundState(roundId);
      extras?.onGroupChanged?.(round.groupChatId, round.groupSessionId);
      return store.get<GroupRound>(GROUP_ROUNDS_TABLE, roundId) ?? round;
    },

    'groupChats.cancelMemberRun': (input) => {
      const runId = text(input.runId ?? input.id, 'runId', 200);
      const run = store.get<Run>('runs', runId);
      if (run?.request.trigger !== 'group_message') throw new HostError('RUN_NOT_FOUND');
      const cancelled = runs.cancel(runId);
      if (run.request.target.groupRoundId) {
        refreshRoundState(run.request.target.groupRoundId);
      }
      if (run.request.target.groupChatId) {
        extras?.onGroupChanged?.(run.request.target.groupChatId, run.request.target.groupSessionId);
      }
      return cancelled;
    },

    'groupChats.retry': (input) => {
      const failedRunId = text(input.runId, 'runId', 200);
      const failedRun = store.get<Run>('runs', failedRunId);
      if (failedRun?.request.trigger !== 'group_message') throw new HostError('RUN_NOT_FOUND');
      const groupChatId = failedRun.request.target.groupChatId;
      const groupSessionId = failedRun.request.target.groupSessionId;
      const triggerMessageId =
        typeof failedRun.request.input?.messageId === 'string' ? failedRun.request.input.messageId : undefined;
      if (!groupChatId || !groupSessionId || !triggerMessageId) throw new HostError('RUN_NOT_FOUND');

      const origin = resolveOriginData(input.origin, { kind: 'desktop' });
      const principalId = resolveOriginPrincipal(origin);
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
        assertGroupRetryEligible(failedRun, triggerMessage, session.botCursors?.[bot.id]);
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
        const preservedVisitedBotIds = [
          ...new Set([...(origRound?.visitedBotIds ?? []), ...(fromBotId ? [fromBotId] : []), bot.id]),
        ];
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
      extras?.onGroupChanged?.(groupChatId, groupSessionId);
      return retried;
    },
  };

  return {
    getGroupChat,
    getGroupSession,
    prepare,
    validatePrepared,
    validateActiveSecurity,
    settle,
    handlers,
    onBotDeleted: (botId: string) => groupTurnCtx.clearBot(botId),
  };
}

export type GroupChatsDomain = ReturnType<typeof createGroupChats>;
