import { resolveUserMessagePlainDisplayText } from '@tidehand/remote-protocol';
import type { Handlers, Item, Store } from '../../shared/host';
import type { ProjectFileIndexRecord, ProjectRecord } from '../../shared/projects';
import { STORE_TABLES } from '../../shared/store-tables';
import { isPathInExcludedSubdir } from '../policy/project-scope';
import {
  canAccessBotMemory,
  canAccessGroupSession,
  canAccessSession,
  canReadMemoryRecord,
  filterAuthorizedGroupMembers,
  getBotGrantMode,
  getFlowGrantMode,
  getGroupGrantMode,
  getProjectExcludedSubdirs,
  getProjectGrantMode,
  isBotReadable,
  isGroupReadable,
  isOwnerPolicy,
  isProjectReadable,
  type RemoteAclStore,
} from '../remote/acl';
import { searchCursor } from './search-cursor';
import { integer, optionalText, text } from './common';
import {
  effectiveStatus,
  isMemoryEffectiveForPrompt,
  localDateString,
  normalizeMemoryRecord,
  type Memory,
} from './memory-model';

export type GlobalSearchResultKind =
  | 'bot'
  | 'group_chat'
  | 'flow'
  | 'session'
  | 'message'
  | 'schedule'
  | 'memory'
  | 'project'
  | 'project_file';

export type GlobalSearchArchiveFilter = 'active' | 'archived' | 'all';

export interface GlobalSearchHit {
  kind: GlobalSearchResultKind;
  id: string;
  title: string;
  snippet: string;
  path: string;
  botId?: string;
  groupChatId?: string;
  projectId?: string;
  relPath?: string;
  page?: number;
  sessionId?: string;
  messageId?: string;
  archived?: boolean;
  updatedAt?: number;
}

function resolveArchiveFilter(input: Record<string, unknown>): GlobalSearchArchiveFilter {
  const raw = input.includeArchived;
  if (raw === 'only' || raw === 'archived') return 'archived';
  if (raw === true || raw === 'all') return 'all';
  if (input.archiveFilter === 'archived' || input.archiveFilter === 'all' || input.archiveFilter === 'active') {
    return input.archiveFilter;
  }
  return 'active';
}

function matchesArchiveFilter(isArchived: boolean, filter: GlobalSearchArchiveFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'archived') return isArchived;
  return !isArchived;
}

function buildSnippet(source: string, query: string, maxLen = 140): string {
  const clean = source.replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  if (clean.length <= maxLen) return clean;
  const idx = clean.toLowerCase().indexOf(query.toLowerCase());
  if (idx < 0) return `${clean.slice(0, maxLen - 1)}…`;
  const start = Math.max(0, idx - 36);
  const end = Math.min(clean.length, start + maxLen);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < clean.length ? '…' : '';
  return `${prefix}${clean.slice(start, end)}${suffix}`;
}

/**
 * Cross-entity SQLite FTS5 global full-text search across messages, sessions,
 * BOTs, Flows, schedules, and effective memories with ACL isolation.
 */
