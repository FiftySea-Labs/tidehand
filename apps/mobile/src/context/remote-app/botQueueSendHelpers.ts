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
