import { HostError, type Data, type Item, type ModelSelection, type Run, type Store } from '../../../shared/host';
import type { ProjectRecord } from '../../../shared/projects';
import { STORE_TABLES } from '../../../shared/store-tables';
import type { TurnContextSection } from '../../context/turn-context';
import { savedDefaultSelection } from '../../models/settings';
import { findProjectForExecutor, isExecutorBoundToProject, isPathInExcludedSubdir } from '../../policy/project-scope';
import {
  filterAuthorizedGroupMembers,
  getBotGrantMode,
  getProjectConversationMode,
  getProjectExcludedSubdirs,
  getProjectGrantMode,
  isOwnerPolicy,
  isProjectReadable,
  type PrincipalAclPolicy,
} from '../../remote/acl';
import { queryRunsForGroupChat } from '../../storage/indexed-queries';
import type { Bot, Message, Session } from '../bots/types';
import { sanitizeContextRefsInput } from '../bots/types';
import { terminal } from '../common';
import { latestCompaction, resolveContextWindow } from '../context';
import { resolveGroupSessionLane } from '../group-chat-history';
import type { GroupChat, GroupMessage, GroupSession } from '../group-chat-types';
import {
  buildProjectRolloverHandoffSummary,
  evaluateProjectConversationRollover,
  evaluateProjectCrossTopicNudge,
  isProjectAutoRolloverEnabled,
} from './lifecycle';

export interface ProjectRolloverResult<TSession> {
  session: TSession;
  rolledOverFromSessionId?: string;
  rolloverReason?: 'daily_idle' | 'context_threshold';
}

export function resolveSessionProjectForCaller(
  store: Store,
  kind: 'bot' | 'group',
  entityId: string,
  sessionProjectId: string | undefined,
  callerPolicy?: PrincipalAclPolicy,
): ProjectRecord | undefined {
  const cleanId = typeof sessionProjectId === 'string' ? sessionProjectId.trim() : '';
  if (!cleanId) return undefined;
  const project = store.get<ProjectRecord>(STORE_TABLES.projects, cleanId);
  if (!project || project.archived) return undefined;
  if (!isExecutorBoundToProject(project, kind, entityId)) return undefined;
  if (
    callerPolicy &&
    !isOwnerPolicy(callerPolicy) &&
    !isProjectReadable(getProjectGrantMode(callerPolicy, project.id))
  ) {
    return undefined;
  }
  return project;
}

export function resolveLinkedProjectForCaller(
  store: Store,
  kind: 'bot' | 'group',
  entityId: string,
  callerPolicy?: PrincipalAclPolicy,
) {
  const project = findProjectForExecutor(store, kind, entityId);
  if (!project) return undefined;
  if (
    callerPolicy &&
    !isOwnerPolicy(callerPolicy) &&
    !isProjectReadable(getProjectGrantMode(callerPolicy, project.id))
  ) {
    return undefined;
  }
  return project;
}

/**
 * Validates an explicit `projectId` supplied to `conversations.create` or `groupChats.sessions.create`:
 * enforces existence, non-archived status, caller readability, target binding, and returns whether
 * shared session creation is allowed under the project's `conversationMode`.
 */
export function validateExplicitProjectSessionCreate(params: {
  store: Store;
  projectId?: string;
  targetKind: 'bot' | 'group';
  targetId: string;
  callerPolicy?: PrincipalAclPolicy;
  defaultCanCreateShared: boolean;
}): { projectId?: string; canCreateShared: boolean } {
  const { store, projectId, targetKind, targetId, callerPolicy, defaultCanCreateShared } = params;
  if (!projectId) return { canCreateShared: defaultCanCreateShared };
  const project = store.get<
    Item & { archived?: boolean; leadBotId?: string; memberBotIds?: string[]; groupChatIds?: string[] }
  >(STORE_TABLES.projects, projectId);
  const nonOwner = Boolean(callerPolicy && !isOwnerPolicy(callerPolicy));
  if (!project || project.archived || (nonOwner && !isProjectReadable(getProjectGrantMode(callerPolicy!, projectId)))) {
    throw new HostError('PROJECT_NOT_FOUND', { projectId });
  }
  const bound =
    targetKind === 'bot'
      ? project.leadBotId === targetId ||
        (Array.isArray(project.memberBotIds) && project.memberBotIds.includes(targetId))
      : Array.isArray(project.groupChatIds) && project.groupChatIds.includes(targetId);
  if (!bound) {
    throw new HostError('FORBIDDEN', {
      reason: targetKind === 'bot' ? 'BOT_NOT_BOUND_TO_PROJECT' : 'GROUP_NOT_BOUND_TO_PROJECT',
      projectId,
      ...(targetKind === 'bot' ? { botId: targetId } : { groupChatId: targetId }),
    });
  }
  return {
    projectId,
    canCreateShared: !nonOwner || getProjectConversationMode(callerPolicy!, projectId) === 'shared',
  };
}

