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
        !queuedRun ||
        queuedRun.status !== 'queued' ||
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
      if (!text.trim() && attachmentIds.length === 0 && (!contextRefs || contextRefs.length === 0)) {
        throw new HostError('INVALID_INPUT');
      }
      const callerOrigin =
        input.origin && typeof input.origin === 'object' && !Array.isArray(input.origin)
          ? (input.origin as Data)
          : queuedRun.request.origin;
      runs.cancel(queuedRun.id);
      return submitBotMessage({
        botId,
        requestId: `split-queued:${queuedRun.id}`,
        text,
        ...(attachmentIds.length ? { attachmentIds } : {}),
        ...(contextRefs?.length ? { contextRefs } : {}),
        ...(voiceDictation ? { voiceDictation: true } : {}),
        ...(sourceSession?.projectId ? { projectId: sourceSession.projectId } : {}),
        ...(sourceSession?.visibility ? { visibility: sourceSession.visibility } : {}),
        ...(callerOrigin ? { origin: callerOrigin } : {}),
      });
    },
  };
}
