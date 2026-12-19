import type { Data, Item, Run } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import {
  canAccessGroupSession,
  canAccessSession,
  filterAuthorizedGroupMembers,
  getBotGrantMode,
  getFlowGrantMode,
  getGroupGrantMode,
  getProjectGrantMode,
  isBotReadable,
  isGroupReadable,
  isProjectReadable,
  resolveRunAccess,
} from './grants';
import type { RpcResultFilterContext, RpcResultFilterSpec } from './result-filters';
import type { PrincipalAclPolicy } from './types';

function isGroupVisibleToPolicy(ctx: RpcResultFilterContext, policy: PrincipalAclPolicy, groupChatId: string): boolean {
  if (!isGroupReadable(getGroupGrantMode(policy, groupChatId))) return false;
  const gc = ctx.store.get<Item & { memberBotIds?: string[] }>(STORE_TABLES.group_chats, groupChatId);
  return !gc || filterAuthorizedGroupMembers(policy, gc.memberBotIds ?? [], false).length > 0;
}

function scopeProjectEntitiesForPolicy(
  ctx: RpcResultFilterContext,
  policy: PrincipalAclPolicy,
  item: Record<string, unknown>,
): Record<string, unknown> {
  const visibleBots = Array.isArray(item.memberBotIds)
    ? item.memberBotIds.filter(
        (bid): bid is string => typeof bid === 'string' && isBotReadable(getBotGrantMode(policy, bid)),
      )
    : [];
  const visibleGroups = Array.isArray(item.groupChatIds)
    ? item.groupChatIds.filter(
        (gid): gid is string => typeof gid === 'string' && isGroupVisibleToPolicy(ctx, policy, gid),
      )
    : [];
  const visibleFlows = Array.isArray(item.flowIds)
    ? item.flowIds.filter((fid): fid is string => typeof fid === 'string' && getFlowGrantMode(policy, fid) !== 'none')
    : [];
  const rawLead = typeof item.leadBotId === 'string' ? item.leadBotId : '';
  const leadBotId = rawLead && isBotReadable(getBotGrantMode(policy, rawLead)) ? rawLead : (visibleBots[0] ?? '');
  return {
    ...item,
    leadBotId,
    memberBotIds: visibleBots,
    groupChatIds: visibleGroups,
    flowIds: visibleFlows,
  };
}

function filterProjectConversations(ctx: RpcResultFilterContext, policy: PrincipalAclPolicy, value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const obj = value as { conversations?: unknown[] };
  if (!Array.isArray(obj.conversations)) return value;
  const filtered = obj.conversations.filter((entry) => {
    if (!entry || typeof entry !== 'object') return false;
    const row = entry as { kind?: unknown; entityId?: unknown; sessionId?: unknown };
    const entityId = typeof row.entityId === 'string' ? row.entityId.trim() : '';
    const sessionId = typeof row.sessionId === 'string' ? row.sessionId.trim() : '';
    if (!entityId || !sessionId) return false;
    if (row.kind === 'bot') {
      const mode = getBotGrantMode(policy, entityId);
      if (!isBotReadable(mode)) return false;
      const sess = ctx.store.get<
        Item & { botId?: string; ownerPrincipalId?: string; visibility?: 'private' | 'shared' }
      >(STORE_TABLES.bot_sessions, sessionId);
      return Boolean(sess && sess.botId === entityId && canAccessSession(policy, mode, sess));
    }
    if (row.kind === 'group') {
      const mode = getGroupGrantMode(policy, entityId);
      if (!isGroupReadable(mode)) return false;
      const gc = ctx.store.get<Item & { memberBotIds?: string[] }>(STORE_TABLES.group_chats, entityId);
      if (gc && filterAuthorizedGroupMembers(policy, gc.memberBotIds ?? [], false).length === 0) return false;
      const sess = ctx.store.get<
        Item & { groupChatId?: string; ownerPrincipalId?: string; visibility?: 'private' | 'shared' }
      >(STORE_TABLES.group_sessions, sessionId);
      return Boolean(sess && sess.groupChatId === entityId && canAccessGroupSession(policy, mode, sess));
    }
    return false;
  });
  return { ...obj, conversations: filtered };
}

