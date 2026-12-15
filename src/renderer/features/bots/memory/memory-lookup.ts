import { invoke } from '../../../app/host';
import type { Memory } from '../live-types';

export type MemoryLookupStatus = 'active' | 'paused' | 'retired' | 'deleted';

export interface MemoryLookupResult {
  memory: Memory | null;
  status: MemoryLookupStatus;
}

const FALLBACK_TO_LIST_CODES = new Set([
  'UNKNOWN_ACTION',
  'ACTION_NOT_ALLOWED',
  'METHOD_NOT_FOUND',
  'NOT_IMPLEMENTED',
  'UNSUPPORTED_ACTION',
]);

function readErrorCode(err: unknown): string {
  const raw = (err as { code?: unknown } | null)?.code;
  return typeof raw === 'string' ? raw.trim().toUpperCase() : '';
}

function deriveStatusFromMemory(row: Memory): Exclude<MemoryLookupStatus, 'deleted'> {
  if (row.status === 'retired') return 'retired';
  if (row.status === 'paused' || row.enabled === false) return 'paused';
  return 'active';
}

/**
 * Fetches a single BOT memory by ID for in-place editing, preferring the targeted
 * `memory.get` RPC and transparently falling back to `memory.list` when connected
 * to an older remote host that does not yet expose `memory.get`.
 */
export async function fetchMemoryForInlineEdit(botId: string, memoryId: string): Promise<MemoryLookupResult> {
  try {
    const res = await invoke<MemoryLookupResult>('memory.get', { botId, id: memoryId });
    if (res && typeof res === 'object' && 'status' in res) {
      return {
        memory: res.memory ?? null,
        status: res.memory ? res.status : 'deleted',
      };
    }
  } catch (err) {
    const code = readErrorCode(err);
    if (!FALLBACK_TO_LIST_CODES.has(code)) {
      if (code === 'NOT_FOUND' || code === 'MEMORY_NOT_FOUND') {
        return { memory: null, status: 'deleted' };
      }
      throw err;
    }
  }

  const rows = await invoke<Memory[]>('memory.list', { botId, statusFilter: 'all' }).catch(() =>
    invoke<Memory[]>('memory.list', { botId, includeInactive: true }),
  );
  const matched = Array.isArray(rows) ? rows.find((row) => row.id === memoryId) : undefined;
  if (!matched) {
    return { memory: null, status: 'deleted' };
  }
  return {
    memory: matched,
    status: deriveStatusFromMemory(matched),
  };
}
