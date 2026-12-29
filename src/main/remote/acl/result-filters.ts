import {
  computeUnifiedInboxCounts,
  type UnifiedInboxItem,
  type UnifiedInboxSnapshot,
  type UnreadConversationItem,
} from '@tidehand/remote-protocol';
import type { Data, Item, Run, Store } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { isOccurrenceVisibleToPrincipal } from '../../schedules/occurrence-history';
import { projectRemoteControlActionRow } from '../control-action-projection';
import {
  evaluateAttentionAccess,
  scopeFlowListStatusForPolicy,
  scopeSessionRuntimeSummaryForPolicy,
} from './attention-policy';
import {
  collectDelegatedApprovalStepScope,
  matchesDelegatedApprovalStep,
  redactDelegatedApprovalStepRecord,
  redactDelegatedApprovalStepsOnRun,
} from './attention-redaction';
import {
  canAccessBotMemory,
  canAccessGroupSession,
  canAccessSession,
  canPolicyReadGroupInboxRunItem,
  filterAuthorizedGroupMembers,
  getBotGrantMode,
  getFlowGrantMode,
  getGroupGrantMode,
  isBotReadable,
  isGroupReadable,
  isOwnerPolicy,
  resolveAttachmentUploaderPrincipalId,
  resolveRunAccess,
} from './grants';
import { createConversationRewindResultFilters } from './conversation-result-filters';
import { createDelegatedRpcResultFilters } from './delegated-result-filters';
import { filterGroupMessagesPageForPolicy, filterGroupRoundForPolicy } from './group-result-filters';
import {
  canPolicyAccessRunMemory,
  isMemoryStepLike,
  redactMemoryStepRecord,
  redactMemoryStepsOnRun,
} from './memory-step-redaction';
import { createProjectRpcResultFilters, filterTurnChangeSetRowForPolicy } from './project-result-filters';
import { createSessionsOverviewResultFilters } from './sessions-overview-result-filter';
import type { PrincipalAclPolicy } from './types';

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

export interface RpcResultFilterContext {
  store: Store;
  readBotId: (input: Data) => string;
  readGroupChatId: (input: Data) => string;
  isScheduleReadable: (policy: PrincipalAclPolicy, rule: Data) => boolean;
  decorateAttentionForPolicy: (
    policy: PrincipalAclPolicy,
    record: Record<string, unknown>,
  ) => Record<string, unknown> | undefined;
}

export interface RpcResultFilterSpec {
  /** When true, runs even for Owner policies (e.g. requesterOnly privacy & host_local_only stripping). */
  applyToOwner?: boolean;
  filter: (ctx: RpcResultFilterContext, policy: PrincipalAclPolicy, input: Data, value: unknown) => unknown;
}

function stripMemoryReadsFromMessage(entry: unknown): unknown {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
  const record = entry as Record<string, unknown>;
  if (!Object.hasOwn(record, 'memoryReads')) return entry;
  const { memoryReads: _stripped, ...rest } = record;
  return rest;
}

function stripMemoryReadsFromPage(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const page = value as { items?: unknown[]; messages?: unknown[]; [key: string]: unknown };
  let changed = false;
  const next: Record<string, unknown> = { ...page };
  if (Array.isArray(page.items)) {
    const strippedItems = page.items.map(stripMemoryReadsFromMessage);
    if (strippedItems.some((item, idx) => item !== page.items![idx])) {
      next.items = strippedItems;
      changed = true;
    }
  }
  if (Array.isArray(page.messages)) {
    const strippedMessages = page.messages.map(stripMemoryReadsFromMessage);
    if (strippedMessages.some((item, idx) => item !== page.messages![idx])) {
      next.messages = strippedMessages;
      changed = true;
    }
  }
  return changed ? next : value;
}

function isTurnChangeSetReadable(
  ctx: RpcResultFilterContext,
  policy: PrincipalAclPolicy,
  row: { botId?: unknown; sessionId?: unknown; runId?: unknown },
): boolean {
  if (!policy.capabilities.workspaceBrowseAndDiff) return false;
  const botId = typeof row.botId === 'string' ? row.botId.trim() : '';
  const sessionId = typeof row.sessionId === 'string' ? row.sessionId.trim() : '';
  const runId = typeof row.runId === 'string' ? row.runId.trim() : '';
  if (botId.startsWith('flow:')) {
    const flowId = botId.slice('flow:'.length);
    if (!flowId || getFlowGrantMode(policy, flowId) === 'none') return false;
    if (runId) {
      const run = ctx.store.get<Run>(STORE_TABLES.runs, runId);
      if (run && !resolveRunAccess(ctx.store, policy, run).readable) return false;
    }
    return true;
  }
  if (botId && sessionId) {
    const mode = getBotGrantMode(policy, botId);
    if (!isBotReadable(mode)) return false;
    const sess = ctx.store.get<BotSessionAclRow>(STORE_TABLES.bot_sessions, sessionId);
    return Boolean(sess && sess.botId === botId && canAccessSession(policy, mode, sess, { store: ctx.store, botId }));
  }
  if (runId) {
    const run = ctx.store.get<Run>(STORE_TABLES.runs, runId);
    return Boolean(run && resolveRunAccess(ctx.store, policy, run).readable);
  }
  return false;
}

