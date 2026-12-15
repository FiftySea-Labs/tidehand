import {
  formatCardActionSingleLineSummary,
  resolveUserMessagePlainDisplayText,
  type A2uiSurfaceLookupBlock,
  type MessageCardActionMeta,
} from '@tidehand/remote-protocol';
import { createCardActionDisplayOptions } from '@tidehand/i18n';
import type { Run } from '../../../../shared/host';
import type { GroupMessage } from '../../groups/live-types';
import type { AttachmentMeta, ConversationMessage } from '../live-types';

/** Maximum time an acknowledged optimistic user bubble stays alive if never confirmed by a page fetch. */
export const OPTIMISTIC_ACK_TTL_MS = 15_000;
/** Maximum time a synthetic optimistic run stub stays alive before authoritative `runs.list` arrives. */
export const OPTIMISTIC_RUN_TTL_MS = 12_000;
/** Maximum time a reconciled server message ID is remembered to suppress entrance animation replay. */
const SETTLED_OPTIMISTIC_TTL_MS = 8_000;
const SETTLED_OPTIMISTIC_CAP = 64;

export const OPTIMISTIC_MESSAGE_ID_PREFIX = 'optimistic:';
export const OPTIMISTIC_RUN_ID_PREFIX = 'optimistic:run:';

export function isOptimisticMessageId(id: string | undefined): boolean {
  return Boolean(id && id.startsWith(OPTIMISTIC_MESSAGE_ID_PREFIX));
}

export function isOptimisticRunId(id: string | undefined): boolean {
  return Boolean(id && id.startsWith(OPTIMISTIC_RUN_ID_PREFIX));
}

export function makeOptimisticMessageId(clientRequestId: string): string {
  return `${OPTIMISTIC_MESSAGE_ID_PREFIX}${clientRequestId}`;
}

export function makeOptimisticRunId(clientRequestId: string): string {
  return `${OPTIMISTIC_RUN_ID_PREFIX}${clientRequestId}`;
}

export interface OptimisticBotMessageEntry {
  localId: string;
  requestId: string;
  botId: string;
  /** Session ID if known at send time, or bound once `conversations.send` resolves. */
  sessionId?: string;
  /** True when the message was sent from a brand-new conversation (`selected() === undefined`). */
  fromNewSession?: boolean;
  serverMessageId?: string;
  serverRunId?: string;
  status: 'sending' | 'accepted';
  createdAt: number;
  acceptedAt?: number;
  message: ConversationMessage;
}

export interface OptimisticGroupMessageEntry {
  localId: string;
  requestId: string;
  groupChatId: string;
  groupSessionId?: string;
  fromNewSession?: boolean;
  serverMessageId?: string;
  serverRunIds?: string[];
  status: 'sending' | 'accepted';
  createdAt: number;
  acceptedAt?: number;
  message: GroupMessage;
}

export interface OptimisticRunStub {
  run: Run;
  createdAt: number;
}

export interface BuildOptimisticBotMessageParams {
  botId: string;
  sessionId?: string;
  requestId: string;
  text: string;
  attachments?: AttachmentMeta[];
  replyTo?: ConversationMessage;
  cardAction?: MessageCardActionMeta;
  language?: 'en' | 'zh-CN';
  surfaceBlocks?: readonly A2uiSurfaceLookupBlock[];
  nowMs?: number;
}

function buildReplyPreviewText(
  replyTo: { text: string; role?: string; cardAction?: MessageCardActionMeta; attachments?: AttachmentMeta[] },
  language: 'en' | 'zh-CN' = 'en',
  surfaceBlocks?: readonly A2uiSurfaceLookupBlock[],
): string | undefined {
  const plain =
    replyTo.cardAction || replyTo.role === 'user'
      ? resolveUserMessagePlainDisplayText(
          { text: replyTo.text, cardAction: replyTo.cardAction },
          { ...createCardActionDisplayOptions(language), surfaceBlocks },
        )
      : replyTo.text;
  const normalized = plain.replace(/\s+/g, ' ').trim();
  if (normalized) return normalized.slice(0, 140);
  if (replyTo.cardAction) {
    return formatCardActionSingleLineSummary(replyTo.cardAction).slice(0, 140);
  }
  const firstAtt = replyTo.attachments?.[0]?.name;
  return firstAtt ? `[${firstAtt}]` : undefined;
}

export function createOptimisticBotMessageEntry(params: BuildOptimisticBotMessageParams): OptimisticBotMessageEntry {
  const nowMs = params.nowMs ?? Date.now();
  const localId = makeOptimisticMessageId(params.requestId);
  const replyPreview = params.replyTo
    ? buildReplyPreviewText(params.replyTo, params.language, params.surfaceBlocks)
    : undefined;
  const message: ConversationMessage = {
    id: localId,
    seq: Number.MAX_SAFE_INTEGER,
    role: 'user',
    text: params.text,
    createdAt: nowMs,
    ...(params.attachments?.length ? { attachments: params.attachments } : {}),
    ...(params.replyTo ? { replyToMessageId: params.replyTo.id } : {}),
    ...(replyPreview ? { replyPreview } : {}),
    ...(params.cardAction ? { cardAction: params.cardAction } : {}),
  };
  return {
    localId,
    requestId: params.requestId,
    botId: params.botId,
    ...(params.sessionId ? { sessionId: params.sessionId } : { fromNewSession: true }),
    status: 'sending',
    createdAt: nowMs,
    message,
  };
}

