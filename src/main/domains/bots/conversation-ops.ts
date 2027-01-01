import { STORE_TABLES } from '../../../shared/store-tables';
import type { ProjectRecord } from '../../../shared/projects';
import { isProjectPrivacyIsolated } from '../../policy/project-privacy';
import { isExecutorBoundToProject } from '../../policy/project-scope';
import { renderMentionDisplayText } from '@tidehand/composer-kit';
import { resolveUserMessagePlainDisplayText } from '@tidehand/remote-protocol';
import {
  HostError,
  type Data,
  type Item,
  type RewindCommitResult,
  type RewindPreview,
  type Runs,
  type Store,
} from '../../../shared/host';
import {
  canAccessBotMemory,
  canCallerMutateBotMemory,
  isMemoryStepLike,
  isOwnerPolicy,
  OWNER_PRINCIPAL_ID,
  type PrincipalAclPolicy,
  type RemoteAclStore,
} from '../../remote/acl';
import type { Attachments } from '../attachments';
import { DEFAULT_SESSION_TITLE, type SessionTitleSource } from '@tidehand/remote-protocol';
import { digest, id, optionalText, requestId, text } from '../common';
import { derivePlaceholderTitle, resolveForkLineageTitle } from '../session-title';
import { invalidateCompactions, latestCompaction } from '../context';
import type { TurnChanges } from '../turn-changes';
import { queryActiveRuns } from '../../storage/indexed-queries';
import { hasActiveRunForSession, queryMemoriesForBot } from '../../storage/domain-indexed-queries';
import { deleteVectorEmbeddingsForEntity } from '../../storage/vector-store';
import type { SemanticIndexer } from '../semantic-indexer';
import { isGenericOwnerPlaceholder, sanitizeMemberPromptDisplayName } from '../user-profile';
import { resolveLegacyMessageTrigger } from './session-history';
import {
  buildCrossEngineRewindHandoffSummary,
  inspectCrossEngineRewindBoundary,
  type PendingRewindHandoff,
} from './rewind-handoff';
import { sanitizeContextRefsInput, type Bot, type ConversationRequest, type Message, type Session } from './types';

export interface ConversationOpsDeps {
  store: Store;
  runs: Runs;
  getBot: (botId: string) => Bot;
  getActiveBot: (botId: string) => Bot;
  getSession: (botId: string, sessionId: string, requireActive?: boolean) => Session;
  sessionMessages: (botId: string, sessionId: string) => Message[];
  ensureNoActiveRunForSession: (sessionId: string) => void;
  invalidateSources: (botId: string, sourceIds: string[]) => void;
  previewMemoryRemoval?: (botId: string, sourceIds: string[]) => { memoryIds: string[]; candidateIds: string[] };
  attachments?: Attachments;
  turnChanges?: TurnChanges;
  aclStore?: RemoteAclStore;
  getUserProfile?: () => { version: number; displayName?: string; text: string };
  onSessionReset?: (sessionId: string, botId?: string) => void;
  onSessionChanged?: (botId: string, sessionId: string) => void;
  onEnforceSoftCap?: (
    botId: string,
    opts?: { projectId?: string; ownerPrincipalId?: string; excludeSessionIds?: ReadonlySet<string> },
  ) => void;
  semanticIndexer?: SemanticIndexer;
  maskText?: (text: string) => string;
  now?: () => number;
}

export function buildProjectScopeSessionFields(
  store: Store,
  ownership?: { ownerPrincipalId?: string; visibility?: 'private' | 'shared'; projectId?: string },
): { ownerPrincipalId: string; visibility: 'private' | 'shared'; projectId?: string; privacyIsolated?: true } {
  const ownerPrincipalId =
    typeof ownership?.ownerPrincipalId === 'string' && ownership.ownerPrincipalId.trim()
      ? ownership.ownerPrincipalId.trim()
      : OWNER_PRINCIPAL_ID;
  const visibility: 'private' | 'shared' = ownership?.visibility === 'shared' ? 'shared' : 'private';
  if (!ownership?.projectId) return { ownerPrincipalId, visibility };
  return isProjectPrivacyIsolated(store, ownership.projectId)
    ? { ownerPrincipalId, visibility, projectId: ownership.projectId, privacyIsolated: true }
    : { ownerPrincipalId, visibility, projectId: ownership.projectId };
}

export function resolveCallerOriginAndPolicy(
  input: Data,
  aclStore?: RemoteAclStore,
): { origin?: Data; principalId: string; policy?: PrincipalAclPolicy } {
  const origin =
    input.origin && typeof input.origin === 'object' && !Array.isArray(input.origin)
      ? (input.origin as Data)
      : undefined;
  const principalId =
    typeof origin?.principalId === 'string' && origin.principalId.trim()
      ? origin.principalId.trim()
      : OWNER_PRINCIPAL_ID;
  const policy = principalId !== OWNER_PRINCIPAL_ID ? aclStore?.resolvePolicy(principalId) : undefined;
  return { origin, principalId, policy };
}