const RPC_RESULT_FILTERS: Readonly<Record<string, RpcResultFilterSpec>> = {
  'attention.list': {
    applyToOwner: true,
    filter: (ctx, policy, _input, value) => {
      if (!Array.isArray(value)) return value;
      const out: unknown[] = [];
      for (const item of value) {
        if (!item || typeof item !== 'object') continue;
        const decorated = ctx.decorateAttentionForPolicy(policy, item as Record<string, unknown>);
        if (decorated) out.push(decorated);
      }
      return out;
    },
  },

  ...createSessionsOverviewResultFilters(),

  'inbox.snapshot': {
    applyToOwner: true,
    filter: (ctx, policy, _input, value) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
      const snapshot = value as UnifiedInboxSnapshot;
      const owner = isOwnerPolicy(policy);
      const isEntityVisible = (entity: { kind: string; id: string; sessionId?: string }): boolean => {
        if (entity.kind === 'system') return owner;
        if (entity.kind === 'bot') {
          if (owner) return true;
          const mode = getBotGrantMode(policy, entity.id);
          if (!isBotReadable(mode)) return false;
          if (entity.sessionId) {
            const sess = ctx.store.get<BotSessionAclRow>(STORE_TABLES.bot_sessions, entity.sessionId);
            return Boolean(sess && canAccessSession(policy, mode, sess, { store: ctx.store, botId: entity.id }));
          }
          return true;
        }
        if (entity.kind === 'flow') return owner || getFlowGrantMode(policy, entity.id) !== 'none';
        if (entity.kind === 'group') {
          if (owner) return true;
          const mode = getGroupGrantMode(policy, entity.id);
          if (!isGroupReadable(mode)) return false;
          const gc = ctx.store.get<Item & { memberBotIds?: string[] }>(STORE_TABLES.group_chats, entity.id);
          if (gc && filterAuthorizedGroupMembers(policy, gc.memberBotIds ?? [], false).length === 0) return false;
          if (entity.sessionId) {
            const sess = ctx.store.get<GroupSessionAclRow>(STORE_TABLES.group_sessions, entity.sessionId);
            return Boolean(
              sess && canAccessGroupSession(policy, mode, sess, { store: ctx.store, groupChatId: entity.id }),
            );
          }
          return true;
        }
        return false;
      };

      const filteredItems: UnifiedInboxItem[] = [];
      for (const item of Array.isArray(snapshot.items) ? snapshot.items : []) {
        // Tier D invariant: host-local-only items (pairing, local browser locks, macOS TCC) never leave the host.
        if (item.availability === 'host_local_only') continue;
        if (!isEntityVisible(item.entity)) continue;
        if (!canPolicyReadGroupInboxRunItem(ctx.store, policy, item)) continue;
        if (
          !owner &&
          (item.kind === 'mcp_auth_required' ||
            item.kind === 'memory_candidate' ||
            item.kind === 'project_memory_proposal' ||
            item.kind === 'flow_optimization' ||
            item.kind === 'skill_learning_suggestion' ||
            item.kind === 'proactive_feedback' ||
            (item.kind === 'follow_up' && !item.entity.sessionId?.trim()) ||
            (item.kind === 'switch_offer' && !policy.capabilities.canSelectBotModel))
        ) {
          continue;
        }
        if (
          !owner &&
          item.kind === 'failed_flow_run' &&
          item.payload &&
          ('optimizationSuggestionId' in item.payload || 'optimizationTitle' in item.payload)
        ) {
          const { optimizationSuggestionId: _dropId, optimizationTitle: _dropTitle, ...safePayload } = item.payload;
          filteredItems.push({ ...item, payload: safePayload });
          continue;
        }
        if (item.kind === 'attention_approval' || item.kind === 'attention_input' || item.kind === 'browser_handoff') {
          if (item.payload?.attention && typeof item.payload.attention === 'object') {
            const rawAtt = item.payload.attention as Record<string, unknown>;
            const access = evaluateAttentionAccess(ctx.store, policy, rawAtt);
            if (!access.visible || !access.countsAsActionable) continue;
            const decorated = ctx.decorateAttentionForPolicy(policy, rawAtt);
            if (!decorated) continue;
            filteredItems.push({
              ...item,
              payload: { ...item.payload, attention: decorated },
            });
            continue;
          }
          if (typeof item.ref === 'string' && item.ref) {
            const att = ctx.store.get<Item & { runId?: string; kind?: string; details?: Data }>(
              STORE_TABLES.attention_requests,
              item.ref,
            );
            if (att) {
              const access = evaluateAttentionAccess(ctx.store, policy, att as unknown as Record<string, unknown>);
              if (!access.visible || !access.countsAsActionable) continue;
              if (!ctx.decorateAttentionForPolicy(policy, att as unknown as Record<string, unknown>)) {
                continue;
              }
            }
          }
        }
        filteredItems.push(item);
      }

      const filteredUnread: UnreadConversationItem[] = (
        Array.isArray(snapshot.unreadConversations) ? snapshot.unreadConversations : []
      ).filter((entry) =>
        isEntityVisible({
          kind: entry.entityKind,
          id: entry.entityId,
          sessionId: entry.sessionId,
        }),
      );

      const filteredResolved = (Array.isArray(snapshot.resolved) ? snapshot.resolved : []).filter((entry) => {
        if (
          !owner &&
          (entry.kind === 'mcp_auth_required' ||
            entry.kind === 'memory_candidate' ||
            entry.kind === 'project_memory_proposal' ||
            entry.kind === 'flow_optimization' ||
            entry.kind === 'skill_learning_suggestion' ||
            entry.kind === 'proactive_feedback' ||
            (entry.kind === 'follow_up' && !entry.entity.sessionId?.trim()) ||
            (entry.kind === 'switch_offer' && !policy.capabilities.canSelectBotModel))
        ) {
          return false;
        }
        if (
          (entry.kind === 'attention_approval' ||
            entry.kind === 'attention_input' ||
            entry.kind === 'browser_handoff') &&
          typeof entry.ref === 'string' &&
          entry.ref
        ) {
          const att = ctx.store.get<Item & { runId?: string; kind?: string; details?: Data }>(
            STORE_TABLES.attention_requests,
            entry.ref,
          );
          if (att) {
            const access = evaluateAttentionAccess(ctx.store, policy, att as unknown as Record<string, unknown>);
            if (!access.visible || !access.countsAsActionable) return false;
            if (!ctx.decorateAttentionForPolicy(policy, att as unknown as Record<string, unknown>)) {
              return false;
            }
          }
        }
        if (!canPolicyReadGroupInboxRunItem(ctx.store, policy, entry)) return false;
        return isEntityVisible(entry.entity);
      });

      return {
        ...snapshot,
        items: filteredItems,
        unreadConversations: filteredUnread,
        resolved: filteredResolved,
        counts: computeUnifiedInboxCounts(filteredItems, filteredUnread),
      };
    },
  },

  'bots.list': {
    filter: (_ctx, policy, _input, value) => {
      if (!Array.isArray(value)) return value;
      return value
        .filter((item): item is Record<string, unknown> => {
          if (!item || typeof item !== 'object') return false;
          const id = (item as { id?: unknown }).id;
          return typeof id === 'string' && isBotReadable(getBotGrantMode(policy, id));
        })
        .map((item) => ({
          ...item,
          remoteGrantMode: getBotGrantMode(policy, String(item.id)),
        }));
    },
  },

  'bots.get': {
    filter: (_ctx, policy, _input, value) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
      const bot = value as Record<string, unknown>;
      return {
        ...bot,
        remoteGrantMode: typeof bot.id === 'string' ? getBotGrantMode(policy, bot.id) : 'none',
      };
    },
  },

  ...createProjectRpcResultFilters(isTurnChangeSetReadable),

  'botGroups.list': {
    filter: (ctx, policy, _input, value) => {
      if (!Array.isArray(value)) return value;
      // Never expose empty groups that would leak private owner BOTs or groups.
      const visibleGroupIds = new Set<string>();
      for (const bot of ctx.store.list<Item & { archived?: boolean; groupId?: string }>(STORE_TABLES.bots)) {
        if (!bot.archived && bot.groupId && isBotReadable(getBotGrantMode(policy, bot.id))) {
          visibleGroupIds.add(bot.groupId);
        }
      }
      for (const gc of ctx.store.list<Item & { archived?: boolean; groupId?: string; memberBotIds?: string[] }>(
        STORE_TABLES.group_chats,
      )) {
        if (
          !gc.archived &&
          gc.groupId &&
          isGroupReadable(getGroupGrantMode(policy, gc.id)) &&
          filterAuthorizedGroupMembers(policy, gc.memberBotIds ?? [], false).length > 0
        ) {
          visibleGroupIds.add(gc.groupId);
        }
      }
      return value.filter((item) => {
        if (!item || typeof item !== 'object') return false;
        const id = (item as { id?: unknown }).id;
        return typeof id === 'string' && visibleGroupIds.has(id);
      });
    },
  },

  'flowGroups.list': {
    filter: (ctx, policy, _input, value) => {
      if (!Array.isArray(value)) return value;
      const visibleFlowGroupIds = new Set<string>();
      for (const flow of ctx.store.list<Item & { archived?: boolean; groupId?: string }>(STORE_TABLES.flows)) {
        if (!flow.archived && flow.groupId && getFlowGrantMode(policy, flow.id) !== 'none') {
          visibleFlowGroupIds.add(flow.groupId);
        }
      }
      return value.filter((item) => {
        if (!item || typeof item !== 'object') return false;
        const id = (item as { id?: unknown }).id;
        return typeof id === 'string' && visibleFlowGroupIds.has(id);
      });
    },
  },

  'groupChats.list': {
    filter: (_ctx, policy, _input, value) => {
      if (!Array.isArray(value)) return value;
      const out: Record<string, unknown>[] = [];
      for (const item of value) {
        if (!item || typeof item !== 'object') continue;
        const gc = item as Record<string, unknown> & { id?: string; memberBotIds?: string[]; leadBotId?: string };
        if (typeof gc.id !== 'string') continue;
        const mode = getGroupGrantMode(policy, gc.id);
        if (!isGroupReadable(mode)) continue;
        const visibleMembers = filterAuthorizedGroupMembers(
          policy,
          Array.isArray(gc.memberBotIds) ? gc.memberBotIds : [],
          false,
        );
        if (visibleMembers.length === 0) continue;
        const leadBotId =
          typeof gc.leadBotId === 'string' && visibleMembers.includes(gc.leadBotId) ? gc.leadBotId : visibleMembers[0];
        const { sharingSummary: _omitSharing, ...safeGc } = gc;
        out.push({
          ...safeGc,
          memberBotIds: visibleMembers,
          leadBotId,
          remoteGrantMode: mode,
        });
      }
      return out;
    },
  },

  'groupChats.get': {
    filter: (_ctx, policy, _input, value) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
      const gc = value as Record<string, unknown> & { id?: string; memberBotIds?: string[]; leadBotId?: string };
      const mode = typeof gc.id === 'string' ? getGroupGrantMode(policy, gc.id) : 'none';
      const visibleMembers = filterAuthorizedGroupMembers(
        policy,
        Array.isArray(gc.memberBotIds) ? gc.memberBotIds : [],
        false,
      );
      const leadBotId =
        typeof gc.leadBotId === 'string' && visibleMembers.includes(gc.leadBotId) ? gc.leadBotId : visibleMembers[0];
      const { sharingSummary: _omitSharing, ...safeGc } = gc;
      return {
        ...safeGc,
        memberBotIds: visibleMembers,
        leadBotId,
        remoteGrantMode: mode,
      };
    },
  },

  'groupChats.sessions.list': {
    filter: (ctx, policy, input, value) => {
      if (!Array.isArray(value)) return value;
      const groupChatId = ctx.readGroupChatId(input);
      const groupMode = getGroupGrantMode(policy, groupChatId);
      return value
        .filter((item) => {
          if (!item || typeof item !== 'object') return false;
          return canAccessGroupSession(policy, groupMode, item as GroupSessionAclRow, {
            store: ctx.store,
            groupChatId,
          });
        })
        .map((item) => {
          const {
            botCursors: _omit,
            botCompactions: _omitCompactions,
            guestBotCursors: _omitGuestCursors,
            guestBotCompactions: _omitGuestCompactions,
            ...rest
          } = item as Record<string, unknown>;
          const sid = typeof rest.id === 'string' ? rest.id : '';
          return sid ? scopeSessionRuntimeSummaryForPolicy(ctx.store, policy, 'group', groupChatId, sid, rest) : rest;
        });
    },
  },

  'groupChats.messages.page': {
    filter: (ctx, policy, _input, value) => filterGroupMessagesPageForPolicy(policy, value, ctx.store),
  },

  'groupChats.rounds.get': {
    filter: (ctx, policy, _input, value) => filterGroupRoundForPolicy(ctx.store, policy, value),
  },

  'groupChats.cancelRound': {
    filter: (ctx, policy, _input, value) => filterGroupRoundForPolicy(ctx.store, policy, value),
  },

  'conversations.page': {
    filter: (ctx, policy, input, value) => {
      const botId = ctx.readBotId(input);
      if (botId && canAccessBotMemory(policy, botId)) return value;
      return stripMemoryReadsFromPage(value);
    },
  },

  'conversations.openBot': {
    filter: (ctx, policy, input, value) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
      const botId = ctx.readBotId(input);
      if (botId && canAccessBotMemory(policy, botId)) return value;
      const obj = value as { page?: unknown; [key: string]: unknown };
      if (!obj.page) return value;
      const strippedPage = stripMemoryReadsFromPage(obj.page);
      return strippedPage === obj.page ? value : { ...obj, page: strippedPage };
    },
  },

  'conversations.exportMarkdown': {
    filter: (ctx, policy, input, value) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
      const botId = ctx.readBotId(input);
      if (botId && canAccessBotMemory(policy, botId)) return value;
      const record = value as Record<string, unknown>;
      if (!Object.hasOwn(record, 'memoryReads')) return value;
      const { memoryReads: _stripped, ...rest } = record;
      return rest;
    },
  },

  'conversations.list': {
    filter: (ctx, policy, input, value) => {
      if (!Array.isArray(value)) return value;
      const botId = ctx.readBotId(input);
      const botMode = getBotGrantMode(policy, botId);
      return value
        .filter((item) => {
          if (!item || typeof item !== 'object') return false;
          return canAccessSession(policy, botMode, item as BotSessionAclRow, { store: ctx.store, botId });
        })
        .map((item) => {
          const rec = item as Record<string, unknown>;
          const sid = typeof rec.id === 'string' ? rec.id : '';
          return sid ? scopeSessionRuntimeSummaryForPolicy(ctx.store, policy, 'bot', botId, sid, rec) : item;
        });
    },
  },

  'conversations.search': {
    filter: (ctx, policy, input, value) => {
      if (!Array.isArray(value)) return value;
      const botId = ctx.readBotId(input);
      const botMode = getBotGrantMode(policy, botId);
      const memoryAllowed = Boolean(botId && canAccessBotMemory(policy, botId));
      return value
        .filter((entry) => {
          if (!entry || typeof entry !== 'object') return false;
          const sess = (entry as { session?: BotSessionAclRow }).session;
          return Boolean(sess && canAccessSession(policy, botMode, sess, { store: ctx.store, botId }));
        })
        .map((entry) => {
          if (memoryAllowed || !entry || typeof entry !== 'object') return entry;
          const record = entry as { message?: unknown; [key: string]: unknown };
          if (!record.message) return entry;
          const stripped = stripMemoryReadsFromMessage(record.message);
          return stripped === record.message ? entry : { ...record, message: stripped };
        });
    },
  },

  'flows.list': {
    filter: (ctx, policy, _input, value) => {
      if (!Array.isArray(value)) return value;
      return value
        .filter((item): item is Record<string, unknown> => {
          if (!item || typeof item !== 'object') return false;
          const id = (item as { id?: unknown }).id;
          return typeof id === 'string' && getFlowGrantMode(policy, id) !== 'none';
        })
        .map((item) =>
          scopeFlowListStatusForPolicy(ctx.store, policy, String(item.id), {
            ...item,
            remoteGrantMode: getFlowGrantMode(policy, String(item.id)),
          }),
        );
    },
  },

  'grants.list': {
    filter: (ctx, policy, _input, value) => {
      if (!Array.isArray(value)) return [];
      return value.filter((item) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
        const grant = item as {
          executor?: { kind?: unknown; id?: unknown };
          toolName?: unknown;
          resourcePath?: unknown;
          resourceIdentity?: unknown;
          directoryIdentity?: unknown;
          ruleId?: unknown;
        };
        const execKind = grant.executor?.kind;
        const execId = typeof grant.executor?.id === 'string' ? grant.executor.id.trim() : '';
        if (!execId) return false;
        if (execKind === 'bot') {
          if (!isBotReadable(getBotGrantMode(policy, execId))) return false;
        } else if (execKind === 'flow') {
          if (getFlowGrantMode(policy, execId) === 'none') return false;
        } else {
          return false;
        }

        // Non-owners never see host filesystem path grants (`read_file` or any resourcePath/inode identity);
        // only MCP and Computer Use capability grants needed for authorized BOT/Flow inspector status.
        if (grant.resourcePath || grant.resourceIdentity || grant.directoryIdentity) return false;
        const toolName = typeof grant.toolName === 'string' ? grant.toolName : '';
        const isAllowedCapabilityGrant =
          toolName.startsWith('mcp_') || toolName === 'computer_use:*' || toolName.startsWith('cua_');
        if (!isAllowedCapabilityGrant) return false;

        if (typeof grant.ruleId === 'string' && grant.ruleId.trim()) {
          const rule = ctx.store.get<Item & Data>(STORE_TABLES.schedules, grant.ruleId.trim());
          if (!rule || rule.deleted || !ctx.isScheduleReadable(policy, rule)) return false;
        }
        return true;
      });
    },
  },

  'schedules.list': {
    filter: (ctx, policy, _input, value) => {
      const stripOwnerChannelFields = (item: unknown) => {
        if (isOwnerPolicy(policy) || !item || typeof item !== 'object') return item;
        const record = item as Record<string, unknown>;
        if (!Object.hasOwn(record, 'channelDelivery')) return item;
        const { channelDelivery: _stripped, ...rest } = record;
        return rest;
      };
      const stripOccurrenceFields = (occ: unknown) => {
        if (!occ || typeof occ !== 'object') return occ;
        const record = occ as Record<string, unknown>;
        const dropPrincipal = Object.hasOwn(record, 'principalId');
        const dropChannelDeliveries = !isOwnerPolicy(policy) && Object.hasOwn(record, 'channelDeliveries');
        if (!dropPrincipal && !dropChannelDeliveries) return occ;
        const next = { ...record };
        if (dropPrincipal) delete next.principalId;
        if (dropChannelDeliveries) delete next.channelDeliveries;
        return next;
      };
      if (Array.isArray(value)) {
        return value
          .filter((item) => item && typeof item === 'object' && ctx.isScheduleReadable(policy, item as Data))
          .map(stripOwnerChannelFields);
      }
      if (value && typeof value === 'object' && Array.isArray((value as { rules?: unknown }).rules)) {
        const obj = value as { rules: unknown[]; occurrences?: unknown[] };
        const readableRules = obj.rules
          .filter((item) => item && typeof item === 'object' && ctx.isScheduleReadable(policy, item as Data))
          .map(stripOwnerChannelFields);
        const readableIds = new Set(
          readableRules
            .map((item) => (item as { id?: unknown }).id)
            .filter((id): id is string => typeof id === 'string'),
        );
        const readableOccurrences = Array.isArray(obj.occurrences)
          ? obj.occurrences
              .filter((occ) => {
                if (!occ || typeof occ !== 'object') return false;
                const row = occ as { scheduleId?: unknown; runId?: unknown; principalId?: unknown };
                const sid = row.scheduleId;
                if (typeof sid !== 'string' || !readableIds.has(sid)) return false;
                return isOccurrenceVisibleToPrincipal(
                  ctx.store,
                  policy,
                  row as Partial<{ scheduleId?: string; runId?: string; principalId?: string }>,
                );
              })
              .map(stripOccurrenceFields)
          : [];
        return {
          ...obj,
          rules: readableRules,
          occurrences: readableOccurrences,
        };
      }
      return value;
    },
  },

  'schedules.occurrences': {
    filter: (ctx, policy, _input, value) => {
      if (!Array.isArray(value)) return value;
      return value
        .filter((occ) => {
          if (!occ || typeof occ !== 'object') return false;
          return isOccurrenceVisibleToPrincipal(
            ctx.store,
            policy,
            occ as Partial<{ scheduleId?: string; runId?: string; principalId?: string }>,
          );
        })
        .map((occ) => {
          if (!occ || typeof occ !== 'object') return occ;
          const record = occ as Record<string, unknown>;
          const dropPrincipal = Object.hasOwn(record, 'principalId');
          const dropChannelDeliveries = !isOwnerPolicy(policy) && Object.hasOwn(record, 'channelDeliveries');
          if (!dropPrincipal && !dropChannelDeliveries) return occ;
          const next = { ...record };
          if (dropPrincipal) delete next.principalId;
          if (dropChannelDeliveries) delete next.channelDeliveries;
          return next;
        });
    },
  },

  'runs.list': {
    filter: (ctx, policy, _input, value) => {
      if (!Array.isArray(value)) return value;
      return value
        .filter((item) => item && typeof item === 'object' && resolveRunAccess(ctx.store, policy, item as Run).readable)
        .map((item) => {
          const memFiltered = canPolicyAccessRunMemory(policy, item as Run) ? item : redactMemoryStepsOnRun(item);
          return redactDelegatedApprovalStepsOnRun(ctx.store, policy, memFiltered);
        });
    },
  },

  'flows.history': {
    filter: (ctx, policy, input, value) => RPC_RESULT_FILTERS['runs.list']!.filter(ctx, policy, input, value),
  },

  'runs.get': {
    filter: (ctx, policy, input, value) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
      const runId =
        typeof input.runId === 'string' && input.runId.trim()
          ? input.runId.trim()
          : typeof input.id === 'string' && input.id.trim()
            ? input.id.trim()
            : typeof (value as { id?: unknown }).id === 'string'
              ? String((value as { id: string }).id)
              : '';
      const storedRun = runId ? ctx.store.get<Run>(STORE_TABLES.runs, runId) : undefined;
      const runForPolicy = storedRun ?? (value as Run);
      const memFiltered = canPolicyAccessRunMemory(policy, runForPolicy) ? value : redactMemoryStepsOnRun(value);
      return redactDelegatedApprovalStepsOnRun(ctx.store, policy, memFiltered);
    },
  },

  'runs.events': {
    filter: (ctx, policy, input, value) => {
      if (!Array.isArray(value)) return value;
      const inputRunId =
        typeof input.runId === 'string' && input.runId.trim()
          ? input.runId.trim()
          : typeof input.id === 'string' && input.id.trim()
            ? input.id.trim()
            : '';
      const firstRunId =
        !inputRunId && value.length > 0 && value[0] && typeof value[0] === 'object'
          ? String((value[0] as { runId?: unknown }).runId ?? '')
          : inputRunId;
      const storedRun = firstRunId ? ctx.store.get<Run>(STORE_TABLES.runs, firstRunId) : undefined;
      const redactMemory = !canPolicyAccessRunMemory(policy, storedRun);
      const delegatedScope = collectDelegatedApprovalStepScope(ctx.store, policy, storedRun);
      if (!redactMemory && !delegatedScope.hasDelegated) return value;
      return value.map((ev) => {
        if (!ev || typeof ev !== 'object' || Array.isArray(ev)) return ev;
        const record = ev as { type?: unknown; payload?: unknown; [key: string]: unknown };
        if (record.type === 'tool_start' || record.type === 'tool_end' || record.type === 'step') {
          let payload = record.payload;
          if (redactMemory && isMemoryStepLike(payload)) {
            payload = redactMemoryStepRecord(payload);
          }
          if (delegatedScope.hasDelegated && matchesDelegatedApprovalStep(delegatedScope, payload)) {
            payload = redactDelegatedApprovalStepRecord(payload);
          }
          if (payload !== record.payload) {
            return { ...record, payload };
          }
        }
        return ev;
      });
    },
  },

  'runs.listAllSteps': {
    filter: (ctx, policy, input, value) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
      const runId =
        typeof input.runId === 'string' && input.runId.trim()
          ? input.runId.trim()
          : typeof input.id === 'string' && input.id.trim()
            ? input.id.trim()
            : '';
      const storedRun = runId ? ctx.store.get<Run>(STORE_TABLES.runs, runId) : undefined;
      const redactMemory = !canPolicyAccessRunMemory(policy, storedRun);
      const delegatedScope = collectDelegatedApprovalStepScope(ctx.store, policy, storedRun);
      if (!redactMemory && !delegatedScope.hasDelegated) return value;
      const record = value as { steps?: unknown[]; [key: string]: unknown };
      if (!Array.isArray(record.steps)) return value;
      return {
        ...record,
        steps: record.steps.map((step) => {
          let next = redactMemory ? redactMemoryStepRecord(step) : step;
          if (delegatedScope.hasDelegated && matchesDelegatedApprovalStep(delegatedScope, next)) {
            next = redactDelegatedApprovalStepRecord(next);
          }
          return next;
        }),
      };
    },
  },

  'runs.children': {
    filter: (ctx, policy, _input, value) => {
      if (!Array.isArray(value)) return value;
      return value.filter((item) => {
        if (!item || typeof item !== 'object') return false;
        const row = item as { childRunId?: string; target?: { kind?: string; id?: string } };
        if (row.target?.kind === 'bot' && typeof row.target.id === 'string') {
          if (!isBotReadable(getBotGrantMode(policy, row.target.id))) return false;
        } else if (row.target?.kind === 'flow' && typeof row.target.id === 'string') {
          if (getFlowGrantMode(policy, row.target.id) === 'none') return false;
        } else {
          return false;
        }
        if (typeof row.childRunId === 'string' && row.childRunId) {
          const childRun = ctx.store.get<Run>(STORE_TABLES.runs, row.childRunId);
          if (childRun && !resolveRunAccess(ctx.store, policy, childRun).readable) return false;
        }
        return true;
      });
    },
  },

  'followUps.list': {
    filter: (ctx, policy, _input, value) => {
      if (!Array.isArray(value)) return value;
      return value.filter((item) => {
        if (!item || typeof item !== 'object') return false;
        const row = item as { botId?: string; sessionId?: string };
        if (!row.botId) return false;
        const mode = getBotGrantMode(policy, row.botId);
        if (!isBotReadable(mode)) return false;
        const sessionId = typeof row.sessionId === 'string' ? row.sessionId.trim() : '';
        if (!sessionId) return false;
        const sess = ctx.store.get<BotSessionAclRow>(STORE_TABLES.bot_sessions, sessionId);
        return Boolean(
          sess &&
            sess.botId === row.botId &&
            canAccessSession(policy, mode, sess, { store: ctx.store, botId: row.botId }),
        );
      });
    },
  },

  'botTasks.list': {
    filter: (ctx, policy, _input, value) => {
      if (!Array.isArray(value)) return value;
      return value.filter((item) => {
        if (!item || typeof item !== 'object') return false;
        const row = item as {
          parentBotId?: string;
          parentSessionId?: string;
          parentRunId?: string;
          childRunId?: string;
        };
        if (!row.parentBotId) return false;
        const mode = getBotGrantMode(policy, row.parentBotId);
        if (!isBotReadable(mode)) return false;
        if (row.parentSessionId) {
          const sess = ctx.store.get<BotSessionAclRow>(STORE_TABLES.bot_sessions, row.parentSessionId);
          return Boolean(sess && canAccessSession(policy, mode, sess, { store: ctx.store, botId: row.parentBotId }));
        }
        // Fail-closed when parentSessionId is absent: verify ownership via parentRunId or childRunId.
        if (row.parentRunId) {
          const parentRun = ctx.store.get<Run>(STORE_TABLES.runs, row.parentRunId);
          if (parentRun) return resolveRunAccess(ctx.store, policy, parentRun).readable;
        }
        if (row.childRunId) {
          const childRun = ctx.store.get<Run>(STORE_TABLES.runs, row.childRunId);
          if (childRun) return resolveRunAccess(ctx.store, policy, childRun).readable;
        }
        return false;
      });
    },
  },

  'attachments.list': {
    filter: (ctx, policy, input, value) => {
      if (!Array.isArray(value)) return value;
      const botId = ctx.readBotId(input);
      const mode = botId ? getBotGrantMode(policy, botId) : 'none';
      return value.filter((item) => {
        if (!item || typeof item !== 'object') return false;
        const meta = item as {
          groupChatId?: string;
          owner?: { kind?: string; id?: string };
          sessionId?: string;
          uploadedByPrincipalId?: string;
        };
        if (meta.owner?.kind === 'flow') {
          return Boolean(meta.owner.id && getFlowGrantMode(policy, meta.owner.id) !== 'none');
        }
        if (meta.groupChatId || meta.owner?.kind === 'group') {
          const groupChatId = meta.groupChatId || meta.owner?.id || '';
          if (!groupChatId) return false;
          const gMode = getGroupGrantMode(policy, groupChatId);
          if (!isGroupReadable(gMode)) return false;
          if (meta.sessionId) {
            const gSess = ctx.store.get<GroupSessionAclRow>(STORE_TABLES.group_sessions, meta.sessionId);
            return Boolean(
              gSess &&
                gSess.groupChatId === groupChatId &&
                canAccessGroupSession(policy, gMode, gSess, { store: ctx.store, groupChatId }),
            );
          }
          return resolveAttachmentUploaderPrincipalId(meta) === policy.id;
        }
        if (meta.sessionId) {
          const sess = ctx.store.get<BotSessionAclRow>(STORE_TABLES.bot_sessions, meta.sessionId);
          return Boolean(sess && canAccessSession(policy, mode, sess, { store: ctx.store, botId }));
        }
        return resolveAttachmentUploaderPrincipalId(meta) === policy.id;
      });
    },
  },

  'turnChanges.list': {
    filter: (ctx, policy, _input, value) => {
      if (!policy.capabilities.workspaceBrowseAndDiff) return [];
      if (!Array.isArray(value)) return [];
      const out: Record<string, unknown>[] = [];
      for (const item of value) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        if (!isTurnChangeSetReadable(ctx, policy, item as { botId?: unknown; sessionId?: unknown; runId?: unknown })) {
          continue;
        }
        const filtered = filterTurnChangeSetRowForPolicy(ctx.store, policy, item as Record<string, unknown>, 'summary');
        if (filtered) out.push(filtered);
      }
      return out;
    },
  },

  'turnChanges.get': {
    filter: (ctx, policy, _input, value) => {
      if (!policy.capabilities.workspaceBrowseAndDiff) return null;
      if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
      if (!isTurnChangeSetReadable(ctx, policy, value as { botId?: unknown; sessionId?: unknown; runId?: unknown })) {
        return null;
      }
      return filterTurnChangeSetRowForPolicy(ctx.store, policy, value as Record<string, unknown>, 'detail');
    },
  },

  'controlActions.list': {
    filter: (ctx, policy, _input, value) => {
      if (!Array.isArray(value)) return [];
      const out: Record<string, unknown>[] = [];
      for (const item of value) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const row = item as Record<string, unknown>;
        const botId = typeof row.botId === 'string' ? row.botId.trim() : '';
        const sessionId = typeof row.sessionId === 'string' ? row.sessionId.trim() : '';
        const runId = typeof row.runId === 'string' ? row.runId.trim() : '';
        if (!botId) continue;
        const kind = typeof row.kind === 'string' ? row.kind : '';
        if ((kind === 'save_memory' || kind === 'forget_memory') && !canAccessBotMemory(policy, botId)) {
          continue;
        }
        const mode = getBotGrantMode(policy, botId);
        if (!isBotReadable(mode)) continue;
        let verified = false;
        if (sessionId) {
          const sess = ctx.store.get<BotSessionAclRow>(STORE_TABLES.bot_sessions, sessionId);
          if (!sess || sess.botId !== botId || !canAccessSession(policy, mode, sess, { store: ctx.store, botId })) {
            continue;
          }
          verified = true;
        }
        if (runId) {
          const run = ctx.store.get<Run>(STORE_TABLES.runs, runId);
          if (!run || !resolveRunAccess(ctx.store, policy, run).readable) continue;
          verified = true;
        }
        if (!verified) continue;
        out.push(projectRemoteControlActionRow(row, { includeSettingsLinkWatch: false }));
      }
      return out;
    },
  },

  'conversations.context': {
    filter: (ctx, policy, input, value) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
      const botId = ctx.readBotId(input);
      const memoryAllowed = botId ? canAccessBotMemory(policy, botId) : false;
      const workspaceAllowed = policy.capabilities.workspaceBrowseAndDiff === true;
      if (memoryAllowed && workspaceAllowed) return value;
      const raw = value as Record<string, unknown>;
      const rawCategories =
        raw.categories && typeof raw.categories === 'object' && !Array.isArray(raw.categories)
          ? (raw.categories as Record<string, unknown>)
          : undefined;
      const prevMemory = typeof rawCategories?.memory === 'number' ? rawCategories.memory : 0;
      const nextCategories = rawCategories && !memoryAllowed ? { ...rawCategories, memory: 0 } : rawCategories;
      const prevUsed = typeof raw.usedTokens === 'number' ? raw.usedTokens : undefined;
      return {
        ...raw,
        ...(!memoryAllowed && prevMemory > 0 && prevUsed !== undefined
          ? { usedTokens: Math.max(0, prevUsed - prevMemory) }
          : {}),
        ...(nextCategories ? { categories: nextCategories } : {}),
        ...(!workspaceAllowed ? { workspacePath: undefined } : {}),
      };
    },
  },

  ...createConversationRewindResultFilters(),

  'models.list': {
    filter: (ctx, policy, _input, value) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
      // Never expose owner provider connections, credentials, or subscription quotas to non-owners.
      const raw = value as Record<string, unknown>;
      const rawConnections = Array.isArray(raw.connections) ? raw.connections : [];
      const activeConnectionIds = new Set<string>();
      const stepCommittedConnectionIds = new Set<string>();
      for (const conn of rawConnections) {
        if (!conn || typeof conn !== 'object') continue;
        const item = conn as Record<string, unknown>;
        if (item.removed === true || item.disconnected === true || item.enabled === false) continue;
        if (typeof item.id === 'string' && item.id) {
          activeConnectionIds.add(item.id);
          const caps =
            item.pluginCapabilities && typeof item.pluginCapabilities === 'object'
              ? (item.pluginCapabilities as Record<string, unknown>)
              : undefined;
          if (caps?.streamingMode === 'step-committed') {
            stepCommittedConnectionIds.add(item.id);
          }
        }
      }
      const authorizedBots = ctx.store
        .list<Item & { archived?: boolean; selection?: { modelId?: string; connectionId?: string } }>(STORE_TABLES.bots)
        .filter((b) => !b.archived && isBotReadable(getBotGrantMode(policy, b.id)));
      const authorizedBotModeById = new Map(authorizedBots.map((b) => [b.id, getBotGrantMode(policy, b.id)]));
      const usedModelIds = new Set(
        authorizedBots.map((b) => b.selection?.modelId).filter((id): id is string => typeof id === 'string'),
      );
      for (const sess of ctx.store.list<
        Item & {
          botId?: string;
          archived?: boolean;
          ownerPrincipalId?: string;
          visibility?: 'private' | 'shared';
          modelOverride?: { kind?: string; modelId?: string };
        }
      >(STORE_TABLES.bot_sessions)) {
        if (sess.archived || typeof sess.botId !== 'string') continue;
        const botMode = authorizedBotModeById.get(sess.botId);
        if (!botMode || !canAccessSession(policy, botMode, sess, { store: ctx.store, botId: sess.botId })) continue;
        if (sess.modelOverride?.kind === 'direct' && typeof sess.modelOverride.modelId === 'string') {
          usedModelIds.add(sess.modelOverride.modelId);
        }
      }
      const rawModels = (Array.isArray(raw.models) ? raw.models : []).filter((m) => {
        if (!m || typeof m !== 'object') return false;
        const item = m as Record<string, unknown>;
        if (item.disabled === true || item.hidden === true || item.available === false) return false;
        if (
          rawConnections.length > 0 &&
          (typeof item.connectionId !== 'string' || !activeConnectionIds.has(item.connectionId))
        ) {
          return false;
        }
        return true;
      });
      const stepModeFor = (item: Record<string, unknown>) =>
        typeof item.connectionId === 'string' && stepCommittedConnectionIds.has(item.connectionId)
          ? { streamingMode: 'step-committed' as const }
          : {};
      const sanitizeEffortToken = (value: unknown): string | undefined => {
        if (typeof value !== 'string') return undefined;
        const trimmed = value.trim();
        if (!trimmed || trimmed.length > 64 || /[\u0000-\u001f\u007f]/u.test(trimmed)) return undefined;
        return trimmed;
      };
      const capabilityFieldsFor = (item: Record<string, unknown>) => {
        const efforts = Array.isArray(item.efforts)
          ? item.efforts.map(sanitizeEffortToken).filter((value): value is string => value !== undefined)
          : undefined;
        const defaultEffort = sanitizeEffortToken(item.defaultEffort);
        return {
          ...(efforts !== undefined ? { efforts } : {}),
          ...(defaultEffort !== undefined ? { defaultEffort } : {}),
          ...(item.fast === true ? { fast: true as const } : {}),
        };
      };
      const filteredModels = policy.capabilities.canSelectBotModel
        ? rawModels.map((m) => {
            const item = m as Record<string, unknown>;
            return {
              id: item.id,
              name: item.name,
              modelId: item.modelId,
              connectionId: item.connectionId,
              ...stepModeFor(item),
              ...capabilityFieldsFor(item),
            };
          })
        : rawModels
            .filter((m) =>
              usedModelIds.has(
                String((m as Record<string, unknown>).modelId ?? (m as Record<string, unknown>).id ?? ''),
              ),
            )
            .map((m) => {
              const item = m as Record<string, unknown>;
              return {
                id: item.id,
                name: item.name,
                modelId: item.modelId,
                ...stepModeFor(item),
                ...capabilityFieldsFor(item),
              };
            });
      return {
        connections: [],
        connectionsScrubbed: true,
        models: filteredModels,
        routes: [],
      };
    },
  },

  'usage.summary': {
    filter: (_ctx, _policy, _input, value) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
      // Strip owner host-wide budget thresholds and internal pricing catalog details for non-owners.
      const raw = value as Record<string, unknown>;
      const prefs =
        raw.preferences && typeof raw.preferences === 'object' ? (raw.preferences as Record<string, unknown>) : {};
      return {
        todayKey: raw.todayKey,
        generatedAt: raw.generatedAt,
        range: raw.range,
        metric: raw.metric,
        groupBy: raw.groupBy,
        bucketKind: raw.bucketKind,
        totals: raw.totals,
        heatmap: raw.heatmap,
        series: raw.series,
        preferences: { currency: prefs.currency === 'CNY' ? 'CNY' : 'USD' },
      };
    },
  },

  'usage.breakdown': {
    filter: (_ctx, policy, input, value) => {
      const sanitizeModelRows = (rows: unknown) =>
        Array.isArray(rows)
          ? rows.map((row) => {
              if (!row || typeof row !== 'object') return row;
              const { secondary: _privateConnName, ...safe } = row as Record<string, unknown>;
              return safe;
            })
          : [];
      const filterExecutorRows = (rows: unknown) =>
        Array.isArray(rows)
          ? rows.filter((row) => {
              if (!row || typeof row !== 'object') return false;
              const key = String((row as { key?: unknown }).key ?? '');
              if (key.startsWith('bot:')) return isBotReadable(getBotGrantMode(policy, key.slice(4)));
              if (key.startsWith('flow:')) return getFlowGrantMode(policy, key.slice(5)) !== 'none';
              return false;
            })
          : [];
      if (Array.isArray(value)) {
        const dim = typeof input.dimension === 'string' ? input.dimension : '';
        if (dim === 'executor') return filterExecutorRows(value);
        if (dim === 'model') return sanitizeModelRows(value);
        return [];
      }
      if (value && typeof value === 'object') {
        const raw = value as Record<string, unknown>;
        return {
          model: sanitizeModelRows(raw.model),
          executor: filterExecutorRows(raw.executor),
        };
      }
      return { model: [], executor: [] };
    },
  },
  ...createDelegatedRpcResultFilters(),
};

export const REGISTERED_RPC_RESULT_FILTER_ACTIONS: ReadonlySet<string> = new Set(Object.keys(RPC_RESULT_FILTERS));

export function applyRpcResultFilter(
  ctx: RpcResultFilterContext,
  policy: PrincipalAclPolicy,
  action: string,
  input: Data,
  value: unknown,
): unknown {
  const spec = Object.hasOwn(RPC_RESULT_FILTERS, action) ? RPC_RESULT_FILTERS[action] : undefined;
  if (!spec) return value;
  if (!spec.applyToOwner && isOwnerPolicy(policy)) return value;
  return spec.filter(ctx, policy, input, value);
}
