import { createHostWrites, offlineQueueFull } from '../offlineWrites';
import type { StructuredContextRef } from '@tidehand/composer-kit';
import {
  normalizeMessageCardActionMeta,
  normalizeMobileLocationSnapshot,
  type KeyValueStorage,
  type MessageCardActionMeta,
  type MobileLocationSnapshot,
} from '@tidehand/remote-protocol';
import { tMobile, type MobileLanguage } from '../../i18n';
import type { MobileChatAttachment, MobileChatMessage } from './botChatTypes';

export const DURABLE_OUTBOX_KEY_PREFIX = 'tidehand:durable-outbox:v1:';
export const ACCEPTED_OUTBOX_ENTRY_TTL_MS = 10 * 60_000;
export const MAX_UPLOAD_RETRY_ATTEMPTS = 3;
const MAX_ENTRIES_PER_HOST = 200;

export type DurableOutboxStatus = 'queued_offline' | 'sending' | 'failed';

export interface DurableOutboxEntry {
  id: string;
  hostId: string;
  botId: string;
  sessionId: string;
  clientRequestId: string;
  text: string;
  replyToMessageId?: string;
  attachmentIds?: string[];
  attachmentPreviews?: MobileChatAttachment[];
  location?: MobileLocationSnapshot;
  contextRefs?: StructuredContextRef[];
  cardAction?: MessageCardActionMeta;
  voiceDictation?: true;
  createdAt: number;
  seq: number;
  status: DurableOutboxStatus;
  lastError?: string;
  lastErrorCode?: string;
  attempts: number;
  /** Timestamp when host acknowledged delivery; held only until history projection confirms the message. */
  deliveryAcceptedAt?: number;
  acceptedMessageId?: string;
  acceptedRunId?: string;
}

export interface EnqueueOutboxInput {
  hostId: string;
  botId: string;
  sessionId: string;
  text: string;
  replyToMessageId?: string;
  attachmentIds?: string[];
  attachmentPreviews?: MobileChatAttachment[];
  location?: MobileLocationSnapshot;
  contextRefs?: StructuredContextRef[];
  cardAction?: MessageCardActionMeta;
  voiceDictation?: true;
  clientRequestId?: string;
  createdAt?: number;
}

export interface DurableOutboxFlushResult {
  sent: number;
  failed: number;
  deferred: number;
}

export interface DurableOutboxSendAck {
  messageId?: string;
  runId?: string;
  requestId?: string;
  resolvedAttentionId?: string;
}

interface PersistedHostOutbox {
  version: 1;
  nextSeq: number;
  entries: DurableOutboxEntry[];
}

interface ActiveHostFlush {
  promise: Promise<DurableOutboxFlushResult>;
  sendFn: (entry: DurableOutboxEntry) => Promise<DurableOutboxSendAck>;
  language: MobileLanguage;
  reFlushRequested: boolean;
}

const DETERMINISTIC_OUTBOX_ERROR_CODES = new Set([
  'ACL_FORBIDDEN',
  'PERMISSION_DENIED',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'DEVICE_REVOKED',
  'DEVICE_DISABLED',
  'ACCESS_REVOKED',
  'INVALID_INPUT',
  'INVALID_FIELD',
  'INVALID_REQUEST',
  'BAD_REQUEST',
  'BOT_NOT_FOUND',
  'SESSION_NOT_FOUND',
  'CONVERSATION_NOT_FOUND',
  'HOST_NOT_FOUND',
  'PAYLOAD_TOO_LARGE',
  'REMOTE_DISABLED',
  'REMOTE_ACTION_NOT_ALLOWED',
  'VERSION_CONFLICT',
  'RATE_LIMITED',
  'QUOTA_EXCEEDED',
  'MODEL_ROUTE_UNAVAILABLE',
  'MODEL_NOT_FOUND',
  'MODEL_CONNECTION_DISABLED',
  'MODEL_ACCESS_REVOKED',
  'VALIDATION_ERROR',
]);

const TRANSIENT_OUTBOX_ERROR_CODES = new Set([
  'TRANSPORT_CLOSED',
  'TRANSPORT_ABORTED',
  'TRANSPORT_DISCONNECTED',
  'RPC_TIMEOUT',
  'HOST_OFFLINE',
  'REMOTE_HOST_OFFLINE',
  'REMOTE_OFFLINE',
  'RELAY_UNAVAILABLE',
  'NETWORK_ERROR',
  'SOCKET_CLOSED',
  'DISCONNECTED',
  'RECONNECTING',
  'NOT_CONNECTED',
  'CONNECTION_CLOSED',
  'CONNECTION_LOST',
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'TIMEOUT',
  'SERVICE_UNAVAILABLE',
]);

