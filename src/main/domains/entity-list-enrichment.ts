/**
 * Lightweight list-view enrichment helpers for BOTs, Flows, Group Chats, and active runs.
 *
 * Computes per-principal unread counts, single-line Markdown-stripped message previews,
 * latest Flow run summaries, and compact active-run snapshots in single O(N) passes
 * while preserving strict M18 principal/session visibility isolation.
 */

import {
  type ActiveEntityRunSummary,
  formatCardActionSingleLineSummary,
  normalizeMessageCardActionMeta,
  stripMarkdownPreview,
} from '@tidehand/remote-protocol';
import {
  type ActiveEntityRunInput,
  collectActiveEntityRunsFromList,
  computeFlowStepProgress,
} from '../../shared/active-entity-runs';
import type { Data, Item, Run, Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { isProjectPrivacyIsolated } from '../policy/project-privacy';
import { summarizeGroupSharing, type GroupSharingSummary } from '../policy/trusted-policy';
import {
  canAccessGroupSession,
  canAccessSession,
  createRemoteAclStore,
  getBotGrantMode,
  getGroupGrantMode,
  isBotReadable,
  OWNER_PRINCIPAL_ID,
  REMOTE_PRINCIPALS_TABLE,
  type PrincipalAclPolicy,
} from '../remote/acl';
import {
  queryActiveChatBotSessions,
  queryActiveGroupSessions,
  queryActiveRuns,
  queryLatestPreviewMessagesForBotSessions,
  queryLatestPreviewMessagesForGroupSessions,
  queryLatestRunForExecutor,
  queryRunsForGroupChat,
} from '../storage/indexed-queries';
import { queryRunMetaForGroupChat } from '../storage/run-meta';
import { selectLatestGroupRoundFailedRun } from './inbox-group-and-flow-failures';

export interface EnrichedBotFields {
  unreadCount: number;
  lastActivityAt: number;
  lastMessagePreview?: string;
}

export interface EnrichedGroupChatFields {
  unreadCount: number;
  lastActivityAt: number;
  lastMessagePreview?: string;
  sharingSummary?: GroupSharingSummary;
}

export interface EnrichedFlowFields {
  latestRunStatus?: string;
  latestRunAt?: number;
  latestRunId?: string;
  activeRunStatus?: string;
  activeStepProgress?: string;
}

type SessionLike = Item & {
  botId: string;
  projectId?: string;
  privacyIsolated?: boolean;
  purpose?: string;
  archived?: boolean;
  ownerPrincipalId?: string;
  visibility?: 'private' | 'shared';
  lastReadAt?: number;
  readByPrincipal?: Record<string, number>;
  lastAssistantMessageAt?: number;
  updatedAt?: number;
};

type MessageLike = Item & {
  botId?: string;
  sessionId?: string;
  role?: string;
  text?: string;
  cardAction?: unknown;
  createdAt?: number;
};

type GroupSessionLike = Item & {
  groupChatId: string;
  projectId?: string;
  privacyIsolated?: boolean;
  archived?: boolean;
  ownerPrincipalId?: string;
  visibility?: 'private' | 'shared';
  lastReadAt?: number;
  readByPrincipal?: Record<string, number>;
  lastBotMessageAt?: number;
  updatedAt?: number;
};

function createProjectFenceChecker(store: Store): (projectId: string | undefined) => boolean {
  const cache = new Map<string, boolean>();
  return (projectId: string | undefined): boolean => {
    if (!projectId) return false;
    const cached = cache.get(projectId);
    if (cached !== undefined) return cached;
    const project = store.get<Item & { secondaryLock?: boolean }>(STORE_TABLES.projects, projectId);
    // Fence locked, privacy-isolated, and orphaned (removed) project sessions from global entity previews/unreads.
    const fenced = !project || project.secondaryLock === true || isProjectPrivacyIsolated(store, projectId);
    cache.set(projectId, fenced);
    return fenced;
  };
}

type GroupMessageLike = Item & {
  groupChatId?: string;
  groupSessionId?: string;
  sender?: { kind?: string; botId?: string; displayName?: string };
  hiddenNoReply?: boolean;
  text?: string;
  cardAction?: unknown;
  createdAt?: number;
};

export function resolveCallerPrincipalId(input: Data | undefined): string {
  const origin =
    input?.origin && typeof input.origin === 'object' && !Array.isArray(input.origin)
      ? (input.origin as Data)
      : undefined;
  const raw = typeof origin?.principalId === 'string' ? origin.principalId.trim() : '';
  return raw || OWNER_PRINCIPAL_ID;
}

function resolveNonOwnerPolicy(store: Store, principalId: string): PrincipalAclPolicy | null {
  if (principalId === OWNER_PRINCIPAL_ID) return null;
  return createRemoteAclStore(store).resolvePolicy(principalId);
}

export function resolveSessionReadCursor(
  sess: { lastReadAt?: number; readByPrincipal?: Record<string, number> },
  principalId: string,
): number {
  if (principalId === OWNER_PRINCIPAL_ID) {
    return Math.max(sess.lastReadAt ?? 0, sess.readByPrincipal?.[OWNER_PRINCIPAL_ID] ?? 0);
  }
  const byPrincipal = sess.readByPrincipal?.[principalId];
  return typeof byPrincipal === 'number' ? byPrincipal : 0;
}

/**
 * Computes a strictly monotonic read watermark so NTP clock rollbacks never move
 * a principal's persisted read cursor backward.
 */
export function computeMonotonicReadWatermark(
  sess: { lastReadAt?: number; readByPrincipal?: Record<string, number> },
  principalId: string,
  latestReplyAt: number | undefined,
  nowMs: number = Date.now(),
): number {
  return Math.max(nowMs, latestReplyAt ?? 0, resolveSessionReadCursor(sess, principalId));
}

/**
 * Returns a new session object with the caller principal's monotonic read cursor applied
 * (updating legacy `lastReadAt` only for the host owner principal).
 */
export function withSessionReadCursor<T extends { lastReadAt?: number; readByPrincipal?: Record<string, number> }>(
  sess: T,
  principalId: string,
  latestReplyAt: number | undefined,
  nowMs: number = Date.now(),
): T {
  const watermark = computeMonotonicReadWatermark(sess, principalId, latestReplyAt, nowMs);
  return {
    ...sess,
    ...(principalId === OWNER_PRINCIPAL_ID ? { lastReadAt: watermark } : {}),
    readByPrincipal: { ...(sess.readByPrincipal ?? {}), [principalId]: watermark },
  };
}

/**
 * Rewinds the caller principal's read cursor immediately before `latestReplyAt`
 * so a settled read conversation becomes unread again for that principal only.
 */
export function withSessionMarkedUnread<T extends { lastReadAt?: number; readByPrincipal?: Record<string, number> }>(
  sess: T,
  principalId: string,
  latestReplyAt: number | undefined,
): T {
  if (!latestReplyAt || latestReplyAt <= 0) return sess;
  const rewound = Math.max(0, latestReplyAt - 1);
  return {
    ...sess,
    ...(principalId === OWNER_PRINCIPAL_ID ? { lastReadAt: rewound } : {}),
    readByPrincipal: { ...(sess.readByPrincipal ?? {}), [principalId]: rewound },
  };
}

/**
 * Strips owner-private read cursor fields (`lastReadAt` and sibling principals'
 * `readByPrincipal` entries) when returning session metadata to a non-owner principal.
 */
export function sanitizeSessionReadFieldsForPrincipal<
  T extends { lastReadAt?: number; readByPrincipal?: Record<string, number> },
>(sess: T, principalId: string): T {
  if (principalId === OWNER_PRINCIPAL_ID) return sess;
  const ownCursor = sess.readByPrincipal?.[principalId];
  const next = { ...sess };
  delete next.lastReadAt;
  if (typeof ownCursor === 'number') {
    next.readByPrincipal = { [principalId]: ownCursor };
  } else {
    delete next.readByPrincipal;
  }
  return next;
}

/**
 * Updates a group session's caller-scoped read cursor (either marking read or rewinding unread).
 */
export function applyGroupSessionReadState<T extends GroupSessionLike>(
  store: Store,
  table: string,
  groupChatId: string,
  explicitSessionId: string | undefined,
  getGroupSession: (groupChatId: string, groupSessionId: string) => T,
  principalId: string,
  mode: 'read' | 'unread',
): T | undefined {
  const policy = resolveNonOwnerPolicy(store, principalId);
  const groupMode = policy ? getGroupGrantMode(policy, groupChatId) : null;
  const session = explicitSessionId
    ? getGroupSession(groupChatId, explicitSessionId)
    : store
        .list<T>(table)
        .filter(
          (s) =>
            s.groupChatId === groupChatId &&
            !s.archived &&
            Boolean(s.lastBotMessageAt) &&
            (!policy || (groupMode !== null && canAccessGroupSession(policy, groupMode, s, { store, groupChatId }))),
        )
        .sort((a, b) => (b.lastBotMessageAt ?? 0) - (a.lastBotMessageAt ?? 0))[0];
  if (!session) return undefined;
  if (policy && groupMode !== null && !canAccessGroupSession(policy, groupMode, session, { store, groupChatId })) {
    return undefined;
  }
  const groupSessionRuns =
    queryRunMetaForGroupChat(store, groupChatId, session.id) ??
    queryRunsForGroupChat(store, groupChatId).filter(
      (r) => (r.request.target.groupSessionId ?? r.request.target.sessionId) === session.id,
    );
  const latestErrorAt = selectLatestGroupRoundFailedRun(groupSessionRuns)?.errorAt ?? 0;
  const watermarkFloor = Math.max(session.lastBotMessageAt ?? 0, latestErrorAt) || undefined;
  const next =
    mode === 'read'
      ? withSessionReadCursor(session, principalId, watermarkFloor)
      : withSessionMarkedUnread(session, principalId, session.lastBotMessageAt);
  const saved = store.put<T>(table, next);
  const sanitized = sanitizeSessionReadFieldsForPrincipal(saved, principalId);
  if (mode === 'unread' && watermarkFloor) {
    return { ...sanitized, latestActivityAt: watermarkFloor };
  }
  return sanitized;
}

/**
 * Executes a `groupChats.sessions.markRead` or `groupChats.sessions.markUnread` RPC
 * with caller-principal isolation and optional session-id fallback for unread marking.
 */
export function handleGroupSessionReadRpc<T extends GroupSessionLike, R>(
  deps: {
    store: Store;
    table: string;
    parseId: (value: unknown, field: string, max: number) => string;
    getGroupSession: (groupChatId: string, groupSessionId: string) => T;
    onChanged?: (groupChatId: string, groupSessionId: string) => void;
    sanitize: (session: T) => R;
  },
  input: Data,
  mode: 'read' | 'unread',
): R | undefined {
  const groupChatId = deps.parseId(input.groupChatId ?? input.id, 'groupChatId', 200);
  const rawSessionId = input.groupSessionId ?? input.sessionId;
  const groupSessionId =
    mode === 'read'
      ? deps.parseId(rawSessionId, 'groupSessionId', 200)
      : typeof rawSessionId === 'string' && rawSessionId.trim()
        ? rawSessionId.trim()
        : undefined;
  const callerPrincipalId = resolveCallerPrincipalId(input);
  const updated = deps.store.transaction(() =>
    applyGroupSessionReadState(
      deps.store,
      deps.table,
      groupChatId,
      groupSessionId,
      deps.getGroupSession,
      callerPrincipalId,
      mode,
    ),
  );
  if (updated) deps.onChanged?.(groupChatId, updated.id);
  return updated ? deps.sanitize(updated) : undefined;
}

export function createGroupSessionReadHandlers<T extends GroupSessionLike, R>(
  store: Store,
  table: string,
  parseId: (value: unknown, field: string, max: number) => string,
  getGroupSession: (groupChatId: string, groupSessionId: string) => T,
  sanitize: (session: T) => R,
  onChanged?: (groupChatId: string, groupSessionId: string) => void,
): Record<'groupChats.sessions.markRead' | 'groupChats.sessions.markUnread', (input: Data) => R | undefined> {
  const deps = { store, table, parseId, getGroupSession, sanitize, onChanged };
  return {
    'groupChats.sessions.markRead': (input) => handleGroupSessionReadRpc(deps, input, 'read'),
    'groupChats.sessions.markUnread': (input) => handleGroupSessionReadRpc(deps, input, 'unread'),
  };
}

/**
 * Counts unread chat sessions for a single BOT under strict M18 principal/session ACL rules.
 */
export function countUnreadForBotPrincipal(
  store: Store,
  botId: string,
  principalId: string = OWNER_PRINCIPAL_ID,
): number {
  const policy = resolveNonOwnerPolicy(store, principalId);
  const botMode = policy ? getBotGrantMode(policy, botId) : null;
  const isFencedProject = createProjectFenceChecker(store);
  let unread = 0;
  for (const sess of queryActiveChatBotSessions<SessionLike>(store, new Set([botId]))) {
    if (sess.privacyIsolated === true || isFencedProject(sess.projectId)) continue;
    if (policy && botMode && !canAccessSession(policy, botMode, sess, { store, botId })) continue;
    const readCursor = resolveSessionReadCursor(sess, principalId);
    if (sess.lastAssistantMessageAt && sess.lastAssistantMessageAt > readCursor) {
      unread += 1;
    }
  }
  return unread;
}

/**
 * Enriches BOT list items with principal-scoped `unreadCount`, `lastActivityAt`,
 * and clean single-line `lastMessagePreview` while strictly enforcing M18 ACL session isolation.
 */
export function enrichBotsList<T extends { id: string; updatedAt: number }>(
  store: Store,
  bots: readonly T[],
  principalId: string = OWNER_PRINCIPAL_ID,
): Array<T & EnrichedBotFields> {
  if (bots.length === 0) return [];

  const policy = resolveNonOwnerPolicy(store, principalId);
  const isFencedProject = createProjectFenceChecker(store);
  const botIdSet = new Set(bots.map((b) => b.id));
  const unreadByBot = new Map<string, number>();
  const latestActivityByBot = new Map<string, number>();
  const visibleSessions: Array<{ botId: string; sessionId: string }> = [];

  for (const sess of queryActiveChatBotSessions<SessionLike>(store, botIdSet)) {
    if (sess.privacyIsolated === true || isFencedProject(sess.projectId)) continue;
    if (policy && !canAccessSession(policy, getBotGrantMode(policy, sess.botId), sess, { store, botId: sess.botId }))
      continue;
    visibleSessions.push({ botId: sess.botId, sessionId: sess.id });

    const readCursor = resolveSessionReadCursor(sess, principalId);
    if (sess.lastAssistantMessageAt && sess.lastAssistantMessageAt > readCursor) {
      unreadByBot.set(sess.botId, (unreadByBot.get(sess.botId) ?? 0) + 1);
    }
    const sessAt = Math.max(sess.lastAssistantMessageAt ?? 0, sess.updatedAt ?? 0);
    if (sessAt > (latestActivityByBot.get(sess.botId) ?? 0)) {
      latestActivityByBot.set(sess.botId, sessAt);
    }
  }

  const latestMsgByBot = new Map<string, { createdAt: number; text: string }>();
  if (visibleSessions.length > 0) {
    const previewByMessageId = new Map<string, string>();
    const formatBotPreview = (msg: MessageLike): string => {
      const cached = previewByMessageId.get(msg.id);
      if (cached !== undefined) return cached;
      const cardMeta = normalizeMessageCardActionMeta(msg.cardAction);
      const preview = cardMeta
        ? stripMarkdownPreview(formatCardActionSingleLineSummary(cardMeta, { includeCardTitle: true }), 120)
        : stripMarkdownPreview(msg.text ?? '', 120);
      previewByMessageId.set(msg.id, preview);
      return preview;
    };
    const latestBySession = queryLatestPreviewMessagesForBotSessions<MessageLike>(store, visibleSessions, (msg) =>
      Boolean(formatBotPreview(msg)),
    );
    for (const { botId, sessionId } of visibleSessions) {
      const msg = latestBySession.get(sessionId);
      if (!msg) continue;
      const createdAt = typeof msg.createdAt === 'number' ? msg.createdAt : 0;
      const prev = latestMsgByBot.get(botId);
      if (prev && createdAt < prev.createdAt) continue;
      const preview = formatBotPreview(msg);
      if (!preview) continue;
      latestMsgByBot.set(botId, { createdAt, text: preview });
    }
  }

  return bots.map((row) => {
    const msg = latestMsgByBot.get(row.id);
    const lastActivityAt = Math.max(row.updatedAt || 0, latestActivityByBot.get(row.id) ?? 0, msg?.createdAt ?? 0);
    return {
      ...row,
      unreadCount: unreadByBot.get(row.id) ?? 0,
      lastActivityAt,
      ...(msg?.text ? { lastMessagePreview: msg.text } : {}),
    };
  });
}

export function listEnrichedGroupChats<
  T extends { id: string; archived?: boolean; updatedAt: number; lastActivityAt?: number },
>(
  store: Store,
  includeArchived: boolean,
  principalId: string = OWNER_PRINCIPAL_ID,
): Array<T & EnrichedGroupChatFields> {
  const rows = store
    .list<T>(STORE_TABLES.group_chats)
    .filter((row) => includeArchived || !row.archived)
    .sort((a, b) => (b.lastActivityAt || b.updatedAt) - (a.lastActivityAt || a.updatedAt));
  return enrichGroupChatsList(store, rows, principalId);
}

/**
 * Enriches Group Chat list items with principal-scoped `unreadCount`,
 * `lastMessagePreview`, and accurate `lastActivityAt` while enforcing M18 group-session
 * and authorized-member-BOT isolation.
 */
export function enrichGroupChatsList<T extends { id: string; updatedAt: number; lastActivityAt?: number }>(
  store: Store,
  groupChats: readonly T[],
  principalId: string = OWNER_PRINCIPAL_ID,
): Array<T & EnrichedGroupChatFields> {
  if (groupChats.length === 0) return [];

  const policy = resolveNonOwnerPolicy(store, principalId);
  const isFencedProject = createProjectFenceChecker(store);
  const groupIdSet = new Set(groupChats.map((g) => g.id));
  const unreadByGroup = new Map<string, number>();
  const latestActivityByGroup = new Map<string, number>();
  const visibleSessions: Array<{ groupChatId: string; groupSessionId: string }> = [];

  for (const sess of queryActiveGroupSessions<GroupSessionLike>(store, groupIdSet)) {
    if (sess.privacyIsolated === true || isFencedProject(sess.projectId)) continue;
    if (
      policy &&
      !canAccessGroupSession(policy, getGroupGrantMode(policy, sess.groupChatId), sess, {
        store,
        groupChatId: sess.groupChatId,
      })
    )
      continue;
    visibleSessions.push({ groupChatId: sess.groupChatId, groupSessionId: sess.id });

    const readCursor = resolveSessionReadCursor(sess, principalId);
    if (sess.lastBotMessageAt && sess.lastBotMessageAt > readCursor) {
      unreadByGroup.set(sess.groupChatId, (unreadByGroup.get(sess.groupChatId) ?? 0) + 1);
    }
    const sessAt = Math.max(sess.lastBotMessageAt ?? 0, sess.updatedAt ?? 0);
    if (sessAt > (latestActivityByGroup.get(sess.groupChatId) ?? 0)) {
      latestActivityByGroup.set(sess.groupChatId, sessAt);
    }
  }

  const latestMsgByGroup = new Map<string, { createdAt: number; text: string }>();
  if (visibleSessions.length > 0) {
    const previewByMessageId = new Map<string, string>();
    const formatGroupPreview = (msg: GroupMessageLike): string => {
      const cached = previewByMessageId.get(msg.id);
      if (cached !== undefined) return cached;
      const cardMeta = normalizeMessageCardActionMeta(msg.cardAction);
      const body = cardMeta
        ? stripMarkdownPreview(formatCardActionSingleLineSummary(cardMeta, { includeCardTitle: true }), 100)
        : stripMarkdownPreview(msg.text ?? '', 100);
      if (!body) {
        previewByMessageId.set(msg.id, '');
        return '';
      }
      const prefix =
        msg.sender?.kind === 'bot' && msg.sender.displayName?.trim() ? `${msg.sender.displayName.trim()}: ` : '';
      const preview = `${prefix}${body}`.slice(0, 120);
      previewByMessageId.set(msg.id, preview);
      return preview;
    };
    const latestBySession = queryLatestPreviewMessagesForGroupSessions<GroupMessageLike>(
      store,
      visibleSessions,
      (msg) => {
        if (policy && msg.sender?.kind === 'bot' && msg.sender.botId) {
          if (!isBotReadable(getBotGrantMode(policy, msg.sender.botId))) return false;
        }
        return Boolean(formatGroupPreview(msg));
      },
      Boolean(policy),
    );
    for (const { groupChatId, groupSessionId } of visibleSessions) {
      const msg = latestBySession.get(groupSessionId);
      if (!msg) continue;
      const createdAt = typeof msg.createdAt === 'number' ? msg.createdAt : 0;
      const prev = latestMsgByGroup.get(groupChatId);
      if (prev && createdAt < prev.createdAt) continue;
      const preview = formatGroupPreview(msg);
      if (!preview) continue;
      latestMsgByGroup.set(groupChatId, { createdAt, text: preview });
    }
  }

  const preloadedSharing = !policy
    ? {
        projects: store.list<Item & { name?: string; archived?: boolean; groupChatIds?: string[] }>(
          STORE_TABLES.projects,
        ),
        principals: store.list<
          Item & {
            displayName?: string;
            preset?: string;
            groups?: { defaultMode?: string; grants?: Record<string, string> };
            projects?: {
              defaultMode?: string;
              grants?: Record<string, string>;
              scopes?: Record<string, { conversationMode?: string }>;
            };
          }
        >(REMOTE_PRINCIPALS_TABLE),
      }
    : undefined;

  return groupChats.map((row) => {
    const msg = latestMsgByGroup.get(row.id);
    const lastActivityAt = Math.max(
      row.lastActivityAt ?? 0,
      row.updatedAt || 0,
      latestActivityByGroup.get(row.id) ?? 0,
      msg?.createdAt ?? 0,
    );
    return {
      ...row,
      unreadCount: unreadByGroup.get(row.id) ?? 0,
      lastActivityAt,
      ...(msg?.text ? { lastMessagePreview: msg.text } : {}),
      ...(preloadedSharing
        ? { sharingSummary: summarizeGroupSharing(store, row.id, undefined, preloadedSharing) }
        : {}),
    };
  });
}

export { type ActiveEntityRunInput, collectActiveEntityRunsFromList };

/**
 * Enriches Flow list items with authoritative `latestRunStatus`, `latestRunAt`,
 * `latestRunId`, `activeRunStatus`, and `activeStepProgress` using indexed queries
 * (`idx_records_runs_status_created` and `idx_records_runs_executor_created`) instead
 * of a full-table scan over `runs`.
 */
export function enrichFlowsList<T extends { id: string; steps?: readonly unknown[] }>(
  store: Store,
  flows: readonly T[],
): Array<T & EnrichedFlowFields> {
  if (flows.length === 0) return [];

  const flowIds = new Set(flows.map((f) => f.id));
  const activeByFlow = new Map<string, Run>();

  for (const run of queryActiveRuns(store)) {
    if (run.request?.executor?.kind !== 'flow') continue;
    const flowId = run.request.executor.id;
    if (!flowIds.has(flowId)) continue;
    const prevActive = activeByFlow.get(flowId);
    if (!prevActive || run.createdAt >= prevActive.createdAt) {
      activeByFlow.set(flowId, run);
    }
  }

  return flows.map((flow) => {
    const activeRun = activeByFlow.get(flow.id);
    const latestRun = activeRun ?? queryLatestRunForExecutor(store, 'flow', flow.id);
    if (!latestRun) return { ...flow };
    const latestRunAt = typeof latestRun.endedAt === 'number' ? latestRun.endedAt : latestRun.createdAt;
    const stepCount = Array.isArray(flow.steps) ? flow.steps.length : 0;
    const activeStepProgress = activeRun ? computeFlowStepProgress(activeRun, stepCount) : undefined;
    return {
      ...flow,
      latestRunStatus: latestRun.status,
      latestRunAt,
      latestRunId: latestRun.id,
      ...(activeRun ? { activeRunStatus: activeRun.status } : {}),
      ...(activeStepProgress ? { activeStepProgress } : {}),
    };
  });
}

/**
 * Collects compact active-run summaries across all BOTs, Group Chats, and Flows
 * for immediate live status hydration on remote clients.
 */
export function collectActiveEntityRuns(store: Store): ActiveEntityRunSummary[] {
  const flowStepCounts = new Map<string, number>();
  for (const flow of store.list<Item & { steps?: readonly unknown[] }>(STORE_TABLES.flows)) {
    if (Array.isArray(flow.steps)) flowStepCounts.set(flow.id, flow.steps.length);
  }
  const visibleRuns = queryActiveRuns(store).filter(
    (run) =>
      !(
        run.request.trigger === 'proactive' &&
        (run.request.origin?.kind === 'heartbeat_bootstrap' || run.request.origin?.kind === 'loop_capture')
      ),
  );
  return collectActiveEntityRunsFromList(visibleRuns, flowStepCounts);
}
