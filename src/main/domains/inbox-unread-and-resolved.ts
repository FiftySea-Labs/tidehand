import { sanitizeSessionPreviewText } from '@tidehand/composer-kit';
import {
  makeInboxItemId,
  type ResolvedInboxItem,
  type UnifiedInboxItemKind,
  type UnreadConversationItem,
} from '@tidehand/remote-protocol';
import type { Data, Item } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { redactInlineSecrets } from '../policy/redact';
import { OWNER_PRINCIPAL_ID } from '../remote/acl';
import {
  queryActiveChatBotSessions,
  queryActiveGroupSessions,
  queryAttentionRecords,
  queryFlowOptimizationSuggestions,
  queryLatestAssistantMessagesForBotSessions,
  queryLatestBotMessagesForGroupSessions,
} from '../storage/indexed-queries';
import { queryRunMetaByIds } from '../storage/run-meta';
import type { FlowOptimizationSuggestion } from './flow-retrospective-model';
import { createInboxTranslator, summarizeAttention } from './inbox-attention-summary';
import { resolveRunEntity } from './inbox-entity-resolver';
import { clipInboxText as clip, type InboxSourceContext, type InboxTriageRecord } from './inbox-types';
import { collectResolvedSkillLearningSuggestions } from './skill-learning-suggestions';

type AttentionRow = Item & {
  version: number;
  runId: string;
  kind: 'approval' | 'input';
  status: string;
  details: Data;
  createdAt: number;
  expiresAt?: number;
};

type BotSessionRow = Item & {
  botId: string;
  title?: string;
  purpose?: string;
  archived?: boolean;
  lastReadAt?: number;
  readByPrincipal?: Record<string, number>;
  lastAssistantMessageAt?: number;
  updatedAt: number;
};

type GroupSessionRow = Item & {
  groupChatId: string;
  title?: string;
  archived?: boolean;
  lastReadAt?: number;
  readByPrincipal?: Record<string, number>;
  lastBotMessageAt?: number;
  updatedAt: number;
};

type MemoryCandidateRow = Item & {
  version: number;
  botId: string;
  text: string;
  status: string;
  createdAt: number;
};

type MessageRow = Item & {
  botId: string;
  sessionId: string;
  role?: string;
  text?: string;
  createdAt?: number;
};

function cleanUnreadPreview(raw: string | undefined): string {
  if (!raw || typeof raw !== 'string') return '';
  return sanitizeSessionPreviewText(redactInlineSecrets(raw), 180);
}

/** Collects unread BOT chat sessions and Group Chat sessions for the requesting principal. */
export function collectUnreadConversations(ctx: InboxSourceContext): UnreadConversationItem[] {
  const unread: UnreadConversationItem[] = [];
  const isOwner = ctx.principalId === OWNER_PRINCIPAL_ID;

  // Build quick latest assistant message preview lookup for unread sessions
  const unreadBotSessions: BotSessionRow[] = [];
  for (const sess of queryActiveChatBotSessions<BotSessionRow>(ctx.store, ctx.activeBotIds)) {
    if (typeof sess.lastAssistantMessageAt !== 'number') continue;
    const readCursor = isOwner
      ? Math.max(sess.lastReadAt ?? 0, sess.readByPrincipal?.[OWNER_PRINCIPAL_ID] ?? 0)
      : (sess.readByPrincipal?.[ctx.principalId] ?? 0);
    if (sess.lastAssistantMessageAt > readCursor) {
      unreadBotSessions.push(sess);
    }
  }

  const unreadGroupSessions: GroupSessionRow[] = [];
  for (const sess of queryActiveGroupSessions<GroupSessionRow>(ctx.store, ctx.activeGroupIds)) {
    if (typeof sess.lastBotMessageAt !== 'number') continue;
    const readCursor = isOwner
      ? Math.max(sess.lastReadAt ?? 0, sess.readByPrincipal?.[OWNER_PRINCIPAL_ID] ?? 0)
      : (sess.readByPrincipal?.[ctx.principalId] ?? 0);
    if (sess.lastBotMessageAt > readCursor) {
      unreadGroupSessions.push(sess);
    }
  }

  const latestBotMsgBySession = queryLatestAssistantMessagesForBotSessions<MessageRow>(
    ctx.store,
    unreadBotSessions.map((s) => ({ botId: s.botId, sessionId: s.id })),
  );
  for (const sess of unreadBotSessions) {
    unread.push({
      id: `unread:bot:${sess.botId}:${sess.id}`,
      entityKind: 'bot',
      entityId: sess.botId,
      entityName: ctx.botNames.get(sess.botId) ?? sess.botId,
      sessionId: sess.id,
      sessionTitle: clip(sess.title || ctx.botNames.get(sess.botId) || 'Chat', 120),
      lastMessageAt: sess.lastAssistantMessageAt ?? sess.updatedAt,
      preview: cleanUnreadPreview(latestBotMsgBySession.get(sess.id)?.text),
      unreadCount: 1,
    });
  }

  const latestGroupMsgBySession = queryLatestBotMessagesForGroupSessions<
    Item & {
      groupChatId?: string;
      groupSessionId?: string;
      sender?: { kind?: string };
      hiddenNoReply?: boolean;
      text?: string;
      createdAt?: number;
      seq?: number;
    }
  >(
    ctx.store,
    unreadGroupSessions.map((s) => ({ groupChatId: s.groupChatId, groupSessionId: s.id })),
  );
  for (const sess of unreadGroupSessions) {
    unread.push({
      id: `unread:group:${sess.groupChatId}:${sess.id}`,
      entityKind: 'group',
      entityId: sess.groupChatId,
      entityName: ctx.groupNames.get(sess.groupChatId) ?? sess.groupChatId,
      sessionId: sess.id,
      sessionTitle: clip(sess.title || ctx.groupNames.get(sess.groupChatId) || 'Group chat', 120),
      lastMessageAt: sess.lastBotMessageAt ?? sess.updatedAt,
      preview: cleanUnreadPreview(latestGroupMsgBySession.get(sess.id)?.text),
      unreadCount: 1,
    });
  }

  return unread.sort((a, b) => b.lastMessageAt - a.lastMessageAt || a.id.localeCompare(b.id));
}