const TRANSIENT_ERROR_TEXT_RE =
  /\b(offline|disconnect(?:ed)?|reconnect(?:ing)?|timeout|timed out|network(?:\s+error)?|socket(?:\s+closed)?|transport(?:\s+closed|\s+aborted)?|relay.*unavailable|not connected|connection(?:\s+closed|\s+lost|\s+reset)?|econnreset|econnrefused|etimedout|ehostunreach|enotfound)\b/i;

function outboxStorageKey(hostId: string): string {
  return `${DURABLE_OUTBOX_KEY_PREFIX}${hostId}`;
}

function makeClientId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Returns true if an outbox entry has not yet been acknowledged by the host and is
 * still waiting to be sent (queued or in-flight), so newer sends must wait behind it.
 */
export function isPendingUnacceptedOutboxEntry(entry: DurableOutboxEntry): boolean {
  return entry.status === 'queued_offline' || (entry.status === 'sending' && entry.deliveryAcceptedAt === undefined);
}

/**
 * Extracts normalized error code, HTTP status (if any), and raw message from an unknown error.
 */
export function extractOutboxErrorInfo(err: unknown): { code?: string; status?: number; message: string } {
  if (err && typeof err === 'object') {
    const obj = err as { code?: unknown; status?: unknown; statusCode?: unknown; message?: unknown };
    const code = typeof obj.code === 'string' && obj.code.trim() ? obj.code.trim().toUpperCase() : undefined;
    const rawStatus =
      typeof obj.status === 'number' ? obj.status : typeof obj.statusCode === 'number' ? obj.statusCode : undefined;
    const message =
      typeof obj.message === 'string' && obj.message.trim() ? obj.message.trim() : (code ?? 'SEND_FAILED');
    return { code, status: rawStatus, message };
  }
  if (typeof err === 'string' && err.trim()) {
    const trimmed = err.trim();
    const code = /^[A-Z][A-Z0-9_]{2,}$/.test(trimmed) ? trimmed : undefined;
    return { code, message: trimmed };
  }
  return { message: 'SEND_FAILED' };
}

/**
 * Distinguishes transient transport/offline/timeout errors (eligible for durable outbox
 * queuing and automatic reconnect replay) from deterministic 4xx/ACL/validation failures.
 */
export function isTransientOutboxError(err: unknown): boolean {
  const { code, status, message } = extractOutboxErrorInfo(err);
  if (code && DETERMINISTIC_OUTBOX_ERROR_CODES.has(code)) return false;
  if (typeof status === 'number' && status >= 400 && status < 500 && status !== 408) return false;
  if (code && TRANSIENT_OUTBOX_ERROR_CODES.has(code)) return true;
  if (status === 408 || status === 502 || status === 503 || status === 504) return true;
  return TRANSIENT_ERROR_TEXT_RE.test(message);
}

/**
 * Produces concise localized failure text for deterministic outbox failures.
 */
export function formatOutboxFailureText(err: unknown, language: MobileLanguage = 'en'): string {
  const { code } = extractOutboxErrorInfo(err);
  if (code === 'ACL_FORBIDDEN' || code === 'PERMISSION_DENIED' || code === 'UNAUTHORIZED' || code === 'FORBIDDEN') {
    return tMobile(language, 'mobile.bots.outboxPermissionDenied');
  }
  if (code === 'DEVICE_REVOKED' || code === 'DEVICE_DISABLED' || code === 'ACCESS_REVOKED') {
    return tMobile(language, 'mobile.bots.outboxDeviceRevoked');
  }
  if (code === 'PAYLOAD_TOO_LARGE') {
    return tMobile(language, 'mobile.bots.outboxPayloadTooLarge');
  }
  if (code === 'BOT_NOT_FOUND' || code === 'SESSION_NOT_FOUND' || code === 'CONVERSATION_NOT_FOUND') {
    return tMobile(language, 'mobile.bots.outboxConversationUnavailable');
  }
  if (code === 'INVALID_INPUT' || code === 'INVALID_FIELD' || code === 'VALIDATION_ERROR') {
    return tMobile(language, 'mobile.bots.outboxValidationFailed');
  }
  return tMobile(language, 'mobile.bots.outboxSendFailed');
}

/**
 * Projects a durable outbox entry into a `MobileChatMessage` for optimistic rendering.
 */
export function outboxEntryToChatMessage(entry: DurableOutboxEntry): MobileChatMessage {
  return {
    id: `outbox-${entry.id}`,
    role: 'user',
    text: entry.text,
    createdAt: entry.createdAt,
    pending: entry.status !== 'failed',
    requestId: entry.clientRequestId,
    ...(entry.acceptedRunId ? { runId: entry.acceptedRunId } : {}),
    ...(entry.attachmentIds?.length ? { attachmentIds: entry.attachmentIds } : {}),
    ...(entry.attachmentPreviews?.length ? { attachments: entry.attachmentPreviews } : {}),
    ...(entry.location ? { location: entry.location } : {}),
    ...(entry.cardAction ? { cardAction: entry.cardAction } : {}),
    outboxEntryId: entry.id,
    outboxStatus: entry.status,
    ...(entry.lastError ? { outboxError: entry.lastError } : {}),
  };
}

