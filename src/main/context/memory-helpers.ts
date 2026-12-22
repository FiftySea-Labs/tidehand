import type { Item } from '../../shared/host';

/**
 * Structural prompt-ready memory record kept inside `src/main/context/` so the
 * context layer stays strictly unidirectional and never imports `src/main/domains/`.
 */
export interface PromptMemoryRecord extends Item {
  id: string;
  version: number;
  botId: string;
  text: string;
  tier: 'essential' | 'searchable';
  enabled: boolean;
  status: 'active' | 'paused' | 'retired';
  pinned?: boolean;
  until?: string;
  sourceRefs: string[];
  createdAt: number;
  updatedAt: number;
}

export type MemorySnapshotItem = {
  id: string;
  version?: number;
  botId?: string;
  text: string;
  tier?: 'essential' | 'searchable';
  enabled?: boolean;
  status?: 'active' | 'paused' | 'retired';
  ownerPrincipalId?: string;
  visibility?: 'private' | 'shared';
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

export function filterEssentialSnapshotItems(
  remembered: MemorySnapshot,
  predicate: (item: MemorySnapshotItem) => boolean,
): MemorySnapshotItem[] {
  const base = remembered.essentialItems ?? remembered.items.filter((item) => item.tier !== 'searchable');
  return base.filter(predicate);
}

/**
 * Normalizes raw memory snapshot entries into strongly-typed `PromptMemoryRecord` records
 * for window-budgeted prompt rendering across BOT and Group Chat executors.
 */
export function toPromptMemories(
  botId: string,
  items: readonly MemorySnapshotItem[],
  fallbackNow: number,
): PromptMemoryRecord[] {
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
