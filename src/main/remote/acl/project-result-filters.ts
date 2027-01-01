import { realpathSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import type { Data, Item, Run, Store } from '../../../shared/host';
import type { ProjectRecord } from '../../../shared/projects';
import { STORE_TABLES } from '../../../shared/store-tables';
import { within } from '../../platform/safe-fs';
import { findProjectForExecutor, isPathInExcludedSubdir } from '../../policy/project-scope';
import { scopeSessionRuntimeSummaryForPolicy } from './attention-policy';
import {
  canAccessGroupSession,
  canAccessSession,
  filterAuthorizedGroupMembers,
  getBotGrantMode,
  getFlowGrantMode,
  getGroupGrantMode,
  getProjectConversationMode,
  getProjectExcludedSubdirs,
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

function resolveProjectExclusionContext(
  ctx: RpcResultFilterContext,
  policy: PrincipalAclPolicy,
  input: Data,
): { projectId: string; rootPath?: string; excludedSubdirs: string[] } {
  const projectId =
    typeof input.projectId === 'string' && input.projectId.trim()
      ? input.projectId.trim()
      : typeof input.id === 'string' && input.id.trim()
        ? input.id.trim()
        : '';
  if (!projectId) return { projectId: '', excludedSubdirs: [] };
  const excludedSubdirs = getProjectExcludedSubdirs(policy, projectId);
  if (excludedSubdirs.length === 0) return { projectId, excludedSubdirs: [] };
  const project = ctx.store.get<ProjectRecord>(STORE_TABLES.projects, projectId);
  return { projectId, rootPath: project?.rootPath, excludedSubdirs };
}

function filterProjectConversations(
  ctx: RpcResultFilterContext,
  policy: PrincipalAclPolicy,
  input: Data,
  value: unknown,
): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const obj = value as { conversations?: unknown[] };
  if (!Array.isArray(obj.conversations)) return value;

  const { projectId, rootPath, excludedSubdirs } = resolveProjectExclusionContext(ctx, policy, input);
  const requestedRelPath = typeof input.relPath === 'string' ? input.relPath.trim() : '';
  if (
    requestedRelPath &&
    rootPath &&
    excludedSubdirs.length > 0 &&
    isPathInExcludedSubdir(rootPath, requestedRelPath, excludedSubdirs)
  ) {
    return { ...obj, conversations: [] };
  }

  const filtered: unknown[] = [];
  for (const entry of obj.conversations) {
    if (!entry || typeof entry !== 'object') continue;
    const row = entry as {
      kind?: unknown;
      entityId?: unknown;
      sessionId?: unknown;
      referencedRelPaths?: unknown;
      [key: string]: unknown;
    };
    const entityId = typeof row.entityId === 'string' ? row.entityId.trim() : '';
    const sessionId = typeof row.sessionId === 'string' ? row.sessionId.trim() : '';
    if (!entityId || !sessionId) continue;
    if (row.kind === 'bot') {
      const mode = getBotGrantMode(policy, entityId);
      if (!isBotReadable(mode)) continue;
      const sess = ctx.store.get<
        Item & { botId?: string; projectId?: string; ownerPrincipalId?: string; visibility?: 'private' | 'shared' }
      >(STORE_TABLES.bot_sessions, sessionId);
      if (
        !sess ||
        sess.botId !== entityId ||
        !canAccessSession(policy, mode, sess, {
          store: ctx.store,
          botId: entityId,
          ...(projectId ? { projectId } : {}),
        })
      ) {
        continue;
      }
    } else if (row.kind === 'group') {
      const mode = getGroupGrantMode(policy, entityId);
      if (!isGroupReadable(mode)) continue;
      const gc = ctx.store.get<Item & { memberBotIds?: string[] }>(STORE_TABLES.group_chats, entityId);
      if (gc && filterAuthorizedGroupMembers(policy, gc.memberBotIds ?? [], false).length === 0) continue;
      const sess = ctx.store.get<
        Item & {
          groupChatId?: string;
          projectId?: string;
          ownerPrincipalId?: string;
          visibility?: 'private' | 'shared';
        }
      >(STORE_TABLES.group_sessions, sessionId);
      if (
        !sess ||
        sess.groupChatId !== entityId ||
        !canAccessGroupSession(policy, mode, sess, {
          store: ctx.store,
          groupChatId: entityId,
          ...(projectId ? { projectId } : {}),
        })
      ) {
        continue;
      }
    } else {
      continue;
    }

    const scopedRow = scopeSessionRuntimeSummaryForPolicy(
      ctx.store,
      policy,
      row.kind === 'group' ? 'group' : 'bot',
      entityId,
      sessionId,
      row,
    );
    if (rootPath && excludedSubdirs.length > 0 && Array.isArray(scopedRow.referencedRelPaths)) {
      const scrubbed = scopedRow.referencedRelPaths.filter(
        (rel): rel is string => typeof rel === 'string' && !isPathInExcludedSubdir(rootPath, rel, excludedSubdirs),
      );
      filtered.push({ ...scopedRow, referencedRelPaths: scrubbed });
    } else {
      filtered.push(scopedRow);
    }
  }
  const requestedLimit =
    typeof input.limit === 'number' && Number.isFinite(input.limit)
      ? Math.max(1, Math.min(200, Math.trunc(input.limit)))
      : 100;
  return { ...obj, conversations: filtered.slice(0, requestedLimit) };
}

export function resolveTurnChangeSetProject(
  store: Store,
  row: { projectId?: unknown; cwd?: unknown; botId?: unknown },
): ProjectRecord | undefined {
  if (typeof row.projectId === 'string' && row.projectId.trim()) {
    const byId = store.get<ProjectRecord>(STORE_TABLES.projects, row.projectId.trim());
    if (byId && !byId.archived && byId.rootPath) return byId;
  }
  if (typeof row.cwd === 'string' && row.cwd.trim()) {
    let cwdReal: string;
    try {
      cwdReal = realpathSync(row.cwd);
    } catch {
      cwdReal = resolve(row.cwd);
    }
    for (const project of store.list<ProjectRecord>(STORE_TABLES.projects)) {
      if (project.archived || !project.rootPath) continue;
      let prjReal: string;
      try {
        prjReal = realpathSync(project.rootPath);
      } catch {
        prjReal = resolve(project.rootPath);
      }
      if (within(prjReal, cwdReal)) return project;
    }
  }
  if (typeof row.botId === 'string' && row.botId.trim()) {
    const botId = row.botId.trim();
    if (botId.startsWith('flow:')) {
      return findProjectForExecutor(store, 'flow', botId.slice('flow:'.length));
    }
    return findProjectForExecutor(store, 'bot', botId);
  }
  return undefined;
}

export function resolveChangeSetTargetPath(projectRoot: string, cwd: unknown, relPath: string): string {
  if (!relPath || isAbsolute(relPath)) return relPath;
  if (typeof cwd === 'string' && cwd.trim()) {
    let prjReal: string;
    let cwdReal: string;
    try {
      prjReal = realpathSync(projectRoot);
    } catch {
      prjReal = resolve(projectRoot);
    }
    try {
      cwdReal = realpathSync(cwd);
    } catch {
      cwdReal = resolve(cwd);
    }
    if (within(prjReal, cwdReal)) {
      return resolve(cwdReal, relPath);
    }
  }
  return relPath;
}

export function redactChangeSetForExcludedSubdirs(
  row: Record<string, unknown>,
  rootPath: string,
  excludedSubdirs: readonly string[],
): Record<string, unknown> | null {
  if (!Array.isArray(row.files)) return row;
  const visibleFiles: Array<Record<string, unknown>> = [];
  let redactedCount = 0;
  for (const fileEntry of row.files) {
    if (!fileEntry || typeof fileEntry !== 'object') continue;
    const f = fileEntry as Record<string, unknown>;
    const relPath = typeof f.path === 'string' ? f.path : typeof f.relPath === 'string' ? f.relPath : '';
    const target = relPath ? resolveChangeSetTargetPath(rootPath, row.cwd, relPath) : '';
    if (target && isPathInExcludedSubdir(rootPath, target, excludedSubdirs)) {
      redactedCount += 1;
      continue;
    }
    visibleFiles.push(f);
  }
  if (redactedCount === 0) return row;
  if (visibleFiles.length === 0) return null;
  let additions = 0;
  let deletions = 0;
  for (const f of visibleFiles) {
    if (typeof f.additions === 'number') additions += f.additions;
    if (typeof f.deletions === 'number') deletions += f.deletions;
  }
  return {
    ...row,
    files: visibleFiles,
    fileCount: visibleFiles.length,
    ...(typeof row.additions === 'number' ? { additions } : {}),
    ...(typeof row.deletions === 'number' ? { deletions } : {}),
  };
}

export function redactChangeSetDetailForExcludedSubdirs(
  row: Record<string, unknown>,
  rootPath: string,
  excludedSubdirs: readonly string[],
  options?: { returnNullIfEmpty?: boolean },
): Record<string, unknown> | null {
  const rawFiles = Array.isArray(row.files) ? row.files : [];
  const rawDiffs = Array.isArray(row.diffs) ? row.diffs : [];
  const visibleFiles = rawFiles.filter((entry) => {
    if (!entry || typeof entry !== 'object') return false;
    const f = entry as Record<string, unknown>;
    const rel = typeof f.path === 'string' ? f.path : typeof f.relPath === 'string' ? f.relPath : '';
    const target = rel ? resolveChangeSetTargetPath(rootPath, row.cwd, rel) : '';
    return !target || !isPathInExcludedSubdir(rootPath, target, excludedSubdirs);
  });
  const visibleDiffs = rawDiffs.filter((entry) => {
    if (!entry || typeof entry !== 'object') return false;
    const d = entry as Record<string, unknown>;
    const rel = typeof d.path === 'string' ? d.path : typeof d.relPath === 'string' ? d.relPath : '';
    const target = rel ? resolveChangeSetTargetPath(rootPath, row.cwd, rel) : '';
    return !target || !isPathInExcludedSubdir(rootPath, target, excludedSubdirs);
  });
  if (
    options?.returnNullIfEmpty &&
    (rawFiles.length > 0 || rawDiffs.length > 0) &&
    visibleFiles.length === 0 &&
    visibleDiffs.length === 0
  ) {
    return null;
  }
  let additions = 0;
  let deletions = 0;
  const unifiedParts: string[] = [];
  const statSource = rawDiffs.length > 0 ? visibleDiffs : visibleFiles;
  for (const item of statSource as Array<Record<string, unknown>>) {
    if (typeof item.additions === 'number') additions += item.additions;
    if (typeof item.deletions === 'number') deletions += item.deletions;
    if (typeof item.unifiedDiff === 'string' && item.unifiedDiff) unifiedParts.push(item.unifiedDiff);
  }
  return {
    ...row,
    files: visibleFiles,
    ...(Array.isArray(row.diffs) ? { diffs: visibleDiffs } : {}),
    fileCount: visibleFiles.length,
    additions,
    deletions,
    ...(typeof row.unifiedDiff === 'string' || Array.isArray(row.diffs)
      ? { unifiedDiff: unifiedParts.join('\n') }
      : {}),
  };
}

export function filterTurnChangeSetRowForPolicy(
  store: Store,
  policy: PrincipalAclPolicy,
  row: Record<string, unknown>,
  kind: 'summary' | 'detail',
): Record<string, unknown> | null {
  const project = resolveTurnChangeSetProject(store, row);
  if (!project?.rootPath) return row;
  const excludedSubdirs = getProjectExcludedSubdirs(policy, project.id);
  if (excludedSubdirs.length === 0) return row;
  return kind === 'summary'
    ? redactChangeSetForExcludedSubdirs(row, project.rootPath, excludedSubdirs)
    : redactChangeSetDetailForExcludedSubdirs(row, project.rootPath, excludedSubdirs, { returnNullIfEmpty: true });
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
              if (typeof id !== 'string') return false;
              const mode = getProjectGrantMode(policy, id);
              if (!isProjectReadable(mode)) return false;
              if ((item as { archived?: unknown }).archived === true && mode !== 'manage') return false;
              return true;
            })
            .map((item) => ({
              ...scopeProjectEntitiesForPolicy(ctx, policy, item),
              pendingConsentCount: 0,
              remoteGrantMode: getProjectGrantMode(policy, String(item.id)),
              conversationMode: getProjectConversationMode(policy, String(item.id)),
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
          ...(pid ? { conversationMode: getProjectConversationMode(policy, pid) } : {}),
        };
      },
    },

    'projects.conversations.list': {
      filter: (ctx, policy, input, value) => filterProjectConversations(ctx, policy, input, value),
    },

    'projects.conversations.forFile': {
      filter: (ctx, policy, input, value) => filterProjectConversations(ctx, policy, input, value),
    },

    'projects.changes.list': {
      filter: (ctx, policy, input, value) => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
        const obj = value as { changes?: unknown[] };
        if (!policy.capabilities.workspaceBrowseAndDiff || !Array.isArray(obj.changes)) {
          return { ...obj, changes: [] };
        }
        const { rootPath, excludedSubdirs } = resolveProjectExclusionContext(ctx, policy, input);
        const visibleChanges: unknown[] = [];
        for (const row of obj.changes) {
          if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
          if (!isTurnChangeSetReadable(ctx, policy, row as { botId?: unknown; sessionId?: unknown; runId?: unknown })) {
            continue;
          }
          if (rootPath && excludedSubdirs.length > 0) {
            const redacted = redactChangeSetForExcludedSubdirs(
              row as Record<string, unknown>,
              rootPath,
              excludedSubdirs,
            );
            if (!redacted) continue;
            visibleChanges.push(redacted);
          } else {
            visibleChanges.push(row);
          }
        }
        return {
          ...obj,
          changes: visibleChanges,
        };
      },
    },

    'projects.changes.get': {
      filter: (ctx, policy, input, value) => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
        const row = value as Record<string, unknown>;
        if (
          !policy.capabilities.workspaceBrowseAndDiff ||
          !isTurnChangeSetReadable(ctx, policy, row as { botId?: unknown; sessionId?: unknown; runId?: unknown })
        ) {
          return {
            ...row,
            files: [],
            diffs: [],
            fileCount: 0,
            additions: 0,
            deletions: 0,
            unifiedDiff: '',
            redacted: true,
          };
        }
        const { rootPath, excludedSubdirs } = resolveProjectExclusionContext(ctx, policy, input);
        if (!rootPath || excludedSubdirs.length === 0) return row;
        return redactChangeSetDetailForExcludedSubdirs(row, rootPath, excludedSubdirs);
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
      filter: (_ctx, policy, input, value) => {
        const pid = typeof input.projectId === 'string' ? input.projectId.trim() : '';
        if (policy.capabilities.memoryAccess === 'full' || (pid && getProjectGrantMode(policy, pid) === 'manage')) {
          return value;
        }
        return { files: [] };
      },
    },

    'projects.memory.get': {
      filter: (_ctx, policy, input, value) => {
        const pid = typeof input.projectId === 'string' ? input.projectId.trim() : '';
        if (policy.capabilities.memoryAccess === 'full' || (pid && getProjectGrantMode(policy, pid) === 'manage')) {
          return value;
        }
        const fileName =
          value && typeof value === 'object' && typeof (value as { fileName?: unknown }).fileName === 'string'
            ? (value as { fileName: string }).fileName
            : 'MEMORY.md';
        return { fileName, content: '', sha256: '', bytes: 0, exists: false, redacted: true };
      },
    },

    'projects.memory.proposals.list': {
      filter: (_ctx, policy, input, value) => {
        const pid = typeof input.projectId === 'string' ? input.projectId.trim() : '';
        if (pid && getProjectGrantMode(policy, pid) === 'manage') return value;
        return { proposals: [] };
      },
    },

    'projects.automations.status': {
      filter: (_ctx, policy, input, value) => {
        const pid = typeof input.projectId === 'string' ? input.projectId.trim() : '';
        if (pid && getProjectGrantMode(policy, pid) === 'manage') return value;
        return { items: [] };
      },
    },

    'projects.search': {
      filter: (ctx, policy, input, value) => {
        const convFiltered = filterProjectConversations(ctx, policy, input, value);
        if (!convFiltered || typeof convFiltered !== 'object' || Array.isArray(convFiltered)) return convFiltered;
        const { rootPath, excludedSubdirs } = resolveProjectExclusionContext(ctx, policy, input);
        if (!rootPath || excludedSubdirs.length === 0) return convFiltered;
        const obj = convFiltered as Record<string, unknown>;
        const filterByRelPath = (arr: unknown) =>
          Array.isArray(arr)
            ? arr.filter((entry) => {
                if (!entry || typeof entry !== 'object') return false;
                const rel =
                  typeof (entry as { relPath?: unknown }).relPath === 'string'
                    ? (entry as { relPath: string }).relPath
                    : '';
                return !rel || !isPathInExcludedSubdir(rootPath, rel, excludedSubdirs);
              })
            : arr;
        return {
          ...obj,
          ...(Array.isArray(obj.files) ? { files: filterByRelPath(obj.files) } : {}),
          ...(Array.isArray(obj.hits) ? { hits: filterByRelPath(obj.hits) } : {}),
        };
      },
    },
  };
}