/**
 * Merges host-projected history messages with durable outbox entries while:
 * 1. Deduplicating entries already present in host history (by `requestId` or `acceptedMessageId`).
 * 2. Preserving strict monotonic outbox `seq` order so an earlier host-accepted send whose
 *    history echo lags behind never renders after a newer queued outbox message.
 */
export function mergeOutboxWithProjectedMessages(
  projected: readonly MobileChatMessage[],
  outboxEntries: readonly DurableOutboxEntry[],
): MobileChatMessage[] {
  if (outboxEntries.length === 0) {
    return projected.filter((msg) => !msg.outboxEntryId);
  }
  const projectedRequestIds = new Set<string>();
  const projectedIds = new Set<string>();
  for (const msg of projected) {
    if (msg.pending || msg.outboxEntryId) continue;
    if (msg.id) projectedIds.add(msg.id);
    if (msg.requestId) projectedRequestIds.add(msg.requestId);
  }

  const remainingOutbox = outboxEntries
    .filter((entry) => {
      if (projectedRequestIds.has(entry.clientRequestId)) return false;
      if (entry.acceptedMessageId && projectedIds.has(entry.acceptedMessageId)) return false;
      return true;
    })
    .sort((a, b) => a.seq - b.seq || a.createdAt - b.createdAt);

  if (remainingOutbox.length === 0) {
    return projected.filter((msg) => !msg.outboxEntryId);
  }

  // Strip stale synthetic outbox bubbles and matching optimistic duplicates from `projected`.
  const outboxReqIds = new Set(remainingOutbox.map((e) => e.clientRequestId));
  const cleanProjected = projected.filter(
    (msg) => !msg.outboxEntryId && !(msg.pending && msg.requestId && outboxReqIds.has(msg.requestId)),
  );

  // Ordering guard: if any outbox entry was already host-accepted before a projected
  // pending/unconfirmed message with a later timestamp, keep strict monotonic send order.
  const firstPendingProjectedIdx = cleanProjected.findIndex((msg) => msg.pending === true);
  if (firstPendingProjectedIdx === -1) {
    return [...cleanProjected, ...remainingOutbox.map(outboxEntryToChatMessage)];
  }

  const earliestPendingAt = cleanProjected[firstPendingProjectedIdx]!.createdAt;
  const acceptedBeforePending: MobileChatMessage[] = [];
  const trailingOutbox: MobileChatMessage[] = [];
  let sawTrailing = false;
  for (const entry of remainingOutbox) {
    const rendered = outboxEntryToChatMessage(entry);
    if (!sawTrailing && entry.deliveryAcceptedAt !== undefined && entry.createdAt < earliestPendingAt) {
      acceptedBeforePending.push(rendered);
    } else {
      sawTrailing = true;
      trailingOutbox.push(rendered);
    }
  }

  return [
    ...cleanProjected.slice(0, firstPendingProjectedIdx),
    ...acceptedBeforePending,
    ...cleanProjected.slice(firstPendingProjectedIdx),
    ...trailingOutbox,
  ];
}

function isValidEntry(raw: unknown): raw is DurableOutboxEntry {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const item = raw as Partial<DurableOutboxEntry>;
  return (
    typeof item.id === 'string' &&
    item.id.length > 0 &&
    typeof item.hostId === 'string' &&
    item.hostId.length > 0 &&
    typeof item.botId === 'string' &&
    item.botId.length > 0 &&
    typeof item.sessionId === 'string' &&
    item.sessionId.length > 0 &&
    typeof item.clientRequestId === 'string' &&
    item.clientRequestId.length > 0 &&
    typeof item.text === 'string' &&
    typeof item.createdAt === 'number' &&
    typeof item.seq === 'number' &&
    (item.status === 'queued_offline' || item.status === 'sending' || item.status === 'failed')
  );
}

