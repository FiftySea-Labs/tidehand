import {
  clipMemoryReadPreview,
  MAX_MEMORY_READ_RECEIPTS_PER_MESSAGE,
  type MemoryReadReceipt,
  type MemoryReadReceiptSource,
} from '@tidehand/remote-protocol';
import type { Store } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { redactInlineSecrets } from '../../policy/redact';
import type { Memory } from '../memory-model';

const MAX_TOOL_RECEIPTS_PER_RUN = 60;
const MAX_TRACKED_RUNS = 512;

const SOURCE_PRIORITY: Record<MemoryReadReceiptSource, number> = {
  prompt: 1,
  list: 2,
  search: 3,
};

const runToolMemoryReads = new Map<string, Map<string, MemoryReadReceipt>>();

/**
 * Redacts inline secrets and clips a memory text snippet to at most 140 chars
 * for safe display on a turn's `memoryReads` receipt.
 */
export function formatMemoryReadPreview(rawText: string): string {
  const redacted = redactInlineSecrets(rawText, '[REDACTED]');
  return clipMemoryReadPreview(redacted);
}

/**
 * Records tool-retrieved memory reads (`memory_search` / `memory_list`) for an
 * active run in memory. Callers MUST verify `memoryAllowed` and owner/1:1 scope
 * before calling this helper.
 */
export function recordRunMemoryReads(runId: string, entries: readonly MemoryReadReceipt[]): void {
  if (!runId || entries.length === 0) return;
  let bucket = runToolMemoryReads.get(runId);
  if (!bucket) {
    if (runToolMemoryReads.size >= MAX_TRACKED_RUNS) {
      const oldestRunId = runToolMemoryReads.keys().next().value;
      if (oldestRunId !== undefined) runToolMemoryReads.delete(oldestRunId);
    }
    bucket = new Map<string, MemoryReadReceipt>();
    runToolMemoryReads.set(runId, bucket);
  }
  for (const entry of entries) {
    if (!entry.memoryId) continue;
    const preview = formatMemoryReadPreview(entry.preview);
    if (!preview) continue;
    const existing = bucket.get(entry.memoryId);
    if (existing) {
      if (SOURCE_PRIORITY[entry.source] >= SOURCE_PRIORITY[existing.source]) {
        bucket.set(entry.memoryId, {
          ...entry,
          preview,
        });
      }
      continue;
    }
    if (bucket.size >= MAX_TOOL_RECEIPTS_PER_RUN) break;
    bucket.set(entry.memoryId, {
      ...entry,
      preview,
    });
  }
}

/**
 * Consumes and removes all tool-retrieved memory reads recorded for `runId`.
 */
export function consumeRunMemoryReads(runId: string): MemoryReadReceipt[] {
  if (!runId) return [];
  const bucket = runToolMemoryReads.get(runId);
  if (!bucket) return [];
  runToolMemoryReads.delete(runId);
  return [...bucket.values()];
}

/**
 * Clears any buffered tool-retrieved memory reads for `runId` without persisting.
 */
export function clearRunMemoryReads(runId: string): void {
  if (!runId) return;
  runToolMemoryReads.delete(runId);
}

/**
 * Merges prompt-injected and tool-retrieved memory reads for a settled assistant
 * message: deduplicates by `memoryId`, gives `search` / `list` precedence over
 * `prompt`, redacts/clips previews, and caps output at 30 receipts.
 */
export function mergeMemoryReadReceipts(
  promptReads: readonly MemoryReadReceipt[],
  toolReads: readonly MemoryReadReceipt[],
): MemoryReadReceipt[] {
  const byId = new Map<string, MemoryReadReceipt>();

  const upsert = (entry: MemoryReadReceipt) => {
    if (!entry.memoryId) return;
    const preview = formatMemoryReadPreview(entry.preview);
    if (!preview) return;
    const normalized: MemoryReadReceipt = {
      memoryId: entry.memoryId,
      preview,
      tier: entry.tier === 'searchable' ? 'searchable' : 'essential',
      source: entry.source,
      ...(entry.pinned ? { pinned: true } : {}),
      ...(entry.until ? { until: entry.until } : {}),
    };
    const existing = byId.get(entry.memoryId);
    if (!existing) {
      byId.set(entry.memoryId, normalized);
      return;
    }
    if (SOURCE_PRIORITY[normalized.source] > SOURCE_PRIORITY[existing.source]) {
      byId.set(entry.memoryId, normalized);
    }
  };

  // Prioritize active tool retrievals first so they are never truncated past the 30-item cap.
  for (const entry of toolReads) upsert(entry);
  for (const entry of promptReads) upsert(entry);

  return [...byId.values()].slice(0, MAX_MEMORY_READ_RECEIPTS_PER_MESSAGE);
}

/**
 * Builds prompt-injected memory read receipts for owner 1:1 turns.
 */
export function buildPromptMemoryReadReceipts(params: {
  store: Store;
  botId: string;
  targetIds: readonly string[];
  essentialPool: readonly {
    id: string;
    botId?: string;
    text?: string;
    tier?: string;
    pinned?: boolean;
    until?: string;
  }[];
}): MemoryReadReceipt[] {
  if (params.targetIds.length === 0) return [];
  const essentialById = new Map(params.essentialPool.map((item) => [item.id, item]));
  const receipts: MemoryReadReceipt[] = [];
  for (const memId of params.targetIds) {
    const row = essentialById.get(memId) ?? params.store.get<Memory>(STORE_TABLES.memories, memId);
    if (!row || row.botId !== params.botId || typeof row.text !== 'string') continue;
    const preview = formatMemoryReadPreview(row.text);
    if (!preview) continue;
    receipts.push({
      memoryId: row.id,
      preview,
      tier: row.tier === 'searchable' ? 'searchable' : 'essential',
      source: 'prompt',
      ...(row.pinned ? { pinned: true } : {}),
      ...(row.until ? { until: row.until } : {}),
    });
  }
  return receipts;
}