export function bumpSessionHistoryEpoch(store: Store, session: Session, nowMs = Date.now()): Session {
  const next: Session = {
    ...session,
    historyEpoch: (session.historyEpoch ?? 0) + 1,
    historyResetAt: nowMs,
    updatedAt: nowMs,
  };
  delete next.syncWatermark;
  return store.put<Session>(STORE_TABLES.bot_sessions, next);
}

export function assertPreparedBotSessionValid(
  store: Store,
  bot: Bot,
  session: Session,
  prepared: { metadata?: Data },
): void {
  if (
    (prepared.metadata &&
      Object.hasOwn(prepared.metadata, 'sessionProjectId') &&
      prepared.metadata.sessionProjectId !== (session.projectId ?? null)) ||
    prepared.metadata?.botVersion !== bot.version ||
    prepared.metadata?.historyEpoch !== bot.historyEpoch ||
    (typeof prepared.metadata?.sessionHistoryEpoch === 'number' &&
      prepared.metadata.sessionHistoryEpoch !== (session.historyEpoch ?? 0))
  ) {
    throw new HostError('BOT_CONTEXT_CHANGED');
  }
  if (prepared.metadata && Object.hasOwn(prepared.metadata, 'compactionId')) {
    const preparedCompactionId =
      typeof prepared.metadata.compactionId === 'string' ? prepared.metadata.compactionId : null;
    const latestCompactionId = latestCompaction(store, bot.id, session.id)?.id ?? null;
    if (preparedCompactionId !== latestCompactionId) {
      throw new HostError('BOT_CONTEXT_CHANGED');
    }
  }
}

export function ensureNoActiveRunForBotSession(store: Store, sessionId: string): void {
  if (hasActiveRunForSession(store, sessionId)) throw new HostError('CONVERSATION_BUSY');
}

/**
 * Returns true when `(botId, sessionId)` already has a non-terminal BOT run that will
 * block a newly submitted turn in `runs.ts` (excluding `restorePaused` queued runs,
 * which `pump()` skips so fresh turns can start immediately).
 * Uses `queryActiveRuns` (`idx_records_runs_status_created`) to guarantee O(log N) lookup
 * with zero full-table scans regardless of historical run volume.
 */
export function hasBlockingRunForBotSession(store: Store, botId: string, sessionId: string): boolean {
  return queryActiveRuns(store).some(
    (run) =>
      run.request.executor.kind === 'bot' &&
      run.request.executor.id === botId &&
      run.request.target.sessionId === sessionId &&
      !(run.status === 'queued' && (run.restorePaused === true || run.userPaused === true)),
  );
}

export function formatConversationExportSlug(title: string): string {
  return (
    title
      .replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 48) || 'conversation'
  );
}

