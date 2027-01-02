import { readProjectManifest } from '../projects/manifest';
import {
  type ConversationRuntimeSummary,
  resolveConversationRuntimeState,
  sanitizeSessionPreviewText,
} from '@tidehand/composer-kit';
import {
  DEFAULT_SESSIONS_OVERVIEW_LIMIT,
  isReusableEmptySession,
  type SessionsOverviewRequestDto,
  MAX_SESSIONS_OVERVIEW_LIMIT,
  resolveUserMessagePlainDisplayText,
  SESSIONS_OVERVIEW_SCHEMA_VERSION,
  type SessionsOverviewResponseDto,
  type SessionsOverviewStatusFilter,
  type UnifiedSessionItemDto,
  type UnifiedWorkspaceGroupDto,
} from '@tidehand/remote-protocol';
import {
  type Data,
  type Item,
  isSupersededSteerRun,
  type ModelSelection,
  type Run,
  type Store,
} from '../../../shared/host';
import type { ProjectRecord } from '../../../shared/projects';
import { STORE_TABLES } from '../../../shared/store-tables';
import { modelRoutes } from '../../models/provider-pools';
import { defaultSelection } from '../../models/settings';
import { isProjectPrivacyIsolated, isSessionVisibleForActiveProject } from '../../policy/project-privacy';
import { redactInlineSecrets } from '../../policy/redact';
import {
  canAccessGroupSession,
  canAccessSession,
  filterAuthorizedGroupMembers,
  getBotGrantMode,
  getGroupGrantMode,
  getProjectGrantMode,
  isBotReadable,
  isGroupReadable,
  isOwnerPolicy,
  isProjectReadable,
  OWNER_PRINCIPAL_ID,
  type PrincipalAclPolicy,
  type RemoteAclStore,
} from '../../remote/acl';
import { queryRecentRunsBounded } from '../../storage/domain-indexed-queries';
import {
  queryActiveRuns,
  queryLatestPreviewMessagesForBotSessions,
  queryLatestPreviewMessagesForGroupSessions,
  queryPendingAttentionRecords,
} from '../../storage/indexed-queries';
import { queryActiveRunMeta, queryRecentRunMetaBounded } from '../../storage/run-meta';
import { isInternalProactiveReflectionRun } from '../bots/run-lifecycle';
import type { Bot, Session } from '../bots/types';
import { integer, optionalText, terminal } from '../common';
import { resolveSessionReadCursor } from '../entity-list-enrichment';
import type { GroupChat, GroupSession } from '../group-chat-types';
import { selectLatestGroupRoundFailedRun } from '../inbox-group-and-flow-failures';
import type { SessionTitleService } from '../session-title';

const MAX_QUERY_PREVIEW_CANDIDATES = 400;

interface StoredPreviewBotMessage extends Item {
  botId?: string;
  sessionId?: string;
  role?: string;
  text?: string;
  cardAction?: unknown;
  createdAt?: number;
  seq?: number;
}

interface StoredPreviewGroupMessage extends Item {
  groupChatId?: string;
  groupSessionId?: string;
  sender?: { kind?: string; botId?: string; displayName?: string };
  hiddenNoReply?: boolean;
  text?: string;
  cardAction?: unknown;
  createdAt?: number;
  seq?: number;
}

interface StoredModelRecord extends Item {
  modelId?: string;
  modelKey?: string;
  name?: string;
  displayName?: string;
  overrides?: { name?: string };
}

export interface SessionsOverviewDeps {
  store: Store;
  aclStore?: RemoteAclStore;
  getSessionTitleService?: () => SessionTitleService | undefined;
  now?: () => number;
}

function resolveStatusFilter(raw: unknown): SessionsOverviewStatusFilter {
  if (raw === 'archived' || raw === 'all') return raw;
  return 'active';
}

function resolveCallerPrincipalId(input: Data): string {
  const origin =
    input.origin && typeof input.origin === 'object' && !Array.isArray(input.origin)
      ? (input.origin as Data)
      : undefined;
  if (typeof origin?.principalId === 'string' && origin.principalId.trim()) {
    return origin.principalId.trim();
  }
  return OWNER_PRINCIPAL_ID;
}