export function createGlobalSearch(store: Store, aclStore?: RemoteAclStore) {
  const handlers: Handlers = {
    'search.global': (input) => {
      const query = text(input.query, 'query', 200).trim();
      const limit = input.limit === undefined ? 24 : integer(input.limit, 'limit', 1, 60);
      const archiveFilter = resolveArchiveFilter(input);
      const history = input.scope === 'message_history';
      const entity = history ? optionalText(input.entityId, 'entityId', 200) : undefined;
      const historyProject = history ? optionalText(input.projectId, 'projectId', 200) : undefined;
      const includePrivacyIsolated = !history && input.includePrivacyIsolated === true;
      const activeProjectId = history ? undefined : optionalText(input.activeProjectId, 'activeProjectId', 200);
      const principalId = optionalText(input.principalId, 'principalId', 128);
      const policy = principalId && aclStore ? aclStore.resolvePolicy(principalId) : undefined;
      const nonOwner = Boolean(policy && !isOwnerPolicy(policy));

      const token = history ? optionalText(input.cursor, 'cursor', 120) : undefined;
      const [baseToken, previousPrefix] = token?.split('~') ?? [];
      const cursor = searchCursor(
        [principalId, policy, archiveFilter, query, entity, input.entityKind, historyProject],
        baseToken,
      );
      if (history && (!store.searchMessageHistory || cursor.stale))
        return { query, items: [], indexState: cursor.stale ? 'stale' : 'building' };
      const pageLimit = history ? cursor.offset + limit + 1 : limit;
      const projectCache = new Map<string, ProjectRecord | undefined>();
      const getProjectById = (pid: string) => {
        if (!projectCache.has(pid)) projectCache.set(pid, store.get<ProjectRecord>(STORE_TABLES.projects, pid));
        return projectCache.get(pid);
      };
      const isProjectContentExcluded = (projectId?: string, sessionPrivacyIsolated?: boolean): boolean => {
        if (history && historyProject && historyProject !== projectId) return true;
        // Orphaned sessions from removed projects stay excluded until explicitly reclaimed on re-import,
        // regardless of includePrivacyIsolated.
        if (projectId && !getProjectById(projectId)) return true;
        if (includePrivacyIsolated) return false;
        if (sessionPrivacyIsolated === true) {
          return !(activeProjectId && projectId && activeProjectId === projectId);
        }
        if (!projectId) return false;
        if (history && nonOwner && policy && !isProjectReadable(getProjectGrantMode(policy, projectId))) return true;
        if (activeProjectId && activeProjectId === projectId) return false;
        return getProjectById(projectId)?.privacyIsolated === true;
      };
      const excludedGroupChatIds = new Set<string>();
      let hasPrivacyIsolatedProjects = false;
      if (!includePrivacyIsolated) {
        for (const prj of store.list<ProjectRecord>(STORE_TABLES.projects)) {
          if (prj.privacyIsolated === true && prj.id !== activeProjectId) {
            hasPrivacyIsolatedProjects = true;
            for (const gcId of prj.groupChatIds ?? []) excludedGroupChatIds.add(gcId);
          }
        }
        if (!hasPrivacyIsolatedProjects && store.list(STORE_TABLES.project_removal_tombstones).length > 0) {
          hasPrivacyIsolatedProjects = true;
        }
      }

      const shouldOverfetch = nonOwner || archiveFilter !== 'active' || hasPrivacyIsolatedProjects;
      const rawHits = history
        ? store.searchMessageHistory!(query)
        : store.searchGlobal
          ? store.searchGlobal(query, shouldOverfetch ? Math.min(400, limit * 10) : Math.min(100, limit * 3))
          : [];

      const botCache = new Map<string, Item | undefined>();
      const getBot = (botId: string) => {
        if (!botCache.has(botId)) botCache.set(botId, store.get(STORE_TABLES.bots, botId));
        return botCache.get(botId);
      };

      const canAccessBotAcl = (botId: string): boolean => {
        const bot = getBot(botId);
        if (!bot) return false;
        if (!nonOwner || !policy) return true;
        return isBotReadable(getBotGrantMode(policy, botId));
      };

      const canSeeBot = (botId: string): boolean => {
        if (!canAccessBotAcl(botId)) return false;
        const bot = getBot(botId);
        return matchesArchiveFilter(bot?.archived === true, archiveFilter);
      };

      const canSeeFlow = (flow: Item): boolean => {
        if (!matchesArchiveFilter(flow.archived === true, archiveFilter)) return false;
        if (!nonOwner || !policy) return true;
        return getFlowGrantMode(policy, flow.id) !== 'none';
      };

      const hits: GlobalSearchHit[] = [];
      const seen = new Set<string>();
      const lowerQuery = query.toLowerCase();

      // Include authorized multi-BOT group chats whose name or instructions match the query.
      for (const gc of store.list<
        Item & { name?: string; instructions?: string; memberBotIds?: string[]; archived?: boolean; updatedAt?: number }
      >(STORE_TABLES.group_chats)) {
        if (history || hits.length >= limit) break;
        if (excludedGroupChatIds.has(gc.id)) continue;
        const gcArchived = gc.archived === true;
        if (!matchesArchiveFilter(gcArchived, archiveFilter)) continue;
        if (nonOwner && policy) {
          if (!isGroupReadable(getGroupGrantMode(policy, gc.id))) continue;
          const visibleMembers = filterAuthorizedGroupMembers(
            policy,
            Array.isArray(gc.memberBotIds) ? gc.memberBotIds : [],
            false,
          );
          if (visibleMembers.length === 0) continue;
        }
        const name = String(gc.name ?? '');
        const instructions = String(gc.instructions ?? '');
        if (!name.toLowerCase().includes(lowerQuery) && !instructions.toLowerCase().includes(lowerQuery)) continue;
        const key = `group_chat:${gc.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        hits.push({
          kind: 'group_chat',
          id: gc.id,
          title: name || gc.id,
          snippet: buildSnippet(instructions, query),
          path: `groups/${gc.id}`,
          groupChatId: gc.id,
          ...(gcArchived ? { archived: true } : {}),
          updatedAt: typeof gc.updatedAt === 'number' ? gc.updatedAt : undefined,
        });
      }

      for (const row of rawHits) {
        if (hits.length >= pageLimit) break;
        const body = row.body;
        if (history) {
          if (row.scope !== 'messages' && row.scope !== 'group_messages') continue;
          if (body.hiddenNoReply === true) continue;
          if (
            entity &&
            (row.scope === 'messages'
              ? input.entityKind !== 'bot' || body.botId !== entity
              : input.entityKind !== 'group' || body.groupChatId !== entity)
          )
            continue;
        }
        if (row.scope === 'bots') {
          if (!canSeeBot(row.id)) continue;
          const botArchived = body.archived === true;
          const name = String(body.name ?? '');
          const summary = String(body.summary ?? '');
          if (nonOwner && !name.toLowerCase().includes(lowerQuery) && !summary.toLowerCase().includes(lowerQuery)) {
            continue;
          }
          const key = `bot:${row.id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          hits.push({
            kind: 'bot',
            id: row.id,
            title: name || row.id,
            snippet: buildSnippet(nonOwner ? summary : String(body.summary ?? body.role ?? ''), query),
            path: `bots/${row.id}`,
            botId: row.id,
            ...(botArchived ? { archived: true } : {}),
            updatedAt: typeof body.updatedAt === 'number' ? body.updatedAt : undefined,
          });
        } else if (row.scope === 'flows') {
          if (!canSeeFlow(body)) continue;
          const flowArchived = body.archived === true;
          const key = `flow:${row.id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          hits.push({
            kind: 'flow',
            id: row.id,
            title: String(body.name ?? row.id),
            snippet: buildSnippet(String(body.goal ?? ''), query),
            path: `flows/${row.id}`,
            ...(flowArchived ? { archived: true } : {}),
            updatedAt: typeof body.updatedAt === 'number' ? body.updatedAt : undefined,
          });
        } else if (row.scope === 'bot_sessions') {
          const botId = typeof body.botId === 'string' ? body.botId : '';
          if (!botId || !canAccessBotAcl(botId)) continue;
          const sessionProjectId = typeof body.projectId === 'string' ? body.projectId : undefined;
          if (isProjectContentExcluded(sessionProjectId, body.privacyIsolated === true)) continue;
          const bot = getBot(botId);
          const sessionArchived = body.archived === true || bot?.archived === true;
          if (!matchesArchiveFilter(sessionArchived, archiveFilter)) continue;
          if (
            nonOwner &&
            policy &&
            !canAccessSession(
              policy,
              getBotGrantMode(policy, botId),
              body as {
                botId?: string;
                projectId?: string;
                ownerPrincipalId?: string;
                visibility?: 'private' | 'shared';
              },
              { store, botId },
            )
          ) {
            continue;
          }
          const key = `session:${row.id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          hits.push({
            kind: 'session',
            id: row.id,
            title: String(body.title ?? 'Conversation'),
            snippet: String(bot?.name ?? botId),
            path: `bots/${botId}`,
            botId,
            sessionId: row.id,
            ...(sessionProjectId ? { projectId: sessionProjectId } : {}),
            ...(sessionArchived ? { archived: true } : {}),
            updatedAt: typeof body.updatedAt === 'number' ? body.updatedAt : undefined,
          });
        } else if (row.scope === 'messages') {
          const botId = typeof body.botId === 'string' ? body.botId : '';
          const sessionId = typeof body.sessionId === 'string' ? body.sessionId : '';
          if (!botId || !sessionId || !canAccessBotAcl(botId)) continue;
          const session = store.get<
            Item & {
              botId?: string;
              projectId?: string;
              privacyIsolated?: boolean;
              ownerPrincipalId?: string;
              visibility?: 'private' | 'shared';
            }
          >(STORE_TABLES.bot_sessions, sessionId);
          if (!session) continue;
          if (isProjectContentExcluded(session.projectId, session.privacyIsolated === true)) continue;
          const bot = getBot(botId);
          const msgArchived = session.archived === true || bot?.archived === true;
          if (!matchesArchiveFilter(msgArchived, archiveFilter)) continue;
          if (
            nonOwner &&
            policy &&
            !canAccessSession(policy, getBotGrantMode(policy, botId), session, { store, botId })
          )
            continue;
          const key = `message:${row.id}`;
          if (seen.has(key)) continue;
          const rawMsgText = String(body.text ?? '');
          const isLegacyCardAction = body.role === 'user' && rawMsgText.startsWith('[A2UI Action] ');
          const cleanMsgText =
            body.role === 'user'
              ? resolveUserMessagePlainDisplayText({ text: rawMsgText, cardAction: body.cardAction })
              : rawMsgText;
          if (isLegacyCardAction && !cleanMsgText.toLowerCase().includes(query.toLowerCase())) continue;
          seen.add(key);
          hits.push({
            kind: 'message',
            id: row.id,
            title: `${String(bot?.name ?? 'BOT')} · ${String(session.title ?? 'Chat')}`,
            snippet: buildSnippet(cleanMsgText, query),
            path: `bots/${botId}`,
            botId,
            sessionId,
            ...(session.projectId ? { projectId: session.projectId } : {}),
            messageId: row.id,
            ...(msgArchived ? { archived: true } : {}),
            updatedAt: typeof body.createdAt === 'number' ? body.createdAt : undefined,
          });
        } else if (row.scope === 'schedules') {
          if (nonOwner || archiveFilter === 'archived') continue;
          const scheduleProjectId = typeof body.projectId === 'string' ? body.projectId : undefined;
          if (isProjectContentExcluded(scheduleProjectId)) continue;
          const key = `schedule:${row.id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          hits.push({
            kind: 'schedule',
            id: row.id,
            title: String(body.name ?? body.title ?? row.id),
            snippet: buildSnippet(String(body.summary ?? body.prompt ?? ''), query),
            path: `schedules/${row.id}`,
            updatedAt: typeof body.updatedAt === 'number' ? body.updatedAt : undefined,
          });
        } else if (row.scope === 'memories') {
          const botId = typeof body.botId === 'string' ? body.botId : '';
          if (!botId || !canSeeBot(botId)) continue;
          const mem = normalizeMemoryRecord(body as unknown as Memory);
          if (effectiveStatus(mem) !== 'active' || !isMemoryEffectiveForPrompt(mem, localDateString(Date.now()))) {
            continue;
          }
          if (nonOwner && policy && (!canAccessBotMemory(policy, botId) || !canReadMemoryRecord(policy, botId, mem))) {
            continue;
          }
          // Enforce privacyIsolated fence: skip memories whose sourceRefs originate from an excluded isolated or removed project session.
          if (!includePrivacyIsolated && Array.isArray(mem.sourceRefs) && mem.sourceRefs.length > 0) {
            const hasIsolatedSource = mem.sourceRefs.some((ref) => {
              const sess = store.get<Item & { projectId?: string; privacyIsolated?: boolean }>(
                STORE_TABLES.bot_sessions,
                ref,
              );
              if (sess && isProjectContentExcluded(sess.projectId, sess.privacyIsolated === true)) return true;
              const msg = store.get<Item & { sessionId?: string }>(STORE_TABLES.messages, ref);
              if (msg?.sessionId) {
                const msgSess = store.get<Item & { projectId?: string; privacyIsolated?: boolean }>(
                  STORE_TABLES.bot_sessions,
                  msg.sessionId,
                );
                if (msgSess && isProjectContentExcluded(msgSess.projectId, msgSess.privacyIsolated === true))
                  return true;
              }
              return false;
            });
            if (hasIsolatedSource) continue;
          }
          const bot = getBot(botId);
          const key = `memory:${row.id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          hits.push({
            kind: 'memory',
            id: row.id,
            title: `${String(bot?.name ?? 'BOT')} · Memory`,
            snippet: buildSnippet(String(mem.text ?? ''), query),
            path: `bots/${botId}`,
            botId,
            ...(bot?.archived === true ? { archived: true } : {}),
            updatedAt: typeof mem.updatedAt === 'number' ? mem.updatedAt : undefined,
          });
        } else if (row.scope === 'group_chats') {
          if (excludedGroupChatIds.has(row.id)) continue;
          const gcArchived = body.archived === true;
          if (!matchesArchiveFilter(gcArchived, archiveFilter)) continue;
          if (nonOwner && policy) {
            if (!isGroupReadable(getGroupGrantMode(policy, row.id))) continue;
            const visibleMembers = filterAuthorizedGroupMembers(
              policy,
              Array.isArray(body.memberBotIds) ? (body.memberBotIds as string[]) : [],
              false,
            );
            if (visibleMembers.length === 0) continue;
          }
          const key = `group_chat:${row.id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          hits.push({
            kind: 'group_chat',
            id: row.id,
            title: String(body.name ?? row.id),
            snippet: buildSnippet(String(body.instructions ?? ''), query),
            path: `groups/${row.id}`,
            groupChatId: row.id,
            ...(gcArchived ? { archived: true } : {}),
            updatedAt: typeof body.updatedAt === 'number' ? body.updatedAt : undefined,
          });
        } else if (row.scope === 'group_messages') {
          const groupChatId = typeof body.groupChatId === 'string' ? body.groupChatId : '';
          const groupSessionId = typeof body.groupSessionId === 'string' ? body.groupSessionId : '';
          if (!groupChatId || !groupSessionId) continue;
          const gc = store.get<Item & { name?: string; memberBotIds?: string[]; archived?: boolean }>(
            STORE_TABLES.group_chats,
            groupChatId,
          );
          if (!gc) continue;
          const session = store.get<
            Item & {
              title?: string;
              archived?: boolean;
              projectId?: string;
              privacyIsolated?: boolean;
              ownerPrincipalId?: string;
              visibility?: 'private' | 'shared';
            }
          >(STORE_TABLES.group_sessions, groupSessionId);
          if (!session) continue;
          if (
            isProjectContentExcluded(session.projectId, session.privacyIsolated === true) ||
            excludedGroupChatIds.has(groupChatId)
          )
            continue;
          const gmArchived = gc.archived === true || session.archived === true;
          if (!matchesArchiveFilter(gmArchived, archiveFilter)) continue;
          if (nonOwner && policy) {
            const groupMode = getGroupGrantMode(policy, groupChatId);
            if (!isGroupReadable(groupMode)) continue;
            const visibleMembers = filterAuthorizedGroupMembers(
              policy,
              Array.isArray(gc.memberBotIds) ? gc.memberBotIds : [],
              false,
            );
            if (visibleMembers.length === 0) continue;
            if (!canAccessGroupSession(policy, groupMode, session, { store, groupChatId })) continue;
            const sender =
              body.sender && typeof body.sender === 'object' ? (body.sender as Record<string, unknown>) : undefined;
            if (
              sender?.kind === 'bot' &&
              typeof sender.botId === 'string' &&
              sender.botId &&
              !isBotReadable(getBotGrantMode(policy, sender.botId))
            ) {
              continue;
            }
          }
          const key = `group_message:${row.id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          hits.push({
            kind: 'message',
            id: row.id,
            title: `${String(gc.name ?? 'Group chat')} · ${String(session.title ?? 'Chat')}`,
            snippet: buildSnippet(String(body.text ?? ''), query),
            path: `groups/${groupChatId}/${groupSessionId}`,
            groupChatId,
            sessionId: groupSessionId,
            ...(session.projectId ? { projectId: session.projectId } : {}),
            messageId: row.id,
            ...(gmArchived ? { archived: true } : {}),
            updatedAt: typeof body.createdAt === 'number' ? body.createdAt : undefined,
          });
        } else if (row.scope === 'projects') {
          const projectArchived = body.archived === true;
          if (!matchesArchiveFilter(projectArchived, archiveFilter)) continue;
          if (nonOwner && policy && !isProjectReadable(getProjectGrantMode(policy, row.id))) continue;
          const key = `project:${row.id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          hits.push({
            kind: 'project',
            id: row.id,
            title: String(body.name ?? row.id),
            snippet: String(body.templateId ?? 'Project'),
            path: `projects/${row.id}`,
            projectId: row.id,
            ...(projectArchived ? { archived: true } : {}),
            updatedAt: typeof body.updatedAt === 'number' ? body.updatedAt : undefined,
          });
        } else if (row.scope === 'project_file_index') {
          const projectId = typeof body.projectId === 'string' ? body.projectId : '';
          const relPath = typeof body.relPath === 'string' ? body.relPath : '';
          if (!projectId || !relPath) continue;
          if (isProjectContentExcluded(projectId)) continue;
          const proj = getProjectById(projectId);
          if (!proj) continue;
          const projArchived = proj.archived === true;
          if (!matchesArchiveFilter(projArchived, archiveFilter)) continue;
          if (nonOwner && policy) {
            if (!isProjectReadable(getProjectGrantMode(policy, projectId))) continue;
            const excluded = getProjectExcludedSubdirs(policy, projectId);
            if (excluded.length > 0 && isPathInExcludedSubdir(proj.rootPath, relPath, excluded)) {
              continue;
            }
          }
          const key = `project_file:${projectId}:${relPath}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const snippetSource = String(body.bodyText ?? '') || String(body.frontmatterTokens ?? '') || relPath;
          hits.push({
            kind: 'project_file',
            id: row.id,
            title: `${String(body.title ?? body.name ?? relPath)} · ${String(proj.name ?? 'Project')}`,
            snippet: buildSnippet(snippetSource, query) || relPath,
            path: `projects/${projectId}?file=${encodeURIComponent(relPath)}`,
            projectId,
            relPath,
            ...(projArchived ? { archived: true } : {}),
            updatedAt: typeof body.mtimeMs === 'number' ? body.mtimeMs : undefined,
          });
        }
      }

      // Include authorized project files from host-local FTS5 index (strictly enforcing ACL + excludedSubdirs).
      if (history) {
        // A pending row can change rank when the index drains between two page requests.
        const prefix = (end: number) =>
          searchCursor(
            hits
              .slice(0, end)
              .map((hit) => [hit.kind, hit.id, hit.sessionId, hit.groupChatId, hit.botId, hit.updatedAt]),
          ).at(end);
        if (token && (cursor.offset > hits.length || previousPrefix !== prefix(cursor.offset)))
          return { query, items: [], indexState: 'stale' };
        const end = cursor.offset + limit;
        return {
          query,
          items: hits.slice(cursor.offset, cursor.offset + limit),
          indexState: 'ready',
          nextCursor: hits.length >= pageLimit ? cursor.at(end) + '~' + prefix(end) : undefined,
        };
      }
      if (hits.length < limit) {
        const remaining = limit - hits.length;
        const projectHits = store.searchProjectFilesFts
          ? store.searchProjectFilesFts({
              query,
              limit: shouldOverfetch ? Math.min(200, remaining * 6) : Math.min(80, remaining * 3),
            })
          : [];
        for (const pHit of projectHits) {
          if (hits.length >= limit) break;
          if (isProjectContentExcluded(pHit.projectId)) continue;
          const project = getProjectById(pHit.projectId);
          if (!project) continue;
          if (!matchesArchiveFilter(project.archived === true, archiveFilter)) continue;
          if (nonOwner && policy) {
            if (!isProjectReadable(getProjectGrantMode(policy, project.id))) continue;
            const excluded = getProjectExcludedSubdirs(policy, project.id);
            if (excluded.length > 0 && isPathInExcludedSubdir(project.rootPath, pHit.relPath, excluded)) {
              continue;
            }
          }
          const key = `project_file:${project.id}:${pHit.relPath}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const idxMeta = store.get<ProjectFileIndexRecord>(
            STORE_TABLES.project_file_index,
            `${project.id}:${pHit.relPath}`,
          );
          hits.push({
            kind: 'project_file',
            id: `${project.id}:${pHit.relPath}`,
            title: `${project.name} · ${pHit.title || pHit.relPath}`,
            snippet: pHit.snippet || buildSnippet(pHit.relPath, query),
            path: `projects/${encodeURIComponent(project.id)}`,
            projectId: project.id,
            relPath: pHit.relPath,
            ...(project.archived ? { archived: true } : {}),
            ...(typeof idxMeta?.mtimeMs === 'number' ? { updatedAt: idxMeta.mtimeMs } : {}),
          });
        }
      }

      return { query, items: hits };
    },
  };

  return { handlers };
}
