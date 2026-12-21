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

const NON_MATERIALIZABLE_RUN_STATUSES = new Set<Run['status']>(['cancelling', 'cancelled', 'succeeded', 'failed']);

/**
 * Extracts validated optional user-message metadata (private 1:1 location, A2UI cardAction,
 * and reply quote fields) from a deferred run input or steer-promotion metadata payload.
 */
export function extractDeferredMessageMeta(
  session: Pick<Session, 'visibility'>,
  source:
    | {
        location?: unknown;
        cardAction?: unknown;
        replyToMessageId?: unknown;
        replyPreview?: unknown;
        voiceDictation?: unknown;
      }
    | null
    | undefined,
): Partial<Pick<Message, 'location' | 'cardAction' | 'replyToMessageId' | 'replyPreview' | 'voiceDictation'>> {
  if (!source) return {};
  const persistedLocation =
    session.visibility !== 'shared' ? (normalizeMobileLocationSnapshot(source.location) ?? undefined) : undefined;
  const cardAction = normalizeMessageCardActionMeta(source.cardAction) ?? undefined;
  const replyToMessageId =
    typeof source.replyToMessageId === 'string' && source.replyToMessageId.trim()
      ? source.replyToMessageId.trim()
      : undefined;
  const replyPreview =
    typeof source.replyPreview === 'string' && source.replyPreview.trim() ? source.replyPreview.trim() : undefined;
  const voiceDictation = source.voiceDictation === true ? true : undefined;
  return {
    ...(persistedLocation ? { location: persistedLocation } : {}),
    ...(cardAction ? { cardAction } : {}),
    ...(replyToMessageId ? { replyToMessageId, ...(replyPreview ? { replyPreview } : {}) } : {}),
    ...(voiceDictation ? { voiceDictation } : {}),
  };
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
    const latestRun = deps.store.get<Run>(STORE_TABLES.runs, run.id);
    if (!latestRun || NON_MATERIALIZABLE_RUN_STATUSES.has(latestRun.status)) return false;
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
    const deferredMeta = extractDeferredMessageMeta(freshSession, input);

    deps.writeMessage(freshSession, 'user', rawText, {
      id: messageId,
      runId: run.id,
      ...(boundAttachments.length ? { attachments: boundAttachments } : {}),
      ...deferredMeta,
    });
    return true;
  });

  if (materialized) {
    deps.onSessionChanged?.(botId, sessionId);
  }
  return materialized;
}

export interface AppendSteeredBotMessageDeps {
  store: Store;
  active: (botId: string) => void;
  getSession: (botId: string, sessionId: string, requireActive?: boolean) => Session;
  writeMessage: (session: Session, role: Message['role'], body: string, fields?: Partial<Message>) => Message;
  bindAttachments?: (botId: string, sessionId: string, attachmentIds: string[]) => AttachmentMeta[];
  onSessionChanged?: (botId: string, sessionId: string) => void;
}

/**
 * Appends a visible steered user message to an active session without creating a duplicate Run,
 * preserving optional reply quote and private 1:1 mobile location metadata.
 */
export function appendSteeredBotMessage(
  deps: AppendSteeredBotMessageDeps,
  botId: string,
  sessionId: string,
  runId: string,
  body: string,
  attachmentIds?: string[],
  messageId?: string,
  meta?: { replyToMessageId?: string; replyPreview?: string; location?: unknown },
): Message {
  const written = deps.store.transaction(() => {
    deps.active(botId);
    const session = deps.getSession(botId, sessionId, true);
    const boundAttachments =
      attachmentIds?.length && deps.bindAttachments ? deps.bindAttachments(botId, sessionId, attachmentIds) : [];
    return deps.writeMessage(session, 'user', body, {
      ...(messageId ? { id: messageId } : {}),
      runId,
      steered: true,
      ...(boundAttachments.length ? { attachments: boundAttachments } : {}),
      ...extractDeferredMessageMeta(session, meta),
    });
  });
  const notify = () => deps.onSessionChanged?.(botId, sessionId);
  if (typeof deps.store.afterCommit === 'function') deps.store.afterCommit(notify);
  else notify();
  return written;
}

export function buildSubmittedConversationRunInput(params: {
  text: string;
  messageId: string;
  deferUserMessage: boolean;
  persistedLocation?: Message['location'];
  contextRefs: readonly unknown[];
  cardAction?: Message['cardAction'];
  replyToMessageId?: string;
  replyPreview?: string;
  voiceDictation?: true;
}): Record<string, unknown> {
  return {
    text: params.text,
    messageId: params.messageId,
    ...(params.deferUserMessage ? { deferredUserMessage: true } : {}),
    ...(params.deferUserMessage && params.persistedLocation ? { location: params.persistedLocation } : {}),
    ...(params.contextRefs.length ? { contextRefs: params.contextRefs } : {}),
    ...(params.cardAction ? { cardAction: params.cardAction } : {}),
    ...(params.replyToMessageId
      ? { replyToMessageId: params.replyToMessageId, replyPreview: params.replyPreview }
      : {}),
    ...(params.voiceDictation === true ? { voiceDictation: true } : {}),
  };
}