export function forkBotConversation(deps: ConversationOpsDeps, input: Data): Session {
  const { store, getActiveBot, getSession, sessionMessages } = deps;
  return store.transaction(() => {
    const botId = text(input.botId, 'botId', 200);
    const sourceSessionId = text(input.sessionId, 'sessionId', 200);
    const fromMessageId = text(input.fromMessageId, 'fromMessageId', 200);
    getActiveBot(botId);
    const source = getSession(botId, sourceSessionId);
    const messages = sessionMessages(botId, sourceSessionId);
    const target = messages.find((msg) => msg.id === fromMessageId);
    if (!target) throw new HostError('MESSAGE_NOT_FOUND');

    const explicitTitle = optionalText(input.title, 'title', 120);
    const sameBotTitles = store
      .list<Session>(STORE_TABLES.bot_sessions)
      .filter((row) => row.botId === botId)
      .map((row) => row.title);
    const title =
      explicitTitle ?? resolveForkLineageTitle(source.title, source.titleSource, sameBotTitles, DEFAULT_SESSION_TITLE);
    const titleSource: SessionTitleSource = explicitTitle ? 'user' : 'fork_default';
    const now = Date.now();
    const slice = messages.filter((msg) => msg.seq <= target.seq);
    const forkedId = id();
    const idMap = new Map<string, string>();
    const seqMap = new Map<number, number>();
    const runIdMap = new Map<string, string>();
    let completedSeq = 0;
    let nextSeq = 1;

    const { principalId: forkOwner, policy: forkPolicy } = resolveCallerOriginAndPolicy(input, deps.aclStore);
    const canCopyMemoryReads = !forkPolicy || canAccessBotMemory(forkPolicy, botId);

    for (const msg of slice) {
      const clonedId = id();
      idMap.set(msg.id, clonedId);
      seqMap.set(msg.seq, nextSeq);
      const mappedReplyTo = msg.replyToMessageId ? idMap.get(msg.replyToMessageId) : undefined;
      const mappedUserMsg = msg.userMessageId ? idMap.get(msg.userMessageId) : undefined;
      const mappedRunId = msg.runId
        ? (runIdMap.get(msg.runId) ??
          (() => {
            const nextRunId = `fork:${forkedId}:${runIdMap.size + 1}`;
            runIdMap.set(msg.runId!, nextRunId);
            return nextRunId;
          })())
        : undefined;
      const nextCompleted = msg.completedSeq !== undefined ? ++completedSeq : undefined;
      const preservedTrigger = resolveLegacyMessageTrigger(store, msg);
      store.put<Message>(STORE_TABLES.messages, {
        id: clonedId,
        botId,
        sessionId: forkedId,
        seq: nextSeq,
        role: msg.role,
        text: msg.text,
        createdAt: msg.createdAt,
        ...(mappedRunId ? { runId: mappedRunId } : {}),
        ...(msg.steered ? { steered: true } : {}),
        ...(msg.answeredAttentionId ? { answeredAttentionId: msg.answeredAttentionId } : {}),
        ...(nextCompleted !== undefined ? { completedSeq: nextCompleted } : {}),
        ...(mappedUserMsg ? { userMessageId: mappedUserMsg } : {}),
        ...(msg.attachments?.length ? { attachments: msg.attachments } : {}),
        ...(msg.location && source.visibility !== 'shared' ? { location: msg.location } : {}),
        ...(msg.cardAction ? { cardAction: msg.cardAction } : {}),
        ...(mappedReplyTo ? { replyToMessageId: mappedReplyTo, replyPreview: msg.replyPreview } : {}),
        ...(msg.uiBlocks?.length ? { uiBlocks: msg.uiBlocks } : {}),
        ...(msg.kind ? { kind: msg.kind } : {}),
        ...(preservedTrigger ? { trigger: preservedTrigger } : {}),
        ...(canCopyMemoryReads && msg.memoryReads?.length ? { memoryReads: msg.memoryReads } : {}),
        ...(msg.compaction
          ? {
              compaction: {
                ...msg.compaction,
                coveredUntilSeq: seqMap.get(msg.compaction.coveredUntilSeq) ?? nextSeq - 1,
              },
            }
          : {}),
      });
      nextSeq++;
    }

    const priorCompaction = latestCompaction(store, botId, sourceSessionId);
    if (priorCompaction && priorCompaction.coveredUntilSeq <= target.seq) {
      const mappedBoundary = seqMap.get(priorCompaction.coveredUntilSeq) ?? 0;
      if (mappedBoundary > 0) {
        store.put(STORE_TABLES.session_compactions, {
          ...priorCompaction,
          id: id(),
          sessionId: forkedId,
          coveredUntilSeq: mappedBoundary,
          sourceIds: [
            forkedId,
            ...priorCompaction.sourceIds.map((ref) => idMap.get(ref)).filter((v): v is string => !!v),
          ],
          createdAt: now,
        });
      }
    }

    const inheritedProject = (() => {
      if (!source.projectId) return undefined;
      const prj = store.get<ProjectRecord>(STORE_TABLES.projects, source.projectId);
      if (!prj || prj.archived || !isExecutorBoundToProject(prj, 'bot', botId)) return undefined;
      return prj;
    })();
    const inheritedProjectId = inheritedProject?.id;
    const sourceWasIsolated = source.privacyIsolated === true || isProjectPrivacyIsolated(store, source.projectId);
    if (sourceWasIsolated && !inheritedProjectId) {
      throw new HostError('RESOURCE_OUT_OF_SCOPE');
    }
    const inheritedPrivacyIsolated = inheritedProject?.privacyIsolated === true || sourceWasIsolated;

    const created = store.put<Session>(STORE_TABLES.bot_sessions, {
      id: forkedId,
      version: 1,
      botId,
      ...(inheritedProjectId ? { projectId: inheritedProjectId } : {}),
      ...(inheritedPrivacyIsolated ? { privacyIsolated: true } : {}),
      title,
      titleSource,
      purpose: 'chat',
      ownerPrincipalId: forkOwner,
      visibility: 'private',
      forkedFromSessionId: sourceSessionId,
      forkedFromMessageId: fromMessageId,
      archived: false,
      createdAt: now,
      updatedAt: now,
      nextSeq,
      completedSeq,
    });
    deps.onEnforceSoftCap?.(botId, {
      projectId: inheritedProjectId,
      ownerPrincipalId: forkOwner,
      excludeSessionIds: new Set([sourceSessionId, created.id]),
    });
    return created;
  });
}

