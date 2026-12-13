/**
 * Pure domain helpers shared across Phone & Tablet Assistant and Flow lists:
 * - Unread count reconciliation & formatting (`99+`)
 * - Responsive Pinned Companion Dock column calculation
 * - Horizontal Group Filter Pill aggregation (`decide > fix > unread` priority)
 * - Focused single-group view sorting (waiting first, then sorted regular/pinned)
 * - Stale group filter fallback guard
 */

import type { AvatarLiveState } from '@tidehand/avatar-kit';
import {
  compareEntityAttention,
  type ActiveEntityRunSummary,
  type EntityAttentionEntry,
  type EntityAttentionTier,
  type UnreadConversationItem,
} from '@tidehand/remote-protocol';
import type { MobileActiveRunStream, MobileBotSummary } from '../bots/botChatStore';
import type { MobileFlowGroup, MobileFlowSummary } from '../flows/flowStore';
import type { MobileBotGroup, MobileGroupChat, MobileSidebarPrefs } from './groupChatStore';
import {
  resolveMobileBotAvatarState,
  resolveMobileFlowAvatarState,
  resolveMobileGroupAvatarState,
} from './mobileListPresentation';
import { sortMobileRosterEntries, type MobileRosterEntry } from './rosterLayout';

export type MobilePinnedDockItem =
  | {
      kind: 'bot';
      id: string;
      name: string;
      bot: MobileBotSummary;
      avatarState: AvatarLiveState;
      unreadCount: number;
      selected?: boolean;
    }
  | {
      kind: 'group';
      id: string;
      name: string;
      groupChat: MobileGroupChat;
      members: readonly MobileBotSummary[];
      avatarState: AvatarLiveState;
      unreadCount: number;
      selected?: boolean;
    }
  | {
      kind: 'flow';
      id: string;
      name: string;
      flow: MobileFlowSummary;
      avatarState: AvatarLiveState;
      unreadCount: number;
      selected?: boolean;
    };

export interface MobileGroupFilterPillEntry {
  id: string;
  name: string;
  count: number;
  unreadCount: number;
  attentionTier: EntityAttentionTier | null;
}

export type MobilePinnedDockVariant = 'phone' | 'tablet';

/**
 * Indexes authoritative unread conversation counts by `<entityKind>:<entityId>`.
 */