function parsePersistedHostOutbox(raw: string | null, nowMs: number, acceptedTtlMs: number): PersistedHostOutbox {
  if (!raw) return { version: 1, nextSeq: 1, entries: [] };
  try {
    const parsed = JSON.parse(raw) as Partial<PersistedHostOutbox> | null;
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.entries)) {
      return { version: 1, nextSeq: 1, entries: [] };
    }
    const entries: DurableOutboxEntry[] = [];
    let maxSeq = 0;
    for (const item of parsed.entries) {
      if (!isValidEntry(item)) continue;
      if (item.seq > maxSeq) maxSeq = item.seq;
      if (item.deliveryAcceptedAt !== undefined && nowMs - item.deliveryAcceptedAt >= acceptedTtlMs) {
        continue;
      }
      // Recover any mid-flight `'sending'` entries from a prior process kill back to `'queued_offline'`.
      const recoveredStatus: DurableOutboxStatus =
        item.status === 'sending' && item.deliveryAcceptedAt === undefined ? 'queued_offline' : item.status;
      const normalizedLocation = item.location !== undefined ? normalizeMobileLocationSnapshot(item.location) : null;
      const normalizedCardAction =
        item.cardAction !== undefined ? normalizeMessageCardActionMeta(item.cardAction) : null;
      const recoveredEntry: DurableOutboxEntry = {
        ...item,
        status: recoveredStatus,
        attempts: typeof item.attempts === 'number' && Number.isFinite(item.attempts) ? item.attempts : 0,
      };
      if (normalizedLocation) recoveredEntry.location = normalizedLocation;
      else delete recoveredEntry.location;
      if (normalizedCardAction) recoveredEntry.cardAction = normalizedCardAction;
      else delete recoveredEntry.cardAction;
      if (item.voiceDictation === true) recoveredEntry.voiceDictation = true;
      else delete recoveredEntry.voiceDictation;
      entries.push(recoveredEntry);
    }
    entries.sort((a, b) => a.seq - b.seq);
    const persistedNext = typeof parsed.nextSeq === 'number' && parsed.nextSeq > maxSeq ? parsed.nextSeq : maxSeq + 1;
    return { version: 1, nextSeq: persistedNext, entries };
  } catch {
    // Corrupted outbox payload falls back to an empty queue without crashing startup.
    return { version: 1, nextSeq: 1, entries: [] };
  }
}

export interface DurableOutboxStoreOptions {
  storage: Pick<KeyValueStorage, 'getItem' | 'setItem' | 'removeItem'> & {
    listKeys?: () => string[] | Promise<string[]>;
  };
  now?: () => number;
  makeRequestId?: () => string;
  makeEntryId?: () => string;
  acceptedEntryTtlMs?: number;
}

/**
 * Durable per-host offline BOT message outbox backed by Mobile's existing persistent
 * `KeyValueStorage` (zero new native dependencies).
 */
