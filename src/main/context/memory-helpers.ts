import type { Memory } from '../domains/memory-model';

export type MemorySnapshotItem = {
  id: string;
  version?: number;
  botId?: string;
  text: string;
  tier?: 'essential' | 'searchable';
  enabled?: boolean;
  status?: 'active' | 'paused' | 'retired';
  pinned?: boolean;
  until?: string;
  createdAt?: number;
  updatedAt?: number;
};

export type MemorySnapshot = {
  epoch: number;
  items: MemorySnapshotItem[];
  essentialItems?: MemorySnapshotItem[];
  searchableCount?: number;
};

/**
 * Normalizes raw memory snapshot entries into strongly-typed `Memory` records
 * for window-budgeted prompt rendering across BOT and Group Chat executors.
 */
export function toPromptMemories(botId: string, items: readonly MemorySnapshotItem[], fallbackNow: number): Memory[] {
  return items.map((item) => ({
    id: item.id,
    version: item.version ?? 1,
    botId: item.botId ?? botId,
    text: item.text,
    tier: item.tier === 'searchable' ? 'searchable' : 'essential',
    enabled: item.enabled ?? true,
    status: item.status ?? 'active',
    ...(item.pinned ? { pinned: true } : {}),
    ...(item.until ? { until: item.until } : {}),
    sourceRefs: [],
    createdAt: item.createdAt ?? item.updatedAt ?? fallbackNow,
    updatedAt: item.updatedAt ?? fallbackNow,
  }));
}
