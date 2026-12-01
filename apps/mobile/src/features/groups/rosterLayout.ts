import type { MobileBotSummary } from '../bots/botChatStore';
import type { MobileBotGroup, MobileGroupChat, MobileSidebarItemRef, MobileSidebarPrefs } from './groupChatStore';

export type MobileRosterEntry =
  | {
      kind: 'bot';
      id: string;
      groupId?: string;
      updatedAt: number;
      bot: MobileBotSummary;
    }
  | {
      kind: 'group';
      id: string;
      groupId?: string;
      updatedAt: number;
      groupChat: MobileGroupChat;
    };

export interface MobileGroupedSection {
  group: MobileBotGroup;
  items: MobileRosterEntry[];
}

export interface MobileRosterPartition {
  allEntries: MobileRosterEntry[];
  pinnedEntries: MobileRosterEntry[];
  regularEntries: MobileRosterEntry[];
  groupedSections: MobileGroupedSection[];
  ungroupedEntries: MobileRosterEntry[];
  hasGroups: boolean;
}

/**
 * Sorts unified BOT + Group Chat entries identically to Desktop `Sidebar.tsx`:
 * - `'manual'`: respects `sidebarPrefs.itemOrder`, falling back to `updatedAt` desc.
 * - `'recent'` (default): sorts by `updatedAt` desc, preserving stable order on ties.
 */
export function sortMobileRosterEntries(
  entries: readonly MobileRosterEntry[],
  sidebarPrefs?: MobileSidebarPrefs | null,
): MobileRosterEntry[] {
  const list = [...entries];
  if (sidebarPrefs?.sortMode === 'manual') {
    const rank = new Map<string, number>();
    (sidebarPrefs.itemOrder ?? []).forEach((ref, idx) => {
      rank.set(`${ref.kind}:${ref.id}`, idx);
    });
    return list.sort((a, b) => {
      const ra = rank.get(`${a.kind}:${a.id}`);
      const rb = rank.get(`${b.kind}:${b.id}`);
      if (ra !== undefined && rb !== undefined) return ra - rb;
      if (ra !== undefined) return -1;
      if (rb !== undefined) return 1;
      return b.updatedAt - a.updatedAt;
    });
  }
  return list.sort((a, b) => b.updatedAt - a.updatedAt);
}

/**
 * Partitions BOTs and active Group Chats into Pinned, Grouped sections (sorted by
 * `botGroups.order`), and Ungrouped entries, mirroring Desktop Sidebar semantics.
 */
export function partitionMobileRoster(params: {
  bots: readonly MobileBotSummary[];
  groupChats: readonly MobileGroupChat[];
  botGroups: readonly MobileBotGroup[];
  sidebarPrefs?: MobileSidebarPrefs | null;
  ownerAccess?: boolean;
}): MobileRosterPartition {
  const { bots, groupChats, botGroups, sidebarPrefs, ownerAccess = true } = params;

  const botEntries: MobileRosterEntry[] = bots.map((bot) => ({
    kind: 'bot',
    id: bot.id,
    groupId: bot.groupId,
    updatedAt: bot.updatedAt ?? 0,
    bot,
  }));
  const groupEntries: MobileRosterEntry[] = groupChats
    .filter((gc) => !gc.archived)
    .map((gc) => ({
      kind: 'group',
      id: gc.id,
      groupId: gc.groupId,
      updatedAt: gc.lastActivityAt ?? gc.updatedAt ?? 0,
      groupChat: gc,
    }));
  const allEntries = [...botEntries, ...groupEntries];

  const pinRank = new Map<string, number>();
  (sidebarPrefs?.pins ?? []).forEach((ref, idx) => {
    pinRank.set(`${ref.kind}:${ref.id}`, idx);
  });

  const pinnedEntries = allEntries
    .filter((entry) => pinRank.has(`${entry.kind}:${entry.id}`))
    .sort((a, b) => {
      const ra = pinRank.get(`${a.kind}:${a.id}`) ?? Number.MAX_SAFE_INTEGER;
      const rb = pinRank.get(`${b.kind}:${b.id}`) ?? Number.MAX_SAFE_INTEGER;
      return ra - rb || b.updatedAt - a.updatedAt;
    });

  const regularEntries = sortMobileRosterEntries(
    allEntries.filter((entry) => !pinRank.has(`${entry.kind}:${entry.id}`)),
    sidebarPrefs,
  );

  const orderedGroups = [...botGroups].sort((a, b) => a.order - b.order);
  const validGroupIds = new Set(orderedGroups.map((g) => g.id));
  const hasGroups = orderedGroups.length > 0;

  const groupedSections: MobileGroupedSection[] = [];
  for (const group of orderedGroups) {
    const items = regularEntries.filter((entry) => entry.groupId === group.id);
    if (items.length === 0 && !ownerAccess) continue;
    groupedSections.push({ group, items });
  }

  const ungroupedEntries = regularEntries.filter(
    (entry) => !entry.groupId || !validGroupIds.has(entry.groupId),
  );

  return {
    allEntries,
    pinnedEntries,
    regularEntries,
    groupedSections,
    ungroupedEntries,
    hasGroups,
  };
}

/**
 * Produces the next `itemOrder` array when moving an item up or down by one slot.
 */
export function moveRosterItemInOrder(
  entries: readonly MobileRosterEntry[],
  sidebarPrefs: MobileSidebarPrefs | null | undefined,
  target: { kind: 'bot' | 'group'; id: string },
  direction: 'up' | 'down',
): MobileSidebarItemRef[] {
  const ordered = sortMobileRosterEntries(entries, sidebarPrefs).map(
    (e): MobileSidebarItemRef => ({ kind: e.kind, id: e.id }),
  );
  const idx = ordered.findIndex((item) => item.kind === target.kind && item.id === target.id);
  if (idx < 0) return ordered;
  const swapIdx = direction === 'up' ? idx - 1 : idx + 1;
  if (swapIdx < 0 || swapIdx >= ordered.length) return ordered;
  const next = [...ordered];
  const [moved] = next.splice(idx, 1);
  next.splice(swapIdx, 0, moved!);
  return next;
}
