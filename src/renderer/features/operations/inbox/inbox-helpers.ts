import type { UnifiedInboxItem } from '@tidehand/remote-protocol';

export type InboxSectionDisplayEntry =
  | { kind: 'single'; key: string; item: UnifiedInboxItem }
  | { kind: 'memory_group'; key: string; botId: string; items: UnifiedInboxItem[] };

/**
 * Groups >= 2 pending `memory_candidate` items from the same BOT into a single
 * collapsible card while preserving the original ordering of all other entries.
 */
export function buildSectionDisplayEntries(rows: readonly UnifiedInboxItem[]): InboxSectionDisplayEntry[] {
  const memoryBuckets = new Map<string, UnifiedInboxItem[]>();
  for (const row of rows) {
    if (row.kind !== 'memory_candidate') continue;
    const list = memoryBuckets.get(row.entity.id);
    if (list) list.push(row);
    else memoryBuckets.set(row.entity.id, [row]);
  }
  const emittedBots = new Set<string>();
  const entries: InboxSectionDisplayEntry[] = [];
  for (const row of rows) {
    if (row.kind === 'memory_candidate') {
      const bucket = memoryBuckets.get(row.entity.id);
      if (bucket && bucket.length >= 2) {
        if (!emittedBots.has(row.entity.id)) {
          emittedBots.add(row.entity.id);
          entries.push({ kind: 'memory_group', key: `memgrp:${row.entity.id}`, botId: row.entity.id, items: bucket });
        }
        continue;
      }
    }
    entries.push({ kind: 'single', key: row.id, item: row });
  }
  return entries;
}

export function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(
    target.closest(
      'input, textarea, select, [contenteditable="true"], [role="menu"], [role="listbox"], [role="slider"], [role="radiogroup"]',
    ),
  );
}