export function exportBotConversationMarkdown(deps: ConversationOpsDeps, input: Data) {
  const { runs, getBot, getSession, sessionMessages, getUserProfile, aclStore } = deps;
  const botId = text(input.botId, 'botId', 200);
  const sessionId = text(input.sessionId, 'sessionId', 200);
  const includeSteps = input.includeSteps === true;
  const bot = getBot(botId);
  const session = getSession(botId, sessionId);
  const messages = sessionMessages(botId, sessionId);
  const lines: string[] = [
    `# ${session.title}`,
    '',
    `- **BOT**: ${bot.name}`,
    `- **Exported**: ${new Date().toISOString()}`,
    ...(session.forkedFromSessionId ? [`- **Forked from session**: \`${session.forkedFromSessionId}\``] : []),
    '',
    '---',
    '',
  ];
  const callerOrigin =
    input.origin && typeof input.origin === 'object' ? (input.origin as { principalId?: unknown }) : undefined;
  const callerPrincipalId =
    typeof callerOrigin?.principalId === 'string' && callerOrigin.principalId.trim()
      ? callerOrigin.principalId.trim()
      : undefined;
  const isNonOwnerCaller = Boolean(callerPrincipalId && callerPrincipalId !== OWNER_PRINCIPAL_ID);
  const isOwnerSession = !session.ownerPrincipalId || session.ownerPrincipalId === OWNER_PRINCIPAL_ID;
  const ownerExportName = isOwnerSession
    ? isNonOwnerCaller
      ? 'User'
      : (() => {
          const safeName = sanitizeMemberPromptDisplayName(getUserProfile?.()?.displayName);
          return safeName && !isGenericOwnerPlaceholder(safeName) ? safeName : 'User';
        })()
    : sanitizeMemberPromptDisplayName(aclStore?.resolvePolicy(session.ownerPrincipalId).displayName) || 'User';

  const { policy: callerPolicy } = resolveCallerOriginAndPolicy(input, aclStore);
  const canIncludeMemorySteps = isNonOwnerCaller
    ? Boolean(callerPolicy && canAccessBotMemory(callerPolicy, botId))
    : session.visibility !== 'shared' || input.includeMemory === true;

  for (const msg of messages) {
    if (msg.kind === 'compaction') {
      lines.push(
        `> *Context compacted (${msg.compaction?.beforeTokens ?? 0} → ${msg.compaction?.afterTokens ?? 0} tokens)*`,
        '',
      );
      continue;
    }
    const speaker = msg.role === 'user' ? ownerExportName : msg.role === 'assistant' ? bot.name : 'System';
    lines.push(`## ${speaker} (${new Date(msg.createdAt).toLocaleString()})`, '');
    if (msg.attachments?.length) {
      lines.push(`*Attachments*: ${msg.attachments.map((a) => `\`${a.name}\``).join(', ')}`, '');
    }
    if (msg.location && session.visibility !== 'shared') {
      lines.push(`*Location*: ${msg.location.label}`, '');
    }
    if (includeSteps && msg.runId) {
      const run = runs.get(msg.runId);
      if (run?.reasoning) {
        lines.push('<details><summary>Reasoning</summary>', '', run.reasoning, '', '</details>', '');
      }
      if (run?.steps?.length) {
        lines.push(
          '**Steps**:',
          ...run.steps.map(
            (s) => `- [${s.status}] ${!canIncludeMemorySteps && isMemoryStepLike(s) ? 'Memory' : s.label}`,
          ),
          '',
        );
      }
    }
    lines.push(renderMentionDisplayText(resolveUserMessagePlainDisplayText(msg)), '');
  }

  return {
    fileName: `${formatConversationExportSlug(session.title)}.md`,
    markdown: lines.join('\n'),
  };
}

export function previewBotConversationRewind(deps: ConversationOpsDeps, input: Data): RewindPreview {
  const {
    store,
    runs,
    getActiveBot,
    getSession,
    ensureNoActiveRunForSession,
    sessionMessages,
    turnChanges,
    previewMemoryRemoval,
  } = deps;
  const botId = text(input.botId, 'botId', 200);
  const sessionId = text(input.sessionId, 'sessionId', 200);
  const targetMessageId = text(input.targetMessageId ?? input.messageId, 'targetMessageId', 200);
  const bot = getActiveBot(botId);
  const session = getSession(botId, sessionId, true);
  ensureNoActiveRunForSession(sessionId);
  const messages = sessionMessages(botId, sessionId);
  const target = messages.find((msg) => msg.id === targetMessageId);
  if (!target) throw new HostError('MESSAGE_NOT_FOUND');
  if (target.role !== 'user') throw new HostError('REWIND_TARGET_MUST_BE_USER_MESSAGE');

  const toRemove = messages.filter((msg) => msg.seq >= target.seq);
  const removedIds = toRemove.map((msg) => msg.id);
  const removedSet = new Set(removedIds);
  const filePreview = turnChanges
    ? turnChanges.previewRewindFiles(botId, sessionId, removedSet)
    : { affectedChangeSets: [], filesToRevert: [], hasConflicts: false };
  const { policy: previewPolicy } = resolveCallerOriginAndPolicy(input, deps.aclStore);
  const canMutateMemory = canCallerMutateBotMemory(previewPolicy, botId);
  const memoryPreview =
    canMutateMemory && previewMemoryRemoval
      ? previewMemoryRemoval(botId, removedIds)
      : { memoryIds: [], candidateIds: [] };
  const crossEngineRewind = inspectCrossEngineRewindBoundary({
    store,
    runs,
    bot,
    session,
    messages,
    targetSeq: target.seq,
  });

  return {
    botId,
    sessionId,
    targetMessageId: target.id,
    targetMessageSeq: target.seq,
    targetMessageText: target.text,
    removedMessageCount: toRemove.length,
    removedUserTurns: toRemove.filter((msg) => msg.role === 'user').length,
    affectedChangeSets: filePreview.affectedChangeSets,
    filesToRevert: filePreview.filesToRevert,
    hasConflicts: filePreview.hasConflicts,
    affectedMemoryIds: memoryPreview.memoryIds,
    affectedCandidateIds: memoryPreview.candidateIds,
    ...(crossEngineRewind.crossed ? { crossEngineRewind } : {}),
  } satisfies RewindPreview;
}

export async function commitBotConversationRewind(deps: ConversationOpsDeps, input: Data): Promise<RewindCommitResult> {
  const {
    store,
    getActiveBot,
    getSession,
    ensureNoActiveRunForSession,
    sessionMessages,
    invalidateSources,
    previewMemoryRemoval,
    turnChanges,
  } = deps;
  const botId = text(input.botId, 'botId', 200);
  const sessionId = text(input.sessionId, 'sessionId', 200);
  const targetMessageId = text(input.targetMessageId ?? input.messageId, 'targetMessageId', 200);
  const restoreFiles = input.restoreFiles !== false;
  getActiveBot(botId);
  getSession(botId, sessionId, true);
  ensureNoActiveRunForSession(sessionId);

  const initialMessages = sessionMessages(botId, sessionId);
  const target = initialMessages.find((msg) => msg.id === targetMessageId);
  if (!target) throw new HostError('MESSAGE_NOT_FOUND');
  if (target.role !== 'user') throw new HostError('REWIND_TARGET_MUST_BE_USER_MESSAGE');
  const toRemove = initialMessages.filter((msg) => msg.seq >= target.seq);
  const removedIds = toRemove.map((msg) => msg.id);
  const removedSet = new Set(removedIds);

  // Revert workspace files first (outside SQLite transaction) with awaited pre-rollback safety snapshot.
  const fileOutcome =
    restoreFiles && turnChanges
      ? await turnChanges.revertForRewind(botId, sessionId, removedSet)
      : { revertedChangeSetCount: 0, revertedFileCount: 0, preRollbackSnapshotId: undefined };

  const committed = store.transaction(() => {
    ensureNoActiveRunForSession(sessionId);
    const bot = getActiveBot(botId);
    const session = getSession(botId, sessionId, true);
    const currentMessages = sessionMessages(botId, sessionId);
    const currentRemove = currentMessages.filter((msg) => msg.seq >= target.seq);
    const currentIds = currentRemove.map((msg) => msg.id);
    const currentSet = new Set(currentIds);
    const crossEngineRewind = inspectCrossEngineRewindBoundary({
      store,
      runs: deps.runs,
      bot,
      session,
      messages: currentMessages,
      targetSeq: target.seq,
    });
    const { policy: rewindPolicy } = resolveCallerOriginAndPolicy(input, deps.aclStore);
    const canMutateMemory = canCallerMutateBotMemory(rewindPolicy, botId);
    const memPreview =
      canMutateMemory && previewMemoryRemoval
        ? previewMemoryRemoval(botId, currentIds)
        : { memoryIds: [], candidateIds: [] };

    if (canMutateMemory) {
      invalidateSources(botId, currentIds);
    }
    invalidateCompactions(store, botId, currentIds);
    turnChanges?.removeForMessages(botId, sessionId, currentSet);
    for (const msg of currentRemove) {
      store.remove(STORE_TABLES.messages, msg.id);
      deleteVectorEmbeddingsForEntity(store, 'message', botId, msg.id);
    }

    const remaining = currentMessages.filter((msg) => msg.seq < target.seq);
    const maxSeq = remaining.at(-1)?.seq ?? 0;
    const maxCompleted = remaining.reduce((max, msg) => Math.max(max, msg.completedSeq ?? 0), 0);
    const resetAt = deps.now?.() ?? Date.now();
    const nextHistoryEpoch = (session.historyEpoch ?? 0) + 1;
    const survivingCompaction = latestCompaction(store, botId, sessionId);
    const handoffSummary =
      crossEngineRewind.crossed && remaining.length > 0
        ? buildCrossEngineRewindHandoffSummary({
            remainingMessages: remaining,
            priorCompaction: survivingCompaction,
            previousHarness: crossEngineRewind.previousHarness,
            activeHarness: crossEngineRewind.activeHarness,
            maskText: deps.maskText,
          })
        : undefined;
    const pendingRewindHandoff: PendingRewindHandoff | undefined = handoffSummary
      ? {
          historyEpoch: nextHistoryEpoch,
          summary: handoffSummary,
          ...(crossEngineRewind.previousHarness ? { previousHarness: crossEngineRewind.previousHarness } : {}),
          ...(crossEngineRewind.activeHarness ? { activeHarness: crossEngineRewind.activeHarness } : {}),
          priorTurnCount: crossEngineRewind.priorTurnCount,
          createdAt: resetAt,
        }
      : undefined;
    const nextSession: Session = {
      ...session,
      nextSeq: maxSeq + 1,
      completedSeq: maxCompleted,
      historyEpoch: nextHistoryEpoch,
      historyResetAt: resetAt,
      updatedAt: resetAt,
      ...(pendingRewindHandoff ? { pendingRewindHandoff } : {}),
    };
    if (!pendingRewindHandoff) delete nextSession.pendingRewindHandoff;
    delete nextSession.syncWatermark;
    store.put<Session>(STORE_TABLES.bot_sessions, nextSession);
    deps.onSessionReset?.(sessionId, botId);

    return {
      sessionId,
      targetMessageId: target.id,
      targetMessageText: target.text,
      removedMessageCount: currentRemove.length,
      revertedChangeSetCount: fileOutcome.revertedChangeSetCount,
      revertedFileCount: fileOutcome.revertedFileCount,
      invalidatedMemoryCount: memPreview.memoryIds.length,
      ...(fileOutcome.preRollbackSnapshotId ? { preRollbackSnapshotId: fileOutcome.preRollbackSnapshotId } : {}),
      ...(crossEngineRewind.crossed ? { crossEngineRewind } : {}),
    } satisfies RewindCommitResult;
  });
  deps.onSessionChanged?.(botId, sessionId);
  return committed;
}

export function previewBotConversationDeletion(
  deps: Pick<ConversationOpsDeps, 'store' | 'getSession' | 'sessionMessages' | 'aclStore'>,
  input: Data,
) {
  const row = deps.getSession(text(input.botId, 'botId', 200), text(input.sessionId, 'sessionId', 200));
  const sources = new Set([row.id, ...deps.sessionMessages(row.botId, row.id).map((message) => message.id)]);
  const { policy: callerPolicy } = resolveCallerOriginAndPolicy(input, deps.aclStore);
  const isNonOwner = Boolean(callerPolicy && !isOwnerPolicy(callerPolicy));
  const includeMemories = !isNonOwner || canCallerMutateBotMemory(callerPolicy, row.botId);
  const includeSchedules = !isNonOwner || callerPolicy?.flows.canToggleSchedules === true;
  const memories = includeMemories
    ? queryMemoriesForBot<Item & { botId?: string; sourceRefs?: string[] }>(deps.store, row.botId).filter(
        (item) => Array.isArray(item.sourceRefs) && item.sourceRefs.some((ref) => sources.has(ref)),
      )
    : [];
  const schedules = includeSchedules
    ? deps.store.list(STORE_TABLES.schedules).filter((item) => item.sessionId === row.id)
    : [];
  return {
    sessionId: row.id,
    version: row.version,
    messages: sources.size - 1,
    memoryIds: memories.map((item) => item.id),
    scheduleIds: schedules.map((item) => item.id),
  };
}

export function deleteBotConversationMessage(deps: ConversationOpsDeps, input: Data) {
  const { store, getActiveBot, getSession, ensureNoActiveRunForSession, invalidateSources } = deps;
  const botId = text(input.botId, 'botId', 200);
  const sessionId = text(input.sessionId, 'sessionId', 200);
  const deleted = store.transaction(() => {
    const messageId = text(input.messageId, 'messageId', 200);
    getActiveBot(botId);
    const session = getSession(botId, sessionId, true);
    ensureNoActiveRunForSession(sessionId);
    const target = store.get<Message>(STORE_TABLES.messages, messageId);
    if (!target || target.botId !== botId || target.sessionId !== sessionId) throw new HostError('MESSAGE_NOT_FOUND');
    const { policy } = resolveCallerOriginAndPolicy(input, deps.aclStore);
    if (canCallerMutateBotMemory(policy, botId)) {
      invalidateSources(botId, [messageId]);
    }
    invalidateCompactions(store, botId, [messageId]);
    store.remove(STORE_TABLES.messages, messageId);
    deleteVectorEmbeddingsForEntity(store, 'message', botId, messageId);
    bumpSessionHistoryEpoch(store, session, deps.now?.() ?? Date.now());
    deps.onSessionReset?.(sessionId, botId);
    return { messageId };
  });
  deps.onSessionChanged?.(botId, sessionId);
  return deleted;
}

export function editAndResendBotConversation(deps: ConversationOpsDeps, input: Data) {
  const { store, runs, getActiveBot, getSession, sessionMessages, ensureNoActiveRunForSession, invalidateSources } =
    deps;
  const botId = text(input.botId, 'botId', 200);
  const sessionId = text(input.sessionId, 'sessionId', 200);
  let replayed = false;
  const committed = store.transaction(() => {
    const messageId = text(input.messageId, 'messageId', 200);
    const rawNextText = optionalText(input.text, 'text');
    const key = requestId(input);
    const receiptId = `edit:${botId}:${key}`;
    const normalizedAttachmentIds = Array.isArray(input.attachmentIds)
      ? input.attachmentIds.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      : undefined;
    const hasExplicitContextRefs = Object.hasOwn(input, 'contextRefs');
    const explicitContextRefs = hasExplicitContextRefs ? sanitizeContextRefsInput(input.contextRefs) : undefined;
    const fingerprint = digest({
      sessionId,
      messageId,
      nextText: rawNextText ?? null,
      attachmentIds: normalizedAttachmentIds ?? null,
      ...(hasExplicitContextRefs ? { contextRefs: explicitContextRefs } : {}),
    });
    const previous = store.get<ConversationRequest & { truncatedCount?: number }>(
      STORE_TABLES.conversation_requests,
      receiptId,
    );
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw new HostError('REQUEST_CONFLICT');
      replayed = true;
      return {
        sessionId: previous.sessionId,
        messageId: previous.messageId,
        runId: previous.runId,
        truncatedCount: previous.truncatedCount ?? 0,
      };
    }

    const bot = getActiveBot(botId);
    const session = getSession(botId, sessionId, true);
    ensureNoActiveRunForSession(sessionId);
    const messages = sessionMessages(botId, sessionId);
    const targetUser = messages.find((msg) => msg.id === messageId && msg.role === 'user');
    if (!targetUser) throw new HostError('MESSAGE_NOT_FOUND');
    const crossEngineRewind = inspectCrossEngineRewindBoundary({
      store,
      runs,
      bot,
      session,
      messages,
      targetSeq: targetUser.seq,
    });

    const previousRun = targetUser.runId ? runs.get(targetUser.runId) : undefined;
    const preserveOnboardingTextOnly =
      previousRun?.request.origin?.onboardingTextOnly === true && session.completedSeq === 0;
    const effectiveContextRefs = preserveOnboardingTextOnly
      ? []
      : explicitContextRefs !== undefined
        ? explicitContextRefs
        : sanitizeContextRefsInput(previousRun?.request.input?.contextRefs);
    const attachmentIds = preserveOnboardingTextOnly
      ? []
      : (normalizedAttachmentIds ?? targetUser.attachments?.map((a) => a.id) ?? []);
    const preservedLocation =
      !preserveOnboardingTextOnly && session.visibility !== 'shared' ? targetUser.location : undefined;
    if (!rawNextText && !attachmentIds.length && !effectiveContextRefs.length && !preservedLocation) {
      throw new HostError('INVALID_FIELD', { field: 'text' });
    }
    const nextText =
      rawNextText ??
      (attachmentIds.length
        ? 'Please inspect the attached files.'
        : effectiveContextRefs.length
          ? 'Please inspect the referenced context.'
          : '');

    const { origin: editOrigin, policy: editPolicy } = resolveCallerOriginAndPolicy(input, deps.aclStore);
    const toRemove = messages.filter((msg) => msg.seq > targetUser.seq);
    const removedAssistantUserIds = new Set(
      toRemove
        .filter((msg) => msg.role === 'assistant' && typeof msg.userMessageId === 'string')
        .map((msg) => msg.userMessageId!),
    );
    const orphanedSteerPredecessors = messages.filter(
      (msg) =>
        msg.role === 'user' &&
        msg.seq < targetUser.seq &&
        !messages.some((other) => other.role === 'assistant' && other.seq > msg.seq && other.seq < targetUser.seq) &&
        ((targetUser.runId !== undefined && msg.runId === targetUser.runId) ||
          (targetUser.steered === true && removedAssistantUserIds.has(msg.id))),
    );
    const invalidated = [messageId, ...toRemove.map((msg) => msg.id)];
    if (canCallerMutateBotMemory(editPolicy, botId)) {
      invalidateSources(botId, invalidated);
    }
    invalidateCompactions(store, botId, invalidated);
    for (const msg of toRemove) {
      store.remove(STORE_TABLES.messages, msg.id);
      deleteVectorEmbeddingsForEntity(store, 'message', botId, msg.id);
    }

    const boundAttachments = preserveOnboardingTextOnly
      ? []
      : attachmentIds.length && deps.attachments
        ? deps.attachments.bindToSession(botId, sessionId, attachmentIds)
        : normalizedAttachmentIds !== undefined
          ? []
          : (targetUser.attachments ?? []);

    const run = runs.start({
      requestId: 'conversation:edit:' + botId + ':' + key,
      trigger: 'bot_message',
      executor: { kind: 'bot', id: botId },
      target: { sessionId },
      ...(preserveOnboardingTextOnly && previousRun?.request.modelOverride
        ? { modelOverride: previousRun.request.modelOverride }
        : {}),
      input: {
        text: nextText,
        messageId,
        ...(effectiveContextRefs.length ? { contextRefs: effectiveContextRefs } : {}),
        ...(targetUser.replyToMessageId
          ? { replyToMessageId: targetUser.replyToMessageId, replyPreview: targetUser.replyPreview }
          : {}),
      },
      ...(boundAttachments.length ? { inputRefs: boundAttachments.map((item) => item.id) } : {}),
      origin: {
        ...(editOrigin ?? {}),
        editedMessageId: messageId,
        ...(preserveOnboardingTextOnly ? { onboardingTextOnly: true } : {}),
      },
    });
    for (const pred of orphanedSteerPredecessors) {
      store.put<Message>(STORE_TABLES.messages, {
        ...pred,
        runId: run.id,
      });
    }
    const nextTargetUser: Message = {
      ...targetUser,
      text: nextText,
      runId: run.id,
    };
    delete nextTargetUser.steered;
    delete nextTargetUser.answeredAttentionId;
    delete nextTargetUser.cardAction;
    if (boundAttachments.length) {
      nextTargetUser.attachments = boundAttachments;
    } else {
      delete nextTargetUser.attachments;
    }
    if (!preservedLocation) {
      delete nextTargetUser.location;
    }
    store.put<Message>(STORE_TABLES.messages, nextTargetUser);
    const isFirstUserMessage = !messages.some((msg) => msg.role === 'user' && msg.seq < targetUser.seq);
    const sessionForEpoch =
      isFirstUserMessage && session.titleSource !== 'user' && session.titleSource !== 'system_sync'
        ? (() => {
            const derived = derivePlaceholderTitle({
              text: nextText,
              attachmentNames: boundAttachments.map((a) => a.name),
              locationLabel: preservedLocation?.label,
              referencedFileNames: effectiveContextRefs.map((r) => r.label),
              fallback: DEFAULT_SESSION_TITLE,
            });
            return {
              ...session,
              title: derived.title,
              titleSource: (derived.title === DEFAULT_SESSION_TITLE ? 'default' : 'placeholder') as SessionTitleSource,
            };
          })()
        : session;
    const nextHistoryEpoch = (sessionForEpoch.historyEpoch ?? 0) + 1;
    const remainingPrior = messages.filter((msg) => msg.seq < targetUser.seq);
    const survivingCompaction = latestCompaction(store, botId, sessionId);
    const resetAt = deps.now?.() ?? Date.now();
    const editHandoffSummary =
      crossEngineRewind.crossed && remainingPrior.length > 0
        ? buildCrossEngineRewindHandoffSummary({
            remainingMessages: remainingPrior,
            priorCompaction: survivingCompaction,
            previousHarness: crossEngineRewind.previousHarness,
            activeHarness: crossEngineRewind.activeHarness,
            maskText: deps.maskText,
          })
        : undefined;
    const pendingRewindHandoff: PendingRewindHandoff | undefined = editHandoffSummary
      ? {
          historyEpoch: nextHistoryEpoch,
          summary: editHandoffSummary,
          ...(crossEngineRewind.previousHarness ? { previousHarness: crossEngineRewind.previousHarness } : {}),
          ...(crossEngineRewind.activeHarness ? { activeHarness: crossEngineRewind.activeHarness } : {}),
          priorTurnCount: crossEngineRewind.priorTurnCount,
          createdAt: resetAt,
        }
      : undefined;
    const sessionWithHandoff: Session = {
      ...sessionForEpoch,
      ...(pendingRewindHandoff ? { pendingRewindHandoff } : {}),
    };
    if (!pendingRewindHandoff) delete sessionWithHandoff.pendingRewindHandoff;
    deps.semanticIndexer?.enqueueMessage(botId, nextTargetUser.id);
    bumpSessionHistoryEpoch(store, sessionWithHandoff, resetAt);
    deps.onSessionReset?.(sessionId, botId);
    const output = {
      sessionId,
      messageId,
      runId: run.id,
      truncatedCount: toRemove.length,
      ...(crossEngineRewind.crossed ? { crossEngineRewind } : {}),
    };
    store.put<ConversationRequest & { truncatedCount: number }>(STORE_TABLES.conversation_requests, {
      id: receiptId,
      fingerprint,
      ...output,
    });
    return output;
  });
  if (!replayed) {
    deps.onSessionChanged?.(botId, committed.sessionId);
  }
  return committed;
}
