/**
 * Pure FlatList row projection for Phone BOTs & Group Chats (`app/(tabs)/bots.tsx`).
 * Keeps section ordering (Needs Attention -> 48px Pinned Dock -> Collapsible Groups / Focused Group
 * -> Archived) and per-row unread reconciliation directly unit-testable outside React Native.
 */

import type { AvatarLiveState } from '@tidehand/avatar-kit';
import type { ActiveEntityRunSummary, EffectiveAclView, EntityAttentionEntry } from '@tidehand/remote-protocol';
import { tMobile, type MobileLanguage } from '../../i18n';
import type { MobileBotSummary } from '../bots/botChatStore';
import { getBotAclMode, getGroupAclMode } from '../security/aclPermissions';
import type { MobileGroupChat, MobileSidebarPrefs } from './groupChatStore';
import {
  formatMobileListTime,
  resolveMobileBotAvatarState,
  resolveMobileBotSubtitle,
  resolveMobileGroupAvatarState,
} from './mobileListPresentation';
import {
  buildFocusedMobileRosterEntries,
  countMobileRosterEntriesUnread,
  resolveMobileEntityUnreadCount,
  type MobilePinnedDockItem,
} from './mobileListRedesignHelpers';
import type { MobileRosterEntry, MobileRosterPartition } from './rosterLayout';

export type PhoneRosterFlatRow =
  | { key: string; kind: 'attentionHeader'; label: string; count: number; hasDecide: boolean }
  | { key: string; kind: 'sectionLabel'; label: string }
  | { key: string; kind: 'pinnedDock'; items: readonly MobilePinnedDockItem[] }
  | {
      key: string;
      kind: 'groupHeader';
      groupId: string;
      title: string;
      count: number;
      collapsed: boolean;
      unreadCount: number;
      canManage: boolean;
    }
  | {
      key: string;
      kind: 'bot';
      entry: Extract<MobileRosterEntry, { kind: 'bot' }>;
      isFirst: boolean;
      isLast: boolean;
      avatarState: AvatarLiveState;
      attention?: EntityAttentionEntry;
      subtitle: string;
      timeLabel: string;
      unreadCount: number;
      pinnedMark: boolean;
      readOnly: boolean;
    }
  | {
      key: string;
      kind: 'groupChat';
      entry: Extract<MobileRosterEntry, { kind: 'group' }>;
      isFirst: boolean;
      isLast: boolean;
      members: readonly MobileBotSummary[];
      avatarState: AvatarLiveState;
      attention?: EntityAttentionEntry;
      subtitle: string;
      timeLabel: string;
      unreadCount: number;
      pinnedMark: boolean;
      readOnly: boolean;
    }
  | {
      key: string;
      kind: 'archivedToggle';
      open: boolean;
      loading: boolean;
      count: number;
    }
  | { key: string; kind: 'archivedHint'; text: string }
  | { key: string; kind: 'archivedBot'; bot: MobileBotSummary }
  | { key: string; kind: 'archivedGroup'; groupChat: MobileGroupChat };