export function createProjectRpcResultFilters(
  isTurnChangeSetReadable: (
    ctx: RpcResultFilterContext,
    policy: PrincipalAclPolicy,
    row: { botId?: unknown; sessionId?: unknown; runId?: unknown },
  ) => boolean,
): Readonly<Record<string, RpcResultFilterSpec>> {
  return {
    'projects.list': {
      filter: (ctx, policy, _input, value) => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
        const obj = value as { projects?: unknown[] };
        if (!Array.isArray(obj.projects)) return value;
        return {
          ...obj,
          projects: obj.projects
            .filter((item): item is Record<string, unknown> => {
              if (!item || typeof item !== 'object') return false;
              const id = (item as { id?: unknown }).id;
              return typeof id === 'string' && isProjectReadable(getProjectGrantMode(policy, id));
            })
            .map((item) => ({
              ...scopeProjectEntitiesForPolicy(ctx, policy, item),
              pendingConsentCount: 0,
              remoteGrantMode: getProjectGrantMode(policy, String(item.id)),
            })),
        };
      },
    },

    'projects.get': {
      filter: (ctx, policy, _input, value) => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
        const obj = value as { project?: Record<string, unknown>; automations?: unknown[] };
        const pid = typeof obj.project?.id === 'string' ? obj.project.id : '';
        const scopedProject =
          obj.project && typeof obj.project === 'object'
            ? scopeProjectEntitiesForPolicy(ctx, policy, obj.project)
            : obj.project;
        return {
          ...obj,
          ...(scopedProject ? { project: scopedProject } : {}),
          automations: [],
          remoteGrantMode: pid ? getProjectGrantMode(policy, pid) : 'none',
        };
      },
    },

    'projects.conversations.list': {
      filter: (ctx, policy, _input, value) => filterProjectConversations(ctx, policy, value),
    },

    'projects.conversations.forFile': {
      filter: (ctx, policy, _input, value) => filterProjectConversations(ctx, policy, value),
    },

    'projects.changes.list': {
      filter: (ctx, policy, _input, value) => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
        const obj = value as { changes?: unknown[] };
        if (!policy.capabilities.workspaceBrowseAndDiff || !Array.isArray(obj.changes)) {
          return { ...obj, changes: [] };
        }
        return {
          ...obj,
          changes: obj.changes.filter(
            (row) =>
              Boolean(row && typeof row === 'object') &&
              isTurnChangeSetReadable(ctx, policy, row as { botId?: unknown; sessionId?: unknown; runId?: unknown }),
          ),
        };
      },
    },

    'projects.schedules.list': {
      filter: (ctx, policy, _input, value) => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
        const obj = value as {
          enabledCount?: number;
          executedTodayCount?: number;
          failedCount?: number;
          nextAt?: number;
          items?: Array<Record<string, unknown>>;
          pendingConsents?: unknown[];
        };
        const rawItems = Array.isArray(obj.items) ? obj.items : [];
        const visibleItems = rawItems
          .filter((item) => {
            if (!item || typeof item !== 'object') return false;
            if (item.kind === 'watcher') return false;
            const scheduleId = typeof item.id === 'string' ? item.id.trim() : '';
            if (!scheduleId) return false;
            const rule = ctx.store.get<Item & Data>(STORE_TABLES.schedules, scheduleId);
            return Boolean(rule && !rule.deleted && ctx.isScheduleReadable(policy, rule));
          })
          .map((item) => {
            const lastRunId = typeof item.lastRunId === 'string' ? item.lastRunId.trim() : '';
            if (!lastRunId) {
              // Without a readable run attribution, strip any private occurrence summary for non-owners.
              const { lastSummary: _s, ...safe } = item;
              return safe;
            }
            const run = ctx.store.get<Run>(STORE_TABLES.runs, lastRunId);
            if (!run || !resolveRunAccess(ctx.store, policy, run).readable) {
              const { lastSummary: _s, lastRunId: _r, lastRanAt: _t, ...safe } = item;
              return {
                ...safe,
                lastStatus: 'idle',
                hasFailure: false,
                recentDots: ['empty', 'empty', 'empty', 'empty', 'empty', 'empty', 'empty'],
              };
            }
            return item;
          });
        const nowDate = new Date();
        let executedTodayCount = 0;
        for (const item of visibleItems) {
          if (typeof item.lastRanAt === 'number' && item.lastRanAt > 0) {
            const d = new Date(item.lastRanAt);
            if (
              d.getFullYear() === nowDate.getFullYear() &&
              d.getMonth() === nowDate.getMonth() &&
              d.getDate() === nowDate.getDate()
            ) {
              executedTodayCount += 1;
            }
          }
        }
        const enabledCount = visibleItems.filter((item) => item.enabled === true).length;
        const failedCount = visibleItems.filter((item) => item.hasFailure === true).length;
        const upcoming = visibleItems
          .map((item) => item.nextAt)
          .filter((ts): ts is number => typeof ts === 'number' && ts > 0)
          .sort((a, b) => a - b)[0];
        const { nextAt: _prevNextAt, ...rest } = obj;
        return {
          ...rest,
          enabledCount,
          executedTodayCount,
          failedCount,
          ...(upcoming !== undefined ? { nextAt: upcoming } : {}),
          items: visibleItems,
          pendingConsents: [],
        };
      },
    },

    'projects.memory.list': {
      filter: (_ctx, policy, _input, value) => {
        if (policy.capabilities.memoryAccess === 'full') return value;
        return { files: [] };
      },
    },

    'projects.memory.get': {
      filter: (_ctx, policy, _input, value) => {
        if (policy.capabilities.memoryAccess === 'full') return value;
        const fileName =
          value && typeof value === 'object' && typeof (value as { fileName?: unknown }).fileName === 'string'
            ? (value as { fileName: string }).fileName
            : 'MEMORY.md';
        return { fileName, content: '', sha256: '', bytes: 0, exists: false, redacted: true };
      },
    },

    'projects.automations.status': {
      filter: () => ({ items: [] }),
    },

    'projects.search': {
      filter: (ctx, policy, _input, value) => filterProjectConversations(ctx, policy, value),
    },
  };
}