export function indexMobileUnreadCounts(
  unreadConversations: readonly UnreadConversationItem[] | undefined,
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  if (!Array.isArray(unreadConversations) || unreadConversations.length === 0) {
    return counts;
  }
  for (const item of unreadConversations) {
    if ((item.entityKind !== 'bot' && item.entityKind !== 'group') || !item.entityId) continue;
    const key = `${item.entityKind}:${item.entityId}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

/**
 * Resolves the effective unread count for a BOT or Group Chat.
 * Prefers the authoritative Unified Inbox snapshot index when present, falling back
 * to the entity's own `unreadCount` field when the inbox snapshot has not hydrated yet.
 */
export function resolveMobileEntityUnreadCount(params: {
  entityKind: 'bot' | 'group';
  entityId: string;
  entityUnreadCount?: number;
  inboxUnreadCounts?: ReadonlyMap<string, number>;
  hasAuthoritativeInbox?: boolean;
}): number {
  const key = `${params.entityKind}:${params.entityId}`;
  if (params.hasAuthoritativeInbox && params.inboxUnreadCounts) {
    return params.inboxUnreadCounts.get(key) ?? 0;
  }
  const fromInbox = params.inboxUnreadCounts?.get(key) ?? 0;
  const fromEntity =
    typeof params.entityUnreadCount === 'number' && Number.isFinite(params.entityUnreadCount)
      ? Math.max(0, Math.floor(params.entityUnreadCount))
      : 0;
  return Math.max(fromInbox, fromEntity);
}

/** Formats unread counts for compact pills (`99+` cap). */
export function formatMobileUnreadBadgeCount(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return '';
  return count > 99 ? '99+' : String(Math.floor(count));
}

/**
 * Computes responsive grid column count for the 48px Pinned Companion Dock.
 * - Phone: 4 columns by default (3 on very narrow screens < 340pt, 5 on wide >= 540pt)
 * - Tablet master pane: 3 columns by default (2 when <= 230pt, 4 when >= 360pt)
 */
export function resolveMobilePinnedDockColumns(variant: MobilePinnedDockVariant, containerWidth?: number): number {
  const width = typeof containerWidth === 'number' && Number.isFinite(containerWidth) ? containerWidth : 0;
  if (variant === 'tablet') {
    if (width > 0 && width <= 230) return 2;
    if (width >= 360) return 4;
    return 3;
  }
  if (width > 0 && width < 340) return 3;
  if (width >= 540) return 5;
  return 4;
}

/** Guards an active group filter ID against deleted groups or host switches. */
export function resolveEffectiveGroupFilter(
  activeGroupId: string | null,
  validGroupIds: ReadonlySet<string>,
): string | null {
  if (!activeGroupId) return null;
  return validGroupIds.has(activeGroupId) ? activeGroupId : null;
}

function resolveHighestAttentionTier(
  keys: readonly string[],
  attentionMap?: ReadonlyMap<string, EntityAttentionEntry>,
): EntityAttentionTier | null {
  if (!attentionMap || attentionMap.size === 0) return null;
  let tier: EntityAttentionTier | null = null;
  for (const key of keys) {
    const entry = attentionMap.get(key);
    if (!entry) continue;
    if (entry.tier === 'decide') return 'decide';
    if (entry.tier === 'fix') tier = 'fix';
  }
  return tier;
}

/** Sums unread counts across a slice of BOT/Group Chat entries. */
export function countMobileRosterEntriesUnread(
  entries: readonly MobileRosterEntry[],
  inboxUnreadCounts?: ReadonlyMap<string, number>,
  hasAuthoritativeInbox?: boolean,
): number {
  let total = 0;
  for (const entry of entries) {
    const entityUnreadCount = entry.kind === 'bot' ? entry.bot.unreadCount : entry.groupChat.unreadCount;
    total += resolveMobileEntityUnreadCount({
      entityKind: entry.kind,
      entityId: entry.id,
      entityUnreadCount,
      inboxUnreadCounts,
      hasAuthoritativeInbox,
    });
  }
  return total;
}

/**
 * Builds horizontal Group Filter Pill entries for BOT & Group Chat lists.
 * Aggregates across ALL group members (including pinned and waiting items) so
 * domain pills reflect true group urgency and unread volume.
 */
export function buildMobileRosterGroupFilterPills(params: {
  allEntries: readonly MobileRosterEntry[];
  botGroups: readonly MobileBotGroup[];
  attentionMap?: ReadonlyMap<string, EntityAttentionEntry>;
  inboxUnreadCounts?: ReadonlyMap<string, number>;
  hasAuthoritativeInbox?: boolean;
  ownerAccess?: boolean;
}): MobileGroupFilterPillEntry[] {
  const { allEntries, botGroups, attentionMap, inboxUnreadCounts, hasAuthoritativeInbox, ownerAccess = true } = params;
  const orderedGroups = [...botGroups].sort((a, b) => a.order - b.order);
  const pills: MobileGroupFilterPillEntry[] = [];
  for (const group of orderedGroups) {
    const members = allEntries.filter((entry) => entry.groupId === group.id);
    if (members.length === 0 && !ownerAccess) continue;
    pills.push({
      id: group.id,
      name: group.name,
      count: members.length,
      unreadCount: countMobileRosterEntriesUnread(members, inboxUnreadCounts, hasAuthoritativeInbox),
      attentionTier: resolveHighestAttentionTier(
        members.map((m) => `${m.kind}:${m.id}`),
        attentionMap,
      ),
    });
  }
  return pills;
}

/**
 * Builds horizontal Group Filter Pill entries for Flow lists.
 */
export function buildMobileFlowGroupFilterPills(params: {
  flows: readonly MobileFlowSummary[];
  flowGroups: readonly MobileFlowGroup[];
  attentionMap?: ReadonlyMap<string, EntityAttentionEntry>;
  ownerAccess?: boolean;
}): MobileGroupFilterPillEntry[] {
  const { flows, flowGroups, attentionMap, ownerAccess = true } = params;
  const orderedGroups = [...flowGroups].sort((a, b) => a.order - b.order);
  const pills: MobileGroupFilterPillEntry[] = [];
  for (const group of orderedGroups) {
    const members = flows.filter((flow) => flow.groupId === group.id);
    if (members.length === 0 && !ownerAccess) continue;
    pills.push({
      id: group.id,
      name: group.name,
      count: members.length,
      unreadCount: 0,
      attentionTier: resolveHighestAttentionTier(
        members.map((flow) => `flow:${flow.id}`),
        attentionMap,
      ),
    });
  }
  return pills;
}

/**
 * Returns all BOT & Group Chat entries belonging to `groupId` for Focused Group View:
 * waiting entities first (`decide > fix`), followed by the remaining members (including pinned)
 * in the host's current sort order.
 */
export function buildFocusedMobileRosterEntries(params: {
  allEntries: readonly MobileRosterEntry[];
  groupId: string;
  sidebarPrefs?: MobileSidebarPrefs | null;
  attentionMap?: ReadonlyMap<string, EntityAttentionEntry>;
}): MobileRosterEntry[] {
  const { allEntries, groupId, sidebarPrefs, attentionMap } = params;
  const members = allEntries.filter((entry) => entry.groupId === groupId);
  const isWaiting = (entry: MobileRosterEntry) => Boolean(attentionMap?.has(`${entry.kind}:${entry.id}`));
  const waiting = members.filter(isWaiting).sort((a, b) => {
    const ea = attentionMap?.get(`${a.kind}:${a.id}`);
    const eb = attentionMap?.get(`${b.kind}:${b.id}`);
    if (ea && eb) return compareEntityAttention(ea, eb);
    return b.updatedAt - a.updatedAt;
  });
  const rest = sortMobileRosterEntries(
    members.filter((entry) => !isWaiting(entry)),
    sidebarPrefs,
  );
  return [...waiting, ...rest];
}

/**
 * Returns all active Flows belonging to `groupId` for Focused Group View:
 * waiting flows first (`decide > fix`), followed by remaining members (including pinned).
 */
export function buildFocusedMobileFlowItems(params: {
  flows: readonly MobileFlowSummary[];
  groupId: string;
  attentionMap?: ReadonlyMap<string, EntityAttentionEntry>;
}): MobileFlowSummary[] {
  const { flows, groupId, attentionMap } = params;
  const members = flows.filter((flow) => flow.groupId === groupId);
  const isWaiting = (flow: MobileFlowSummary) => Boolean(attentionMap?.has(`flow:${flow.id}`));
  const waiting = members.filter(isWaiting).sort((a, b) => {
    const ea = attentionMap?.get(`flow:${a.id}`);
    const eb = attentionMap?.get(`flow:${b.id}`);
    if (ea && eb) return compareEntityAttention(ea, eb);
    return (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
  });
  const rest = members.filter((flow) => !isWaiting(flow));
  return [...waiting, ...rest];
}

/**
 * Projects pinned BOT & Group Chat roster entries into `MobilePinnedDockItem` tiles
 * shared identically between Phone (`bots.tsx`) and iPad (`TabletBotsMasterPane.tsx`).
 */
export function buildMobilePinnedRosterDockItems(params: {
  pinnedEntries: readonly MobileRosterEntry[];
  botsById: ReadonlyMap<string, MobileBotSummary>;
  activeRunsByKey: ReadonlyMap<string, ActiveEntityRunSummary>;
  activeBotIds: ReadonlySet<string>;
  hostOnline: boolean;
  inboxUnreadCounts?: ReadonlyMap<string, number>;
  hasAuthoritativeInbox?: boolean;
  activeEntityKind?: 'bot' | 'group' | 'flow' | null;
  activeEntityId?: string | null;
}): MobilePinnedDockItem[] {
  const {
    pinnedEntries,
    botsById,
    activeRunsByKey,
    activeBotIds,
    hostOnline,
    inboxUnreadCounts,
    hasAuthoritativeInbox,
    activeEntityKind,
    activeEntityId,
  } = params;
  return pinnedEntries.map((entry): MobilePinnedDockItem => {
    const activeRun = activeRunsByKey.get(`${entry.kind}:${entry.id}`);
    if (entry.kind === 'group') {
      const gc = entry.groupChat;
      const members = gc.memberBotIds.map((id) => botsById.get(id)).filter((b): b is MobileBotSummary => Boolean(b));
      return {
        kind: 'group',
        id: gc.id,
        name: gc.name,
        groupChat: gc,
        members,
        avatarState: resolveMobileGroupAvatarState({
          groupChat: gc,
          activeRun,
          hostOnline,
        }),
        unreadCount: resolveMobileEntityUnreadCount({
          entityKind: 'group',
          entityId: gc.id,
          entityUnreadCount: gc.unreadCount,
          inboxUnreadCounts,
          hasAuthoritativeInbox,
        }),
        selected: activeEntityKind === 'group' && activeEntityId === gc.id,
      };
    }
    const bot = entry.bot;
    return {
      kind: 'bot',
      id: bot.id,
      name: bot.name,
      bot,
      avatarState: resolveMobileBotAvatarState({
        bot,
        activeRun,
        isStreamingActive: activeBotIds.has(bot.id),
        hostOnline,
      }),
      unreadCount: resolveMobileEntityUnreadCount({
        entityKind: 'bot',
        entityId: bot.id,
        entityUnreadCount: bot.unreadCount,
        inboxUnreadCounts,
        hasAuthoritativeInbox,
      }),
      selected: activeEntityKind === 'bot' && activeEntityId === bot.id,
    };
  });
}

/**
 * Projects pinned Flows into `MobilePinnedDockItem` tiles shared between Phone and iPad.
 */
export function buildMobilePinnedFlowDockItems(params: {
  pinnedFlows: readonly MobileFlowSummary[];
  activeRunsByKey: ReadonlyMap<string, ActiveEntityRunSummary>;
  activeRunByFlow: Readonly<Record<string, MobileActiveRunStream | undefined>>;
  hostOnline: boolean;
  runningFlowId?: string | null;
  activeFlowId?: string | null;
}): MobilePinnedDockItem[] {
  const { pinnedFlows, activeRunsByKey, activeRunByFlow, hostOnline, runningFlowId, activeFlowId } = params;
  return pinnedFlows.map(
    (flow): MobilePinnedDockItem => ({
      kind: 'flow',
      id: flow.id,
      name: flow.name,
      flow,
      avatarState: resolveMobileFlowAvatarState({
        flow,
        activeRun: activeRunsByKey.get(`flow:${flow.id}`),
        liveFlowStream: activeRunByFlow[flow.id],
        isStarting: runningFlowId === flow.id,
        hostOnline,
      }),
      unreadCount: 0,
      selected: activeFlowId === flow.id,
    }),
  );
}
