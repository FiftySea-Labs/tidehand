import { normalizeMessageCardActionMeta, normalizeMobileLocationSnapshot } from '@tidehand/remote-protocol';
import type { AttachmentMeta, Run, Store } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import type { Message, Session } from './types';

export interface MaterializeDeferredUserMessageDeps {
  store: Store;
  getSession: (botId: string, sessionId: string, requireActive?: boolean) => Session;
  writeMessage: (session: Session, role: Message['role'], body: string, fields?: Partial<Message>) => Message;
  onSessionChanged?: (botId: string, sessionId: string) => void;
}

/**
 * Idempotently materializes a deferred queued follow-up user message into `messages`
 * right as its turn begins preparing (after the preceding turn's assistant reply has
 * settled), preserving strict chronological `seq` ordering (`U1 -> A1 -> U2 -> A2`).
 */
export function materializeDeferredUserMessageIfNeeded(
  deps: MaterializeDeferredUserMessageDeps,
  botId: string,
  sessionId: string,
  run: Run,
): boolean {
  if (run.request.trigger !== 'bot_message') return false;
  const input = run.request.input;
  if (!input || input.deferredUserMessage !== true) return false;
  const messageId = typeof input.messageId === 'string' && input.messageId.trim() ? input.messageId.trim() : '';
  if (!messageId) return false;
  if (deps.store.get<Message>(STORE_TABLES.messages, messageId)) return false;

  const materialized = deps.store.transaction(() => {
    if (deps.store.get<Message>(STORE_TABLES.messages, messageId)) return false;
    const freshSession = deps.getSession(botId, sessionId, true);
    const rawText = typeof input.text === 'string' ? input.text : '';
    const attachmentIds = Array.isArray(run.request.inputRefs) ? run.request.inputRefs : [];
    const boundAttachments: AttachmentMeta[] = [];
    for (const attId of attachmentIds) {
      if (typeof attId !== 'string' || !attId.trim()) continue;
      const meta = deps.store.get<AttachmentMeta>(STORE_TABLES.attachments, attId);
      if (meta && meta.botId === botId && meta.sessionId === freshSession.id) {
        boundAttachments.push(meta);
      }
    }
    const persistedLocation =
      freshSession.visibility !== 'shared' ? (normalizeMobileLocationSnapshot(input.location) ?? undefined) : undefined;
    const cardAction = normalizeMessageCardActionMeta(input.cardAction) ?? undefined;
    const replyToMessageId =
      typeof input.replyToMessageId === 'string' && input.replyToMessageId.trim()
        ? input.replyToMessageId.trim()
        : undefined;
    const replyPreview =
      typeof input.replyPreview === 'string' && input.replyPreview.trim() ? input.replyPreview.trim() : undefined;

    deps.writeMessage(freshSession, 'user', rawText, {
      id: messageId,
      runId: run.id,
      ...(boundAttachments.length ? { attachments: boundAttachments } : {}),
      ...(persistedLocation ? { location: persistedLocation } : {}),
      ...(cardAction ? { cardAction } : {}),
      ...(replyToMessageId ? { replyToMessageId, ...(replyPreview ? { replyPreview } : {}) } : {}),
    });
    return true;
  });

  if (materialized) {
    deps.onSessionChanged?.(botId, sessionId);
  }
  return materialized;
}

/**
 * Re-binds the retried user message and any companion/steered user messages from the
 * failed attempt onto `nextRunId` so they remain grouped on the latest run across retries.
 */
export function rebindRetriedUserMessages(
  store: Store,
  currentSessionMsgs: readonly Message[],
  messageId: string,
  failedRunId: string,
  nextRunId: string,
): void {
  const retriedTarget = currentSessionMsgs.find((msg) => msg.id === messageId && msg.role === 'user');
  const previousTargetRunId = retriedTarget?.runId;
  for (const msg of currentSessionMsgs) {
    if (
      msg.role === 'user' &&
      (msg.id === messageId ||
        msg.runId === failedRunId ||
        (previousTargetRunId !== undefined && msg.runId === previousTargetRunId))
    ) {
      store.put<Message>(STORE_TABLES.messages, { ...msg, runId: nextRunId });
    }
  }
}
