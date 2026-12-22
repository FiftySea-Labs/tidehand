import { HostError, type Data, type Handlers, type Runs, type Store } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import type { SessionTitleService } from './service';

export interface SessionTitleHandlersDeps {
  store: Store;
  runs: Runs;
  sessionTitle: SessionTitleService;
  submitBotMessage: (input: Data) => unknown;
}

/**
 * Cohesive RPC handlers for automatic session title settings and splitting queued
 * BOT runs into independent new conversations.
 */
export function createSessionTitleHandlers(deps: SessionTitleHandlersDeps): Handlers {
  const { store, runs, sessionTitle, submitBotMessage } = deps;

  return {
    'settings.sessionTitle.get': () => ({ enabled: sessionTitle.isAutoTitleEnabled() }),
    'settings.sessionTitle.set': (input) => {
      if (typeof input.enabled !== 'boolean') {
        throw new HostError('INVALID_FIELD', { field: 'enabled', reason: 'Expected boolean.' });
      }
      return sessionTitle.setAutoTitleEnabled(input.enabled);
    },
    'runs.splitQueuedToNewSession': (input) => {
      const targetRunId =
        typeof input.runId === 'string' && input.runId.trim()
          ? input.runId.trim()
          : typeof input.id === 'string' && input.id.trim()
            ? input.id.trim()
            : '';
      if (!targetRunId) throw new HostError('INVALID_FIELD', { field: 'runId' });
      const queuedRun = runs.get(targetRunId);
      if (
        queuedRun?.status !== 'queued' ||
        queuedRun.request.trigger !== 'bot_message' ||
        queuedRun.request.executor.kind !== 'bot'
      ) {
        throw new HostError('RUN_NOT_QUEUED');
      }
      const botId = queuedRun.request.executor.id;
      const sourceSessionId = queuedRun.request.target.sessionId;
      const sourceSession = sourceSessionId
        ? store.get<{ id: string; projectId?: string; visibility?: 'private' | 'shared' }>(
            STORE_TABLES.bot_sessions,
            sourceSessionId,
          )
        : undefined;
      const text = typeof queuedRun.request.input?.text === 'string' ? queuedRun.request.input.text : '';
      const attachmentIds = Array.isArray(queuedRun.request.inputRefs) ? queuedRun.request.inputRefs : [];
      const contextRefs = Array.isArray(queuedRun.request.input?.contextRefs)
        ? queuedRun.request.input.contextRefs
        : undefined;
      const voiceDictation = queuedRun.request.input?.voiceDictation === true ? true : undefined;
      const modelOverride = queuedRun.request.modelOverride;
      const cardAction = queuedRun.request.input?.cardAction;
      if (!text.trim() && attachmentIds.length === 0 && (!contextRefs || contextRefs.length === 0)) {
        throw new HostError('INVALID_INPUT');
      }
      const callerOrigin =
        input.origin && typeof input.origin === 'object' && !Array.isArray(input.origin)
          ? (input.origin as Data)
          : queuedRun.request.origin;

      // Queued messages defer user message persistence while pre-binding attachment metadata to
      // `sourceSessionId`. Temporarily unbind strictly unpersisted attachments for this queued run,
      // submit the new conversation first, and only cancel the original queued run once the new
      // conversation succeeds (rolling back attachment bindings on any failure so nothing is lost).
      const reboundOriginals: Array<{ id: string; record: Record<string, unknown> }> = [];
      for (const attId of attachmentIds) {
        if (typeof attId !== 'string' || !attId.trim()) continue;
        const meta = store.get<
          Record<string, unknown> & {
            id: string;
            owner?: { kind?: string; id?: string };
            sessionId?: string;
            messageId?: string;
          }
        >(STORE_TABLES.attachments, attId);
        if (!meta || meta.owner?.kind !== 'bot' || meta.owner?.id !== botId) {
          throw new HostError('ATTACHMENT_NOT_FOUND');
        }
        if (meta.sessionId && meta.sessionId !== sourceSessionId) {
          throw new HostError('ATTACHMENT_NOT_FOUND');
        }
        if (meta.messageId && store.get(STORE_TABLES.messages, meta.messageId)) {
          throw new HostError('ATTACHMENT_NOT_FOUND');
        }
        reboundOriginals.push({ id: meta.id, record: { ...meta } });
      }
      for (const { record } of reboundOriginals) {
        const next = { ...record };
        delete next.sessionId;
        delete next.messageId;
        store.put(STORE_TABLES.attachments, next as { id: string });
      }
      try {
        const created = submitBotMessage({
          botId,
          requestId: `split-queued:${queuedRun.id}`,
          text,
          ...(attachmentIds.length ? { attachmentIds } : {}),
          ...(contextRefs?.length ? { contextRefs } : {}),
          ...(voiceDictation ? { voiceDictation: true } : {}),
          ...(modelOverride ? { modelOverride } : {}),
          ...(cardAction ? { cardAction } : {}),
          ...(sourceSession?.projectId ? { projectId: sourceSession.projectId } : {}),
          ...(sourceSession?.visibility ? { visibility: sourceSession.visibility } : {}),
          ...(callerOrigin ? { origin: callerOrigin } : {}),
        });
        runs.cancel(queuedRun.id);
        return created;
      } catch (err) {
        for (const { record } of reboundOriginals) {
          store.put(STORE_TABLES.attachments, record as { id: string });
        }
        throw err;
      }
    },
  };
}
