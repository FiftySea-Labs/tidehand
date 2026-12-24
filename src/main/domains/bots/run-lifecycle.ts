import { prepareFirstTask } from '../onboarding-first-task';
import { existsSync } from 'node:fs';
import { renderMentionDisplayText } from '@tidehand/composer-kit';
import { buildMirroredSchedulePushTurnContextLines, latestMirroredSchedulePushSeq } from '../bot-channel-mirror';
import { collectSessionAttachmentIds } from '../delegation-artifacts';
import { deriveMessageTriggerMeta, isQuietNoUpdateText, type MemoryReadReceipt } from '@tidehand/remote-protocol';
import type { Item, PreparedRun, PromptPart, Run, SystemSegments, ToolDefinition } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { evaluateRunCapabilities } from '../../capabilities/evaluate-run';
import { assembleBotSystemContext, formatCapabilityTurnDelta } from '../../context/assemblers';
import { filterEssentialSnapshotItems, toPromptMemories } from '../../context/memory-helpers';
import { appendSystemBlocks, promptBlock, renderSystemSegments } from '../../context/segments';
import { computeHarnessSessionKey } from '../../context/session-keys';
import { HARNESS_DESCRIPTORS } from '../../models/harness-descriptors';
import type { Kind } from '../../models/types';
import { isInteractiveBotMessage } from '../../policy/run-origin';
import {
  createTurnContextSessionStore,
  prependTurnContext,
  renderTurnContextBlock,
  type TurnContextSection,
} from '../../context/turn-context';
import { resolveFrozenWorkspaceInstructions } from '../../context/workspace-instructions-snapshot';
import { canReadMemoryRecord, isOwnerPolicy, isRunMemoryAllowed, resolveEffectiveRunPolicy } from '../../remote/acl';
import { collectBotProjectTurnContextSections } from '../projects/watcher';
import {
  isExternalGroupChannel,
  isNativeGroupChatRun,
  isNonOwnerChannelOrigin,
  isNonOwnerRun,
} from '../trusted-policy';
import { resolveEffectiveExecutorPolicy } from '../../policy/trusted-policy';
import { consumeRunDeliverableAttachments } from '../attach-file-tool';
import { resolveExecutorWorkspace } from '../../policy/workspace-scope';
import { ensureDefaultBotWorkspace, isDefaultBotWorkspace } from '../bot-workspace';
import { text } from '../common';
import {
  estimateTokens,
  latestCompaction,
  normalizeLeadingAssistantHistory,
  readWorkspaceInstructions,
  resolveContextWindow,
  selectHistoryWithinBudget,
} from '../context';
import { clearEphemeralRunClientContext, getEphemeralRunClientContext } from '../device-location-tool';
import { buildTurnInputContextSections, resolveRunTurnInstruction } from './message-location';
import { formatCheckScriptPromptBlock, recordGuardBaseline } from '../flow-guard';
import { buildScheduleReportedFailurePatch, consumeScheduleFailureStage } from '../tools/flow-runtime-tools';
import { localDateString } from '../memory-model';
import {
  computeMemoryTurnDelta,
  fitMemoriesToWindow,
  getOrFreezeSessionMemorySnapshot,
  renderFrozenMemoryBlock,
  touchMemorySnapshotDelta,
} from '../memory-prompt';
import { formatWorkspaceRosterPrompt } from '../object-calls';
import { BOT_SCHEDULE_RICH_OUTPUT_PROMPT } from '../../policy/rich-output-prompt';
import { resolveSettledGuardrailNotices } from '../../policy/run-guardrails';
import { formatUserProfilePromptText, sanitizeMemberPromptDisplayName } from '../user-profile';
import { isQuietTrailingToolLoop } from '../proactive/settlement';
import { createSettledUsageCompactor, shouldObserveSettledRunCompaction } from './session-context-usage';
import { buildPromptMemoryReadReceipts, consumeRunMemoryReads, mergeMemoryReadReceipts } from './memory-read-collector';
import { resolveEffectiveBotSessionSelection, shouldMarkExplicitModelSwitch } from './session-model-override';
import * as subagents from '../subagents';
import { materializeDeferredUserMessageIfNeeded } from './deferred-user-message';
import { resolveActiveRewindHandoff } from './rewind-handoff';
import {
  buildSessionRecoveryHintSection,
  collectCompanionImageAttachmentIds,
  reconcileSessionRecoveryHintOnSettle,
} from './recovery-hint';
import { buildCoalescedBotHistory, buildPriorBotHistory } from './unanswered-history';
import {
  computeBotContextFingerprint,
  formatRuntimeEnvironmentContext,
  isInternalProactiveReflectionRun,
  resolveBotRunSessionId,
  type Bot,
  type Session,
  type SessionSyncWatermark,
} from './types';
import type { BotRunLifecycleDeps, OnProactiveSettle } from './run-lifecycle-types';

export { isInternalProactiveReflectionRun, resolveBotRunSessionId, type BotRunLifecycleDeps, type OnProactiveSettle };

