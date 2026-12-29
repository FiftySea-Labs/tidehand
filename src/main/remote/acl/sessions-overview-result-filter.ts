import type {
  SessionsOverviewResponseDto,
  UnifiedSessionItemDto,
  UnifiedWorkspaceGroupDto,
} from '@tidehand/remote-protocol';
import type { Item } from '../../../shared/host';
import type { ProjectRecord } from '../../../shared/projects';
import { STORE_TABLES } from '../../../shared/store-tables';
import { redactInlineSecrets } from '../../policy/redact';
import { scopeSessionRuntimeSummaryForPolicy } from './attention-policy';
import {
  canAccessGroupSession,
  canAccessSession,
  filterAuthorizedGroupMembers,
  getBotGrantMode,
  getGroupGrantMode,
  getProjectGrantMode,
  isBotReadable,
  isGroupReadable,
  isProjectReadable,
} from './grants';
import type { RpcResultFilterSpec } from './result-filters';

type BotSessionAclRow = Item & {
  botId?: string;
  projectId?: string;
  ownerPrincipalId?: string;
  visibility?: 'private' | 'shared';
};

type GroupSessionAclRow = Item & {
  groupChatId?: string;
  projectId?: string;
  ownerPrincipalId?: string;
  visibility?: 'private' | 'shared';
};

/**
 * Defense-in-depth per-principal ACL result filter for `sessions.overview`:
 * enforces BOT, Group Chat, member-BOT preview/error redaction, and Project isolation
 * (including `secondaryLock` and `privacyIsolated`), while preserving cross-state counts
 * when no unauthorized rows were dropped and adjusting counts accurately when rows are stripped.
 */
