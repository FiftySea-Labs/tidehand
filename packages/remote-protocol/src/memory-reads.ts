/**
 * Shared read-receipt metadata persisted on settled owner BOT assistant messages
 * to show which memories informed a turn (prompt-injected essentials, turn deltas,
 * or tool-retrieved entries via `memory_search` / `memory_list`).
 *
 * Non-owner principals without `canAccessBotMemory` never receive `memoryReads`
 * because host ACL result filters strip the field before transport.
 */

export type MemoryReadReceiptTier = 'essential' | 'searchable';

export type MemoryReadReceiptSource = 'prompt' | 'search' | 'list';

export interface MemoryReadReceipt {
  memoryId: string;
  /** Redacted single-line preview clipped to at most 140 characters. */
  preview: string;
  tier: MemoryReadReceiptTier;
  source: MemoryReadReceiptSource;
  pinned?: boolean;
  until?: string;
}

export const MAX_MEMORY_READ_RECEIPTS_PER_MESSAGE = 30;
export const MAX_MEMORY_READ_PREVIEW_CHARS = 140;

const VALID_TIERS = new Set<string>(['essential', 'searchable']);
const VALID_SOURCES = new Set<string>(['prompt', 'search', 'list']);

export function clipMemoryReadPreview(raw: string, maxChars = MAX_MEMORY_READ_PREVIEW_CHARS): string {
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

/**
 * Validates and normalizes an untrusted array of `MemoryReadReceipt` entries
 * (preserving order, deduplicating by `memoryId`, and bounding size/length).
 */
export function normalizeMemoryReadReceipts(raw: unknown): MemoryReadReceipt[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: MemoryReadReceipt[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const obj = entry as Record<string, unknown>;
    const memoryId = typeof obj.memoryId === 'string' ? obj.memoryId.trim() : '';
    if (!memoryId || memoryId.length > 200 || seen.has(memoryId)) continue;
    const rawPreview = typeof obj.preview === 'string' ? obj.preview : '';
    const preview = clipMemoryReadPreview(rawPreview);
    if (!preview) continue;
    const tier: MemoryReadReceiptTier =
      typeof obj.tier === 'string' && VALID_TIERS.has(obj.tier) ? (obj.tier as MemoryReadReceiptTier) : 'essential';
    const source: MemoryReadReceiptSource =
      typeof obj.source === 'string' && VALID_SOURCES.has(obj.source)
        ? (obj.source as MemoryReadReceiptSource)
        : 'prompt';
    const pinned = obj.pinned === true ? true : undefined;
    const until =
      typeof obj.until === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(obj.until.trim()) ? obj.until.trim() : undefined;
    seen.add(memoryId);
    out.push({
      memoryId,
      preview,
      tier,
      source,
      ...(pinned ? { pinned: true } : {}),
      ...(until ? { until } : {}),
    });
    if (out.length >= MAX_MEMORY_READ_RECEIPTS_PER_MESSAGE) break;
  }
  return out.length > 0 ? out : undefined;
}
