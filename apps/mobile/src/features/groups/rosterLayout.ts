import { compareEntityAttention, type EntityAttentionEntry } from '@tidehand/remote-protocol';
import type { MobileBotSummary } from '../bots/botChatStore';
import type { MobileFlowGroup, MobileFlowSummary } from '../flows/flowStore';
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
  pendingEntries: MobileRosterEntry[];
  pinnedEntries: MobileRosterEntry[];
  regularEntries: MobileRosterEntry[];
  groupedSections: MobileGroupedSection[];
  ungroupedEntries: MobileRosterEntry[];
  hasGroups: boolean;
}

export interface MobileFlowGroupedSection {
  group: MobileFlowGroup;
  items: MobileFlowSummary[];
}

export interface MobileFlowPartition {
  pendingFlows: MobileFlowSummary[];
  pinnedFlows: MobileFlowSummary[];
  regularFlows: MobileFlowSummary[];
  groupedSections: MobileFlowGroupedSection[];
  ungroupedFlows: MobileFlowSummary[];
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
 * Partitions BOTs and active Group Chats into Needs Attention (above Pinned,
 * single-instance deduplicated), Pinned, Grouped sections (sorted by `botGroups.order`),
 * and Ungrouped entries, mirroring Desktop Sidebar semantics.
 */
export function partitionMobileRoster(params: {
  bots: readonly MobileBotSummary[];
  groupChats: readonly MobileGroupChat[];
  botGroups: readonly MobileBotGroup[];
  sidebarPrefs?: MobileSidebarPrefs | null;
  attentionMap?: ReadonlyMap<string, EntityAttentionEntry>;
  ownerAccess?: boolean;
}): MobileRosterPartition {
  const { bots, groupChats, botGroups, sidebarPrefs, attentionMap, ownerAccess = true } = params;

  const botEntries: MobileRosterEntry[] = bots.map((bot) => ({
    kind: 'bot',
    id: bot.id,
    groupId: bot.groupId,
    updatedAt: bot.lastActivityAt ?? bot.updatedAt ?? 0,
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

  const isPending = (entry: MobileRosterEntry) => Boolean(attentionMap?.has(`${entry.kind}:${entry.id}`));

  const pendingEntries = allEntries.filter(isPending).sort((a, b) => {
    const ea = attentionMap?.get(`${a.kind}:${a.id}`);
    const eb = attentionMap?.get(`${b.kind}:${b.id}`);
    if (ea && eb) return compareEntityAttention(ea, eb);
    return b.updatedAt - a.updatedAt;
  });

  const pinRank = new Map<string, number>();
  (sidebarPrefs?.pins ?? []).forEach((ref, idx) => {
    pinRank.set(`${ref.kind}:${ref.id}`, idx);
  });

  const pinnedEntries = allEntries
    .filter((entry) => !isPending(entry) && pinRank.has(`${entry.kind}:${entry.id}`))
    .sort((a, b) => {
      const ra = pinRank.get(`${a.kind}:${a.id}`) ?? Number.MAX_SAFE_INTEGER;
      const rb = pinRank.get(`${b.kind}:${b.id}`) ?? Number.MAX_SAFE_INTEGER;
      return ra - rb || b.updatedAt - a.updatedAt;
    });

  const regularEntries = sortMobileRosterEntries(
    allEntries.filter((entry) => !isPending(entry) && !pinRank.has(`${entry.kind}:${entry.id}`)),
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

  const ungroupedEntries = regularEntries.filter((entry) => !entry.groupId || !validGroupIds.has(entry.groupId));

  return {
    allEntries,
    pendingEntries,
    pinnedEntries,
    regularEntries,
    groupedSections,
    ungroupedEntries,
    hasGroups,
  };
}

/**
 * Partitions active Flows into Needs Attention (above Pinned, single-instance deduplicated),
 * Pinned (sorted by `sidebarPrefs.pins` rank), Grouped sections (sorted by `flowGroups.order`),
 * and Ungrouped flows. Shared identically between Phone and Tablet Flows lists.
 */
export function partitionMobileFlows(params: {
  flows: readonly MobileFlowSummary[];
  flowGroups: readonly MobileFlowGroup[];
  sidebarPrefs?: MobileSidebarPrefs | null;
  attentionMap?: ReadonlyMap<string, EntityAttentionEntry>;
  ownerAccess?: boolean;
}): MobileFlowPartition {
  const { flows, flowGroups, sidebarPrefs, attentionMap, ownerAccess = true } = params;

  const isPending = (flow: MobileFlowSummary) => Boolean(attentionMap?.has(`flow:${flow.id}`));

  const pendingFlows = flows.filter(isPending).sort((a, b) => {
    const ea = attentionMap?.get(`flow:${a.id}`);
    const eb = attentionMap?.get(`flow:${b.id}`);
    if (ea && eb) return compareEntityAttention(ea, eb);
    return (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
  });

  const pinRank = new Map<string, number>();
  (sidebarPrefs?.pins ?? []).forEach((ref, idx) => {
    if (ref.kind === 'flow') pinRank.set(ref.id, idx);
  });

  const pinnedFlows = flows
    .filter((f) => !isPending(f) && pinRank.has(f.id))
    .sort((a, b) => {
      const ra = pinRank.get(a.id) ?? Number.MAX_SAFE_INTEGER;
      const rb = pinRank.get(b.id) ?? Number.MAX_SAFE_INTEGER;
      return ra - rb || (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
    });

  const regularFlows = flows.filter((f) => !isPending(f) && !pinRank.has(f.id));

  const orderedGroups = [...flowGroups].sort((a, b) => a.order - b.order);
  const validGroupIds = new Set(orderedGroups.map((g) => g.id));
  const hasGroups = orderedGroups.length > 0;

  const groupedSections: MobileFlowGroupedSection[] = [];
  for (const group of orderedGroups) {
    const items = regularFlows.filter((f) => f.groupId === group.id);
    if (items.length === 0 && !ownerAccess) continue;
    groupedSections.push({ group, items });
  }

  const ungroupedFlows = regularFlows.filter((f) => !f.groupId || !validGroupIds.has(f.groupId));

  return {
    pendingFlows,
    pinnedFlows,
    regularFlows,
    groupedSections,
    ungroupedFlows,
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

export interface MobilePinnedSortableItem {
  kind: 'bot' | 'group' | 'flow';
  id: string;
  name: string;
}

/**
 * Lists all active pinned BOTs and Group Chats ordered by `sidebarPrefs.pins` rank
 * (including items temporarily promoted to Needs Attention so users can always sort all pins).
 */
export function listOrderedPinnedRosterItems(
  entries: readonly MobileRosterEntry[],
  sidebarPrefs?: MobileSidebarPrefs | null,
): MobilePinnedSortableItem[] {
  const byKey = new Map<string, MobileRosterEntry>();
  for (const entry of entries) {
    if (entry.kind === 'bot' && entry.bot.archived) continue;
    if (entry.kind === 'group' && entry.groupChat.archived) continue;
    byKey.set(`${entry.kind}:${entry.id}`, entry);
  }
  const out: MobilePinnedSortableItem[] = [];
  const seen = new Set<string>();
  for (const ref of sidebarPrefs?.pins ?? []) {
    if (ref.kind !== 'bot' && ref.kind !== 'group') continue;
    const key = `${ref.kind}:${ref.id}`;
    if (seen.has(key)) continue;
    const found = byKey.get(key);
    if (!found) continue;
    seen.add(key);
    out.push({
      kind: found.kind,
      id: found.id,
      name: found.kind === 'bot' ? found.bot.name : found.groupChat.name,
    });
  }
  return out;
}

/**
 * Lists all active pinned Flows ordered by `sidebarPrefs.pins` rank
 * (including Flows temporarily promoted to Needs Attention).
 */
export function listOrderedPinnedFlowItems(
  flows: readonly MobileFlowSummary[],
  sidebarPrefs?: MobileSidebarPrefs | null,
): MobilePinnedSortableItem[] {
  const byId = new Map<string, MobileFlowSummary>();
  for (const flow of flows) {
    if (!flow.archived) byId.set(flow.id, flow);
  }
  const out: MobilePinnedSortableItem[] = [];
  const seen = new Set<string>();
  for (const ref of sidebarPrefs?.pins ?? []) {
    if (ref.kind !== 'flow' || seen.has(ref.id)) continue;
    const found = byId.get(ref.id);
    if (!found) continue;
    seen.add(ref.id);
    out.push({ kind: 'flow', id: found.id, name: found.name });
  }
  return out;
}

/**
 * Moves a pinned item up or down by one slot among the visible pinned items of the active tab,
 * while strictly preserving all other-scope pins and hidden/archived pins in `allPins`.
 * Returns `null` when no move is possible.
 */
export function movePinnedItemInOrder(
  allPins: readonly MobileSidebarItemRef[],
  visiblePins: readonly MobileSidebarItemRef[],
  target: MobileSidebarItemRef,
  direction: 'up' | 'down',
): MobileSidebarItemRef[] | null {
  const visIdx = visiblePins.findIndex((item) => item.kind === target.kind && item.id === target.id);
  if (visIdx < 0) return null;
  const neighborIdx = direction === 'up' ? visIdx - 1 : visIdx + 1;
  if (neighborIdx < 0 || neighborIdx >= visiblePins.length) return null;
  const neighbor = visiblePins[neighborIdx]!;

  const draggedIdx = allPins.findIndex((item) => item.kind === target.kind && item.id === target.id);
  const targetIdx = allPins.findIndex((item) => item.kind === neighbor.kind && item.id === neighbor.id);
  if (draggedIdx < 0 || targetIdx < 0) return null;

  const next = allPins.filter((item) => !(item.kind === target.kind && item.id === target.id));
  const nextNeighborIdx = next.findIndex((item) => item.kind === neighbor.kind && item.id === neighbor.id);
  if (nextNeighborIdx < 0) return null;
  const insertIdx = direction === 'up' ? nextNeighborIdx : nextNeighborIdx + 1;
  next.splice(insertIdx, 0, allPins[draggedIdx]!);
  return next;
}