interface ResolvedRouteLabel {
  name: string;
  effort?: string;
}

function stripProviderPrefix(rawModel: string): string {
  const slashIdx = rawModel.lastIndexOf('/');
  return slashIdx >= 0 && slashIdx < rawModel.length - 1 ? rawModel.slice(slashIdx + 1) : rawModel;
}

function resolveFriendlyModelLabel(
  selection: ModelSelection | undefined,
  modelNamesById: ReadonlyMap<string, string>,
  routesById: ReadonlyMap<string, ResolvedRouteLabel>,
): { modelLabel?: string; reasoningEffort?: string } {
  if (!selection) return {};
  let modelLabel: string | undefined;
  let fallbackEffort: string | undefined;
  if (selection.kind === 'direct' && typeof selection.modelId === 'string') {
    const rawModel = selection.modelId.trim();
    if (rawModel) {
      modelLabel = modelNamesById.get(rawModel) ?? stripProviderPrefix(rawModel);
    }
  } else if (selection.kind === 'providerRoute') {
    const rawKey = typeof selection.modelKey === 'string' ? selection.modelKey.trim() : '';
    const rawRoute = typeof selection.routeId === 'string' ? selection.routeId.trim() : '';
    const route = rawRoute ? routesById.get(rawRoute) : undefined;
    if (rawKey) {
      modelLabel = modelNamesById.get(rawKey) ?? stripProviderPrefix(rawKey);
    } else if (route) {
      modelLabel = route.name;
    }
    fallbackEffort = route?.effort;
  } else if (selection.kind === 'modelRoute' && typeof selection.routeId === 'string') {
    const rawRoute = selection.routeId.trim();
    if (rawRoute) {
      const route = routesById.get(rawRoute);
      if (route) {
        modelLabel = route.name;
        fallbackEffort = route.effort;
      }
    }
  }
  const explicitEffort =
    typeof selection.effort === 'string' && selection.effort.trim() ? selection.effort.trim() : undefined;
  const reasoningEffort = explicitEffort ?? fallbackEffort;
  return {
    ...(modelLabel ? { modelLabel } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
  };
}

function buildRouteLabelMap(
  store: Store,
  modelNamesById: ReadonlyMap<string, string>,
): Map<string, ResolvedRouteLabel> {
  const map = new Map<string, ResolvedRouteLabel>();
  for (const route of modelRoutes(store)) {
    if (route.removed) continue;
    const explicitName = route.name?.trim();
    const firstModelId = route.candidates
      ?.find((c) => typeof c.modelId === 'string' && c.modelId.trim())
      ?.modelId?.trim();
    const candidateName = firstModelId ? (modelNamesById.get(firstModelId) ?? stripProviderPrefix(firstModelId)) : '';
    const resolvedName = explicitName || candidateName;
    if (!resolvedName) continue;
    const effort = typeof route.effort === 'string' && route.effort.trim() ? route.effort.trim() : undefined;
    map.set(route.id, { name: resolvedName, ...(effort ? { effort } : {}) });
  }
  return map;
}

/**
 * Computes user-facing turn counts accurately without full message scans:
 * - BOT sessions store `nextSeq` as next-to-assign (starts at 1 for an empty session),
 *   so existing message count is `max(0, nextSeq - 1)`.
 * - Group sessions store `nextSeq` as highest assigned seq (starts at 0).
 */
function computeTurnCount(kind: 'bot' | 'group', session: { completedSeq?: number; nextSeq?: number }): number {
  const completed = typeof session.completedSeq === 'number' && session.completedSeq > 0 ? session.completedSeq : 0;
  if (kind === 'bot') {
    const existingMessages = typeof session.nextSeq === 'number' && session.nextSeq > 1 ? session.nextSeq - 1 : 0;
    return Math.max(completed, Math.floor(existingMessages / 2));
  }
  const existingGroupMessages = typeof session.nextSeq === 'number' && session.nextSeq > 0 ? session.nextSeq : 0;
  return Math.max(completed, Math.floor(existingGroupMessages / 2));
}

function cleanPreviewFromBotMessage(msg: StoredPreviewBotMessage | undefined): {
  preview?: string;
  role?: 'user' | 'assistant';
} {
  if (!msg || typeof msg.text !== 'string') return {};
  const role: 'user' | 'assistant' = msg.role === 'user' ? 'user' : 'assistant';
  const plain =
    role === 'user'
      ? resolveUserMessagePlainDisplayText({
          text: msg.text,
          cardAction: msg.cardAction,
        })
      : msg.text;
  const preview = sanitizeSessionPreviewText(redactInlineSecrets(plain));
  return preview ? { preview, role } : {};
}

function cleanPreviewFromGroupMessage(
  msg: StoredPreviewGroupMessage | undefined,
  botsById: ReadonlyMap<string, Bot>,
): {
  preview?: string;
  role?: 'user' | 'assistant';
} {
  if (!msg || typeof msg.text !== 'string') return {};
  const isUser = msg.sender?.kind === 'user';
  const role: 'user' | 'assistant' = isUser ? 'user' : 'assistant';
  const plain = isUser
    ? resolveUserMessagePlainDisplayText({
        text: msg.text,
        cardAction: msg.cardAction,
      })
    : msg.text;
  let preview = sanitizeSessionPreviewText(redactInlineSecrets(plain));
  if (!preview) return {};
  if (!isUser) {
    const rawSenderName =
      msg.sender?.displayName?.trim() || (msg.sender?.botId ? botsById.get(msg.sender.botId)?.name?.trim() : '');
    const senderName = rawSenderName ? rawSenderName.replace(/\s+/g, ' ').trim() : '';
    if (senderName && !preview.startsWith(`${senderName}:`) && !preview.startsWith(`${senderName}：`)) {
      const combined = `${senderName}: ${preview}`;
      preview = combined.length <= 160 ? combined : `${combined.slice(0, 159).trimEnd()}…`;
    }
  }
  return { preview, role };
}

function buildModelNameMap(store: Store): Map<string, string> {
  const map = new Map<string, string>();
  for (const rec of store.list<StoredModelRecord>(STORE_TABLES.models)) {
    const label = (rec.overrides?.name ?? rec.displayName ?? rec.name ?? '').trim();
    if (!label) continue;
    if (rec.id) map.set(rec.id, label);
    if (typeof rec.modelId === 'string' && rec.modelId.trim()) {
      map.set(rec.modelId.trim(), label);
    }
    if (typeof rec.modelKey === 'string' && rec.modelKey.trim()) {
      map.set(rec.modelKey.trim(), label);
    }
  }
  return map;
}

/**
 * Aggregates all visible 1:1 BOT sessions, Multi-BOT Group Chat sessions, and Project
 * workspaces into a single low-latency `sessions.overview` payload (`sessions-hub-v1`).
 *
 * Security invariants enforced up front (before counting, pagination, or `query` matching):
 * - Excludes both `privacyIsolated` and `secondaryLock` projects and all their sessions.
 * - Filters non-owner principals via `aclStore` before counting, slicing, or searching so
 *   unauthorized sessions cannot starve pagination or leak via `query` side channels.
 * - Redacts secrets from both message previews and `runtimeSummary.lastError`.
 */
export function buildSessionsOverview(deps: SessionsOverviewDeps, input: Data): SessionsOverviewResponseDto {
  const { store, aclStore, getSessionTitleService } = deps;
  const now = deps.now?.() ?? Date.now();
  const statusFilter = resolveStatusFilter(input.status);
  const includeAutomation = input.includeAutomation === true;
  const query = (optionalText(input.query, 'query', 200) ?? '').trim().toLowerCase();
  const limit =
    input.limit === undefined
      ? DEFAULT_SESSIONS_OVERVIEW_LIMIT
      : integer(input.limit, 'limit', 1, MAX_SESSIONS_OVERVIEW_LIMIT);
  const callerPrincipalId = resolveCallerPrincipalId(input);
  const callerPolicy: PrincipalAclPolicy | undefined =
    callerPrincipalId !== OWNER_PRINCIPAL_ID && aclStore ? aclStore.resolvePolicy(callerPrincipalId) : undefined;
  const nonOwnerPolicy = callerPolicy && !isOwnerPolicy(callerPolicy) ? callerPolicy : undefined;
  const titleSvc = getSessionTitleService?.();

  const botsById = new Map<string, Bot>();
  for (const bot of store.list<Bot>(STORE_TABLES.bots)) {
    botsById.set(bot.id, bot);
  }

  const groupsById = new Map<string, GroupChat>();
  const allowedGroupMembersById = new Map<string, ReadonlySet<string>>();
  for (const gc of store.list<GroupChat>(STORE_TABLES.group_chats)) {
    groupsById.set(gc.id, gc);
    if (nonOwnerPolicy) {
      const allowed = filterAuthorizedGroupMembers(nonOwnerPolicy, gc.memberBotIds ?? [], false);
      allowedGroupMembersById.set(gc.id, new Set(allowed));
    }
  }

  const visibleProjects = new Map<string, ProjectRecord>();
  for (const project of store.list<ProjectRecord>(STORE_TABLES.projects)) {
    if (project.archived) continue;
    if (isProjectPrivacyIsolated(store, project.id)) continue;
    if (project.secondaryLock === true) continue;
    if (nonOwnerPolicy && !isProjectReadable(getProjectGrantMode(nonOwnerPolicy, project.id))) continue;
    // A directory can carry stricter access settings from another workspace.
    const manifest = readProjectManifest(project.rootPath);
    if (
      manifest.corruptError ||
      manifest.readOnlyHigherVersion ||
      manifest.data?.secondaryLock ||
      manifest.data?.privacyIsolated
    )
      continue;
    visibleProjects.set(project.id, project);
  }

  const modelNamesById = buildModelNameMap(store);
  const routesById = buildRouteLabelMap(store, modelNamesById);
  const workspaceDefaultSelection = defaultSelection(store, 'bot');

  // Collect active and bounded recent runs via `run_meta` (falling back to indexed queries on in-memory test stores).
  const botRunsBySession = new Map<string, Run[]>();
  const groupRunsBySession = new Map<string, Run[]>();
  const seenRunIds = new Set<string>();
  const activeRunsList = queryActiveRunMeta(store) ?? queryActiveRuns(store);
  const recentRunsList = queryRecentRunMetaBounded(store, 200) ?? queryRecentRunsBounded(store, 200);
  const indexedRuns = [...activeRunsList, ...recentRunsList];
  for (const run of indexedRuns) {
    if (seenRunIds.has(run.id)) continue;
    seenRunIds.add(run.id);
    if (run.request.executor.kind !== 'bot') continue;
    if (isInternalProactiveReflectionRun(run)) continue;
    const groupSid = run.request.target.groupSessionId;
    if (groupSid) {
      const gcId = run.request.target.groupChatId;
      if (nonOwnerPolicy && gcId) {
        const allowedMembers = allowedGroupMembersById.get(gcId);
        if (!allowedMembers?.has(run.request.executor.id)) continue;
      }
      const list = groupRunsBySession.get(groupSid);
      if (list) list.push(run);
      else groupRunsBySession.set(groupSid, [run]);
      continue;
    }
    const sid = run.request.target.sessionId;
    if (!sid) continue;
    const list = botRunsBySession.get(sid);
    if (list) list.push(run);
    else botRunsBySession.set(sid, [run]);
  }

  const pendingAttentionByRun = new Map<string, number>();
  for (const att of queryPendingAttentionRecords<Item & { runId?: string; status: string; createdAt: number }>(store)) {
    if (typeof att.runId !== 'string') continue;
    pendingAttentionByRun.set(att.runId, (pendingAttentionByRun.get(att.runId) ?? 0) + 1);
  }

  // Up-front visibility & ACL filtering before counting, slicing, or searching.
  const allVisibleBotSessions: Session[] = [];
  for (const sess of store.list<Session>(STORE_TABLES.bot_sessions)) {
    const bot = botsById.get(sess.botId);
    if (!bot || bot.archived) continue;
    if (!isSessionVisibleForActiveProject(store, sess, undefined)) continue;
    if (sess.projectId && !visibleProjects.has(sess.projectId)) continue;
    if (nonOwnerPolicy) {
      const mode = getBotGrantMode(nonOwnerPolicy, sess.botId);
      if (!isBotReadable(mode) || !canAccessSession(nonOwnerPolicy, mode, sess, { store, botId: sess.botId })) {
        continue;
      }
    }
    allVisibleBotSessions.push(sess);
  }

  const allVisibleGroupSessions: GroupSession[] = [];
  for (const gSess of store.list<GroupSession>(STORE_TABLES.group_sessions)) {
    const gc = groupsById.get(gSess.groupChatId);
    if (!gc || gc.archived) continue;
    if (!isSessionVisibleForActiveProject(store, gSess, undefined)) continue;
    if (gSess.projectId && !visibleProjects.has(gSess.projectId)) continue;
    if (nonOwnerPolicy) {
      const mode = getGroupGrantMode(nonOwnerPolicy, gSess.groupChatId);
      const allowedMembers = allowedGroupMembersById.get(gSess.groupChatId);
      if (
        !isGroupReadable(mode) ||
        (allowedMembers && allowedMembers.size === 0 && (gc.memberBotIds?.length ?? 0) > 0) ||
        !canAccessGroupSession(nonOwnerPolicy, mode, gSess, { store, groupChatId: gSess.groupChatId })
      ) {
        continue;
      }
    }
    allVisibleGroupSessions.push(gSess);
  }

  let activeTotal = 0;
  let archivedTotal = 0;
  let needsAttentionCount = 0;
  let pinnedCount = 0;

  const workspaceSessionCounts = new Map<string, number>();
  let unscopedActiveCount = 0;

  const builtBotCandidates: UnifiedSessionItemDto[] = [];
  for (const sess of allVisibleBotSessions) {
    const bot = botsById.get(sess.botId)!;
    const isArchived = sess.archived === true;
    const project = sess.projectId ? visibleProjects.get(sess.projectId) : undefined;

    const sRuns = (botRunsBySession.get(sess.id) ?? []).filter(
      (run) => run.request.executor.id === sess.botId && !run.request.target.groupChatId,
    );
    if (sRuns.length > 1) sRuns.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
    const activeRuns = sRuns.filter((r) => !terminal.has(r.status));
    const queuedCount = activeRuns.filter((r) => r.status === 'queued').length;
    const isRunning = activeRuns.length > 0;
    let pendingAttentionCount = 0;
    for (const r of activeRuns) {
      const mapped = pendingAttentionByRun.get(r.id) ?? 0;
      const waitingFallback = r.status === 'waiting_approval' || r.status === 'waiting_input' ? 1 : 0;
      pendingAttentionCount += Math.max(mapped, waitingFallback);
    }
    const latestRun = sRuns.find((r) => !isSupersededSteerRun(r));
    const principalLastReadAt = resolveSessionReadCursor(sess, callerPrincipalId);
    const latestRunErrorAt = latestRun?.endedAt ?? latestRun?.createdAt ?? 0;
    const hasRecentError =
      Boolean(latestRun && (latestRun.status === 'failed' || latestRun.status === 'interrupted')) &&
      latestRunErrorAt > principalLastReadAt;
    const hasUnreadMessage =
      typeof sess.lastAssistantMessageAt === 'number' && sess.lastAssistantMessageAt > principalLastReadAt;
    const unreadDone = !isRunning && hasUnreadMessage;
    const state = resolveConversationRuntimeState({
      pendingAttentionCount,
      hasRecentError,
      isRunning,
      unreadDone,
    });

    const isAttention = !isArchived && (state === 'awaiting' || state === 'error' || state === 'unread_done');
    const isAutomation = sess.purpose === 'schedule' || sess.purpose === 'call' || sess.purpose === 'channel';
    const isPinned = !isArchived && sess.pinned === true;

    if (isArchived) {
      archivedTotal += 1;
    } else if (!isAutomation || isAttention || isRunning || isPinned) {
      activeTotal += 1;
      if (isAttention) needsAttentionCount += 1;
      if (isPinned) pinnedCount += 1;
      if (project) {
        workspaceSessionCounts.set(project.id, (workspaceSessionCounts.get(project.id) ?? 0) + 1);
      } else {
        unscopedActiveCount += 1;
      }
    }

    if (statusFilter === 'active' && isArchived) continue;
    if (statusFilter === 'archived' && !isArchived) continue;
    if (
      !includeAutomation &&
      statusFilter === 'active' &&
      !query &&
      isAutomation &&
      !isAttention &&
      !isRunning &&
      !isPinned
    ) {
      continue;
    }

    const safeLastError =
      hasRecentError && typeof latestRun?.error === 'string' ? redactInlineSecrets(latestRun.error) : undefined;
    const runtimeSummary: ConversationRuntimeSummary = {
      state,
      queuedCount,
      pendingAttentionCount,
      unreadDone,
      hasUnreadMessage,
      readCursorAt: principalLastReadAt,
      ...(sess.planMode ? { planMode: true } : {}),
      ...(isPinned ? { pinned: true } : {}),
      ...(safeLastError ? { lastError: safeLastError } : {}),
      ...(hasRecentError && latestRunErrorAt > 0 ? { lastErrorAt: latestRunErrorAt } : {}),
    };

    const effectiveSelection = sess.modelOverride ?? bot.selection ?? workspaceDefaultSelection;
    const { modelLabel, reasoningEffort } = resolveFriendlyModelLabel(effectiveSelection, modelNamesById, routesById);
    const updatedAt = Math.max(sess.updatedAt ?? 0, sess.lastAssistantMessageAt ?? 0, sess.createdAt ?? 0);

    builtBotCandidates.push({
      sessionId: sess.id,
      kind: 'bot',
      entityId: bot.id,
      entityName: bot.name,
      ...(bot.avatarColor ? { entityAvatarColor: bot.avatarColor } : {}),
      ...(bot.avatar ? { entityAvatar: bot.avatar as unknown as Record<string, unknown> } : {}),
      ...(project ? { projectId: project.id, projectName: project.name } : {}),
      title: sess.title?.trim() || bot.name,
      ...(sess.titleSource ? { titleSource: sess.titleSource } : {}),
      ...(titleSvc?.isNaming(sess.id) ? { titleNaming: true } : {}),
      purpose: sess.purpose ?? 'chat',
      pinned: isPinned,
      archived: isArchived,
      createdAt: sess.createdAt ?? updatedAt,
      updatedAt,
      turnCount: computeTurnCount('bot', sess),
      ...(modelLabel ? { modelLabel } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(typeof sess.version === 'number' ? { version: sess.version } : {}),
      activeRunId: activeRuns.find((run) => run.status !== 'queued' && run.status !== 'cancelling')?.id,
      runtimeSummary,
    });
  }

  const builtGroupCandidates: UnifiedSessionItemDto[] = [];
  for (const gSess of allVisibleGroupSessions) {
    const gc = groupsById.get(gSess.groupChatId)!;
    const isArchived = gSess.archived === true;
    const project = gSess.projectId ? visibleProjects.get(gSess.projectId) : undefined;

    const sRuns = (groupRunsBySession.get(gSess.id) ?? []).filter(
      (run) => run.request.target.groupChatId === gSess.groupChatId,
    );
    if (sRuns.length > 1) sRuns.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
    const activeRuns = sRuns.filter((r) => !terminal.has(r.status));
    const queuedCount = activeRuns.filter((r) => r.status === 'queued').length;
    const isRunning = activeRuns.length > 0;
    let pendingAttentionCount = 0;
    for (const r of activeRuns) {
      const mapped = pendingAttentionByRun.get(r.id) ?? 0;
      const waitingFallback = r.status === 'waiting_approval' || r.status === 'waiting_input' ? 1 : 0;
      pendingAttentionCount += Math.max(mapped, waitingFallback);
    }
    const principalLastReadAt = resolveSessionReadCursor(gSess, callerPrincipalId);
    const recentFailed = selectLatestGroupRoundFailedRun(sRuns, principalLastReadAt);
    const hasRecentError = Boolean(recentFailed);
    const recentFailedRunAt = recentFailed?.errorAt ?? 0;
    const hasUnreadMessage = typeof gSess.lastBotMessageAt === 'number' && gSess.lastBotMessageAt > principalLastReadAt;
    const unreadDone = !isRunning && hasUnreadMessage;
    const state = resolveConversationRuntimeState({
      pendingAttentionCount,
      hasRecentError,
      isRunning,
      unreadDone,
    });

    const isAttention = !isArchived && (state === 'awaiting' || state === 'error' || state === 'unread_done');
    const isPinned = !isArchived && gSess.pinned === true;

    if (isArchived) {
      archivedTotal += 1;
    } else {
      activeTotal += 1;
      if (isAttention) needsAttentionCount += 1;
      if (isPinned) pinnedCount += 1;
      if (project) {
        workspaceSessionCounts.set(project.id, (workspaceSessionCounts.get(project.id) ?? 0) + 1);
      } else {
        unscopedActiveCount += 1;
      }
    }

    if (statusFilter === 'active' && isArchived) continue;
    if (statusFilter === 'archived' && !isArchived) continue;

    const safeLastError =
      hasRecentError && typeof recentFailed?.run?.error === 'string'
        ? redactInlineSecrets(recentFailed.run.error)
        : undefined;
    const runtimeSummary: ConversationRuntimeSummary = {
      state,
      queuedCount,
      pendingAttentionCount,
      unreadDone,
      hasUnreadMessage,
      readCursorAt: principalLastReadAt,
      ...(isPinned ? { pinned: true } : {}),
      ...(safeLastError ? { lastError: safeLastError } : {}),
      ...(hasRecentError && recentFailedRunAt > 0 ? { lastErrorAt: recentFailedRunAt } : {}),
    };

    const allowedMembers = nonOwnerPolicy ? allowedGroupMembersById.get(gc.id) : undefined;
    const leadBotCandidateId =
      gc.leadBotId && (!allowedMembers || allowedMembers.has(gc.leadBotId))
        ? gc.leadBotId
        : gc.memberBotIds?.find((id) => !allowedMembers || allowedMembers.has(id));
    const leadBot = leadBotCandidateId ? botsById.get(leadBotCandidateId) : undefined;
    const { modelLabel, reasoningEffort } = resolveFriendlyModelLabel(
      leadBot?.selection ?? workspaceDefaultSelection,
      modelNamesById,
      routesById,
    );
    const updatedAt = Math.max(gSess.updatedAt ?? 0, gSess.lastBotMessageAt ?? 0, gSess.createdAt ?? 0);

    builtGroupCandidates.push({
      sessionId: gSess.id,
      kind: 'group',
      entityId: gc.id,
      entityName: gc.name,
      ...(project ? { projectId: project.id, projectName: project.name } : {}),
      title: gSess.title?.trim() || gc.name,
      ...(gSess.titleSource ? { titleSource: gSess.titleSource } : {}),
      ...(titleSvc?.isNaming(gSess.id) ? { titleNaming: true } : {}),
      purpose: 'chat',
      pinned: isPinned,
      archived: isArchived,
      createdAt: gSess.createdAt ?? updatedAt,
      updatedAt,
      turnCount: computeTurnCount('group', gSess),
      ...(modelLabel ? { modelLabel } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(typeof gSess.version === 'number' ? { version: gSess.version } : {}),
      activeRunId: activeRuns.find((run) => run.status !== 'queued' && run.status !== 'cancelling')?.id,
      runtimeSummary,
    });
  }

  // Prioritize attention + pinned + most-recently-updated before bounding to `limit` (or query hard cap).
  const candidates = [...builtBotCandidates, ...builtGroupCandidates];
  const target = input.emptyFor as SessionsOverviewRequestDto['emptyFor'];
  const combined = target ? candidates.filter((item) => isReusableEmptySession(item, target)) : candidates;
  combined.sort((a, b) => {
    const aImportant =
      a.pinned ||
      a.runtimeSummary.state === 'awaiting' ||
      a.runtimeSummary.state === 'error' ||
      a.runtimeSummary.state === 'running' ||
      a.runtimeSummary.state === 'unread_done'
        ? 1
        : 0;
    const bImportant =
      b.pinned ||
      b.runtimeSummary.state === 'awaiting' ||
      b.runtimeSummary.state === 'error' ||
      b.runtimeSummary.state === 'running' ||
      b.runtimeSummary.state === 'unread_done'
        ? 1
        : 0;
    if (aImportant !== bImportant) return bImportant - aImportant;
    return b.updatedAt - a.updatedAt;
  });

  // Search all authorized titles/metadata, bounding the cost of loading message previews.
  const previewLimit = query ? Math.max(limit, MAX_QUERY_PREVIEW_CANDIDATES) : limit;
  const bounded = combined.slice(0, previewLimit);
  if (query) {
    for (let i = previewLimit; i < combined.length && bounded.length < previewLimit + limit; i++) {
      const item = combined[i]!;
      if (
        [item.title, item.entityName, item.projectName, item.modelLabel].some((field) =>
          field?.toLowerCase().includes(query),
        )
      )
        bounded.push(item);
    }
  }

  // Batch-resolve indexed latest previews ONLY for the bounded visible window (O(log N) per row).
  const botPreviewRefs = bounded
    .filter((item) => item.kind === 'bot')
    .map((item) => ({ botId: item.entityId, sessionId: item.sessionId }));
  const groupPreviewRefs = bounded
    .filter((item) => item.kind === 'group')
    .map((item) => ({ groupChatId: item.entityId, groupSessionId: item.sessionId }));

  const botPreviews = queryLatestPreviewMessagesForBotSessions<StoredPreviewBotMessage>(store, botPreviewRefs);
  const acceptGroupPreview = nonOwnerPolicy
    ? (msg: StoredPreviewGroupMessage) => {
        if (msg.sender?.kind !== 'bot') return true;
        const gcId = msg.groupChatId;
        const senderBotId = msg.sender?.botId;
        if (!gcId || !senderBotId) return false;
        return Boolean(allowedGroupMembersById.get(gcId)?.has(senderBotId));
      }
    : undefined;
  const groupPreviews = queryLatestPreviewMessagesForGroupSessions<StoredPreviewGroupMessage>(
    store,
    groupPreviewRefs,
    acceptGroupPreview,
    Boolean(nonOwnerPolicy),
  );

  const enriched: UnifiedSessionItemDto[] = [];
  for (const item of bounded) {
    const cleaned =
      item.kind === 'bot'
        ? cleanPreviewFromBotMessage(botPreviews.get(item.sessionId))
        : cleanPreviewFromGroupMessage(groupPreviews.get(item.sessionId), botsById);
    const nextItem: UnifiedSessionItemDto = {
      ...item,
      ...(cleaned.preview ? { lastMessagePreview: cleaned.preview } : {}),
      ...(cleaned.role ? { lastMessageRole: cleaned.role } : {}),
    };
    if (query) {
      const hay =
        `${nextItem.title} ${nextItem.lastMessagePreview ?? ''} ${nextItem.entityName} ${nextItem.projectName ?? ''} ${nextItem.modelLabel ?? ''}`.toLowerCase();
      if (!hay.includes(query)) continue;
    }
    enriched.push(nextItem);
  }

  const finalItems = query ? enriched.slice(0, limit) : enriched;
  finalItems.sort((a, b) => b.updatedAt - a.updatedAt);

  const workspaces: UnifiedWorkspaceGroupDto[] = [
    {
      id: 'unscoped_bots',
      kind: 'unscoped_bots',
      name: '',
      sessionCount: unscopedActiveCount,
    },
    ...[...visibleProjects.values()]
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
      .map((project) => {
        const defaultBotId = project.leadBotId || project.memberBotIds?.[0];
        const defaultGroupId = !defaultBotId ? project.groupChatIds?.[0] : undefined;
        return {
          id: project.id,
          kind: 'project' as const,
          name: project.name,
          sessionCount: workspaceSessionCounts.get(project.id) ?? 0,
          ...(defaultBotId
            ? { defaultEntityKind: 'bot' as const, defaultEntityId: defaultBotId }
            : defaultGroupId
              ? { defaultEntityKind: 'group' as const, defaultEntityId: defaultGroupId }
              : {}),
        };
      }),
  ];

  return {
    schemaVersion: SESSIONS_OVERVIEW_SCHEMA_VERSION,
    generatedAt: now,
    items: finalItems,
    workspaces,
    counts: {
      needsAttention: needsAttentionCount,
      pinned: pinnedCount,
      activeTotal,
      archivedTotal,
    },
  };
}

export function createSessionsHandlers(deps: SessionsOverviewDeps): Record<string, (input: Data) => unknown> {
  return {
    'sessions.overview': (input) => buildSessionsOverview(deps, input),
  };
}