export function resolveBotSessionCreateScope(
  store: Store,
  botId: string,
  projectId: string | undefined,
  requestedVisibility: unknown,
  callerPolicy: PrincipalAclPolicy | undefined,
): { projectId?: string; visibility: 'private' | 'shared' } {
  const checked = validateExplicitProjectSessionCreate({
    store,
    projectId,
    targetKind: 'bot',
    targetId: botId,
    callerPolicy,
    defaultCanCreateShared:
      !callerPolicy || isOwnerPolicy(callerPolicy) || getBotGrantMode(callerPolicy, botId) === 'chat_shared',
  });
  return {
    ...(checked.projectId ? { projectId: checked.projectId } : {}),
    visibility: requestedVisibility === 'shared' && checked.canCreateShared ? 'shared' : 'private',
  };
}

function filterReferencedPathsForCaller(
  rootPath: string,
  referencedRelPaths: readonly string[] | undefined,
  projectId: string,
  callerPolicy?: PrincipalAclPolicy,
): string[] | undefined {
  if (!referencedRelPaths || referencedRelPaths.length === 0) return referencedRelPaths as string[] | undefined;
  if (!callerPolicy || isOwnerPolicy(callerPolicy)) return [...referencedRelPaths];
  const excluded = getProjectExcludedSubdirs(callerPolicy, projectId);
  if (excluded.length === 0) return [...referencedRelPaths];
  return referencedRelPaths.filter((p) => !isPathInExcludedSubdir(rootPath, p, excluded));
}

function resolveRolledVisibility(
  projectId: string,
  candidateVisibility: 'private' | 'shared',
  callerPolicy?: PrincipalAclPolicy,
): 'private' | 'shared' {
  if (
    callerPolicy &&
    !isOwnerPolicy(callerPolicy) &&
    getProjectConversationMode(callerPolicy, projectId) === 'isolated'
  ) {
    return 'private';
  }
  return candidateVisibility;
}

/**
 * Evaluates and performs soft-handoff auto-rollover for a project-bound 1:1 BOT session.
 */
