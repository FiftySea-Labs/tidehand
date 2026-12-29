import type {
  SessionsOverviewResponseDto,
  UnifiedSessionItemDto,
  UnifiedWorkspaceGroupDto,
} from '@tidehand/remote-protocol';
import type { Item } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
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
 * Per-principal ACL result filter for `sessions.overview`:
 * enforces BOT, Group Chat, member-BOT preview, and Project read/conversation isolation
 * while recomputing `counts` and `workspaces` so unauthorized totals never leak.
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
        const projectCounts = new Map<string, number>();
        let unscopedCount = 0;
        let needsAttention = 0;
        let pinned = 0;
        let activeTotal = 0;
        let archivedTotal = 0;

        for (const item of rawItems) {
          if (!item || typeof item !== 'object') continue;
          if (item.kind === 'bot') {
            const mode = getBotGrantMode(policy, item.entityId);
            if (!isBotReadable(mode)) continue;
            const sess = ctx.store.get<BotSessionAclRow>(STORE_TABLES.bot_sessions, item.sessionId);
            if (!sess || !canAccessSession(policy, mode, sess, { store: ctx.store, botId: item.entityId })) continue;
          } else if (item.kind === 'group') {
            const mode = getGroupGrantMode(policy, item.entityId);
            if (!isGroupReadable(mode)) continue;
            const gc = ctx.store.get<Item & { memberBotIds?: string[] }>(STORE_TABLES.group_chats, item.entityId);
            if (gc && filterAuthorizedGroupMembers(policy, gc.memberBotIds ?? [], false).length === 0) continue;
            const sess = ctx.store.get<GroupSessionAclRow>(STORE_TABLES.group_sessions, item.sessionId);
            if (!sess || !canAccessGroupSession(policy, mode, sess, { store: ctx.store, groupChatId: item.entityId })) {
              continue;
            }
          } else {
            continue;
          }

          if (item.projectId && !isProjectReadable(getProjectGrantMode(policy, item.projectId))) {
            continue;
          }

          const scopedItem = scopeSessionRuntimeSummaryForPolicy(
            ctx.store,
            policy,
            item.kind,
            item.entityId,
            item.sessionId,
            item as unknown as Record<string, unknown>,
          ) as unknown as UnifiedSessionItemDto;
          const nextRuntime = scopedItem.runtimeSummary;
          let nextItem: UnifiedSessionItemDto = scopedItem;
          if (item.kind === 'group') {
            const gc = ctx.store.get<Item & { memberBotIds?: string[] }>(STORE_TABLES.group_chats, item.entityId);
            if (gc && (gc.memberBotIds?.length ?? 0) > 0) {
              const allowedMembers = filterAuthorizedGroupMembers(policy, gc.memberBotIds ?? [], false);
              if (allowedMembers.length < (gc.memberBotIds?.length ?? 0) && nextItem.lastMessageRole === 'assistant') {
                const { lastMessagePreview: _dropPreview, ...restItem } = nextItem;
                nextItem = restItem;
              }
            }
          }
          filteredItems.push(nextItem);

          if (nextItem.archived) {
            archivedTotal += 1;
          } else {
            activeTotal += 1;
            const st = nextRuntime?.state ?? 'idle';
            if (st === 'awaiting' || st === 'error' || st === 'unread_done') needsAttention += 1;
            if (nextItem.pinned) pinned += 1;
            if (nextItem.projectId) {
              projectCounts.set(nextItem.projectId, (projectCounts.get(nextItem.projectId) ?? 0) + 1);
            } else {
              unscopedCount += 1;
            }
          }
        }

        const filteredWorkspaces: UnifiedWorkspaceGroupDto[] = [];
        for (const ws of rawWorkspaces) {
          if (!ws || typeof ws !== 'object') continue;
          if (ws.kind === 'unscoped_bots') {
            filteredWorkspaces.push({ ...ws, sessionCount: unscopedCount });
            continue;
          }
          if (ws.kind === 'project') {
            if (!isProjectReadable(getProjectGrantMode(policy, ws.id))) continue;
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
              sessionCount: projectCounts.get(ws.id) ?? 0,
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
            needsAttention,
            pinned,
            activeTotal,
            archivedTotal,
          },
        };
      },
    },
  };
}