export function createSessionsOverviewResultFilters(): Record<string, RpcResultFilterSpec> {
  return {
    'sessions.overview': {
      filter: (ctx, policy, _input, value) => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
        const raw = value as SessionsOverviewResponseDto;
        const rawItems = Array.isArray(raw.items) ? raw.items : [];
        const rawWorkspaces = Array.isArray(raw.workspaces) ? raw.workspaces : [];

        const filteredItems: UnifiedSessionItemDto[] = [];
        let strippedActive = 0;
        let strippedArchived = 0;
        let strippedNeedsAttention = 0;
        let strippedPinned = 0;
        const strippedByProject = new Map<string, number>();
        let strippedUnscoped = 0;

        for (const item of rawItems) {
          if (!item || typeof item !== 'object') continue;
          let allowed = true;
          if (item.kind === 'bot') {
            const mode = getBotGrantMode(policy, item.entityId);
            const sess = ctx.store.get<BotSessionAclRow>(STORE_TABLES.bot_sessions, item.sessionId);
            if (
              !isBotReadable(mode) ||
              !sess ||
              !canAccessSession(policy, mode, sess, { store: ctx.store, botId: item.entityId })
            ) {
              allowed = false;
            }
          } else if (item.kind === 'group') {
            const mode = getGroupGrantMode(policy, item.entityId);
            const gc = ctx.store.get<Item & { memberBotIds?: string[] }>(STORE_TABLES.group_chats, item.entityId);
            const sess = ctx.store.get<GroupSessionAclRow>(STORE_TABLES.group_sessions, item.sessionId);
            if (
              !isGroupReadable(mode) ||
              (gc && filterAuthorizedGroupMembers(policy, gc.memberBotIds ?? [], false).length === 0) ||
              !sess ||
              !canAccessGroupSession(policy, mode, sess, { store: ctx.store, groupChatId: item.entityId })
            ) {
              allowed = false;
            }
          } else {
            allowed = false;
          }

          if (allowed && item.projectId) {
            const prj = ctx.store.get<ProjectRecord>(STORE_TABLES.projects, item.projectId);
            if (
              !isProjectReadable(getProjectGrantMode(policy, item.projectId)) ||
              prj?.privacyIsolated === true ||
              prj?.secondaryLock === true
            ) {
              allowed = false;
            }
          }

          if (!allowed) {
            if (item.archived) {
              strippedArchived += 1;
            } else {
              strippedActive += 1;
              const st = item.runtimeSummary?.state ?? 'idle';
              if (st === 'awaiting' || st === 'error' || st === 'unread_done') strippedNeedsAttention += 1;
              if (item.pinned) strippedPinned += 1;
              if (item.projectId) {
                strippedByProject.set(item.projectId, (strippedByProject.get(item.projectId) ?? 0) + 1);
              } else {
                strippedUnscoped += 1;
              }
            }
            continue;
          }

          const beforeState = item.runtimeSummary?.state ?? 'idle';
          const wasAttention =
            !item.archived && (beforeState === 'awaiting' || beforeState === 'error' || beforeState === 'unread_done');
          const scopedItem = scopeSessionRuntimeSummaryForPolicy(
            ctx.store,
            policy,
            item.kind,
            item.entityId,
            item.sessionId,
            item as unknown as Record<string, unknown>,
          ) as unknown as UnifiedSessionItemDto;
          const afterState = scopedItem.runtimeSummary?.state ?? 'idle';
          const isStillAttention =
            !scopedItem.archived &&
            (afterState === 'awaiting' || afterState === 'error' || afterState === 'unread_done');
          if (wasAttention && !isStillAttention) {
            strippedNeedsAttention += 1;
          }
          let nextItem: UnifiedSessionItemDto = scopedItem;
          if (nextItem.runtimeSummary?.lastError) {
            nextItem = {
              ...nextItem,
              runtimeSummary: {
                ...nextItem.runtimeSummary,
                lastError: redactInlineSecrets(nextItem.runtimeSummary.lastError),
              },
            };
          }
          if (item.kind === 'group') {
            const gc = ctx.store.get<Item & { memberBotIds?: string[] }>(STORE_TABLES.group_chats, item.entityId);
            if (gc && (gc.memberBotIds?.length ?? 0) > 0) {
              const allowedMembers = filterAuthorizedGroupMembers(policy, gc.memberBotIds ?? [], false);
              if (allowedMembers.length < (gc.memberBotIds?.length ?? 0)) {
                const { lastError: _dropErr, ...safeRuntime } = nextItem.runtimeSummary;
                const base = { ...nextItem, runtimeSummary: safeRuntime };
                if (base.lastMessageRole === 'assistant') {
                  const { lastMessagePreview: _dropPreview, ...restItem } = base;
                  nextItem = restItem;
                } else {
                  nextItem = base;
                }
              }
            }
          }
          filteredItems.push(nextItem);
        }

        const filteredWorkspaces: UnifiedWorkspaceGroupDto[] = [];
        for (const ws of rawWorkspaces) {
          if (!ws || typeof ws !== 'object') continue;
          if (ws.kind === 'unscoped_bots') {
            filteredWorkspaces.push({
              ...ws,
              sessionCount: Math.max(0, ws.sessionCount - strippedUnscoped),
            });
            continue;
          }
          if (ws.kind === 'project') {
            const prj = ctx.store.get<ProjectRecord>(STORE_TABLES.projects, ws.id);
            if (
              !isProjectReadable(getProjectGrantMode(policy, ws.id)) ||
              prj?.privacyIsolated === true ||
              prj?.secondaryLock === true
            ) {
              continue;
            }
            const defaultBotOk =
              ws.defaultEntityKind === 'bot' && ws.defaultEntityId
                ? isBotReadable(getBotGrantMode(policy, ws.defaultEntityId))
                : false;
            const defaultGroupOk =
              ws.defaultEntityKind === 'group' && ws.defaultEntityId
                ? isGroupReadable(getGroupGrantMode(policy, ws.defaultEntityId))
                : false;
            filteredWorkspaces.push({
              id: ws.id,
              kind: 'project',
              name: ws.name,
              sessionCount: Math.max(0, ws.sessionCount - (strippedByProject.get(ws.id) ?? 0)),
              ...(defaultBotOk
                ? { defaultEntityKind: 'bot' as const, defaultEntityId: ws.defaultEntityId }
                : defaultGroupOk
                  ? { defaultEntityKind: 'group' as const, defaultEntityId: ws.defaultEntityId }
                  : {}),
            });
          }
        }

        return {
          ...raw,
          items: filteredItems,
          workspaces: filteredWorkspaces,
          counts: {
            needsAttention: Math.max(0, (raw.counts?.needsAttention ?? 0) - strippedNeedsAttention),
            pinned: Math.max(0, (raw.counts?.pinned ?? 0) - strippedPinned),
            activeTotal: Math.max(0, (raw.counts?.activeTotal ?? 0) - strippedActive),
            archivedTotal: Math.max(0, (raw.counts?.archivedTotal ?? 0) - strippedArchived),
          },
        };
      },
    },
  };
}
