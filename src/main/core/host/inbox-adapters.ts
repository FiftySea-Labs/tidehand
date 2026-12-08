import { HostError, type Data, type Domains, type Item, type Run, type Store } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import type {
  BrowserTakeoverSnapshot,
  CuaPermissionSnapshot,
  InboxRuntimeAdapters,
  PendingPairingSnapshot,
} from '../../domains/inbox-types';
import { isOwnerPolicy, type createRemoteService, type RemoteAclStore } from '../../remote';
import {
  canAccessGroupSession,
  canAccessSession,
  canWriteSession,
  filterAuthorizedGroupMembers,
  getBotGrantMode,
  getFlowGrantMode,
  getGroupGrantMode,
  isBotReadable,
  isBotWritable,
  isGroupReadable,
  OWNER_PRINCIPAL_ID,
  resolveRunAccess,
  resolveRunPrincipalId,
} from '../../remote/acl';

export interface HostInboxAdapterDeps {
  store: Store;
  domains: Domains;
  remoteAcl: RemoteAclStore;
  getRemoteService: () => ReturnType<typeof createRemoteService> | undefined;
  invokeAction: (
    action: string,
    input: Data,
  ) => Promise<{ ok: true; value: unknown } | { ok: false; error: { code: string; details?: Data } }>;
  warn: (message: string, details?: Record<string, unknown>) => void;
}

/**
 * Builds the runtime source adapters and M18 principal ACL authorizer wired into `createUnifiedInbox`.
 */