export function createDurableOutboxStore(options: DurableOutboxStoreOptions) {
  const { storage } = options;
  const now = options.now ?? Date.now;
  const makeRequestId = options.makeRequestId ?? (() => makeClientId('req'));
  const makeEntryId = options.makeEntryId ?? (() => makeClientId('obx'));
  const acceptedEntryTtlMs = options.acceptedEntryTtlMs ?? ACCEPTED_OUTBOX_ENTRY_TTL_MS;

  const hostStates = new Map<string, PersistedHostOutbox>();
  const loadedHosts = new Set<string>();
  const loadingHosts = new Map<string, Promise<DurableOutboxEntry[]>>();
  const writes = createHostWrites();
  const clearEpochByHost = new Map<string, number>();
  const flushingHosts = new Map<string, ActiveHostFlush>();
  const listeners = new Set<(hostId: string) => void>();

  function emit(hostId: string): void {
    for (const listener of listeners) {
      listener(hostId);
    }
  }

  function ensureHostState(hostId: string): PersistedHostOutbox {
    let state = hostStates.get(hostId);
    if (!state) {
      state = { version: 1, nextSeq: 1, entries: [] };
      hostStates.set(hostId, state);
    }
    return state;
  }

  /**
   * Serializes all storage mutations (`setItem` / `removeItem`) per host so rapid
   * concurrent enqueues and `clearHost` calls never reorder or resurrect cleared state.
   */
  function persistHost(hostId: string): Promise<void> {
    return writes.run(hostId, async () => {
      const key = outboxStorageKey(hostId);
      const latest = hostStates.get(hostId);
      if (!latest?.entries.length) return storage.removeItem(key);
      await storage.setItem(key, JSON.stringify(latest));
    });
  }

  function loadHost(hostId: string): Promise<DurableOutboxEntry[]> {
    if (!hostId) return Promise.resolve([]);
    if (loadedHosts.has(hostId)) {
      return Promise.resolve([...ensureHostState(hostId).entries]);
    }
    const inflight = loadingHosts.get(hostId);
    if (inflight) return inflight;

    const capturedClearEpoch = clearEpochByHost.get(hostId) ?? 0;
    const task = (async () => {
      const raw = await storage.getItem(outboxStorageKey(hostId));
      // If `clearHost` ran while storage read was in flight, discard stale persisted rows.
      if ((clearEpochByHost.get(hostId) ?? 0) !== capturedClearEpoch) {
        loadedHosts.add(hostId);
        return listHost(hostId);
      }
      const parsed = parsePersistedHostOutbox(raw, now(), acceptedEntryTtlMs);
      const existing = hostStates.get(hostId);
      if (existing && existing.entries.length > 0) {
        const seenIds = new Set(parsed.entries.map((e) => e.id));
        const merged = [...parsed.entries];
        let nextSeq = parsed.nextSeq;
        for (const item of existing.entries) {
          if (!seenIds.has(item.id)) {
            const seq = Math.max(item.seq, nextSeq);
            nextSeq = Math.max(nextSeq, seq + 1);
            merged.push({ ...item, seq });
          }
        }
        merged.sort((a, b) => a.seq - b.seq);
        hostStates.set(hostId, {
          version: 1,
          nextSeq: Math.max(nextSeq, existing.nextSeq),
          entries: merged,
        });
      } else {
        hostStates.set(hostId, parsed);
      }
      loadedHosts.add(hostId);
      emit(hostId);
      return [...ensureHostState(hostId).entries];
    })().finally(() => {
      if (loadingHosts.get(hostId) === task) {
        loadingHosts.delete(hostId);
      }
    });
    loadingHosts.set(hostId, task);
    return task;
  }

  function listHost(hostId: string): DurableOutboxEntry[] {
    if (!hostId) return [];
    return [...(hostStates.get(hostId)?.entries ?? [])];
  }

  function listSession(hostId: string, botId: string, sessionId: string): DurableOutboxEntry[] {
    if (!hostId || !botId || !sessionId) return [];
    return listHost(hostId).filter((e) => e.botId === botId && e.sessionId === sessionId);
  }

  function hasQueuedHostEntries(hostId: string): boolean {
    return listHost(hostId).some((e) => e.status === 'queued_offline' && e.deliveryAcceptedAt === undefined);
  }

  // Reserve the session synchronously, before even the initial storage read yields.
  // Readers still see durable rows only. Both direct sends and steering honor this guard.
  const pendingWrites = new Map<string, number>();
  const sessionKey = (hostId: string, botId: string, sessionId: string) =>
    JSON.stringify([hostId, clearEpochByHost.get(hostId) ?? 0, botId, sessionId]);

  function hasPendingSessionEntries(hostId: string, botId: string, sessionId: string): boolean {
    return (
      pendingWrites.has(sessionKey(hostId, botId, sessionId)) ||
      listSession(hostId, botId, sessionId).some(isPendingUnacceptedOutboxEntry)
    );
  }

  function findEntryLocation(id: string): { hostId: string; index: number; state: PersistedHostOutbox } | undefined {
    for (const [hostId, state] of hostStates.entries()) {
      const index = state.entries.findIndex((e) => e.id === id);
      if (index >= 0) return { hostId, index, state };
    }
    return undefined;
  }

  function getEntry(id: string): DurableOutboxEntry | undefined {
    const loc = findEntryLocation(id);
    return loc ? { ...loc.state.entries[loc.index]! } : undefined;
  }

  async function enqueue(input: EnqueueOutboxInput): Promise<DurableOutboxEntry> {
    const key = sessionKey(input.hostId, input.botId, input.sessionId);
    pendingWrites.set(key, (pendingWrites.get(key) ?? 0) + 1);
    try {
      return await persistEnqueue(input);
    } finally {
      const remaining = (pendingWrites.get(key) ?? 1) - 1;
      if (remaining) pendingWrites.set(key, remaining);
      else pendingWrites.delete(key);
    }
  }

  async function persistEnqueue(input: EnqueueOutboxInput): Promise<DurableOutboxEntry> {
    const { hostId } = input;
    const epoch = clearEpochByHost.get(hostId) ?? 0;
    await loadHost(hostId);
    return writes.run(hostId, async () => {
      if ((clearEpochByHost.get(hostId) ?? 0) !== epoch) throw new Error('ACCESS_REVOKED');
      const state = ensureHostState(hostId);
      const duplicate =
        input.clientRequestId &&
        state.entries.find(
          (e) =>
            e.clientRequestId === input.clientRequestId && e.sessionId === input.sessionId && e.botId === input.botId,
        );
      if (duplicate) return { ...duplicate };
      if (state.entries.length >= MAX_ENTRIES_PER_HOST) throw offlineQueueFull();
      const normalizedLocation = input.location !== undefined ? normalizeMobileLocationSnapshot(input.location) : null;
      const normalizedCardAction =
        input.cardAction !== undefined ? normalizeMessageCardActionMeta(input.cardAction) : null;
      const entry: DurableOutboxEntry = {
        id: makeEntryId(),
        hostId: input.hostId,
        botId: input.botId,
        sessionId: input.sessionId,
        clientRequestId: input.clientRequestId ?? makeRequestId(),
        text: input.text,
        ...(input.replyToMessageId ? { replyToMessageId: input.replyToMessageId } : {}),
        ...(input.attachmentIds?.length ? { attachmentIds: [...input.attachmentIds] } : {}),
        ...(input.attachmentPreviews?.length ? { attachmentPreviews: [...input.attachmentPreviews] } : {}),
        ...(normalizedLocation ? { location: normalizedLocation } : {}),
        ...(input.contextRefs?.length ? { contextRefs: [...input.contextRefs] } : {}),
        ...(normalizedCardAction ? { cardAction: normalizedCardAction } : {}),
        ...(input.voiceDictation === true ? { voiceDictation: true as const } : {}),
        createdAt: input.createdAt ?? now(),
        seq: state.nextSeq,
        status: 'queued_offline',
        attempts: 0,
      };
      await storage.setItem(
        outboxStorageKey(hostId),
        JSON.stringify({
          ...state,
          nextSeq: state.nextSeq + 1,
          entries: [...state.entries, entry],
        }),
      );
      if (hostStates.get(hostId) === state) {
        state.nextSeq += 1;
        state.entries.push(entry);
        emit(hostId);
      }
      return { ...entry };
    });
  }

  async function updateEntry(
    id: string,
    updater: (entry: DurableOutboxEntry) => DurableOutboxEntry | null,
  ): Promise<DurableOutboxEntry | undefined> {
    const loc = findEntryLocation(id);
    if (!loc) return undefined;
    const current = loc.state.entries[loc.index]!;
    const updated = updater(current);
    if (updated === null) {
      loc.state.entries.splice(loc.index, 1);
      await persistHost(loc.hostId);
      emit(loc.hostId);
      return current;
    }
    loc.state.entries[loc.index] = updated;
    await persistHost(loc.hostId);
    emit(loc.hostId);
    return { ...updated };
  }

  async function markSending(id: string): Promise<DurableOutboxEntry | undefined> {
    return updateEntry(id, (entry) => ({
      ...entry,
      status: 'sending',
      lastError: undefined,
      lastErrorCode: undefined,
    }));
  }

  async function markAccepted(id: string, ack: DurableOutboxSendAck): Promise<DurableOutboxEntry | undefined> {
    return updateEntry(id, (entry) => ({
      ...entry,
      status: 'sending',
      lastError: undefined,
      lastErrorCode: undefined,
      deliveryAcceptedAt: now(),
      ...(ack.messageId ? { acceptedMessageId: ack.messageId } : {}),
      ...(ack.runId ? { acceptedRunId: ack.runId } : {}),
    }));
  }

  async function markQueuedOffline(
    id: string,
    lastError?: string,
    lastErrorCode?: string,
  ): Promise<DurableOutboxEntry | undefined> {
    return updateEntry(id, (entry) => ({
      ...entry,
      status: 'queued_offline',
      attempts: entry.attempts + 1,
      ...(lastError ? { lastError } : {}),
      ...(lastErrorCode ? { lastErrorCode } : {}),
    }));
  }

  async function markFailed(
    id: string,
    lastError: string,
    lastErrorCode?: string,
  ): Promise<DurableOutboxEntry | undefined> {
    return updateEntry(id, (entry) => ({
      ...entry,
      status: 'failed',
      attempts: entry.attempts + 1,
      lastError,
      ...(lastErrorCode ? { lastErrorCode } : {}),
    }));
  }

  async function retryEntry(id: string): Promise<DurableOutboxEntry | undefined> {
    const loc = findEntryLocation(id);
    const current = loc?.state.entries[loc.index];
    if (current?.status !== 'failed' || current.deliveryAcceptedAt !== undefined) {
      return undefined;
    }
    return updateEntry(id, (entry) => ({
      ...entry,
      status: 'queued_offline',
      attempts: 0,
      lastError: undefined,
      lastErrorCode: undefined,
    }));
  }

  async function cancelEntry(id: string): Promise<DurableOutboxEntry | undefined> {
    return updateEntry(id, () => null);
  }

  async function reconcileSession(
    hostId: string,
    sessionId: string,
    projected: readonly MobileChatMessage[],
  ): Promise<boolean> {
    const state = hostStates.get(hostId);
    if (!state || state.entries.length === 0) return false;
    const reqIds = new Set<string>();
    const msgIds = new Set<string>();
    let oldestProjectedCreatedAt = Number.POSITIVE_INFINITY;
    for (const msg of projected) {
      if (msg.pending || msg.outboxEntryId) continue;
      if (msg.requestId) reqIds.add(msg.requestId);
      if (msg.id) msgIds.add(msg.id);
      if (typeof msg.createdAt === 'number' && msg.createdAt < oldestProjectedCreatedAt) {
        oldestProjectedCreatedAt = msg.createdAt;
      }
    }
    const nowMs = now();
    const beforeLen = state.entries.length;
    state.entries = state.entries.filter((entry) => {
      if (entry.deliveryAcceptedAt !== undefined && nowMs - entry.deliveryAcceptedAt >= acceptedEntryTtlMs) {
        return false;
      }
      if (entry.sessionId !== sessionId) return true;
      if (reqIds.has(entry.clientRequestId)) return false;
      if (entry.acceptedMessageId && msgIds.has(entry.acceptedMessageId)) return false;
      if (
        entry.deliveryAcceptedAt !== undefined &&
        Number.isFinite(oldestProjectedCreatedAt) &&
        entry.createdAt < oldestProjectedCreatedAt
      ) {
        return false;
      }
      return true;
    });
    if (state.entries.length === beforeLen) return false;
    await persistHost(hostId);
    emit(hostId);
    return true;
  }

  async function reconcileWithHistory(
    hostId: string,
    _botId: string,
    sessionId: string,
    projected: readonly MobileChatMessage[],
  ): Promise<boolean> {
    return reconcileSession(hostId, sessionId, projected);
  }

  async function clearHost(hostId: string): Promise<void> {
    if (!hostId) return;
    clearEpochByHost.set(hostId, (clearEpochByHost.get(hostId) ?? 0) + 1);
    const activeFlush = flushingHosts.get(hostId);
    if (activeFlush) activeFlush.reFlushRequested = false;
    hostStates.delete(hostId);
    loadedHosts.add(hostId);
    emit(hostId);
    await persistHost(hostId);
  }

  /**
   * Removes persisted and in-memory outbox queues for hosts no longer in `validHostIds`.
   */
  async function retainHosts(validHostIds: Iterable<string>): Promise<void> {
    const valid = new Set(validHostIds);
    const orphans = new Set<string>();
    const keys = storage.listKeys ? await Promise.resolve(storage.listKeys()).catch(() => []) : [];
    for (const key of keys) {
      if (!key.startsWith(DURABLE_OUTBOX_KEY_PREFIX)) continue;
      const hostId = key.slice(DURABLE_OUTBOX_KEY_PREFIX.length);
      if (hostId && !valid.has(hostId)) orphans.add(hostId);
    }
    for (const hostId of hostStates.keys()) {
      if (!valid.has(hostId)) orphans.add(hostId);
    }
    await Promise.all([...orphans].map((hostId) => clearHost(hostId).catch(() => {})));
  }

  async function runFlushPass(
    hostId: string,
    sendFn: (entry: DurableOutboxEntry) => Promise<DurableOutboxSendAck>,
    language: MobileLanguage,
  ): Promise<DurableOutboxFlushResult> {
    await loadHost(hostId);
    const snapshot = listHost(hostId).filter(
      (entry) => entry.status === 'queued_offline' && entry.deliveryAcceptedAt === undefined,
    );
    if (snapshot.length === 0) return { sent: 0, failed: 0, deferred: 0 };

    // Partition strictly by `(botId, sessionId)` and process FIFO by ascending `seq`.
    const queues = new Map<string, DurableOutboxEntry[]>();
    for (const entry of snapshot) {
      const qKey = `${entry.botId}\0${entry.sessionId}`;
      const list = queues.get(qKey);
      if (list) list.push(entry);
      else queues.set(qKey, [entry]);
    }

    let sent = 0;
    let failed = 0;
    let deferred = 0;

    for (const queue of queues.values()) {
      queue.sort((a, b) => a.seq - b.seq);
      for (const candidate of queue) {
        const live = getEntry(candidate.id);
        if (
          !live ||
          live.hostId !== hostId ||
          live.status !== 'queued_offline' ||
          live.deliveryAcceptedAt !== undefined
        ) {
          continue;
        }
        const sending = await markSending(live.id);
        if (!sending) continue;
        try {
          const ack = await sendFn(sending);
          // Re-verify the entry wasn't cancelled or cleared while the RPC was in flight.
          if (getEntry(sending.id)) {
            await markAccepted(sending.id, ack);
          }
          sent += 1;
        } catch (err) {
          if (!getEntry(sending.id)) continue;
          const info = extractOutboxErrorInfo(err);
          const hasAttachments =
            (sending.attachmentIds?.length ?? 0) > 0 || (sending.attachmentPreviews?.length ?? 0) > 0;
          if (isTransientOutboxError(err)) {
            if (hasAttachments && sending.attempts + 1 >= MAX_UPLOAD_RETRY_ATTEMPTS) {
              await markFailed(
                sending.id,
                formatOutboxFailureText(err, language),
                info.code ?? 'UPLOAD_RETRY_EXHAUSTED',
              );
              failed += 1;
              continue;
            }
            await markQueuedOffline(sending.id, info.message, info.code);
            deferred += 1;
            // Halt flushing the remainder of this session queue to preserve strict FIFO order.
            break;
          }
          await markFailed(sending.id, formatOutboxFailureText(err, language), info.code);
          failed += 1;
        }
      }
    }

    return { sent, failed, deferred };
  }

  async function flushHost(
    hostId: string,
    sendFn: (entry: DurableOutboxEntry) => Promise<DurableOutboxSendAck>,
    flushOptions?: { language?: MobileLanguage },
  ): Promise<DurableOutboxFlushResult> {
    if (!hostId) return { sent: 0, failed: 0, deferred: 0 };
    const language = flushOptions?.language ?? 'en';
    const active = flushingHosts.get(hostId);
    if (active) {
      // Adopt the latest caller's `sendFn`/`language` and schedule one fresh follow-up pass.
      active.sendFn = sendFn;
      active.language = language;
      active.reFlushRequested = true;
      return active.promise;
    }

    const flushState: ActiveHostFlush = {
      promise: Promise.resolve({ sent: 0, failed: 0, deferred: 0 }),
      sendFn,
      language,
      reFlushRequested: false,
    };

    const task = (async () => {
      const total: DurableOutboxFlushResult = { sent: 0, failed: 0, deferred: 0 };
      do {
        flushState.reFlushRequested = false;
        const pass = await runFlushPass(hostId, flushState.sendFn, flushState.language);
        total.sent += pass.sent;
        total.failed += pass.failed;
        total.deferred += pass.deferred;
      } while (flushState.reFlushRequested);
      return total;
    })().finally(() => {
      if (flushingHosts.get(hostId) === flushState) {
        flushingHosts.delete(hostId);
      }
    });

    flushState.promise = task;
    flushingHosts.set(hostId, flushState);
    return task;
  }

  return {
    loadHost,
    listHost,
    listSession,
    hasQueuedHostEntries,
    hasPendingSessionEntries,
    getEntry,
    enqueue,
    markSending,
    markAccepted,
    markQueuedOffline,
    markFailed,
    retryEntry,
    cancelEntry,
    reconcileSession,
    reconcileWithHistory,
    clearHost,
    retainHosts,
    flushHost,
    subscribe(listener: (hostId: string) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export type DurableOutboxStore = ReturnType<typeof createDurableOutboxStore>;

/**
 * Projects incoming host session messages with any pending durable outbox entries for the
 * active host and schedules background pruning for entries confirmed in host history.
 */
export function projectSessionMessagesWithOutbox(
  outbox: DurableOutboxStore,
  hostId: string | undefined,
  sessionId: string,
  incoming: readonly MobileChatMessage[],
): readonly MobileChatMessage[] {
  if (!hostId) return incoming;
  const sessionEntries = outbox.listHost(hostId).filter((e) => e.sessionId === sessionId);
  if (sessionEntries.length === 0) return incoming;
  void outbox.reconcileSession(hostId, sessionId, incoming);
  return mergeOutboxWithProjectedMessages(incoming, sessionEntries);
}

/**
 * Reconciles every session currently carrying outbox entries or rendered `outboxEntryId`
 * bubbles against the host's latest outbox snapshot, stripping stale bubbles when entries clear.
 */
export function reconcileMessagesBySessionWithOutbox(
  prev: Record<string, MobileChatMessage[]>,
  hostEntries: readonly DurableOutboxEntry[],
): Record<string, MobileChatMessage[]> {
  const entriesBySession = new Map<string, DurableOutboxEntry[]>();
  for (const entry of hostEntries) {
    const list = entriesBySession.get(entry.sessionId);
    if (list) list.push(entry);
    else entriesBySession.set(entry.sessionId, [entry]);
  }
  const targetSessions = new Set<string>(entriesBySession.keys());
  for (const [sid, messages] of Object.entries(prev)) {
    if (messages.some((msg) => Boolean(msg.outboxEntryId))) {
      targetSessions.add(sid);
    }
  }
  if (targetSessions.size === 0) return prev;
  const next = { ...prev };
  for (const sid of targetSessions) {
    next[sid] = mergeOutboxWithProjectedMessages(prev[sid] ?? [], entriesBySession.get(sid) ?? []);
  }
  return next;
}

export interface NormalizedSteerDelivery<Reason = string> {
  delivery: 'steered' | 'queued' | 'answered_input';
  runId?: string;
  resolvedAttentionId?: string;
  reason?: Reason;
  queued?: boolean;
}

export function normalizeSteerDeliveryResult<Reason = string>(
  res:
    | { delivery?: string; runId?: string; resolvedAttentionId?: string; reason?: Reason; queued?: boolean }
    | undefined,
): NormalizedSteerDelivery<Reason> {
  const delivery: NormalizedSteerDelivery<Reason>['delivery'] =
    res?.delivery === 'answered_input' || res?.resolvedAttentionId
      ? 'answered_input'
      : res?.delivery === 'steered'
        ? 'steered'
        : 'queued';
  return {
    delivery,
    runId: res?.runId,
    ...(res?.resolvedAttentionId ? { resolvedAttentionId: res.resolvedAttentionId } : {}),
    ...(res?.reason ? { reason: res.reason } : {}),
    ...(typeof res?.queued === 'boolean' ? { queued: res.queued } : {}),
  };
}
