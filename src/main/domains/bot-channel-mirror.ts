import type { MessageTriggerMeta } from '@tidehand/remote-protocol';
import type { Item, Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';

interface MirrorBotRecord extends Item {
  archived?: boolean;
}

interface MirrorSessionRecord extends Item {
  botId: string;
  purpose?: string;
  purposeRef?: string;
  archived?: boolean;
}

export interface MirrorChannelScheduledPushParams {
  botId: string;
  channelId: string;
  sessionKey: string;
  sessionTitle: string;
  text: string;
  runId: string;
  trigger: MessageTriggerMeta;
}

/**
 * Appends an attributed mirror of a scheduled push that was explicitly delivered
 * to an external IM DM so the TideHand channel conversation stays in sync with
 * what the user received in the external app without spawning a new run, revoking
 * active IM replies, or triggering duplicate unread notifications.
 */
export function mirrorChannelScheduledPushRecord<TSession extends MirrorSessionRecord>(
  deps: {
    store: Store;
    createSession: (botId: string, title: string, purpose: 'channel', purposeRef: string) => TSession;
    writeMessage: (
      session: TSession,
      role: 'assistant',
      text: string,
      options: { id: string; runId: string; trigger: MessageTriggerMeta },
    ) => { id: string };
  },
  params: MirrorChannelScheduledPushParams,
): string | undefined {
  const cleanText = params.text.trim();
  if (!cleanText) return undefined;
  const messageId = `schedule-push:${params.runId}:${params.channelId}`;
  return deps.store.transaction(() => {
    const bot = deps.store.get<MirrorBotRecord>(STORE_TABLES.bots, params.botId);
    if (!bot || bot.archived) return undefined;
    const existingMsg = deps.store.get<Item>(STORE_TABLES.messages, messageId);
    if (existingMsg) return existingMsg.id;
    const existingSession = deps.store
      .list<TSession>(STORE_TABLES.bot_sessions)
      .find(
        (row) =>
          row.botId === params.botId &&
          row.purpose === 'channel' &&
          row.purposeRef === params.sessionKey &&
          !row.archived,
      );
    const session =
      existingSession ??
      deps.createSession(params.botId, params.sessionTitle.slice(0, 120), 'channel', params.sessionKey);
    const written = deps.writeMessage(session, 'assistant', cleanText, {
      id: messageId,
      runId: params.runId,
      trigger: params.trigger,
    });
    return written.id;
  });
}