export function writeOrRebindSubmittedUserMessage(params: {
  store: Store;
  session: Session;
  writeMessage: (session: Session, role: Message['role'], body: string, fields?: Partial<Message>) => Message;
  existingSessionMsgs: readonly Message[];
  needsUserMessageWrite: boolean;
  deferUserMessage: boolean;
  messageId: string;
  runId: string;
  messageText: string;
  boundAttachments: AttachmentMeta[];
  persistedLocation?: Message['location'];
  cardAction?: Message['cardAction'];
  replyToMessageId?: string;
  replyPreview?: string;
  voiceDictation?: true;
  retryRunId?: string;
}): void {
  if (params.needsUserMessageWrite) {
    if (!params.deferUserMessage) {
      params.writeMessage(params.session, 'user', params.messageText, {
        id: params.messageId,
        runId: params.runId,
        ...(params.boundAttachments.length ? { attachments: params.boundAttachments } : {}),
        ...(params.persistedLocation ? { location: params.persistedLocation } : {}),
        ...(params.cardAction ? { cardAction: params.cardAction } : {}),
        ...(params.replyToMessageId
          ? { replyToMessageId: params.replyToMessageId, replyPreview: params.replyPreview }
          : {}),
        ...(params.voiceDictation === true ? { voiceDictation: true } : {}),
      });
    }
    return;
  }
  if (params.retryRunId) {
    rebindRetriedUserMessages(
      params.store,
      params.existingSessionMsgs,
      params.messageId,
      params.retryRunId,
      params.runId,
    );
  }
}

export function startAndPersistBotSubmittedRun(params: {
  store: Store;
  runsStart: (req: {
    requestId: string;
    trigger: 'bot_message';
    executor: { kind: 'bot'; id: string };
    target: { sessionId: string };
    input: Record<string, unknown>;
    inputRefs?: string[];
    modelOverride?: unknown;
    origin?: Record<string, unknown>;
  }) => Run;
  session: Session;
  botId: string;
  requestKey: string;
  writeMessage: (session: Session, role: Message['role'], body: string, fields?: Partial<Message>) => Message;
  existingSessionMsgs: readonly Message[];
  needsUserMessageWrite: boolean;
  deferUserMessage: boolean;
  messageId: string;
  messageText: string;
  boundAttachments: AttachmentMeta[];
  contextRefs: readonly unknown[];
  persistedLocation?: Message['location'];
  cardAction?: Message['cardAction'];
  replyToMessageId?: string;
  replyPreview?: string;
  voiceDictation?: true;
  modelOverride?: unknown;
  runOrigin?: Record<string, unknown>;
  retryRunId?: string;
  onRunCreated?: (runId: string) => void;
}): Run {
  const run = params.runsStart({
    requestId: `conversation:${params.botId}:${params.requestKey}`,
    trigger: 'bot_message',
    executor: { kind: 'bot', id: params.botId },
    target: { sessionId: params.session.id },
    input: buildSubmittedConversationRunInput({
      text: params.messageText,
      messageId: params.messageId,
      deferUserMessage: params.deferUserMessage,
      persistedLocation: params.persistedLocation,
      contextRefs: params.contextRefs,
      cardAction: params.cardAction,
      replyToMessageId: params.replyToMessageId,
      replyPreview: params.replyPreview,
      ...(params.voiceDictation === true ? { voiceDictation: true } : {}),
    }),
    ...(params.boundAttachments.length ? { inputRefs: params.boundAttachments.map((item) => item.id) } : {}),
    ...(params.modelOverride ? { modelOverride: params.modelOverride } : {}),
    origin: params.runOrigin,
  });
  params.onRunCreated?.(run.id);
  writeOrRebindSubmittedUserMessage({
    store: params.store,
    session: params.session,
    writeMessage: params.writeMessage,
    existingSessionMsgs: params.existingSessionMsgs,
    needsUserMessageWrite: params.needsUserMessageWrite,
    deferUserMessage: params.deferUserMessage,
    messageId: params.messageId,
    runId: run.id,
    messageText: params.messageText,
    boundAttachments: params.boundAttachments,
    persistedLocation: params.persistedLocation,
    cardAction: params.cardAction,
    replyToMessageId: params.replyToMessageId,
    replyPreview: params.replyPreview,
    ...(params.voiceDictation === true ? { voiceDictation: true } : {}),
    retryRunId: params.retryRunId,
  });
  return run;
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