export function maybeAutoRolloverBotSession(params: {
  store: Store;
  bot: Bot;
  session: Session;
  input: Data;
  retry?: Run;
  replyToMessageId?: string;
  requestedSession?: string;
  callerPrincipalId: string;
  callerPolicy?: PrincipalAclPolicy;
  requestedVisibility: 'private' | 'shared';
  newSessionTitle: string;
  nowMs: number;
  dataRoot?: string;
  hasBlockingRun: boolean;
  sessionMessages: () => Message[];
  latestReportedTokens: () => number | undefined;
  createSession: (
    botId: string,
    title: string,
    purpose: Session['purpose'],
    purposeRef: string | undefined,
    ownership: {
      ownerPrincipalId?: string;
      visibility?: 'private' | 'shared';
      modelOverride?: ModelSelection;
      projectId?: string;
      rolloverFromSessionId?: string;
      handoffSummary?: string;
      titleSource?: import('@tidehand/remote-protocol').SessionTitleSource;
    },
  ) => Session;
  appendHandoffMessage: (botId: string, sessionId: string, summary: string) => unknown;
  reloadSession: (botId: string, sessionId: string) => Session;
}): ProjectRolloverResult<Session> {
  const { store, bot, session } = params;
  if (
    !params.requestedSession ||
    params.retry ||
    params.replyToMessageId ||
    params.input.disableAutoRollover === true ||
    session.purpose !== 'chat' ||
    params.hasBlockingRun
  ) {
    return { session };
  }

  const project = resolveSessionProjectForCaller(store, 'bot', bot.id, session.projectId, params.callerPolicy);
  if (!project || !isProjectAutoRolloverEnabled(project.rootPath)) {
    return { session };
  }

  const nonSystemMsgs = params.sessionMessages().filter((m) => m.role !== 'system');
  const turnCount = nonSystemMsgs.filter((m) => m.role === 'user').length;
  const lastMessageAtMs = nonSystemMsgs.at(-1)?.createdAt;
  const usedTokens = params.latestReportedTokens();
  const effectiveSel = session.modelOverride ?? bot.selection ?? savedDefaultSelection(store, 'bot');
  const windowTokens = resolveContextWindow(store, effectiveSel, 'bot', params.dataRoot);

  const evalRes = evaluateProjectConversationRollover({
    lastMessageAtMs,
    nowMs: params.nowMs,
    turnCount,
    usedTokens,
    windowTokens,
  });
  if (!evalRes.shouldRollover) return { session };

  const priorCompaction = latestCompaction(store, bot.id, session.id);
  const handoffSummary = buildProjectRolloverHandoffSummary({
    projectName: project.name,
    previousTitle: session.title,
    compactionSummary: priorCompaction?.summary,
    recentTurns: nonSystemMsgs.slice(-6).map((m) => ({
      roleLabel: m.role === 'user' ? 'User' : bot.name,
      text: m.text,
    })),
    referencedRelPaths: filterReferencedPathsForCaller(
      project.rootPath,
      session.referencedRelPaths,
      project.id,
      params.callerPolicy,
    ),
  });

  const isIsolatedNonOwner =
    Boolean(params.callerPolicy && !isOwnerPolicy(params.callerPolicy)) &&
    getProjectConversationMode(params.callerPolicy!, project.id) === 'isolated';
  const rolledVisibility = resolveRolledVisibility(
    project.id,
    session.visibility ?? params.requestedVisibility,
    params.callerPolicy,
  );
  const rolledSession = params.createSession(bot.id, params.newSessionTitle, 'chat', undefined, {
    projectId: project.id,
    ownerPrincipalId: isIsolatedNonOwner
      ? params.callerPrincipalId
      : (session.ownerPrincipalId ?? params.callerPrincipalId),
    visibility: rolledVisibility,
    modelOverride: session.modelOverride,
    rolloverFromSessionId: session.id,
    handoffSummary,
    titleSource: 'placeholder',
  });
  if (handoffSummary) {
    params.appendHandoffMessage(bot.id, rolledSession.id, handoffSummary);
  }
  return {
    session: params.reloadSession(bot.id, rolledSession.id),
    rolledOverFromSessionId: session.id,
    rolloverReason: evalRes.reason,
  };
}

/**
 * Evaluates and performs soft-handoff auto-rollover for a project-bound Group Chat session.
 */