export function createOptimisticGroupMessageEntry(params: {
  groupChatId: string;
  groupSessionId?: string;
  requestId: string;
  text: string;
  displayName: string;
  replyTo?: GroupMessage;
  cardAction?: MessageCardActionMeta;
  language?: 'en' | 'zh-CN';
  surfaceBlocks?: readonly A2uiSurfaceLookupBlock[];
  nowMs?: number;
}): OptimisticGroupMessageEntry {
  const nowMs = params.nowMs ?? Date.now();
  const localId = makeOptimisticMessageId(params.requestId);
  const replyPreview = params.replyTo
    ? buildReplyPreviewText(
        {
          text: params.replyTo.text,
          role: params.replyTo.sender.kind === 'user' ? 'user' : 'assistant',
          cardAction: params.replyTo.cardAction,
          attachments: params.replyTo.attachments,
        },
        params.language,
        params.surfaceBlocks,
      )
    : undefined;
  const message: GroupMessage = {
    id: localId,
    groupChatId: params.groupChatId,
    groupSessionId: params.groupSessionId ?? '',
    seq: Number.MAX_SAFE_INTEGER,
    sender: {
      kind: 'user',
      displayName: params.displayName,
    },
    text: params.text,
    createdAt: nowMs,
    ...(params.replyTo ? { replyToMessageId: params.replyTo.id } : {}),
    ...(replyPreview ? { replyPreview } : {}),
    ...(params.cardAction ? { cardAction: params.cardAction } : {}),
  };
  return {
    localId,
    requestId: params.requestId,
    groupChatId: params.groupChatId,
    ...(params.groupSessionId ? { groupSessionId: params.groupSessionId } : { fromNewSession: true }),
    status: 'sending',
    createdAt: nowMs,
    message,
  };
}

/**
 * Checks whether an optimistic 1:1 BOT entry has already been persisted in `persisted`.
 * Matches authoritatively by `serverMessageId`, or by `serverRunId` on a persisted `user` message.
 */
export function isOptimisticBotEntryPersisted(
  entry: OptimisticBotMessageEntry,
  persisted: readonly ConversationMessage[],
): boolean {
  if (!entry.serverMessageId && !entry.serverRunId) return false;
  for (let i = persisted.length - 1; i >= 0; i -= 1) {
    const msg = persisted[i]!;
    if (entry.serverMessageId) {
      if (msg.id === entry.serverMessageId) return true;
      continue;
    }
    if (entry.serverRunId && msg.role === 'user' && msg.runId === entry.serverRunId) return true;
  }
  return false;
}

/**
 * Checks whether an optimistic Group Chat entry has already been persisted in `persisted`.
 */
export function isOptimisticGroupEntryPersisted(
  entry: OptimisticGroupMessageEntry,
  persisted: readonly GroupMessage[],
): boolean {
  if (!entry.serverMessageId) return false;
  for (let i = persisted.length - 1; i >= 0; i -= 1) {
    if (persisted[i]!.id === entry.serverMessageId) return true;
  }
  return false;
}

/**
 * Merges persisted 1:1 BOT messages with matching pending/acknowledged optimistic user messages
 * for `(botId, sessionId)`, assigning monotonically increasing tail `seq` values and deduplicating
 * entries already confirmed in `persisted`.
 */
export function mergeOptimisticBotMessages(params: {
  persisted: readonly ConversationMessage[];
  optimistic: readonly OptimisticBotMessageEntry[];
  botId: string;
  sessionId?: string;
  nowMs?: number;
}): ConversationMessage[] {
  const { persisted, optimistic, botId, sessionId } = params;
  const nowMs = params.nowMs ?? Date.now();
  const matching = optimistic.filter((entry) => {
    if (entry.botId !== botId) return false;
    if (sessionId) {
      if (entry.sessionId !== sessionId) return false;
    } else if (!entry.fromNewSession || entry.sessionId) {
      return false;
    }
    if (
      entry.status === 'accepted' &&
      entry.acceptedAt !== undefined &&
      nowMs - entry.acceptedAt > OPTIMISTIC_ACK_TTL_MS
    ) {
      return false;
    }
    return !isOptimisticBotEntryPersisted(entry, persisted);
  });
  if (matching.length === 0) return persisted as ConversationMessage[];

  const baseSeq = persisted.length > 0 ? persisted[persisted.length - 1]!.seq : 0;
  const projected = matching.map((entry, idx) => ({
    ...entry.message,
    seq: baseSeq + idx + 1,
    ...(entry.serverRunId ? { runId: entry.serverRunId } : {}),
  }));
  return [...persisted, ...projected];
}

/**
 * Merges persisted Group Chat messages with matching optimistic user messages for
 * `(groupChatId, groupSessionId)` while deduplicating entries already confirmed by `serverMessageId`.
 */
