import type { MobileLocationSnapshot } from '@tidehand/remote-protocol';
import type { MobileActiveRunStream, MobileChatAttachment } from '../../features/bots/botChatStore';
import { isRunStatusActive } from '../../stores/remoteStores';
import type { QueuedSessionRun } from './types';

/**
 * Returns true when a 1:1 BOT send should project optimistically into the session's
 * queued list instead of appending a pending user bubble ahead of an active stream.
 */
export function shouldQueueBotSendOptimistically(activeStream: MobileActiveRunStream | undefined): boolean {
  return Boolean(activeStream && isRunStatusActive(activeStream.status) && activeStream.status !== 'waiting_input');
}

/**
 * Resolves a compact single-line preview label for an optimistic queued follow-up row.
 */
export function resolveQueuedSendLabel(
  trimmedText: string,
  attachmentPreviews?: readonly MobileChatAttachment[],
  location?: MobileLocationSnapshot,
): string {
  return trimmedText || attachmentPreviews?.[0]?.name || location?.label || '…';
}

/**
 * Deduplicates and appends a queued run entry into `queuedBySession[sessionId]`.
 */
export function upsertQueuedSessionRun(
  prev: Record<string, QueuedSessionRun[]>,
  sessionId: string,
  entry: QueuedSessionRun,
): Record<string, QueuedSessionRun[]> {
  const existing = prev[sessionId] ?? [];
  if (existing.some((q) => q.runId === entry.runId)) return prev;
  return { ...prev, [sessionId]: [...existing, entry] };
}

/**
 * Removes a queued run entry (e.g. a temporary `optimistic:<reqId>` placeholder) from `queuedBySession[sessionId]`.
 */
export function removeQueuedSessionRun(
  prev: Record<string, QueuedSessionRun[]>,
  sessionId: string,
  runId: string,
): Record<string, QueuedSessionRun[]> {
  const existing = prev[sessionId];
  if (!existing?.some((q) => q.runId === runId)) return prev;
  return { ...prev, [sessionId]: existing.filter((q) => q.runId !== runId) };
}

/**
 * Moves a queued run entry to the front of `queuedBySession[sessionId]` when a
 * promote-to-steer request falls back to prioritized queueing.
 */
export function prioritizeQueuedSessionRun<T extends { runId: string }>(
  prev: Record<string, T[]>,
  sessionId: string,
  runId: string,
): Record<string, T[]> {
  const list = prev[sessionId] ?? [];
  const idx = list.findIndex((item) => item.runId === runId);
  if (idx <= 0) return prev;
  return {
    ...prev,
    [sessionId]: [list[idx]!, ...list.slice(0, idx), ...list.slice(idx + 1)],
  };
}

/**
 * Decides whether a `steerOrQueue` fallback result (`delivery: 'queued'`) should be
 * tracked inside `queuedBySession` vs projected immediately as an active turn (e.g.,
 * when the previous run settled mid-RTT so the Host immediately started the new run).
 */
export function shouldTreatSteerFallbackAsQueued(
  res: { delivery: string; runId?: string; queued?: boolean },
  activeStream: MobileActiveRunStream | undefined,
): boolean {
  if (res.delivery !== 'queued' || !res.runId) return false;
  if (typeof res.queued === 'boolean') return res.queued;
  return shouldQueueBotSendOptimistically(activeStream);
}

/**
 * Extracts a `Map<attachmentId, localUri>` from staged mobile attachment previews.
 */
export function buildAttachmentLocalUriMap(
  previews?: readonly MobileChatAttachment[],
): Map<string, string> | undefined {
  if (!previews?.length) return undefined;
  const map = new Map<string, string>();
  for (const att of previews) {
    if (att.id && att.localUri) map.set(att.id, att.localUri);
  }
  return map.size > 0 ? map : undefined;
}

export interface BotSendResolutionMeta {
  sessionId: string;
  rolledOverFromSessionId?: string;
  rolloverReason?: 'daily_idle' | 'context_threshold';
  queued?: boolean;
  queuedOffline?: boolean;
  resolvedAttentionId?: string;
}

/**
 * Extracts normalized session + auto-rollover metadata from a `conversations.send` response.
 */
export function moveOptimisticMessageToSession<T extends { id: string }>(
  prev: Record<string, T[]>,
  fromSessionId: string,
  toSessionId: string,
  optimistic: T,
): Record<string, T[]> {
  if (fromSessionId === toSessionId) return prev;
  return {
    ...prev,
    [fromSessionId]: (prev[fromSessionId] ?? []).filter((m) => m.id !== optimistic.id),
    [toSessionId]: [...(prev[toSessionId] ?? []), optimistic],
  };
}

export function buildBotSendResolutionMeta(
  fallbackSessionId: string,
  res: {
    sessionId?: string;
    rolledOverFromSessionId?: string;
    rolloverReason?: 'daily_idle' | 'context_threshold';
    queued?: boolean;
    resolvedAttentionId?: string;
  },
): BotSendResolutionMeta {
  const sessionId = res.sessionId || fallbackSessionId;
  return {
    sessionId,
    ...(res.rolledOverFromSessionId ? { rolledOverFromSessionId: res.rolledOverFromSessionId } : {}),
    ...(res.rolloverReason ? { rolloverReason: res.rolloverReason } : {}),
    ...(res.queued === true && !res.resolvedAttentionId ? { queued: true } : {}),
    ...(res.resolvedAttentionId ? { resolvedAttentionId: res.resolvedAttentionId } : {}),
  };
}
