/**
 * Lightweight list-view enrichment helpers for BOTs, Flows, Group Chats, and active runs.
 *
 * Computes per-principal unread counts, single-line Markdown-stripped message previews,
 * latest Flow run summaries, and compact active-run snapshots in single O(N) passes
 * while preserving strict M18 principal/session visibility isolation.
 */

import { type ActiveEntityRunSummary, isActiveRunStatus, stripMarkdownPreview } from '@tidehand/remote-protocol';
import type { Data, Item, Run, Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { OWNER_PRINCIPAL_ID } from '../remote/acl';

export interface EnrichedBotFields {
  unreadCount: number;
  lastActivityAt: number;
  lastMessagePreview?: string;
}

export interface EnrichedGroupChatFields {
  unreadCount: number;
  lastActivityAt: number;
  lastMessagePreview?: string;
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
  createdAt?: number;
};

type GroupSessionLike = Item & {
  groupChatId: string;
  archived?: boolean;
  ownerPrincipalId?: string;
  visibility?: 'private' | 'shared';
  lastReadAt?: number;
  readByPrincipal?: Record<string, number>;
  lastBotMessageAt?: number;
  updatedAt?: number;
};

type GroupMessageLike = Item & {
  groupChatId?: string;
  groupSessionId?: string;
  sender?: { kind?: string; displayName?: string };
  hiddenNoReply?: boolean;
  text?: string;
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

function isSessionVisibleToPrincipal(
  sess: { ownerPrincipalId?: string; visibility?: 'private' | 'shared' },
  principalId: string,
): boolean {
  if (principalId === OWNER_PRINCIPAL_ID) return true;
  if (sess.visibility === 'shared') return true;
  return Boolean(sess.ownerPrincipalId && sess.ownerPrincipalId === principalId);
}

function resolveSessionReadCursor(
  sess: { lastReadAt?: number; readByPrincipal?: Record<string, number> },
  principalId: string,
): number {
  const byPrincipal = sess.readByPrincipal?.[principalId];
  if (typeof byPrincipal === 'number') return byPrincipal;
  if (principalId === OWNER_PRINCIPAL_ID && typeof sess.lastReadAt === 'number') {
    return sess.lastReadAt;
  }
  return 0;
}

/**
 * Enriches BOT list items with principal-scoped `unreadCount`, `lastActivityAt`,
 * and clean single-line `lastMessagePreview` without exposing private sessions.
 */
export function enrichBotsList<T extends { id: string; updatedAt: number }>(
  store: Store,
  bots: readonly T[],
  principalId: string = OWNER_PRINCIPAL_ID,
): Array<T & EnrichedBotFields> {
  if (bots.length === 0) return [];

  const botIdSet = new Set(bots.map((b) => b.id));
  const unreadByBot = new Map<string, number>();
  const latestActivityByBot = new Map<string, number>();
  const visibleSessionToBot = new Map<string, string>();

  for (const sess of store.list<SessionLike>(STORE_TABLES.bot_sessions)) {
    if (sess.archived || sess.purpose !== 'chat' || !botIdSet.has(sess.botId)) continue;
    if (!isSessionVisibleToPrincipal(sess, principalId)) continue;
    visibleSessionToBot.set(sess.id, sess.botId);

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
  if (visibleSessionToBot.size > 0) {
    for (const msg of store.list<MessageLike>(STORE_TABLES.messages)) {
      if (!msg.sessionId) continue;
      const botId = visibleSessionToBot.get(msg.sessionId);
      if (!botId) continue;
      if (msg.role !== 'assistant' && msg.role !== 'user') continue;
      const preview = stripMarkdownPreview(msg.text, 120);
      if (!preview) continue;
      const createdAt = typeof msg.createdAt === 'number' ? msg.createdAt : 0;
      const prev = latestMsgByBot.get(botId);
      if (!prev || createdAt >= prev.createdAt) {
        latestMsgByBot.set(botId, { createdAt, text: preview });
      }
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
 * `lastMessagePreview`, and accurate `lastActivityAt`.
 */
export function enrichGroupChatsList<T extends { id: string; updatedAt: number; lastActivityAt?: number }>(
  store: Store,
  groupChats: readonly T[],
  principalId: string = OWNER_PRINCIPAL_ID,
): Array<T & EnrichedGroupChatFields> {
  if (groupChats.length === 0) return [];

  const groupIdSet = new Set(groupChats.map((g) => g.id));
  const unreadByGroup = new Map<string, number>();
  const latestActivityByGroup = new Map<string, number>();
  const visibleSessionToGroup = new Map<string, string>();

  for (const sess of store.list<GroupSessionLike>(STORE_TABLES.group_sessions)) {
    if (sess.archived || !groupIdSet.has(sess.groupChatId)) continue;
    if (!isSessionVisibleToPrincipal(sess, principalId)) continue;
    visibleSessionToGroup.set(sess.id, sess.groupChatId);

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
  if (visibleSessionToGroup.size > 0) {
    for (const msg of store.list<GroupMessageLike>(STORE_TABLES.group_messages)) {
      if (!msg.groupSessionId || msg.hiddenNoReply === true) continue;
      const groupId = visibleSessionToGroup.get(msg.groupSessionId);
      if (!groupId) continue;
      if (msg.sender?.kind !== 'bot' && msg.sender?.kind !== 'user') continue;
      const body = stripMarkdownPreview(msg.text, 100);
      if (!body) continue;
      const prefix =
        msg.sender?.kind === 'bot' && msg.sender.displayName?.trim() ? `${msg.sender.displayName.trim()}: ` : '';
      const preview = `${prefix}${body}`.slice(0, 120);
      const createdAt = typeof msg.createdAt === 'number' ? msg.createdAt : 0;
      const prev = latestMsgByGroup.get(groupId);
      if (!prev || createdAt >= prev.createdAt) {
        latestMsgByGroup.set(groupId, { createdAt, text: preview });
      }
    }
  }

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
    };
  });
}

function computeFlowStepProgress(run: Run, declaredStepCount: number): string | undefined {
  const steps = run.steps ?? [];
  const total = declaredStepCount > 0 ? declaredStepCount : steps.length;
  if (total <= 0) return undefined;
  const completed = steps.filter((s) => s.status === 'confirmed').length;
  const active = steps.some((s) => s.status === 'running') ? 1 : 0;
  const current = Math.min(total, Math.max(1, completed + active));
  return `${current}/${total}`;
}

/**
 * Enriches Flow list items with authoritative `latestRunStatus`, `latestRunAt`,
 * `latestRunId`, `activeRunStatus`, and `activeStepProgress` in a single scan over `runs`.
 */
export function enrichFlowsList<T extends { id: string; steps?: readonly unknown[] }>(
  store: Store,
  flows: readonly T[],
): Array<T & EnrichedFlowFields> {
  if (flows.length === 0) return [];

  const flowIds = new Set(flows.map((f) => f.id));
  const latestByFlow = new Map<string, Run>();
  const activeByFlow = new Map<string, Run>();

  for (const run of store.list<Run>(STORE_TABLES.runs)) {
    if (run.request?.executor?.kind !== 'flow') continue;
    const flowId = run.request.executor.id;
    if (!flowIds.has(flowId)) continue;

    const prevLatest = latestByFlow.get(flowId);
    if (
      !prevLatest ||
      run.createdAt > prevLatest.createdAt ||
      (run.createdAt === prevLatest.createdAt && run.id > prevLatest.id)
    ) {
      latestByFlow.set(flowId, run);
    }

    if (isActiveRunStatus(run.status)) {
      const prevActive = activeByFlow.get(flowId);
      if (!prevActive || run.createdAt >= prevActive.createdAt) {
        activeByFlow.set(flowId, run);
      }
    }
  }

  return flows.map((flow) => {
    const activeRun = activeByFlow.get(flow.id);
    const latestRun = activeRun ?? latestByFlow.get(flow.id);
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

  const out: ActiveEntityRunSummary[] = [];
  for (const run of store.list<Run>(STORE_TABLES.runs)) {
    if (!isActiveRunStatus(run.status)) continue;
    const steps = run.steps ?? [];
    const runningStep = steps.find((s) => s.status === 'running');
    const hasActiveToolStep = Boolean(runningStep);
    const activeToolLabel = runningStep?.name ? runningStep.name.slice(0, 60) : undefined;
    const updatedAt: number = typeof run.updatedAt === 'number' ? run.updatedAt : run.createdAt;

    if (run.request.trigger === 'group_message' && typeof run.request.target.groupChatId === 'string') {
      out.push({
        entityKind: 'group',
        entityId: run.request.target.groupChatId,
        runId: run.id,
        status: run.status,
        hasActiveToolStep,
        ...(activeToolLabel ? { activeToolLabel } : {}),
        ...(typeof run.request.target.groupSessionId === 'string'
          ? { sessionId: run.request.target.groupSessionId }
          : {}),
        updatedAt,
      });
      continue;
    }

    if (run.request.executor.kind === 'bot') {
      out.push({
        entityKind: 'bot',
        entityId: run.request.executor.id,
        runId: run.id,
        status: run.status,
        hasActiveToolStep,
        ...(activeToolLabel ? { activeToolLabel } : {}),
        ...(typeof run.request.target.sessionId === 'string' ? { sessionId: run.request.target.sessionId } : {}),
        updatedAt,
      });
      continue;
    }

    if (run.request.executor.kind === 'flow') {
      const stepCount = flowStepCounts.get(run.request.executor.id) ?? steps.length;
      const completed = steps.filter((s) => s.status === 'confirmed').length;
      const stepIndex =
        stepCount > 0 ? Math.min(stepCount, Math.max(1, completed + (hasActiveToolStep ? 1 : 0))) : undefined;
      out.push({
        entityKind: 'flow',
        entityId: run.request.executor.id,
        runId: run.id,
        status: run.status,
        hasActiveToolStep,
        ...(activeToolLabel ? { activeToolLabel } : {}),
        ...(typeof stepIndex === 'number' ? { stepIndex } : {}),
        ...(stepCount > 0 ? { stepCount } : {}),
        updatedAt,
      });
    }
  }
  return out;
}