export function maybeAutoRolloverGroupSession(params: {
  store: Store;
  groupChat: GroupChat;
  existingSession?: GroupSession;
  session: GroupSession;
  input: Data;
  replyToMessageId?: string;
  principalId: string;
  callerPolicy?: PrincipalAclPolicy;
  defaultVisibility: 'private' | 'shared';
  newSessionTitle: string;
  nowMs: number;
  listMessages: (sessionId: string) => GroupMessage[];
  createSessionRecord: (
    groupChatId: string,
    title: string,
    ownerPrincipalId: string,
    visibility: 'private' | 'shared',
    meta?: {
      projectId?: string;
      rolloverFromSessionId?: string;
      handoffSummary?: string;
      titleSource?: import('@tidehand/remote-protocol').SessionTitleSource;
    },
  ) => GroupSession;
  writeHandoffMessage: (session: GroupSession, summary: string) => void;
  reloadSession: (sessionId: string) => GroupSession;
}): ProjectRolloverResult<GroupSession> {
  const { store, groupChat, existingSession, session } = params;
  if (!existingSession || params.replyToMessageId || params.input.disableAutoRollover === true) {
    return { session };
  }

  const project =
    resolveSessionProjectForCaller(store, 'group', groupChat.id, existingSession.projectId, params.callerPolicy) ??
    (!existingSession.projectId
      ? resolveLinkedProjectForCaller(store, 'group', groupChat.id, params.callerPolicy)
      : undefined);
  if (!project || !isProjectAutoRolloverEnabled(project.rootPath)) {
    return { session };
  }

  const groupRuns = queryRunsForGroupChat(store, groupChat.id);
  const hasActiveRun = groupRuns.some(
    (r) =>
      (r.request.target.groupSessionId ?? r.request.target.sessionId) === existingSession.id && !terminal.has(r.status),
  );
  if (hasActiveRun) return { session };

  const nonSystemMsgs = params.listMessages(existingSession.id).filter((m) => m.sender.kind !== 'system');
  const turnCount = nonSystemMsgs.filter((m) => m.sender.kind === 'user').length;
  const lastMessageAtMs = nonSystemMsgs.at(-1)?.createdAt;

  const latestSettledRun = groupRuns
    .filter(
      (r) =>
        (r.request.target.groupSessionId ?? r.request.target.sessionId) === existingSession.id &&
        r.status === 'succeeded' &&
        typeof r.usage?.inputTokens === 'number',
    )
    .sort((a, b) => (b.endedAt ?? b.createdAt) - (a.endedAt ?? a.createdAt))[0];
  const usedTokens =
    latestSettledRun?.usage && typeof latestSettledRun.usage.inputTokens === 'number'
      ? latestSettledRun.usage.inputTokens + (latestSettledRun.usage.outputTokens ?? 0)
      : undefined;
  const leadBot = store.get<Bot>(STORE_TABLES.bots, groupChat.leadBotId);
  const windowTokens = resolveContextWindow(store, leadBot?.selection ?? savedDefaultSelection(store, 'bot'), 'bot');

  const evalRes = evaluateProjectConversationRollover({
    lastMessageAtMs,
    nowMs: params.nowMs,
    turnCount,
    usedTokens,
    windowTokens,
  });
  if (!evalRes.shouldRollover) return { session };

  const rolloverLane = resolveGroupSessionLane(params.principalId, params.callerPolicy);
  let compactionSummary: string | undefined;
  if (rolloverLane.lane === 'owner') {
    compactionSummary =
      existingSession.botCompactions?.[groupChat.leadBotId]?.summary ??
      Object.values(existingSession.botCompactions ?? {})[0]?.summary;
  } else {
    const guestMap = existingSession.guestBotCompactions?.[rolloverLane.principalId];
    const authorizedBotIds = params.callerPolicy
      ? filterAuthorizedGroupMembers(params.callerPolicy, groupChat.memberBotIds, false)
      : groupChat.memberBotIds;
    if (guestMap && authorizedBotIds.length > 0) {
      const leadSummary = authorizedBotIds.includes(groupChat.leadBotId)
        ? guestMap[groupChat.leadBotId]?.summary
        : undefined;
      compactionSummary = leadSummary ?? authorizedBotIds.map((bid) => guestMap[bid]?.summary).find((s) => Boolean(s));
    }
  }
  const handoffSummary = buildProjectRolloverHandoffSummary({
    projectName: project.name,
    previousTitle: existingSession.title,
    compactionSummary,
    recentTurns: nonSystemMsgs.slice(-6).map((m) => ({
      roleLabel: m.sender.displayName || (m.sender.kind === 'user' ? 'User' : 'Assistant'),
      text: m.text,
    })),
    referencedRelPaths: filterReferencedPathsForCaller(
      project.rootPath,
      existingSession.referencedRelPaths,
      project.id,
      params.callerPolicy,
    ),
  });

  const isIsolatedNonOwner =
    Boolean(params.callerPolicy && !isOwnerPolicy(params.callerPolicy)) &&
    getProjectConversationMode(params.callerPolicy!, project.id) === 'isolated';
  const rolledVisibility = resolveRolledVisibility(
    project.id,
    existingSession.visibility ?? params.defaultVisibility,
    params.callerPolicy,
  );
  const rolledSession = params.createSessionRecord(
    groupChat.id,
    params.newSessionTitle,
    isIsolatedNonOwner ? params.principalId : (existingSession.ownerPrincipalId ?? params.principalId),
    rolledVisibility,
    {
      projectId: project.id,
      rolloverFromSessionId: existingSession.id,
      handoffSummary,
      titleSource: 'placeholder',
    },
  );
  if (handoffSummary) {
    params.writeHandoffMessage(rolledSession, handoffSummary);
  }
  return {
    session: params.reloadSession(rolledSession.id),
    rolledOverFromSessionId: existingSession.id,
    rolloverReason: evalRes.reason,
  };
}

