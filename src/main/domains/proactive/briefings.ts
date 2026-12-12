/**
 * Calm briefing batch delivery for TideHand Proactive Presence ("Initiative"):
 * bundles deferred updates into a single non-intrusive message once Quiet Hours,
 * interactive chat cooldown, and the Unread Cap = 1 social gate are clear.
 */

import { isInQuietHours, type ProactiveFeedbackUiBlock, type QuietHoursConfig } from '@tidehand/remote-protocol';
import type { Store } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import type { Bot, Session } from '../bots';
import { id } from '../common';
import type { PendingBriefingRecord, ProactiveConfigRecord } from '../proactive';
import {
  DEFAULT_CHAT_COOLDOWN_MINUTES,
  hasUnreadProactiveMessage,
  isInChatCooldown,
  isOwnerPrivateChatSession,
} from './helpers';

export interface FlushBriefingsDeps {
  store: Store;
  pendingBriefingsTable: string;
  briefingRetentionMs: number;
  getConfig: (botId: string) => ProactiveConfigRecord;
  effectiveQuietHours: (botId: string) => QuietHoursConfig;
  ensurePrimaryChatSession: (botId: string) => Session;
  appendSystemChatNotice: (
    botId: string,
    sessionId: string,
    messageText: string,
    uiBlocks?: ProactiveFeedbackUiBlock[],
    systemNotice?: { code: string; params?: Record<string, string | number> },
  ) => void;
  onBriefingDelivered?: (params: {
    botId: string;
    botName: string;
    sessionId: string;
    count: number;
    title: string;
    summary: string;
    botNotificationLevel?: Bot['notificationLevel'];
  }) => void;
}

export function flushDuePendingBriefings(deps: FlushBriefingsDeps, nowMs: number): number {
  const {
    store,
    pendingBriefingsTable,
    briefingRetentionMs,
    getConfig,
    effectiveQuietHours,
    ensurePrimaryChatSession,
    appendSystemChatNotice,
    onBriefingDelivered,
  } = deps;

  const cutoff = nowMs - briefingRetentionMs;
  const pendingByTarget = new Map<string, PendingBriefingRecord[]>();
  for (const row of store.list<PendingBriefingRecord>(pendingBriefingsTable)) {
    if (row.deliveredAt) {
      if (row.deliveredAt < cutoff) store.remove(pendingBriefingsTable, row.id);
      continue;
    }
    if (row.deliverAfterMs > nowMs) continue;
    const qh = effectiveQuietHours(row.botId);
    if (isInQuietHours(nowMs, qh)) continue;
    const key = `${row.botId}:${row.sessionId}`;
    const bucket = pendingByTarget.get(key) ?? [];
    bucket.push(row);
    pendingByTarget.set(key, bucket);
  }

  let deliveredBatches = 0;
  for (const items of pendingByTarget.values()) {
    items.sort((a, b) => a.createdAt - b.createdAt);
    const first = items[0]!;
    const bot = store.get<Bot>(STORE_TABLES.bots, first.botId);
    if (!bot || bot.archived) {
      for (const item of items) store.remove(pendingBriefingsTable, item.id);
      continue;
    }

    // Respect the same social calibration gates as routine heartbeats:
    // never drop a briefing into an active/fresh conversation or stack behind an unread proactive note.
    const cfg = getConfig(first.botId);
    const cooldown = isInChatCooldown(
      store,
      first.botId,
      nowMs,
      cfg.chatCooldownMinutes ?? DEFAULT_CHAT_COOLDOWN_MINUTES,
    );
    if (cooldown.inCooldown) continue;
    if (hasUnreadProactiveMessage(store, first.botId)) continue;

    const lines = items.map((item, idx) => `${idx + 1}. **${item.title}** _(${item.sourceLabel})_\n${item.summary}`);
    const body =
      items.length === 1
        ? `**${first.title}**\n\n${first.summary}`
        : `**Briefing · ${items.length} updates collected while you were away**\n\n${lines.join('\n\n')}`;
    const dataSources = [...new Set(items.flatMap((i) => i.dataSources))].slice(0, 8);
    // Disambiguate colliding action IDs across bundled briefing items so every button triggers its own prompt.
    const seenActionIds = new Set<string>();
    const actions = items
      .flatMap((i) => i.actions ?? [])
      .slice(0, 4)
      .map((act, idx) => {
        let nextId = act.id;
        if (seenActionIds.has(nextId)) {
          nextId = `${act.id}_${idx + 1}`.slice(0, 64);
        }
        seenActionIds.add(nextId);
        return nextId === act.id ? act : { ...act, id: nextId };
      });
    const block: ProactiveFeedbackUiBlock = {
      id: `proactive-briefing:${id()}`,
      kind: 'proactive_feedback',
      sourceKind: 'briefing',
      sourceKey: `briefing:${first.botId}`,
      sourceLabel: items.length === 1 ? first.sourceLabel : `Briefing (${items.length})`,
      reason: 'Bundled for a calm moment',
      dataSources,
      actions,
      feedbackState: 'active',
      createdAt: nowMs,
    };
    const storedSession = store.get<Session>(STORE_TABLES.bot_sessions, first.sessionId);
    const targetSession =
      isOwnerPrivateChatSession(storedSession) && storedSession.botId === first.botId
        ? storedSession
        : ensurePrimaryChatSession(first.botId);
    appendSystemChatNotice(
      first.botId,
      targetSession.id,
      body,
      [block],
      items.length > 1 ? { code: 'PROACTIVE_BRIEFING', params: { count: items.length } } : undefined,
    );
    for (const item of items) {
      store.put<PendingBriefingRecord>(pendingBriefingsTable, { ...item, deliveredAt: nowMs });
    }
    onBriefingDelivered?.({
      botId: first.botId,
      botName: bot.name,
      sessionId: targetSession.id,
      count: items.length,
      title: items.length === 1 ? first.title : `Briefing (${items.length})`,
      summary:
        items.length === 1 ? first.summary.slice(0, 180) : `${items.length} updates collected while you were away`,
      botNotificationLevel: bot.notificationLevel,
    });
    deliveredBatches += 1;
  }
  return deliveredBatches;
}