export function buildPhoneRosterFlatRows(params: {
  roster: MobileRosterPartition;
  pinnedDockItems: readonly MobilePinnedDockItem[];
  effectiveGroupFilter: string | null;
  sidebarPrefs?: MobileSidebarPrefs | null;
  attentionMap: ReadonlyMap<string, EntityAttentionEntry>;
  activeRunMap: ReadonlyMap<string, ActiveEntityRunSummary>;
  activeBotIds: ReadonlySet<string>;
  botsById: ReadonlyMap<string, MobileBotSummary>;
  pinSet: ReadonlySet<string>;
  collapsedGroups: Readonly<Record<string, boolean>>;
  inboxUnreadCounts: ReadonlyMap<string, number>;
  hasAuthoritativeInbox: boolean;
  effectiveAcl: EffectiveAclView | null | undefined;
  ownerAccess: boolean;
  isOnline: boolean;
  language: MobileLanguage;
  archivedOpen: boolean;
  archivedLoading: boolean;
  archivedBots: readonly MobileBotSummary[];
  archivedGroups: readonly MobileGroupChat[];
}): PhoneRosterFlatRow[] {
  const {
    roster,
    pinnedDockItems,
    effectiveGroupFilter,
    sidebarPrefs,
    attentionMap,
    activeRunMap,
    activeBotIds,
    botsById,
    pinSet,
    collapsedGroups,
    inboxUnreadCounts,
    hasAuthoritativeInbox,
    effectiveAcl,
    ownerAccess,
    isOnline,
    language,
    archivedOpen,
    archivedLoading,
    archivedBots,
    archivedGroups,
  } = params;

  const rows: PhoneRosterFlatRow[] = [];
  const appendEntries = (entries: readonly MobileRosterEntry[], sectionKey: string, showAttentionAndPin = false) => {
    const len = entries.length;
    for (let idx = 0; idx < len; idx++) {
      const entry = entries[idx]!;
      const isFirst = idx === 0;
      const isLast = idx === len - 1;
      const entityKey = `${entry.kind}:${entry.id}`;
      const attention = showAttentionAndPin ? attentionMap.get(entityKey) : undefined;
      const activeRun = activeRunMap.get(entityKey);
      const pinnedMark = showAttentionAndPin && pinSet.has(entityKey);

      if (entry.kind === 'group') {
        const gc = entry.groupChat;
        const members = gc.memberBotIds.map((id) => botsById.get(id)).filter((b): b is MobileBotSummary => Boolean(b));
        const memberFallback =
          members.length > 0
            ? members
                .slice(0, 3)
                .map((m) => m.name)
                .join(' · ')
            : tMobile(language, 'mobile.bots.groupChat');
        const avatarState = resolveMobileGroupAvatarState({
          groupChat: gc,
          attention,
          activeRun,
          hostOnline: isOnline,
        });
        const subtitle =
          resolveMobileBotSubtitle({
            attention,
            avatarState,
            activeRun,
            lastMessagePreview: gc.lastMessagePreview || memberFallback,
            language,
          }) || memberFallback;
        const timeLabel =
          attention || avatarState === 'working' || avatarState === 'thinking'
            ? ''
            : formatMobileListTime(gc.lastActivityAt ?? gc.updatedAt, language);
        const unreadCount = resolveMobileEntityUnreadCount({
          entityKind: 'group',
          entityId: gc.id,
          entityUnreadCount: gc.unreadCount,
          inboxUnreadCounts,
          hasAuthoritativeInbox,
        });
        rows.push({
          key: `${sectionKey}:group:${gc.id}`,
          kind: 'groupChat',
          entry,
          isFirst,
          isLast,
          members,
          avatarState,
          attention,
          subtitle,
          timeLabel,
          unreadCount,
          pinnedMark,
          readOnly: getGroupAclMode(effectiveAcl, gc.id) === 'read_only',
        });
      } else {
        const bot = entry.bot;
        const avatarState = resolveMobileBotAvatarState({
          bot,
          attention,
          activeRun,
          isStreamingActive: activeBotIds.has(bot.id),
          hostOnline: isOnline,
        });
        const subtitle = resolveMobileBotSubtitle({
          attention,
          avatarState,
          activeRun,
          lastMessagePreview: bot.lastMessagePreview,
          language,
        });
        const timeLabel =
          attention || avatarState === 'working' || avatarState === 'thinking'
            ? ''
            : formatMobileListTime(bot.lastActivityAt ?? bot.updatedAt, language);
        const unreadCount = resolveMobileEntityUnreadCount({
          entityKind: 'bot',
          entityId: bot.id,
          entityUnreadCount: bot.unreadCount,
          inboxUnreadCounts,
          hasAuthoritativeInbox,
        });
        rows.push({
          key: `${sectionKey}:bot:${bot.id}`,
          kind: 'bot',
          entry,
          isFirst,
          isLast,
          avatarState,
          attention,
          subtitle,
          timeLabel,
          unreadCount,
          pinnedMark,
          readOnly: getBotAclMode(effectiveAcl, bot.id) === 'read_only',
        });
      }
    }
  };

  if (effectiveGroupFilter) {
    const focusedEntries = buildFocusedMobileRosterEntries({
      allEntries: roster.allEntries,
      groupId: effectiveGroupFilter,
      sidebarPrefs,
      attentionMap,
    });
    appendEntries(focusedEntries, `focus:${effectiveGroupFilter}`, true);
    return rows;
  }

  if (roster.pendingEntries.length > 0) {
    const hasDecide = roster.pendingEntries.some(
      (entry) => attentionMap.get(`${entry.kind}:${entry.id}`)?.tier === 'decide',
    );
    rows.push({
      key: 'sec:attention',
      kind: 'attentionHeader',
      label: tMobile(language, 'common.list.needsAttention'),
      count: roster.pendingEntries.length,
      hasDecide,
    });
    appendEntries(roster.pendingEntries, 'attention', true);
  }

  if (pinnedDockItems.length > 0) {
    rows.push({
      key: 'sec:pinned',
      kind: 'sectionLabel',
      label: tMobile(language, 'mobile.bots.pinned'),
    });
    rows.push({
      key: 'sec:pinnedDock',
      kind: 'pinnedDock',
      items: pinnedDockItems,
    });
  }

  if (!roster.hasGroups) {
    appendEntries(roster.regularEntries, 'regular');
  } else {
    for (const { group, items } of roster.groupedSections) {
      const collapsed = Boolean(collapsedGroups[group.id]);
      rows.push({
        key: `gh:${group.id}`,
        kind: 'groupHeader',
        groupId: group.id,
        title: group.name,
        count: items.length,
        collapsed,
        unreadCount: collapsed ? countMobileRosterEntriesUnread(items, inboxUnreadCounts, hasAuthoritativeInbox) : 0,
        canManage: ownerAccess,
      });
      if (!collapsed) {
        appendEntries(items, `grp:${group.id}`);
      }
    }

    if (roster.ungroupedEntries.length > 0) {
      const collapsed = Boolean(collapsedGroups.__ungrouped__);
      rows.push({
        key: 'gh:__ungrouped__',
        kind: 'groupHeader',
        groupId: '__ungrouped__',
        title: tMobile(language, 'mobile.bots.ungrouped'),
        count: roster.ungroupedEntries.length,
        collapsed,
        unreadCount: collapsed
          ? countMobileRosterEntriesUnread(roster.ungroupedEntries, inboxUnreadCounts, hasAuthoritativeInbox)
          : 0,
        canManage: false,
      });
      if (!collapsed) {
        appendEntries(roster.ungroupedEntries, 'ungrouped');
      }
    }
  }

  if (ownerAccess && isOnline) {
    rows.push({
      key: 'archived:toggle',
      kind: 'archivedToggle',
      open: archivedOpen,
      loading: archivedLoading,
      count: archivedBots.length + archivedGroups.length,
    });
    if (archivedOpen) {
      if (archivedLoading) {
        rows.push({
          key: 'archived:loading',
          kind: 'archivedHint',
          text: tMobile(language, 'mobile.bots.loading'),
        });
      } else if (archivedBots.length === 0 && archivedGroups.length === 0) {
        rows.push({
          key: 'archived:empty',
          kind: 'archivedHint',
          text: tMobile(language, 'mobile.bots.noArchivedBotsOrGroup'),
        });
      } else {
        for (const bot of archivedBots) {
          rows.push({ key: `arch-bot-${bot.id}`, kind: 'archivedBot', bot });
        }
        for (const gc of archivedGroups) {
          rows.push({ key: `arch-gc-${gc.id}`, kind: 'archivedGroup', groupChat: gc });
        }
      }
    }
  }

  return rows;
}