/** Collects deduplicated handoff notes for a Group Chat session's system context. */
export function collectGroupSessionHandoffNotes(session: GroupSession, allMessages: readonly GroupMessage[]): string[] {
  const summary = session.handoffSummary?.trim();
  return [
    ...(summary ? [summary] : []),
    ...allMessages
      .filter((m) => m.systemEvent === 'handoff' && m.text.trim() && m.text.trim() !== summary)
      .map((m) => m.text.trim()),
  ].slice(-2);
}

/**
 * Builds an optional 1-line `<turn-context>` section when a project BOT turn references
 * a file in a different topic directory than earlier turns, keeping Layer 1/2 prompts untouched.
 */
export function buildProjectTopicShiftTurnContext(params: {
  store: Store;
  botId: string;
  session: Session;
  messages: readonly Message[];
  ownMessageId?: string;
  attemptTime: number;
  rawContextRefs: unknown;
  isGroupChannel: boolean;
  isNativeGroupChat: boolean;
  nonOwnerRun: boolean;
  callerPolicy?: PrincipalAclPolicy;
}): TurnContextSection | undefined {
  if (params.isGroupChannel || params.isNativeGroupChat) return undefined;
  const project = resolveSessionProjectForCaller(
    params.store,
    'bot',
    params.botId,
    params.session.projectId,
    params.nonOwnerRun ? params.callerPolicy : undefined,
  );
  if (!project || !Array.isArray(params.session.referencedRelPaths) || params.session.referencedRelPaths.length === 0) {
    return undefined;
  }
  const visibleReferencedPaths = filterReferencedPathsForCaller(
    project.rootPath,
    params.session.referencedRelPaths,
    project.id,
    params.nonOwnerRun ? params.callerPolicy : undefined,
  );
  if (!visibleReferencedPaths || visibleReferencedPaths.length === 0) return undefined;
  const excludedForFocus =
    params.nonOwnerRun && params.callerPolicy && !isOwnerPolicy(params.callerPolicy)
      ? getProjectExcludedSubdirs(params.callerPolicy, project.id)
      : [];
  const focusRef = sanitizeContextRefsInput(params.rawContextRefs).find(
    (ref) =>
      (ref.kind === 'file' || ref.kind === 'dir') &&
      ref.id.trim() &&
      (excludedForFocus.length === 0 || !isPathInExcludedSubdir(project.rootPath, ref.id, excludedForFocus)),
  );
  if (!focusRef) return undefined;
  const priorUserTurns = params.messages.filter(
    (m) => m.role === 'user' && m.id !== params.ownMessageId && m.createdAt <= params.attemptTime,
  ).length;
  const topicNudge = evaluateProjectCrossTopicNudge({
    sessionReferencedRelPaths: visibleReferencedPaths,
    turnCount: priorUserTurns,
    openedFileRelPath: focusRef.id,
  });
  if (!topicNudge.shouldNudge || !topicNudge.currentFocusDir || !topicNudge.newTargetDir) return undefined;
  return {
    kind: 'project_topic_shift',
    lines: [
      `Project focus note: Earlier turns focused on "${topicNudge.currentFocusDir}", while this turn references "${topicNudge.newFileRelPath ?? focusRef.id}" (under "${topicNudge.newTargetDir}"). Focus on the newly referenced path without conflating unrelated details from "${topicNudge.currentFocusDir}".`,
    ],
  };
}