export function createHostInboxAdapters(deps: HostInboxAdapterDeps): InboxRuntimeAdapters {
  const { store, domains, remoteAcl, getRemoteService, invokeAction, warn } = deps;

  return {
    getBrowserTakeovers: (): BrowserTakeoverSnapshot[] => {
      try {
        const list = domains.handlers['browser.profiles.list']?.({});
        if (!Array.isArray(list)) return [];
        const out: BrowserTakeoverSnapshot[] = [];
        for (const entry of list as Array<Record<string, unknown>>) {
          if (entry?.humanTakeover !== true) continue;
          const profileKey =
            typeof entry.key === 'string' && entry.key
              ? entry.key
              : entry.isDefault === true
                ? 'default'
                : typeof entry.id === 'string' && entry.id
                  ? `named:${entry.id}`
                  : '';
          if (!profileKey) continue;
          out.push({
            profileKey,
            profileName: typeof entry.name === 'string' && entry.name ? entry.name : profileKey,
            by: 'user',
            updatedAt: typeof entry.updatedAt === 'number' ? entry.updatedAt : undefined,
          });
        }
        return out;
      } catch {
        return [];
      }
    },

    getCuaPermissions: (): CuaPermissionSnapshot | undefined => {
      try {
        const view = domains.handlers['computer.settings']?.({}) as
          | { enabled?: boolean; permissions?: { screenRecording?: string; accessibility?: string } }
          | undefined;
        if (!view || view.enabled !== true) return undefined;
        return {
          enabled: true,
          screenRecording: view.permissions?.screenRecording,
          accessibility: view.permissions?.accessibility,
        };
      } catch {
        return undefined;
      }
    },

    getPendingPairings: (): PendingPairingSnapshot[] => {
      try {
        const pending = getRemoteService()?.listPendingPairings?.();
        return Array.isArray(pending) ? (pending as PendingPairingSnapshot[]) : [];
      } catch {
        return [];
      }
    },

    authorize: (() => {
      const canReadItem: NonNullable<InboxRuntimeAdapters['authorize']>['canReadItem'] = (principalId, item) => {
        const isAttentionItem =
          item.kind === 'attention_approval' || item.kind === 'attention_input' || item.kind === 'browser_handoff';
        const attentionPayload =
          isAttentionItem && item.payload?.attention && typeof item.payload.attention === 'object'
            ? (item.payload.attention as { runId?: unknown; details?: Record<string, unknown> })
            : undefined;
        const attentionRecord =
          attentionPayload ??
          (isAttentionItem && typeof item.ref === 'string' && item.ref
            ? store.get<Item & { runId?: string; details?: Record<string, unknown> }>(
                STORE_TABLES.attention_requests,
                item.ref,
              )
            : undefined);

        // Enforce requesterOnly privacy even against the host owner (matching decorateAttentionForPolicy).
        if (attentionRecord?.details?.requesterOnly === true) {
          const attRunId =
            typeof attentionRecord.runId === 'string' && attentionRecord.runId
              ? attentionRecord.runId
              : item.entity.runId;
          const attRun = attRunId ? store.get<Run>(STORE_TABLES.runs, attRunId) : undefined;
          if (attRun && resolveRunPrincipalId(attRun) !== principalId) {
            return false;
          }
        }

        if (principalId === OWNER_PRINCIPAL_ID) return true;
        const policy = remoteAcl.resolvePolicy(principalId);
        if (isOwnerPolicy(policy)) return true;
        if (item.availability === 'host_local_only') return false;
        if (
          item.kind === 'mcp_auth_required' ||
          item.kind === 'memory_candidate' ||
          item.kind === 'flow_optimization' ||
          item.kind === 'skill_learning_suggestion' ||
          item.kind === 'proactive_feedback'
        ) {
          return false;
        }
        if (item.kind === 'switch_offer' && !policy.capabilities.canSelectBotModel) {
          return false;
        }
        if (isAttentionItem) {
          const attRunId =
            typeof attentionRecord?.runId === 'string' && attentionRecord.runId
              ? attentionRecord.runId
              : item.entity.runId;
          if (attRunId) {
            const attRun = store.get<Run>(STORE_TABLES.runs, attRunId);
            if (!attRun || !resolveRunAccess(store, policy, attRun).readable) {
              return false;
            }
          }
        }
        if (item.kind === 'follow_up') {
          const followUpSessionId = typeof item.entity.sessionId === 'string' ? item.entity.sessionId.trim() : '';
          if (!followUpSessionId) return false;
        }
        if (item.entity.kind === 'system') return false;
        if (item.entity.kind === 'bot') {
          const mode = getBotGrantMode(policy, item.entity.id);
          if (!isBotReadable(mode)) return false;
          if (item.entity.sessionId) {
            const sess = store.get<Item & { ownerPrincipalId?: string; visibility?: 'private' | 'shared' }>(
              STORE_TABLES.bot_sessions,
              item.entity.sessionId,
            );
            return Boolean(sess && canAccessSession(policy, mode, sess));
          }
          return true;
        }
        if (item.entity.kind === 'flow') {
          return getFlowGrantMode(policy, item.entity.id) !== 'none';
        }
        if (item.entity.kind === 'group') {
          const mode = getGroupGrantMode(policy, item.entity.id);
          if (!isGroupReadable(mode)) return false;
          const gc = store.get<Item & { memberBotIds?: string[] }>(STORE_TABLES.group_chats, item.entity.id);
          if (gc && filterAuthorizedGroupMembers(policy, gc.memberBotIds ?? [], false).length === 0) return false;
          if (item.entity.sessionId) {
            const sess = store.get<Item & { ownerPrincipalId?: string; visibility?: 'private' | 'shared' }>(
              STORE_TABLES.group_sessions,
              item.entity.sessionId,
            );
            return Boolean(sess && canAccessGroupSession(policy, mode, sess));
          }
          return true;
        }
        return false;
      };

      return {
        canReadItem,

        canActOnItem(principalId, action, item) {
          if (principalId === OWNER_PRINCIPAL_ID) return true;
          const policy = remoteAcl.resolvePolicy(principalId);
          if (isOwnerPolicy(policy)) return true;
          if (!canReadItem(principalId, item)) return false;
          if (action === 'apply_memory' || action === 'reject_memory' || action === 'dismiss_proactive') return false;
          if (action === 'dismiss') return true;
          if (action === 'retry_run') {
            if (item.kind === 'failed_flow_run') {
              return getFlowGrantMode(policy, item.entity.id) === 'run';
            }
            if (item.kind === 'failed_bot_turn') {
              const mode = getBotGrantMode(policy, item.entity.id);
              if (!isBotWritable(mode)) return false;
              const sess = item.entity.sessionId
                ? store.get<Item & { ownerPrincipalId?: string; visibility?: 'private' | 'shared' }>(
                    'bot_sessions',
                    item.entity.sessionId,
                  )
                : undefined;
              return Boolean(sess && canWriteSession(policy, mode, sess));
            }
            return false;
          }
          if (action === 'close_follow_up') {
            const mode = getBotGrantMode(policy, item.entity.id);
            if (!isBotWritable(mode)) return false;
            const followUpSessionId = typeof item.entity.sessionId === 'string' ? item.entity.sessionId.trim() : '';
            if (!followUpSessionId) return false;
            const sess = store.get<
              Item & { botId?: string; ownerPrincipalId?: string; visibility?: 'private' | 'shared' }
            >(STORE_TABLES.bot_sessions, followUpSessionId);
            return Boolean(sess && sess.botId === item.entity.id && canWriteSession(policy, mode, sess));
          }
          return false;
        },

        canAccessUnreadSession(principalId, entityKind, entityId, sessionId) {
          if (principalId === OWNER_PRINCIPAL_ID) return true;
          const policy = remoteAcl.resolvePolicy(principalId);
          if (isOwnerPolicy(policy)) return true;
          if (entityKind === 'bot') {
            const mode = getBotGrantMode(policy, entityId);
            if (!isBotReadable(mode)) return false;
            const sess = store.get<
              Item & { botId?: string; ownerPrincipalId?: string; visibility?: 'private' | 'shared' }
            >('bot_sessions', sessionId);
            return Boolean(sess && sess.botId === entityId && canAccessSession(policy, mode, sess));
          }
          const mode = getGroupGrantMode(policy, entityId);
          if (!isGroupReadable(mode)) return false;
          const gc = store.get<Item & { memberBotIds?: string[] }>('group_chats', entityId);
          if (gc && filterAuthorizedGroupMembers(policy, gc.memberBotIds ?? [], false).length === 0) return false;
          const sess = store.get<
            Item & { groupChatId?: string; ownerPrincipalId?: string; visibility?: 'private' | 'shared' }
          >('group_sessions', sessionId);
          return Boolean(sess && sess.groupChatId === entityId && canAccessGroupSession(policy, mode, sess));
        },
      };
    })(),

    invokeAction: async (action, input) => {
      const res = await invokeAction(action, input);
      if (!res.ok) throw new HostError(res.error.code, res.error.details);
      return res.value;
    },

    warn,
  };
}