export function mergeOptimisticGroupMessages(params: {
  persisted: readonly GroupMessage[];
  optimistic: readonly OptimisticGroupMessageEntry[];
  groupChatId: string;
  groupSessionId?: string;
  nowMs?: number;
}): GroupMessage[] {
  const { persisted, optimistic, groupChatId, groupSessionId } = params;
  const nowMs = params.nowMs ?? Date.now();
  const matching = optimistic.filter((entry) => {
    if (entry.groupChatId !== groupChatId) return false;
    if (groupSessionId) {
      if (entry.groupSessionId !== groupSessionId) return false;
    } else if (!entry.fromNewSession || entry.groupSessionId) {
      return false;
    }
    if (
      entry.status === 'accepted' &&
      entry.acceptedAt !== undefined &&
      nowMs - entry.acceptedAt > OPTIMISTIC_ACK_TTL_MS
    ) {
      return false;
    }
    return !isOptimisticGroupEntryPersisted(entry, persisted);
  });
  if (matching.length === 0) return persisted as GroupMessage[];

  const baseSeq = persisted.length > 0 ? persisted[persisted.length - 1]!.seq : 0;
  const projected = matching.map((entry, idx) => ({
    ...entry.message,
    groupSessionId: groupSessionId ?? entry.groupSessionId ?? '',
    seq: baseSeq + idx + 1,
  }));
  return [...persisted, ...projected];
}

/**
 * Tracks server message IDs recently reconciled from optimistic bubbles so `MessageItem`
 * suppresses duplicate `.is-fresh` entrance animations when the authoritative row lands.
 */
export function createReconciledOptimisticIdTracker(now: () => number = Date.now) {
  const seen = new Map<string, number>();

  function prune(ts: number) {
    for (const [id, recordedAt] of seen) {
      if (ts - recordedAt > SETTLED_OPTIMISTIC_TTL_MS) {
        seen.delete(id);
      }
    }
    while (seen.size > SETTLED_OPTIMISTIC_CAP) {
      const oldest = seen.keys().next().value;
      if (!oldest) break;
      seen.delete(oldest);
    }
  }

  return {
    mark(serverMessageId: string | undefined) {
      if (!serverMessageId) return;
      const ts = now();
      prune(ts);
      seen.set(serverMessageId, ts);
    },
    has(messageId: string | undefined): boolean {
      if (!messageId) return false;
      const recordedAt = seen.get(messageId);
      if (recordedAt === undefined) return false;
      if (now() - recordedAt > SETTLED_OPTIMISTIC_TTL_MS) {
        seen.delete(messageId);
        return false;
      }
      return true;
    },
    clear() {
      seen.clear();
    },
  };
}

/**
 * Builds a lightweight synthetic `Run` stub for remote mode immediately upon `conversations.send`
 * ack so the assistant thinking wave renders without waiting for a separate `runs.list` RTT.
 */
export function buildOptimisticBotRunStub(params: {
  botId: string;
  sessionId: string;
  runId: string;
  requestId: string;
  text: string;
  queued: boolean;
  nowMs?: number;
}): OptimisticRunStub {
  const nowMs = params.nowMs ?? Date.now();
  return {
    createdAt: nowMs,
    run: {
      id: params.runId,
      status: params.queued ? 'queued' : 'preparing',
      text: '',
      lastSeq: 0,
      createdAt: nowMs,
      startedAt: params.queued ? undefined : nowMs,
      request: {
        requestId: `conversation:${params.botId}:${params.requestId}`,
        trigger: 'bot_message',
        executor: { kind: 'bot', id: params.botId },
        target: { sessionId: params.sessionId },
        input: { text: params.text },
      },
    },
  };
}

/**
 * Merges authoritative `runs` with active optimistic run stubs, dropping any stub already
 * present in `authoritative` or past `OPTIMISTIC_RUN_TTL_MS`.
 */
export function mergeOptimisticRunStubs(
  authoritative: readonly Run[],
  stubs: readonly OptimisticRunStub[],
  nowMs = Date.now(),
): Run[] {
  if (stubs.length === 0) return authoritative as Run[];
  const existingIds = new Set(authoritative.map((r) => r.id));
  const pending = stubs
    .filter((stub) => !existingIds.has(stub.run.id) && nowMs - stub.createdAt <= OPTIMISTIC_RUN_TTL_MS)
    .map((stub) => stub.run);
  if (pending.length === 0) return authoritative as Run[];
  return [...authoritative, ...pending];
}

/**
 * Decides whether a failed optimistic send should restore the user's pre-send draft/composer state.
 * Restores only when the user is still in the same session and has not started composing new input.
 */
export function shouldRollbackComposerDraft(params: {
  sessionKeyAtSend: string;
  currentSessionKey: string;
  currentDraft: string;
  currentAttachmentCount?: number;
  currentTrayRefCount?: number;
}): boolean {
  if (params.sessionKeyAtSend !== params.currentSessionKey) return false;
  if (params.currentDraft.trim().length > 0) return false;
  if ((params.currentAttachmentCount ?? 0) > 0) return false;
  if ((params.currentTrayRefCount ?? 0) > 0) return false;
  return true;
}
