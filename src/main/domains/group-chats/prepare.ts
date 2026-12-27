import { HostError, type PreparedRun, type Run, type Store } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { evaluateRunCapabilities, type RunCapabilityProbes } from '../../capabilities/evaluate-run';
import { assembleGroupSystemContext } from '../../context/assemblers';
import { toPromptMemories, type MemorySnapshot } from '../../context/memory-helpers';
import { renderSystemSegments } from '../../context/segments';
import { savedDefaultSelection } from '../../models/settings';
import { resolveExecutorWorkspace } from '../../policy/workspace-scope';
import { isOwnerPolicy, isRunMemoryAllowed, type RemoteAclStore } from '../../remote/acl';
import type { Attachments } from '../attachments';
import type { Bot } from '../bots';
import { digest, optionalText, text } from '../common';
import { estimateTokens, readWorkspaceInstructions, resolveContextWindow } from '../context';
import type { createGroupAutoCompactor } from '../group-chat-compaction';
import { buildGroupHandoffContextGuidance, buildGroupHandoffTurnNote } from '../group-chat-handoff';
import {
  buildGroupHistoryTurns,
  buildGroupRosterLines,
  freezeGroupTurnSnapshots,
  readGroupLaneCompaction,
  readGroupLaneCursor,
  renderGroupUserMessageWithAttachments,
  resolveGroupSessionLane,
  resolveGroupTurnAttachments,
  resolveTriggerCardAction,
  selectGroupDeltaWindow,
  type createGroupTurnContextManager,
  type GroupBotCursor,
} from '../group-chat-history';
import { assertGuestGroupWriteAccess } from '../group-chat-security';
import { GROUP_ROUNDS_TABLE, type GroupRound, type GroupSession } from '../group-chat-types';
import { formatGroupTranscriptJsonlRow, neutralizeGroupFence } from '../group-mentions';
import { localDateString } from '../memory-model';
import { collectGroupSessionHandoffNotes } from '../projects/rollover';
import { MAX_TRANSCRIPT_CHARS, MAX_TRANSCRIPT_MESSAGES, type GroupChatStoreHelpers } from './store-helpers';

export interface CreateGroupChatPreparerDeps {
  store: Store;
  helpers: GroupChatStoreHelpers;
  memory: (botId: string) => MemorySnapshot;
  attachments?: Attachments;
  groupTurnCtx: ReturnType<typeof createGroupTurnContextManager>;
  groupAutoCompactor: ReturnType<typeof createGroupAutoCompactor>;
  aclStore?: RemoteAclStore;
  getCapabilityProbes?: () => RunCapabilityProbes | undefined;
}

export function createGroupChatPreparer(deps: CreateGroupChatPreparerDeps) {
  const { store, helpers, memory, attachments, groupTurnCtx, groupAutoCompactor, aclStore, getCapabilityProbes } = deps;
  const { getActiveBot, getActiveGroupChat, getGroupSession, listSessionMessages, eligibleMembersForPrincipal } =
    helpers;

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
      aclStore,
      run,
      groupChat,
      session,
      botId: bot.id,
    });
    const nonOwnerRun = Boolean(callerPolicy && !isOwnerPolicy(callerPolicy));
    const laneInfo = resolveGroupSessionLane(run.request.origin?.principalId, callerPolicy);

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
    const siblingTargetIds = includePriorRoundHops ? [] : (round?.targetBotIds ?? []).filter((id) => id !== bot.id);
    const siblingNames = siblingTargetIds
      .map((id) => store.get<Bot>(STORE_TABLES.bots, id)?.name)
      .filter((name): name is string => Boolean(name));

    const cursor: GroupBotCursor = readGroupLaneCursor(session, bot.id, laneInfo);

    const groupProbes = getCapabilityProbes?.();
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
        ...(laneInfo.laneSuffix ? { laneScopeKey: laneInfo.laneSuffix } : {}),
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

    const initialCompaction = readGroupLaneCompaction(session, bot.id, laneInfo);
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
          ...(laneInfo.laneSuffix ? { laneSuffix: laneInfo.laneSuffix } : {}),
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

    const compactionCheck = await groupAutoCompactor.maybeCompactBeforeTurn({
      groupSessionId,
      botId: bot.id,
      botName: bot.name,
      laneInfo,
      allowExtendedContextWindow: bot.allowExtendedContextWindow,
      selection: activeSelection,
      windowTokens,
      allMessages,
      callerPolicy,
      visibleBotIds,
      renderedSystem,
      currentUserText: current,
    });
    const compactionChanged =
      compactionCheck.compacted ||
      (compactionCheck.compaction !== undefined &&
        (compactionCheck.compaction.summary !== initialCompaction?.summary ||
          compactionCheck.compaction.coveredUntilSeq !== initialCompaction?.coveredUntilSeq));
    const refreshedSession = compactionChanged
      ? (store.get<GroupSession>(STORE_TABLES.group_sessions, groupSessionId) ?? session)
      : session;
    const effectiveCursor: GroupBotCursor = readGroupLaneCursor(refreshedSession, bot.id, laneInfo);
    const activeCompaction = compactionCheck.compaction ?? readGroupLaneCompaction(refreshedSession, bot.id, laneInfo);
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
    const sessionRef = laneInfo.laneSuffix
      ? `group:${groupSessionId}:${laneInfo.laneSuffix}:${effectiveCursor.harnessEpoch}`
      : `group:${groupSessionId}:${effectiveCursor.harnessEpoch}`;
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
        lane: laneInfo.lane,
        ...(laneInfo.lane === 'guest' ? { nonOwner: true, principalId: laneInfo.principalId } : {}),
      }),
      metadata: {
        botId: bot.id,
        botVersion: bot.version,
        groupChatId,
        groupChatVersion: groupChat.version,
        groupSessionId,
        groupRoundId,
        groupLane: laneInfo.lane,
        ...(laneInfo.lane === 'guest' ? { groupLanePrincipalId: laneInfo.principalId } : {}),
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
    assertGuestGroupWriteAccess({ aclStore, run, groupChat, session, botId: bot.id });
    return bot;
  }

  function validatePrepared(run: Run, prepared: PreparedRun) {
    const bot = validateActiveSecurity(run);
    if (prepared.metadata?.botVersion !== bot.version) throw new HostError('BOT_CONTEXT_CHANGED');
  }

  return { prepare, validateActiveSecurity, validatePrepared };
}