/** Collects recently handled items (settled attentions, dismissed triage entries, decided memories). */
export function collectResolvedHistory(
  ctx: InboxSourceContext,
  activeDismissals: readonly InboxTriageRecord[],
  limit = 100,
): ResolvedInboxItem[] {
  const resolved: ResolvedInboxItem[] = [];
  const cutoff = ctx.nowMs - 7 * 24 * 60 * 60_000;
  const translateAny = createInboxTranslator(ctx.store);

  const settledAttentions = queryAttentionRecords<AttentionRow>(ctx.store, 120).filter(
    (att) => att.status !== 'pending' && att.status !== 'waiting',
  );
  const runMetaById = queryRunMetaByIds(
    ctx.store,
    settledAttentions.map((att) => att.runId),
  );
  for (const att of settledAttentions) {
    const run = runMetaById.get(att.runId);
    const entity = resolveRunEntity(run, att.details, ctx);
    const kind: UnifiedInboxItemKind =
      att.details?.type === 'browser_handoff'
        ? 'browser_handoff'
        : att.kind === 'approval'
          ? 'attention_approval'
          : 'attention_input';
    const { title, summary, titleLocalized, titleTarget } = summarizeAttention(att, translateAny);
    resolved.push({
      id: makeInboxItemId(kind, att.id),
      kind,
      ref: att.id,
      status: att.status,
      title,
      ...(titleLocalized ? { titleLocalized } : {}),
      ...(titleTarget ? { titleTarget } : {}),
      summary,
      entity,
      resolvedAt: att.createdAt,
      restorable: false,
    });
  }

  for (const cand of ctx.store.list<MemoryCandidateRow>(STORE_TABLES.memory_candidates)) {
    if ((cand.status !== 'accepted' && cand.status !== 'rejected') || cand.createdAt < cutoff) continue;
    if (!ctx.activeBotIds.has(cand.botId)) continue;
    const botName = ctx.botNames.get(cand.botId) ?? cand.botId;
    resolved.push({
      id: makeInboxItemId('memory_candidate', cand.id),
      kind: 'memory_candidate',
      ref: cand.id,
      status: cand.status,
      title: clip(cand.text, 180),
      entity: { kind: 'bot', id: cand.botId, name: botName },
      resolvedAt: cand.createdAt,
      restorable: false,
    });
  }

  for (const sug of queryFlowOptimizationSuggestions<FlowOptimizationSuggestion>(ctx.store, { limit: 100 })) {
    if (
      (sug.status !== 'applied' &&
        sug.status !== 'rolled_back' &&
        sug.status !== 'handed_off' &&
        sug.status !== 'dismissed') ||
      sug.updatedAt < cutoff
    ) {
      continue;
    }
    if (!ctx.activeFlowIds.has(sug.flowId)) continue;
    const flowName = ctx.flowNames.get(sug.flowId) ?? sug.flowName ?? sug.flowId;
    resolved.push({
      id: makeInboxItemId('flow_optimization', sug.id),
      kind: 'flow_optimization',
      ref: sug.id,
      status: sug.status,
      title: clip(sug.title, 180),
      summary:
        sug.status === 'applied' && typeof sug.appliedFlowVersion === 'number'
          ? `Applied as v${sug.appliedFlowVersion} (from v${sug.baseFlowVersion})`
          : sug.status === 'rolled_back' && typeof sug.rolledBackFlowVersion === 'number'
            ? `Rolled back to v${sug.baseFlowVersion} as v${sug.rolledBackFlowVersion}`
            : clip(sug.summary, 180),
      entity: {
        kind: 'flow',
        id: sug.flowId,
        name: flowName,
        ...(sug.handedOffSessionId ? { sessionId: sug.handedOffSessionId } : {}),
      },
      resolvedAt: sug.updatedAt,
      restorable: false,
    });
  }

  resolved.push(...collectResolvedSkillLearningSuggestions(ctx, cutoff));

  for (const rec of activeDismissals) {
    if (rec.updatedAt < cutoff) continue;
    resolved.push({
      id: rec.itemId,
      kind: rec.kind,
      ...(rec.kindLabelKey ? { kindLabelKey: rec.kindLabelKey } : {}),
      ref: rec.itemId.slice(rec.kind.length + 1),
      status: 'dismissed',
      title: rec.title,
      summary: rec.summary,
      entity: rec.entity,
      resolvedAt: rec.updatedAt,
      restorable: true,
    });
  }

  return resolved.sort((a, b) => b.resolvedAt - a.resolvedAt || a.id.localeCompare(b.id)).slice(0, limit);
}
