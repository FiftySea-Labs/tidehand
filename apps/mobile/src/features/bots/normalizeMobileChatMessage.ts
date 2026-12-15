import {
  normalizeMemoryReadReceipts,
  normalizeMessageCardActionMeta,
  normalizeMobileLocationSnapshot,
} from '@tidehand/remote-protocol';
import type { MobileChatMessage, MobileCompactionMeta } from './botChatStore';

/**
 * Normalizes optional host compaction metadata onto `MobileChatMessage.compaction`,
 * keeping only finite non-negative token counts and explicit `auto` flags.
 */
export function normalizeMobileCompactionMeta(raw: unknown): MobileCompactionMeta | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const beforeTokens =
    typeof obj.beforeTokens === 'number' && Number.isFinite(obj.beforeTokens) && obj.beforeTokens >= 0
      ? obj.beforeTokens
      : undefined;
  const afterTokens =
    typeof obj.afterTokens === 'number' && Number.isFinite(obj.afterTokens) && obj.afterTokens >= 0
      ? obj.afterTokens
      : undefined;
  const auto = typeof obj.auto === 'boolean' ? obj.auto : undefined;
  if (beforeTokens === undefined && afterTokens === undefined && auto === undefined) return undefined;
  return {
    ...(beforeTokens !== undefined ? { beforeTokens } : {}),
    ...(afterTokens !== undefined ? { afterTokens } : {}),
    ...(auto !== undefined ? { auto } : {}),
  };
}

/**
 * Normalizes an incoming host conversation message so compaction, memory-read,
 * location, and card-action metadata are preserved cleanly without leaking malformed fields.
 */
export function normalizeMobileChatMessage(raw: MobileChatMessage): MobileChatMessage {
  if (!raw || typeof raw !== 'object') return raw;
  const rawRecord = raw as unknown as Record<string, unknown>;
  const compaction = normalizeMobileCompactionMeta(rawRecord.compaction);
  const memoryReads = normalizeMemoryReadReceipts(rawRecord.memoryReads);
  const location =
    rawRecord.location !== undefined ? (normalizeMobileLocationSnapshot(rawRecord.location) ?? undefined) : undefined;
  const cardAction =
    rawRecord.cardAction !== undefined
      ? (normalizeMessageCardActionMeta(rawRecord.cardAction) ?? undefined)
      : undefined;
  const compactionChanged = compaction !== raw.compaction;
  const memoryReadsChanged = memoryReads !== undefined || raw.memoryReads !== undefined;
  const locationChanged = location !== raw.location;
  const cardActionChanged = cardAction !== raw.cardAction;
  if (!compactionChanged && !memoryReadsChanged && !locationChanged && !cardActionChanged) return raw;
  const next: MobileChatMessage = { ...raw };
  if (compaction !== undefined) next.compaction = compaction;
  else delete next.compaction;
  if (memoryReadsChanged) {
    if (memoryReads !== undefined) next.memoryReads = memoryReads;
    else delete next.memoryReads;
  }
  if (location !== undefined) next.location = location;
  else delete next.location;
  if (cardAction !== undefined) next.cardAction = cardAction;
  else delete next.cardAction;
  return next;
}