export function createBotRunLifecycle(deps: BotRunLifecycleDeps) {
  const {
    store,
    memory,
    attachments,
    getActiveBot,
    getSession,
    sessionMessages,
    writeMessage,
    autoCompactor,
    scheduleDigests,
    dataRoot,
    aclStore,
    getUserProfile,
    onTurnSettled,
    onSessionChanged,
    onProactiveSettle,
    getCapabilityProbes,
    getProjectRecentExternalEditsSince,
  } = deps;
  const turnContextSessions = deps.turnContextSessions ?? createTurnContextSessionStore();
  const pendingTurnContextCommits = new Map<string, (syncWatermark?: SessionSyncWatermark) => void>();
  const observeAndMaybeCompact = createSettledUsageCompactor({ store, autoCompactor });
  const stageTurnContextCommit = (runId: string, commit: (syncWatermark?: SessionSyncWatermark) => void) => {
    if (pendingTurnContextCommits.size >= 512) {
      const oldest = pendingTurnContextCommits.keys().next().value;
      if (oldest !== undefined) pendingTurnContextCommits.delete(oldest);
    }
    pendingTurnContextCommits.set(runId, commit);
  };

  async function prepare(run: Run, options?: { referencedContextBlock?: string }): Promise<PreparedRun> {
    let bot = getActiveBot(run.request.executor.id);
    if (subagents.isEphemeralSubagentRun(run))
      return subagents.prepareEphemeralSubagentRun({ store, run, bot, dataRoot, aclStore, getCapabilityProbes });
    const isInternalReflection = isInternalProactiveReflectionRun(run);
    let session = getSession(bot.id, text(resolveBotRunSessionId(run), 'sessionId', 200), true);
    if (!isInternalReflection) {
      autoCompactor.beginTurn(session.id);
      if (await autoCompactor.awaitInFlight(session.id)) {
        bot = getActiveBot(run.request.executor.id);
        session = getSession(bot.id, session.id, true);
      }
    }
    const materializer = { store, getSession, writeMessage, onSessionChanged };
    if (materializeDeferredUserMessageIfNeeded(materializer, bot.id, session.id, run)) {
      session = getSession(bot.id, session.id, true);
    }
    const input = run.request.input ?? {};
    if (run.request.trigger === 'bot_message' && run.request.origin?.onboardingTextOnly === true)
      return prepareFirstTask(bot, session, input);
    const instruction = input.text ?? input.instruction ?? input.request;
    let current = resolveRunTurnInstruction({
      instruction,
      input,
      session,
      ephemeralClientContext: getEphemeralRunClientContext(run.id),
      store,
    });
    if (typeof input.replyPreview === 'string' && input.replyPreview.trim()) {
      current = `Replying to earlier message: "${renderMentionDisplayText(input.replyPreview.trim())}"\n\n${current}`;
    }
    if (options?.referencedContextBlock) {
      current = `${options.referencedContextBlock}\n\n${current}`;
    }

    const isSchedule = run.request.trigger === 'schedule' || run.request.trigger === 'schedule_trial';
    const checkScriptBlock = isSchedule ? formatCheckScriptPromptBlock(input) : undefined;
    if (checkScriptBlock) current = `${checkScriptBlock}\n\n${current}`;
    const isObjectCall = run.request.trigger === 'object_call';
    const historyScope = input.historyScope ?? (isObjectCall ? 'none' : undefined);

    // Pre-turn budget guard: compact earlier turns before sending if current input would exceed the threshold.
    if (run.request.trigger === 'bot_message' && historyScope !== 'none') {
      const preMessages = sessionMessages(bot.id, session.id);
      const preOwn = preMessages.find((message) => message.id === input.messageId);
      const preSameRunPriorUsers = preOwn
        ? preMessages.filter(
            (message) =>
              message.role === 'user' &&
              message.runId === run.id &&
              message.id !== preOwn.id &&
              message.seq < preOwn.seq,
          )
        : [];
      const excludeFromSeq = preOwn
        ? Math.min(preOwn.seq, ...preSameRunPriorUsers.map((message) => message.seq))
        : undefined;
      const incomingText =
        preSameRunPriorUsers.length > 0
          ? [
              ...preSameRunPriorUsers.map((message) => renderMentionDisplayText(message.text)).filter(Boolean),
              current,
            ].join('\n\n')
          : current;
      const incomingTokens = estimateTokens(incomingText);
      await autoCompactor.runAutoCompactAsync(bot.id, session.id, {
        incomingInputTokens: incomingTokens,
        excludeFromSeq,
        selectionOverride: run.request.modelOverride ?? session.modelOverride,
      });
      bot = getActiveBot(run.request.executor.id);
      session = getSession(bot.id, session.id, true);
    }

    const remembered = memory(bot.id);
    const messages = sessionMessages(bot.id, session.id);
    const ownMessage = messages.find((message) => message.id === input.messageId);
    const sameRunPriorUsers = ownMessage
      ? messages.filter(
          (message) =>
            message.role === 'user' &&
            message.runId === run.id &&
            message.id !== ownMessage.id &&
            message.seq < ownMessage.seq,
        )
      : [];
    const sameRunTrailingSteers = ownMessage
      ? messages.filter(
          (message) =>
            message.role === 'user' &&
            (message.steered === true || Boolean(message.answeredAttentionId)) &&
            message.runId === run.id &&
            message.id !== ownMessage.id &&
            message.seq > ownMessage.seq,
        )
      : [];
    if (sameRunPriorUsers.length > 0) {
      const priorText = sameRunPriorUsers
        .map((message) => renderMentionDisplayText(message.text))
        .filter(Boolean)
        .join('\n\n');
      if (priorText) current = `${priorText}\n\n${current}`;
    }
    if (sameRunTrailingSteers.length > 0) {
      const steerText = sameRunTrailingSteers
        .map((message) => renderMentionDisplayText(message.text))
        .filter(Boolean)
        .join('\n\n');
      if (steerText) current = `${current}\n\n${steerText}`;
    }
    const sameRunCompanionIds = new Set([
      ...sameRunPriorUsers.map((m) => m.id),
      ...sameRunTrailingSteers.map((m) => m.id),
    ]);
    const attemptTime = run.createdAt;
    const maxMessages =
      historyScope === 'none'
        ? 0
        : typeof historyScope === 'number'
          ? Math.max(0, Math.min(80, Math.trunc(historyScope)))
          : undefined;

    const openItem =
      isSchedule && typeof run.request.origin?.scheduleId === 'string'
        ? store.get<Item & { text: string }>(
            STORE_TABLES.schedule_open_items,
            session.id + ':' + run.request.origin.scheduleId,
          )
        : undefined;

    // Self-heal if this BOT's default managed workspace folder was removed externally.
    if (
      bot.workspacePath &&
      dataRoot &&
      !existsSync(bot.workspacePath) &&
      isDefaultBotWorkspace(dataRoot, bot.id, bot.workspacePath)
    ) {
      ensureDefaultBotWorkspace(dataRoot, bot.id);
    }

    const callerPolicy = resolveEffectiveRunPolicy(aclStore, run);
    const effectiveWs = resolveExecutorWorkspace(store, run, callerPolicy, dataRoot);
    const effectiveWorkspacePath = effectiveWs.workspacePath ?? bot.workspacePath;
    // In a Project-scoped session, `decorateProjectRun` loads PROJECT.md/AGENTS.md; skip BOT sandbox AGENTS.md.
    const liveWorkspaceDoc = effectiveWs.projectId ? undefined : readWorkspaceInstructions(effectiveWorkspacePath);
    const memoryAllowed = isRunMemoryAllowed(run, callerPolicy);
    const nonOwnerRun = isNonOwnerRun(run, callerPolicy);
    const isGroupChannel = isExternalGroupChannel(run);
    const isNativeGroupChat = isNativeGroupChatRun(run);
    const isOwnerInteractive1on1 = !nonOwnerRun && !isGroupChannel && !isNativeGroupChat;
    const profileAllowed =
      isOwnerInteractive1on1 && session.visibility !== 'shared' && run.request.trigger !== 'follow_up';
    const userProfile = profileAllowed ? getUserProfile?.() : undefined;
    const { activeSelection, explicitSelection } = resolveEffectiveBotSessionSelection({ store, bot, session, run });
    const windowTokens = resolveContextWindow(store, explicitSelection, 'bot', dataRoot);
    const compaction = historyScope === 'none' ? undefined : latestCompaction(store, bot.id, session.id);

    const { prior, answeredMessageIds, answeredRunIds, retainedUnansweredRuns, lastCompletedInteractiveSeq } =
      buildPriorBotHistory({
        store,
        currentRun: run,
        messages,
        ownMessage,
        attemptTime,
        sameRunCompanionIds,
        compactionCoveredUntilSeq: compaction?.coveredUntilSeq,
        includeUnanswered: historyScope !== 'none',
        enforcePrincipalMatch: nonOwnerRun || isGroupChannel,
      });
    const sessionMode =
      nonOwnerRun ||
      isGroupChannel ||
      isSchedule ||
      isObjectCall ||
      run.request.trigger === 'follow_up' ||
      run.request.trigger === 'proactive'
        ? 'new_ephemeral'
        : 'resume_owned';
    const localToday = localDateString(attemptTime);
    const essentialPool = memoryAllowed
      ? toPromptMemories(
          bot.id,
          filterEssentialSnapshotItems(remembered, (i) => canReadMemoryRecord(callerPolicy, bot.id, i)),
          attemptTime,
        )
      : [];
    const searchableCount = remembered.searchableCount ?? 0;

    const canonicalHarnessKey = computeHarnessSessionKey(bot.id, session.id);
    const ownedHarness =
      sessionMode === 'resume_owned'
        ? store.get<Item & { connectionId?: string; handle?: string; fingerprint?: string }>(
            STORE_TABLES.harness_sessions,
            canonicalHarnessKey,
          )
        : undefined;
    const ownedKind = ownedHarness?.connectionId
      ? store.get<Item & { kind?: Kind }>(STORE_TABLES.model_connections, ownedHarness.connectionId)?.kind
      : undefined;
    const preserveNativeWarmPrefix = Boolean(
      compaction?.nativeInPlace === true &&
        sessionMode === 'resume_owned' &&
        ownedHarness?.handle &&
        ownedKind &&
        HARNESS_DESCRIPTORS[ownedKind]?.compactionOwnership === 'native_cli',
    );

    const compactionKey = compaction?.id ?? 'root';
    const snapshotAnchorKey = preserveNativeWarmPrefix ? (compaction?.inheritedSnapshotKey ?? 'root') : compactionKey;
    // Prefix-cache-friendly memory injection: freeze the segment's initial essential memories,
    // global user profile, and local date in `memory_session_snapshots` for `resume_owned` sessions
    // (strictly scoped by permission bits so non-owner shared-session turns never poison owner snapshots).
    const frozenResult =
      sessionMode === 'resume_owned' && (memoryAllowed || profileAllowed)
        ? getOrFreezeSessionMemorySnapshot({
            store,
            scopeKind: 'bot_chat',
            botId: bot.id,
            sessionId: session.id,
            compactionKey: snapshotAnchorKey,
            memoryEpoch: remembered.epoch,
            activeEssentials: essentialPool,
            searchableCount,
            windowTokens,
            memoryAllowed,
            profileAllowed,
            userProfile,
            nowMs: attemptTime,
          })
        : undefined;

    const ephemeralFit =
      sessionMode === 'new_ephemeral' && memoryAllowed
        ? fitMemoriesToWindow(essentialPool, windowTokens, localToday)
        : undefined;
    const frozenMemoryBlock =
      sessionMode === 'resume_owned'
        ? (frozenResult?.snapshot.renderedBlock ?? '')
        : ephemeralFit
          ? renderFrozenMemoryBlock(ephemeralFit.selected, searchableCount, ephemeralFit.omittedCount)
          : '';
    const frozenProfileText = profileAllowed
      ? sessionMode === 'resume_owned'
        ? frozenResult?.snapshot.renderedProfile
        : formatUserProfilePromptText(userProfile)
      : undefined;
    const participantDisplayName =
      !profileAllowed &&
      callerPolicy &&
      !isOwnerPolicy(callerPolicy) &&
      !isGroupChannel &&
      !isNativeGroupChat &&
      run.request.trigger !== 'follow_up'
        ? sanitizeMemberPromptDisplayName(callerPolicy.displayName)
        : undefined;
    const selectedMemoryIds =
      sessionMode === 'resume_owned'
        ? (frozenResult?.snapshot.frozenItems.map((item) => item.id) ?? [])
        : (ephemeralFit?.selected.map((item) => item.id) ?? []);

    const handoffSystem = ['You are ' + bot.name + '.', bot.role].join('\n');
    const readGrants =
      nonOwnerRun || isGroupChannel
        ? []
        : store
            .list<
              Item & {
                executor?: { kind?: string; id?: string };
                toolName?: string;
                resourcePath?: string;
                revoked?: boolean;
                expiresAt?: number;
              }
            >(STORE_TABLES.grants)
            .filter(
              (grant) =>
                !grant.revoked &&
                (!grant.expiresAt || grant.expiresAt > attemptTime) &&
                grant.executor?.kind === 'bot' &&
                grant.executor?.id === bot.id &&
                grant.toolName === 'read_file' &&
                typeof grant.resourcePath === 'string' &&
                grant.resourcePath.length > 0,
            );
    const uniqueReadGrantDirs =
      readGrants.length > 0 ? [...new Set(readGrants.map((grant) => grant.resourcePath!))] : [];

    const capabilitySnapshot = evaluateRunCapabilities({
      store,
      run,
      principalPolicy: callerPolicy,
      planMode: session.planMode === true,
      probes: {
        dataRoot,
        ...(getCapabilityProbes?.() ?? {}),
      },
    });
    const runtimeEnvLines =
      run.request.trigger !== 'follow_up'
        ? formatRuntimeEnvironmentContext(run, attemptTime, frozenResult?.snapshot.frozenDate)
        : [];
    const workspaceRoster =
      run.request.trigger !== 'follow_up'
        ? formatWorkspaceRosterPrompt(store, bot.id, callerPolicy, undefined, nonOwnerRun || isGroupChannel)
        : { fingerprint: 'follow_up' };
    const handoffNotes =
      historyScope === 'none'
        ? []
        : messages.filter((message) => message.kind === 'handoff' && message.text.trim()).slice(-2);
    const watermark = turnContextSessions.getSyncWatermark(session.id, session.syncWatermark);
    const watermarkAnchorKey = watermark?.snapshotAnchorKey ?? watermark?.compactionId ?? 'root';
    const sameCompactionSegmentForDoc = Boolean(
      watermark &&
        ((watermark.compactionId ?? 'root') === compactionKey ||
          (preserveNativeWarmPrefix && watermarkAnchorKey === snapshotAnchorKey)),
    );
    const suppressWorkspacePromptDetails =
      isGroupChannel ||
      isNonOwnerChannelOrigin(run.request.origin) ||
      (nonOwnerRun && callerPolicy?.capabilities.workspaceBrowseAndDiff !== true);
    const frozenWorkspaceDoc = suppressWorkspacePromptDetails
      ? { frozenDoc: undefined, deltaLines: undefined, currentDigest: undefined }
      : resolveFrozenWorkspaceInstructions({
          store,
          scopeKind: 'bot_chat',
          botId: bot.id,
          sessionId: session.id,
          compactionKey: snapshotAnchorKey,
          workspacePath: effectiveWorkspacePath,
          sessionMode,
          hasWatermark: sameCompactionSegmentForDoc,
          watermarkDigest: watermark?.workspaceDocDigest,
          liveDoc: liveWorkspaceDoc,
          nowMs: attemptTime,
        });
    const workspaceDoc = frozenWorkspaceDoc.frozenDoc;
    const recentDelegations =
      historyScope === 'none'
        ? []
        : messages
            .filter(
              (message) =>
                message.kind === 'delegation_result' &&
                message.delegation &&
                message.createdAt <= attemptTime &&
                (!compaction || message.seq > compaction.coveredUntilSeq),
            )
            .slice(-5);
    const recentDelegationLines =
      recentDelegations.length > 0 && !(sessionMode === 'resume_owned' && watermark)
        ? recentDelegations.map((message) => {
            const d = message.delegation!;
            const outcome = d.resultExcerpt || d.error || d.requestSummary;
            return `- ${d.targetBotName} (${d.status}): ${outcome.slice(0, 800)}`;
          })
        : [];

    const assembledSystem = assembleBotSystemContext({
      botName: bot.name,
      botRole: bot.role,
      trigger: run.request.trigger,
      planMode: session.planMode === true,
      snapshot: capabilitySnapshot,
      workspacePath: suppressWorkspacePromptDetails ? undefined : effectiveWorkspacePath,
      isGroupChannel,
      hasRestrictedWorkspace: suppressWorkspacePromptDetails && Boolean(effectiveWorkspacePath),
      authorizedReadDirs: uniqueReadGrantDirs,
      workspaceDoc,
      runtimeEnvLines,
      workspaceRosterText: workspaceRoster.text,
      openItemText: openItem?.text,
      handoffNotes: handoffNotes.map((message) => message.text),
      scheduleRichOutputPrompt: isSchedule ? BOT_SCHEDULE_RICH_OUTPUT_PROMPT : undefined,
      scheduleSilentByDefault: run.request.trigger === 'schedule' && input.silentByDefault === true,
      userProfileText: frozenProfileText,
      participantDisplayName,
      frozenMemoryBlock: memoryAllowed ? frozenMemoryBlock : undefined,
      memoryAllowed,
      searchableMemoryCount: searchableCount,
      availableSubagentTargetsText: subagents.buildOwnerSubagentTargets(store, run, session, isOwnerInteractive1on1),
    });
    let systemSegments = assembledSystem.segments;

    const turnContextSections: TurnContextSection[] = [];
    if (recentDelegationLines.length > 0) {
      turnContextSections.push({
        kind: 'delegations',
        lines: ['Recent background delegation results in this conversation:', ...recentDelegationLines],
      });
    }
    let deltaMemoryIds: string[] = [];
    let isMidSessionSameCompaction = false;
    if (sessionMode === 'resume_owned' && watermark) {
      const sameCompactionSegment =
        (watermark.compactionId ?? 'root') === compactionKey ||
        (preserveNativeWarmPrefix && watermarkAnchorKey === snapshotAnchorKey);
      isMidSessionSameCompaction = sameCompactionSegment;
      let memoryDeltaLines: readonly string[] | undefined;
      if (frozenResult && sameCompactionSegment) {
        const memDelta = computeMemoryTurnDelta({
          store,
          botId: bot.id,
          snapshot: frozenResult.snapshot,
          watermarkEpoch: watermark.memoryEpoch,
          watermarkDate: watermark.memoryDate ?? frozenResult.snapshot.frozenDate,
          currentEpoch: remembered.epoch,
          localToday,
          liveActiveEssentials: essentialPool,
          liveSearchableCount: searchableCount,
          memoryAllowed,
          profileAllowed,
          watermarkProfileVersion: watermark.profileVersion,
          userProfile,
        });
        memoryDeltaLines = memDelta.lines;
        deltaMemoryIds = memDelta.deltaMemoryIds;
        // Always refresh `lastUsedAt` on every resumed turn (even with 0 deltas) so active sessions
        // never falsely trigger idle TTL refreeze while KV cache is still warm.
        touchMemorySnapshotDelta(store, frozenResult.snapshot, memDelta.deltaCount, attemptTime);
      }
      const newDelegations = recentDelegations.filter((m) => m.seq > (watermark.lastDelegationSeq ?? 0));
      const delegationLines =
        newDelegations.length > 0
          ? [
              'New background task results:',
              ...newDelegations.map((message) => {
                const d = message.delegation!;
                const outcome = d.resultExcerpt || d.error || d.requestSummary;
                return `- ${d.targetBotName} (${d.status}): ${outcome.slice(0, 600)}`;
              }),
            ]
          : undefined;
      const preparedTurnContext = turnContextSessions.prepare(session.id, {
        sameCompactionSegment,
        memoryDeltaLines,
        rosterChanged: workspaceRoster.fingerprint !== watermark.rosterFingerprint,
        rosterText: workspaceRoster.text,
        capabilityDeltaLine: formatCapabilityTurnDelta(capabilitySnapshot, watermark.capabilityFingerprint),
        workspaceInstructionsDeltaLines: frozenWorkspaceDoc.deltaLines,
        delegationLines,
      });
      turnContextSections.push(...preparedTurnContext.sections);
      const mirroredPushLines = buildMirroredSchedulePushTurnContextLines(prior, watermark.lastSchedulePushSeq);
      if (mirroredPushLines) turnContextSections.push({ kind: 'schedule_digests', lines: mirroredPushLines });
      stageTurnContextCommit(run.id, preparedTurnContext.commit);
    }
    const unreadDigests =
      isOwnerInteractive1on1 && session.purpose === 'chat' && run.request.trigger === 'bot_message'
        ? scheduleDigests.listUnreadScheduleDigests(bot.id)
        : [];
    if (unreadDigests.length > 0) {
      turnContextSections.push({
        kind: 'schedule_digests',
        lines: [
          'Recent standalone schedule updates since your last turn:',
          ...unreadDigests.map((row) => `- [${row.title}] ${row.summary.slice(0, 600)}`),
        ],
      });
    }
    const recoveryHintSection = buildSessionRecoveryHintSection(session);
    if (recoveryHintSection) turnContextSections.push(recoveryHintSection);
    turnContextSections.push(
      ...buildTurnInputContextSections({
        session,
        ephemeralClientContext: getEphemeralRunClientContext(run.id),
        ownMessage,
        inputVoiceDictation: input.voiceDictation,
        userText: current,
      }),
    );
    turnContextSections.push(
      ...collectBotProjectTurnContextSections({
        store,
        botId: bot.id,
        session,
        messages,
        ownMessageId: ownMessage?.id,
        attemptTime,
        sinceMs: prior.at(-1)?.createdAt ?? 0,
        rawContextRefs: input.contextRefs,
        isGroupChannel,
        isNativeGroupChat,
        nonOwnerRun,
        callerPolicy,
        getProjectRecentExternalEditsSince,
      }),
    );
    current = prependTurnContext(current, renderTurnContextBlock(turnContextSections));

    const allowHostAttachmentPaths = !isGroupChannel && !nonOwnerRun;
    const attachmentIds = run.request.inputRefs ?? ownMessage?.attachments?.map((a) => a.id) ?? [];
    const sessionAttachmentIds: string[] = [...attachmentIds];
    if (allowHostAttachmentPaths && historyScope !== 'none') {
      collectSessionAttachmentIds(messages, session.delegationAttachmentIds, sessionAttachmentIds, 24);
    }
    const resolvedAttachments = attachments
      ? attachments.resolveForPrompt(bot.id, attachmentIds)
      : { parts: [] as PromptPart[], hasImages: false, textSummary: '' };
    const seenCurrentAttIds = new Set(attachmentIds);
    const priorRunImageIds = collectCompanionImageAttachmentIds(sameRunPriorUsers, seenCurrentAttIds);
    const trailingSteerImageIds = collectCompanionImageAttachmentIds(sameRunTrailingSteers, seenCurrentAttIds);
    const resolvedPriorRunImages =
      attachments && priorRunImageIds.length > 0
        ? attachments
            .resolveForPrompt(bot.id, priorRunImageIds)
            .parts.filter((part: PromptPart) => part.type === 'image')
        : [];
    const resolvedTrailingSteerImages =
      attachments && trailingSteerImageIds.length > 0
        ? attachments
            .resolveForPrompt(bot.id, trailingSteerImageIds)
            .parts.filter((part: PromptPart) => part.type === 'image')
        : [];
    const runReadFilePaths =
      allowHostAttachmentPaths && attachments ? attachments.resolveFilePaths(bot.id, sessionAttachmentIds) : [];
    const currentAttachmentIdSet = new Set([...attachmentIds, ...priorRunImageIds, ...trailingSteerImageIds]);
    const priorSessionAttachmentIds = allowHostAttachmentPaths
      ? sessionAttachmentIds.filter((attId) => !currentAttachmentIdSet.has(attId))
      : [];
    const priorSessionViews =
      allowHostAttachmentPaths && attachments && priorSessionAttachmentIds.length
        ? attachments.resolveSessionAttachmentViews(bot.id, priorSessionAttachmentIds.slice(0, 12))
        : [];
    if (priorSessionViews.length > 0) {
      const priorLines = priorSessionViews.map((item) => {
        const isZip = item.name.toLowerCase().endsWith('.zip') || item.mimeType === 'application/zip';
        return isZip
          ? `- ${item.name} (${item.mimeType}, ${item.bytes} bytes, read-only path: ${item.path} — accessible in run_shell e.g. unzip into workspace, or pass to create_skill({ sourcePath }) for skill packages)`
          : `- ${item.name} (${item.mimeType}, ${item.bytes} bytes, read-only path: ${item.path})`;
      });
      current = `${current}\n\nEarlier attachments in this session (read-only paths):\n${priorLines.join('\n')}`;
    }
    if (resolvedAttachments.textSummary) {
      const attachmentSummary = allowHostAttachmentPaths
        ? resolvedAttachments.textSummary
        : resolvedAttachments.textSummary
            .split('\n')
            .map((line) => (line.startsWith('- [File] ') ? line.replace(/, read-only path: .+(?=\)$)/, '') : line))
            .join('\n');
      current = `${current}\n\n${attachmentSummary}`;
    }
    const mergedCurrentParts: PromptPart[] = [
      ...resolvedPriorRunImages,
      ...resolvedAttachments.parts,
      ...resolvedTrailingSteerImages,
    ];
    let currentParts: PromptPart[] | undefined = mergedCurrentParts.length
      ? [{ type: 'text', text: current }, ...mergedCurrentParts]
      : undefined;

    const fixedTokens = estimateTokens(renderSystemSegments(systemSegments)) + estimateTokens(current);
    const selectedHistory = selectHistoryWithinBudget(prior, compaction, windowTokens, fixedTokens, maxMessages);
    const activeRewindHandoff = resolveActiveRewindHandoff(session, historyScope);
    if (selectedHistory.summary && !preserveNativeWarmPrefix && !activeRewindHandoff) {
      systemSegments = appendSystemBlocks(systemSegments, 'context', [
        promptBlock('bot:compaction_summary', 'compaction_summary', selectedHistory.summary),
      ]);
    }
    if (activeRewindHandoff) {
      const maskedHandoff = deps.maskText ? deps.maskText(activeRewindHandoff.summary) : activeRewindHandoff.summary;
      systemSegments = appendSystemBlocks(systemSegments, 'context', [
        promptBlock('bot:rewind_handoff', 'compaction_summary', maskedHandoff),
      ]);
    }

    const {
      coalescedHistory,
      coalescedHistoryIdGroups,
      coalescedHistoryMaxSeqs,
      historyHasImages,
      hasTrailingUnansweredTurns,
    } = buildCoalescedBotHistory({
      botId: bot.id,
      // Avoid double-injecting prior turns when `<rewind_handoff>` already encapsulates surviving pre-rewind context.
      selectedMessages: activeRewindHandoff ? [] : selectedHistory.history,
      attachments,
      answeredMessageIds,
      answeredRunIds,
      retainedUnansweredRuns,
      lastCompletedInteractiveSeq,
    });
    ({ current, currentParts } = normalizeLeadingAssistantHistory({
      coalescedHistory,
      coalescedHistoryIdGroups,
      coalescedHistoryMaxSeqs,
      current,
      currentParts,
    }));
    const currentTurnHasImages =
      resolvedAttachments.hasImages || resolvedPriorRunImages.length > 0 || resolvedTrailingSteerImages.length > 0;
    const hasImages = currentTurnHasImages || historyHasImages;

    const memoryReadsAllowed = memoryAllowed && !nonOwnerRun && !isGroupChannel && !isNativeGroupChat;
    const promptMemoryReads: MemoryReadReceipt[] = memoryReadsAllowed
      ? buildPromptMemoryReadReceipts({
          store,
          botId: bot.id,
          targetIds:
            sessionMode === 'new_ephemeral' ||
            !watermark ||
            frozenResult?.freshlyFrozen === true ||
            !isMidSessionSameCompaction
              ? selectedMemoryIds
              : deltaMemoryIds,
          essentialPool,
        })
      : [];

    const syncSnapshot: SessionSyncWatermark = {
      memoryEpoch: memoryAllowed ? remembered.epoch : watermark?.memoryEpoch,
      memoryDate: memoryAllowed ? localToday : watermark?.memoryDate,
      compactionId: compactionKey,
      snapshotAnchorKey,
      rosterFingerprint: workspaceRoster.fingerprint,
      profileVersion: profileAllowed ? (userProfile?.version ?? 0) : watermark?.profileVersion,
      lastDelegationSeq: recentDelegations.at(-1)?.seq ?? watermark?.lastDelegationSeq ?? 0,
      lastSchedulePushSeq: latestMirroredSchedulePushSeq(prior, watermark?.lastSchedulePushSeq),
      capabilityFingerprint: capabilitySnapshot.fingerprint,
      workspaceDocDigest: frozenWorkspaceDoc.currentDigest,
    };

    return {
      messages: [
        { role: 'system', content: renderSystemSegments(systemSegments) },
        ...coalescedHistory,
        { role: 'user', content: current, ...(currentParts ? { parts: currentParts } : {}) },
      ],
      systemSegments,
      selection: activeSelection,
      sessionMode,
      sessionRef: isInternalReflection ? (run.request.target.reviewId ?? session.id) : session.id,
      contextFingerprint: computeBotContextFingerprint({
        botId: bot.id,
        version: bot.version,
        historyEpoch: bot.historyEpoch,
        sessionHistoryEpoch: session.historyEpoch ?? 0,
        compactionId: compaction?.id,
        planMode: session.planMode === true,
        nonOwner: nonOwnerRun || isGroupChannel,
        principalScope: isGroupChannel
          ? 'group'
          : callerPolicy?.id && callerPolicy.id !== 'owner'
            ? callerPolicy.id
            : nonOwnerRun
              ? typeof run.request.origin?.principalId === 'string' &&
                run.request.origin.principalId.trim() &&
                run.request.origin.principalId.trim() !== 'owner'
                ? run.request.origin.principalId.trim()
                : 'non_owner'
              : undefined,
      }),
      metadata: {
        botId: bot.id,
        botVersion: bot.version,
        historyEpoch: bot.historyEpoch,
        sessionHistoryEpoch: session.historyEpoch ?? 0,
        ...(historyScope !== 'none' ? { compactionId: compaction?.id ?? null } : {}),
        ...(isOwnerInteractive1on1 && sessionMode === 'resume_owned' && historyScope !== 'none'
          ? {
              autoCompactPolicy: {
                threshold: bot.autoCompactThreshold ?? 0.8,
                allowExtendedContextWindow: bot.allowExtendedContextWindow === true,
              },
            }
          : {}),
        ...(selectedHistory.summary ? { fallbackCompactionSummary: selectedHistory.summary } : {}),
        sessionId: session.id,
        handoffSystem,
        userMessageId: ownMessage?.id,
        ...(ownMessage ? { userMessageSeq: Math.max(ownMessage.seq, ...sameRunTrailingSteers.map((m) => m.seq)) } : {}),
        ...(sameRunTrailingSteers.length > 0
          ? { includedSteerMessageIds: sameRunTrailingSteers.map((m) => m.id) }
          : {}),
        historyIds: coalescedHistoryIdGroups.map((group) => group[group.length - 1]!),
        historyIdGroups: coalescedHistoryIdGroups,
        historyMaxSeqs: coalescedHistoryMaxSeqs,
        memoryIds: selectedMemoryIds,
        memoryEpoch: remembered.epoch,
        ...(memoryReadsAllowed ? { memoryReadsAllowed: true } : {}),
        ...(promptMemoryReads.length > 0 ? { promptMemoryReads } : {}),
        syncSnapshot,
        ...(unreadDigests.length > 0 ? { consumedDigestIds: unreadDigests.map((row) => row.id) } : {}),
        ...(session.planMode === true ? { planMode: true } : {}),
        ...(effectiveWorkspacePath ? { workspacePath: effectiveWorkspacePath } : {}),
        ...(workspaceDoc
          ? {
              workspaceDocMeta: {
                fileName: workspaceDoc.fileName,
                ...(workspaceDoc.realPath ? { realPath: workspaceDoc.realPath } : {}),
              },
            }
          : {}),
        permissionPolicy: resolveEffectiveExecutorPolicy('bot', bot.permissionPolicy, run.request.origin),
        allowShell: bot.allowShell !== false,
        computerUseEnabled:
          !(run.request.origin?.kind === 'outbound_mcp' && run.request.origin?.disableComputerUse !== false) &&
          capabilitySnapshot.byId.computer_use?.ready === true,
        capabilityFingerprint: capabilitySnapshot.fingerprint,
        capabilitySnapshot,
        ...(nonOwnerRun ? { nonOwner: true } : {}),
        ...(dataRoot ? { dataRoot } : {}),
        // Web search is a foundational default-on capability for normal BOT runs
        // and disabled only for non-interactive follow-up evaluations.
        ...(run.request.trigger !== 'follow_up' ? { allowWebSearch: true } : {}),
        ...(shouldMarkExplicitModelSwitch({ run, isOwnerInteractive1on1, explicitSelection, session })
          ? { explicitModelSwitch: true }
          : {}),
        ...(isInteractiveBotMessage(run) &&
        isOwnerInteractive1on1 &&
        (explicitSelection?.kind === 'modelRoute' || explicitSelection?.kind === 'providerRoute')
          ? { explicitRouteSwitchEligible: true }
          : {}),
        ...(hasTrailingUnansweredTurns ? { hasTrailingUnansweredTurns: true } : {}),
        ...(activeRewindHandoff ? { rewindCrossEngineHandoff: true } : {}),
        ...(hasImages || currentTurnHasImages ? { hasImages: true, currentTurnHasImages } : {}),
        ...(runReadFilePaths.length ? { runReadFilePaths } : {}),
      },
    };
  }

  function settle(run: Run, prepared: PreparedRun | undefined): Partial<Run> | undefined {
    let runPatch: Partial<Run> | undefined;
    const patchRun = (patch: Partial<Run>) => {
      run = { ...run, ...patch };
      runPatch = { ...runPatch, ...patch };
    };
    clearEphemeralRunClientContext(run.id);
    const toolMemoryReads = consumeRunMemoryReads(run.id);
    const commitTurnContext = pendingTurnContextCommits.get(run.id);
    pendingTurnContextCommits.delete(run.id);
    const noUpdateStage = store.get<
      Item & { reason?: string; nextDigest?: string; innerJournal?: string; loopUpdates?: unknown[] }
    >(STORE_TABLES.flow_no_update_stage, run.id);
    if (noUpdateStage) store.remove(STORE_TABLES.flow_no_update_stage, run.id);
    const failureStage = consumeScheduleFailureStage(store, run.id);
    if (failureStage && (run.status === 'succeeded' || run.error === 'MODEL_TOOL_LOOP_DETECTED'))
      patchRun(buildScheduleReportedFailurePatch(run, failureStage.reason));
    const stagedAttachments = consumeRunDeliverableAttachments(store, run.id);
    const isManualTestRun = run.request.trigger === 'schedule_trial' || run.request.origin?.manualTest === true;
    const trig = run.request.trigger;
    const isAutomated = trig === 'schedule' || trig === 'proactive' || run.request.origin?.kind === 'webhook';
    const rawBareNoUpdate =
      run.status === 'succeeded' &&
      !isManualTestRun &&
      !run.uiBlocks?.length &&
      !stagedAttachments.length &&
      isQuietNoUpdateText(run.text, isAutomated && run.request.input?.silentByDefault === true);
    const quietTrailingLoop = !failureStage && isQuietTrailingToolLoop(run, Boolean(noUpdateStage));
    const rawNoUpdateSignal =
      (run.status === 'succeeded' &&
        ((Boolean(noUpdateStage) && isAutomated) || (rawBareNoUpdate && (trig === 'bot_message' || isAutomated)))) ||
      quietTrailingLoop;
    const { unattendedBlocked, browserAuthRequired, hasGuardrailNotice } = resolveSettledGuardrailNotices(
      store,
      run,
      rawNoUpdateSignal,
    );
    const recordScheduleGuard = () => {
      if (
        run.request.trigger === 'schedule' &&
        run.status === 'succeeded' &&
        typeof run.request.origin?.scheduleId === 'string' &&
        typeof run.request.origin?.preRunGuardFingerprint === 'string'
      ) {
        recordGuardBaseline(
          store,
          `schedule:${run.request.origin.scheduleId}`,
          run.request.origin.preRunGuardFingerprint,
        );
      }
    };
    if (hasGuardrailNotice) {
      patchRun({
        result: {
          ...(run.result ?? {}),
          ...(unattendedBlocked ? { unattendedBlocked } : {}),
          ...(browserAuthRequired ? { browserAuthRequired } : {}),
        },
      });
    } else if (rawNoUpdateSignal) {
      patchRun({
        ...(quietTrailingLoop
          ? {
              status: 'succeeded' as const,
              error: undefined,
              errorDetail: undefined,
              switchOffer: undefined,
              needsVerification: undefined,
              modelRetryAt: undefined,
            }
          : {}),
        result: {
          ...(run.result ?? {}),
          noUpdate: true,
          ...(noUpdateStage?.reason ? { noUpdateReason: noUpdateStage.reason } : {}),
          ...(noUpdateStage?.nextDigest ? { nextDigest: noUpdateStage.nextDigest } : {}),
          ...(noUpdateStage?.innerJournal ? { proactiveInnerJournal: noUpdateStage.innerJournal } : {}),
          ...(Array.isArray(noUpdateStage?.loopUpdates) && noUpdateStage.loopUpdates.length > 0
            ? { proactiveLoopUpdates: noUpdateStage.loopUpdates }
            : {}),
        },
      });
      onProactiveSettle?.(run);
      recordScheduleGuard();
      const silentSessionId = run.request.target.sessionId;
      if (silentSessionId) {
        const silentSession = store.get<Session>(STORE_TABLES.bot_sessions, silentSessionId);
        const silentBot =
          silentSession && silentSession.botId === run.request.executor.id
            ? store.get<Bot>(STORE_TABLES.bots, silentSession.botId)
            : undefined;
        if (
          silentSession &&
          silentBot &&
          !silentBot.archived &&
          shouldObserveSettledRunCompaction(run, prepared, silentSession)
        ) {
          observeAndMaybeCompact(silentBot, silentSession, run, prepared);
        } else {
          autoCompactor.sessionIdle(run.request.executor.id, silentSessionId);
        }
      }
      return runPatch;
    }

    const isInternalProactiveReflection = isInternalProactiveReflectionRun(run);
    const proactiveOutcome = onProactiveSettle?.(run, {
      hasDeliverableAttachments: stagedAttachments.length > 0,
    });
    if (proactiveOutcome?.runPatch) patchRun(proactiveOutcome.runPatch);
    if (isInternalProactiveReflection || (!hasGuardrailNotice && proactiveOutcome?.suppressChatMessage)) {
      if (run.status === 'succeeded') {
        patchRun({
          result: {
            ...(run.result ?? {}),
            ...(proactiveOutcome?.deferredToBriefing ? { deferredToBriefing: true } : { noUpdate: true }),
          },
        });
      }
      return runPatch;
    }
    if (proactiveOutcome?.feedbackBlock || proactiveOutcome?.urgent) {
      patchRun({
        ...(proactiveOutcome.feedbackBlock
          ? { uiBlocks: [...(run.uiBlocks ?? []), proactiveOutcome.feedbackBlock] }
          : {}),
        result: {
          ...(run.result ?? {}),
          proactiveEmitted: true,
          ...(proactiveOutcome.urgent ? { proactiveUrgent: true } : {}),
        },
      });
    }
    recordScheduleGuard();
    if (subagents.isEphemeralSubagentRun(run)) {
      subagents.settleEphemeralSubagentRun({ store, run, stagedAttachments, patchRun });
      return runPatch;
    }
    const sessionId = run.request.target.sessionId;
    let session = sessionId ? store.get<Session>(STORE_TABLES.bot_sessions, sessionId) : undefined;
    if (!session || session.botId !== run.request.executor.id || store.get(STORE_TABLES.messages, 'run:' + run.id))
      return runPatch;
    session = reconcileSessionRecoveryHintOnSettle(store, session, run);
    const messageId = prepared?.metadata?.userMessageId ?? run.request.input?.messageId;
    const isDelegationWakeup = run.request.origin?.delegationWakeup === true;
    const isWaitWake = run.request.origin?.kind === 'wait_wake';
    const completed =
      run.request.trigger === 'bot_message' &&
      run.status === 'succeeded' &&
      (typeof messageId === 'string' || isDelegationWakeup || isWaitWake);
    if (!run.text && !run.uiBlocks?.length && !stagedAttachments.length) {
      if (shouldObserveSettledRunCompaction(run, prepared, session)) {
        const bot = store.get<Bot>(STORE_TABLES.bots, session.botId);
        if (bot && !bot.archived) {
          observeAndMaybeCompact(bot, session, run, prepared);
        }
      }
      return runPatch;
    }
    const shouldMarkSessionUnread =
      (completed ||
        ((run.request.trigger === 'schedule' ||
          run.request.trigger === 'schedule_trial' ||
          run.request.trigger === 'proactive') &&
          (run.status === 'succeeded' || run.status === 'partial') &&
          session.purpose === 'chat')) &&
      run.result?.noUpdate !== true &&
      run.result?.deferredToBriefing !== true;
    const assistantMessageId = 'run:' + run.id;
    if (stagedAttachments.length && attachments) {
      for (const att of stagedAttachments) {
        attachments.updateMetadata(att.id, {
          sessionId: session.id,
          messageId: assistantMessageId,
          origin: att.origin ?? 'deliverable',
        });
      }
    }
    const triggerMeta = deriveMessageTriggerMeta(run.request);
    const canPersistMemoryReads =
      prepared?.metadata?.memoryReadsAllowed === true &&
      prepared?.metadata?.nonOwner !== true &&
      !isExternalGroupChannel(run) &&
      !isNativeGroupChatRun(run);
    const rawPromptMemoryReads = Array.isArray(prepared?.metadata?.promptMemoryReads)
      ? (prepared.metadata.promptMemoryReads as MemoryReadReceipt[])
      : [];
    const memoryReads = canPersistMemoryReads ? mergeMemoryReadReceipts(rawPromptMemoryReads, toolMemoryReads) : [];
    const writtenAssistant = writeMessage(session, 'assistant', run.text, {
      id: assistantMessageId,
      runId: run.id,
      userMessageId: typeof messageId === 'string' ? messageId : undefined,
      completedSeq: completed ? session.completedSeq + 1 : undefined,
      ...(run.uiBlocks?.length ? { uiBlocks: run.uiBlocks } : {}),
      ...(stagedAttachments.length ? { attachments: stagedAttachments } : {}),
      ...(triggerMeta ? { trigger: triggerMeta } : {}),
      ...(memoryReads.length > 0 ? { memoryReads } : {}),
    });
    if (completed || shouldMarkSessionUnread) {
      const freshSession = store.get<Session>(STORE_TABLES.bot_sessions, session.id) ?? session;
      const syncSnap = completed ? (prepared?.metadata?.syncSnapshot as SessionSyncWatermark | undefined) : undefined;
      const {
        syncWatermark: _legacySyncWatermark,
        pendingRewindHandoff: _consumedRewindHandoff,
        ...cleanSession
      } = freshSession;
      store.put<Session>(STORE_TABLES.bot_sessions, {
        ...(completed ? cleanSession : freshSession),
        lastAssistantMessageAt: Date.now(),
      });
      if (completed) {
        if (commitTurnContext) commitTurnContext(syncSnap);
        else if (syncSnap && typeof syncSnap === 'object') turnContextSessions.setSyncWatermark(session.id, syncSnap);
        const consumedDigestIds = prepared?.metadata?.consumedDigestIds;
        if (Array.isArray(consumedDigestIds) && consumedDigestIds.length > 0) {
          scheduleDigests.markScheduleDigestsConsumed(
            consumedDigestIds.filter((v): v is string => typeof v === 'string'),
          );
        }
        const bot = store.get<Bot>(STORE_TABLES.bots, session.botId);
        if (bot && !bot.archived) {
          const dispatchedWarm = prepared?.metadata?.__dispatchedWarmSnapshot as
            | {
                connectionId?: string;
                modelId?: string;
                routeId?: string;
                routeVersion?: number;
                routeModelKey?: string;
                promptCacheKey?: string;
                systemSegments?: SystemSegments;
                tools?: ToolDefinition[];
                sentMessages?: Array<{ role: 'user' | 'assistant'; content: string; parts?: PromptPart[] }>;
                capturedAt?: number;
              }
            | undefined;
          if (
            dispatchedWarm?.systemSegments &&
            prepared?.metadata?.nonOwner !== true &&
            freshSession.visibility !== 'shared'
          ) {
            const compactionId =
              typeof prepared?.metadata?.compactionId === 'string' && prepared.metadata.compactionId
                ? prepared.metadata.compactionId
                : 'root';
            const historyMaxSeqs = Array.isArray(prepared?.metadata?.historyMaxSeqs)
              ? (prepared.metadata.historyMaxSeqs as unknown[]).filter(
                  (v): v is number => typeof v === 'number' && Number.isFinite(v),
                )
              : undefined;
            const userMessageSeq =
              typeof prepared?.metadata?.userMessageSeq === 'number' ? prepared.metadata.userMessageSeq : undefined;
            const includedSteerIds = new Set(
              Array.isArray(prepared?.metadata?.includedSteerMessageIds)
                ? (prepared.metadata.includedSteerMessageIds as unknown[]).filter(
                    (v): v is string => typeof v === 'string',
                  )
                : [],
            );
            const midRunSteered = sessionMessages(freshSession.botId, freshSession.id).filter(
              (msg) =>
                msg.role === 'user' &&
                (msg.steered === true || Boolean(msg.answeredAttentionId)) &&
                msg.runId === run.id &&
                msg.seq < writtenAssistant.seq &&
                !includedSteerIds.has(msg.id),
            );
            let wireMessages:
              | Array<{ role: 'user' | 'assistant'; content: string; parts?: PromptPart[]; maxSeq?: number }>
              | undefined;
            if (
              Array.isArray(dispatchedWarm.sentMessages) &&
              historyMaxSeqs &&
              userMessageSeq !== undefined &&
              dispatchedWarm.sentMessages.length === historyMaxSeqs.length + 1
            ) {
              wireMessages = dispatchedWarm.sentMessages.map((msg, idx) => ({
                role: msg.role,
                content: msg.content,
                ...(msg.parts?.length ? { parts: msg.parts } : {}),
                maxSeq: idx < historyMaxSeqs.length ? historyMaxSeqs[idx]! : userMessageSeq,
              }));
              for (const steeredMsg of midRunSteered) {
                const steeredText = renderMentionDisplayText(steeredMsg.text);
                if (steeredText) {
                  wireMessages.push({
                    role: 'user',
                    content: steeredText,
                    maxSeq: steeredMsg.seq,
                  });
                }
              }
              if (run.text) {
                wireMessages.push({
                  role: 'assistant',
                  content: run.text,
                  maxSeq: writtenAssistant.seq,
                });
              }
            }
            autoCompactor.recordWarmPrefixSnapshot(freshSession.id, {
              botId: bot.id,
              compactionId,
              ...(dispatchedWarm.connectionId ? { connectionId: dispatchedWarm.connectionId } : {}),
              ...(dispatchedWarm.modelId ? { modelId: dispatchedWarm.modelId } : {}),
              ...(dispatchedWarm.routeId ? { routeId: dispatchedWarm.routeId } : {}),
              ...(dispatchedWarm.routeVersion !== undefined ? { routeVersion: dispatchedWarm.routeVersion } : {}),
              ...(dispatchedWarm.routeModelKey ? { routeModelKey: dispatchedWarm.routeModelKey } : {}),
              ...(dispatchedWarm.promptCacheKey ? { promptCacheKey: dispatchedWarm.promptCacheKey } : {}),
              ...(midRunSteered.length > 0 ? { steerMutatedPrefix: true } : {}),
              systemSegments: dispatchedWarm.systemSegments,
              ...(dispatchedWarm.tools ? { tools: dispatchedWarm.tools } : {}),
              ...(wireMessages ? { messages: wireMessages } : {}),
              capturedAt: dispatchedWarm.capturedAt ?? Date.now(),
            });
          }
          observeAndMaybeCompact(bot, freshSession, run, prepared, writtenAssistant.seq);
          const settlePolicy = resolveEffectiveRunPolicy(aclStore, run);
          const isOwnerPrivateInteractive =
            !isDelegationWakeup &&
            !isWaitWake &&
            !isNonOwnerRun(run, settlePolicy) &&
            !isExternalGroupChannel(run) &&
            !isNativeGroupChatRun(run) &&
            !isNonOwnerChannelOrigin(run.request.origin) &&
            freshSession.purpose === 'chat' &&
            freshSession.visibility !== 'shared';
          onTurnSettled?.(bot.id, freshSession.id, { isOwnerPrivateInteractive });
        }
      } else if (shouldObserveSettledRunCompaction(run, prepared, freshSession)) {
        const bot = store.get<Bot>(STORE_TABLES.bots, freshSession.botId);
        if (bot && !bot.archived) {
          observeAndMaybeCompact(bot, freshSession, run, prepared, writtenAssistant.seq);
        }
      }
    }
    const scheduleId = run.request.origin?.scheduleId;
    const openItem = run.result?.openItem;
    if (
      (run.request.trigger === 'schedule' || run.request.trigger === 'schedule_trial') &&
      typeof scheduleId === 'string' &&
      run.status === 'succeeded'
    ) {
      const key = session.id + ':' + scheduleId;
      if (typeof openItem === 'string' && openItem.trim()) {
        store.put(STORE_TABLES.schedule_open_items, { id: key, text: openItem.slice(0, 4000), runId: run.id });
      } else if (openItem === null) store.remove(STORE_TABLES.schedule_open_items, key);
      if (run.request.trigger === 'schedule' && session.purpose === 'schedule' && run.text?.trim()) {
        scheduleDigests.appendScheduleDigest({
          botId: session.botId,
          scheduleId,
          title: session.title || 'Scheduled run',
          summary: run.text,
          runId: run.id,
        });
      }
    }
    return runPatch;
  }

  return { prepare, settle };
}
