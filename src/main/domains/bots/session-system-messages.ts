import type { AttachmentMeta, Store } from '../../../shared/host';
import { PROJECT_HANDOFF_MAX_BYTES } from '../../../shared/projects';
import { STORE_TABLES } from '../../../shared/store-tables';
import { formatDelegationSystemErrorSummary } from '../delegation-error-format';
import { truncateUtf8Bytes } from '../projects/lifecycle';
import { redactSecretTokens, type Bot, type DelegationResultMeta, type Message, type Session } from './types';

export interface ConversationSendResult {
  sessionId: string;
  messageId: string;
  runId: string;
  queued?: boolean;
  resolvedAttentionId?: string;
  rolledOverFromSessionId?: string;
  rolloverReason?: 'daily_idle' | 'context_threshold';
}

export function formatConversationSendResponse(row: ConversationSendResult): ConversationSendResult {
  return {
    sessionId: row.sessionId,
    messageId: row.messageId,
    runId: row.runId,
    ...(row.queued ? { queued: true } : {}),
    ...(row.resolvedAttentionId ? { resolvedAttentionId: row.resolvedAttentionId } : {}),
    ...(row.rolledOverFromSessionId ? { rolledOverFromSessionId: row.rolledOverFromSessionId } : {}),
    ...(row.rolloverReason ? { rolloverReason: row.rolloverReason } : {}),
  };
}

export interface BotSystemMessageDeps {
  store: Store;
  active: (botId: string) => Bot;
  getSession: (botId: string, sessionId: string, requireActive?: boolean) => Session;
  sessionMessages: (botId: string, sessionId: string) => Message[];
  writeMessage: (session: Session, role: Message['role'], body: string, fields?: Partial<Message>) => Message;
}

/**
 * Appends an idempotent system result card for a settled background BOT delegation
 * into the parent conversation so users see outcomes inline without hunting through Runs.
 */
export function appendBotDelegationResultMessage(
  deps: BotSystemMessageDeps,
  botId: string,
  sessionId: string,
  payload: DelegationResultMeta,
  resultAttachments?: AttachmentMeta[],
): Message | undefined {
  return deps.store.transaction(() => {
    const bot = deps.store.get<Bot>(STORE_TABLES.bots, botId);
    if (!bot) return undefined;
    const session = deps.store.get<Session>(STORE_TABLES.bot_sessions, sessionId);
    if (!session || session.botId !== botId) return undefined;
    const existing = deps
      .sessionMessages(botId, sessionId)
      .find(
        (msg) =>
          msg.kind === 'delegation_result' &&
          msg.delegation?.taskId === payload.taskId &&
          (!payload.childRunId || !msg.delegation?.childRunId || msg.delegation.childRunId === payload.childRunId),
      );
    if (existing) return existing;
    const formattedError = payload.error?.trim()
      ? formatDelegationSystemErrorSummary(payload.error, payload.errorDetail)
      : '';
    const summary = payload.resultExcerpt?.trim() || formattedError || payload.requestSummary;
    const body = `[${payload.targetBotName} · ${payload.status}] ${summary}`.slice(0, 1200);
    return deps.writeMessage(session, 'system', body, {
      kind: 'delegation_result',
      delegation: payload,
      runId: payload.childRunId,
      ...(resultAttachments?.length ? { attachments: resultAttachments } : {}),
    });
  });
}

/**
 * Appends a bounded, secret-redacted soft-handoff system summary message to a BOT session.
 */
export function appendBotHandoffSystemMessage(
  deps: BotSystemMessageDeps,
  botId: string,
  sessionId: string,
  summary: string,
): Message | undefined {
  return deps.store.transaction(() => {
    deps.active(botId);
    const session = deps.getSession(botId, sessionId, true);
    const clean = truncateUtf8Bytes(redactSecretTokens(summary.trim()), PROJECT_HANDOFF_MAX_BYTES);
    if (!clean) return undefined;
    return deps.writeMessage(session, 'system', clean, { kind: 'handoff' });
  });
}
