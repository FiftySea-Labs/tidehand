import assert from 'node:assert/strict';
import test from 'node:test';
import {
  deriveEntityAttentionMap,
  type UnifiedInboxSnapshot,
  type UnreadConversationItem,
} from '@tidehand/remote-protocol';
import type { MobileBotSummary } from '../bots/botChatStore';
import type { MobileFlowGroup, MobileFlowSummary } from '../flows/flowStore';
import type { MobileBotGroup, MobileGroupChat, MobileSidebarPrefs } from './groupChatStore';
import {
  buildFocusedMobileFlowItems,
  buildFocusedMobileRosterEntries,
  buildMobileFlowGroupFilterPills,
  buildMobilePinnedRosterDockItems,
  buildMobileRosterGroupFilterPills,
  countMobileRosterEntriesUnread,
  formatMobileUnreadBadgeCount,
  indexMobileUnreadCounts,
  resolveEffectiveGroupFilter,
  resolveMobileEntityUnreadCount,
  resolveMobilePinnedDockColumns,
} from './mobileListRedesignHelpers';
import { buildPhoneRosterFlatRows } from './phoneRosterRowsBuilder';
import { partitionMobileRoster } from './rosterLayout';

function makeBot(overrides: Partial<MobileBotSummary> & { id: string; name: string }): MobileBotSummary {
  return {
    id: overrides.id,
    name: overrides.name,
    summary: overrides.summary ?? 'Static bio omitted from lists',
    role: overrides.role ?? 'Role',
    groupId: overrides.groupId,
    updatedAt: overrides.updatedAt ?? 1000,
    lastActivityAt: overrides.lastActivityAt,
    lastMessagePreview: overrides.lastMessagePreview,
    unreadCount: overrides.unreadCount,
    archived: overrides.archived,
  };
}

function makeFlow(overrides: Partial<MobileFlowSummary> & { id: string; name: string }): MobileFlowSummary {
  return {
    id: overrides.id,
    version: overrides.version ?? 1,
    name: overrides.name,
    goal: overrides.goal ?? 'Goal omitted from lists',
    groupId: overrides.groupId,
    archived: overrides.archived,
    paused: overrides.paused,
    latestRunStatus: overrides.latestRunStatus,
    latestRunAt: overrides.latestRunAt,
    updatedAt: overrides.updatedAt ?? 1000,
  };
}

test('indexMobileUnreadCounts and resolveMobileEntityUnreadCount reconcile inbox counts and cap badges at 99+', () => {
  const unreadItems: UnreadConversationItem[] = [
    { entityKind: 'bot', entityId: 'b1', sessionId: 's1', lastMessageAt: 1000 },
    { entityKind: 'bot', entityId: 'b1', sessionId: 's2', lastMessageAt: 2000 },
    { entityKind: 'group', entityId: 'g1', sessionId: 'gs1', lastMessageAt: 3000 },
  ] as UnreadConversationItem[];

  const map = indexMobileUnreadCounts(unreadItems);
  assert.equal(map.get('bot:b1'), 2);
  assert.equal(map.get('group:g1'), 1);

  // Authoritative inbox overrides stale entity unreadCount (e.g. after optimistic read).
  assert.equal(
    resolveMobileEntityUnreadCount({
      entityKind: 'bot',
      entityId: 'b2',
      entityUnreadCount: 5,
      inboxUnreadCounts: map,
      hasAuthoritativeInbox: true,
    }),
    0,
  );
  // Before inbox snapshot hydrates, fallback to max(inbox, entity).
  assert.equal(
    resolveMobileEntityUnreadCount({
      entityKind: 'bot',
      entityId: 'b2',
      entityUnreadCount: 5,
      inboxUnreadCounts: map,
      hasAuthoritativeInbox: false,
    }),
    5,
  );

  assert.equal(formatMobileUnreadBadgeCount(0), '');
  assert.equal(formatMobileUnreadBadgeCount(7), '7');
  assert.equal(formatMobileUnreadBadgeCount(99), '99');
  assert.equal(formatMobileUnreadBadgeCount(120), '99+');
});

test('resolveMobilePinnedDockColumns adapts cleanly for Phone and Tablet widths', () => {
  assert.equal(resolveMobilePinnedDockColumns('phone', 0), 4);
  assert.equal(resolveMobilePinnedDockColumns('phone', 320), 3);
  assert.equal(resolveMobilePinnedDockColumns('phone', 390), 4);
  assert.equal(resolveMobilePinnedDockColumns('phone', 560), 5);

  assert.equal(resolveMobilePinnedDockColumns('tablet', 0), 3);
  assert.equal(resolveMobilePinnedDockColumns('tablet', 210), 2);
  assert.equal(resolveMobilePinnedDockColumns('tablet', 280), 3);
  assert.equal(resolveMobilePinnedDockColumns('tablet', 380), 4);
});

test('group filter pills aggregate pinned + waiting + regular members with decide > fix > unread priority', () => {
  const bots: MobileBotSummary[] = [
    makeBot({ id: 'b-pinned-invest', name: 'Pinned Invest', groupId: 'grp-invest', unreadCount: 2, updatedAt: 5000 }),
    makeBot({ id: 'b-fix-invest', name: 'Fix Invest', groupId: 'grp-invest', unreadCount: 1, updatedAt: 4000 }),
    makeBot({ id: 'b-decide-health', name: 'Decide Health', groupId: 'grp-health', updatedAt: 3000 }),
    makeBot({ id: 'b-quiet-health', name: 'Quiet Health', groupId: 'grp-health', unreadCount: 3, updatedAt: 2000 }),
  ];
  const groups: MobileBotGroup[] = [
    { id: 'grp-health', version: 1, name: 'Health', order: 2 },
    { id: 'grp-invest', version: 1, name: 'Invest', order: 1 },
    { id: 'grp-empty', version: 1, name: 'Empty', order: 3 },
  ];
  const inbox = {
    items: [
      {
        id: 'i-fix',
        group: 'fix',
        kind: 'turn_failed',
        blocking: false,
        title: 'Rate limit',
        summary: 'Retry',
        createdAt: 8000,
        entity: { kind: 'bot', id: 'b-fix-invest' },
      },
      {
        id: 'i-decide',
        group: 'decide',
        kind: 'approval',
        blocking: true,
        title: 'Approve command',
        summary: 'Confirm',
        createdAt: 7000,
        entity: { kind: 'bot', id: 'b-decide-health' },
      },
    ],
  } as unknown as UnifiedInboxSnapshot;

  const attentionMap = deriveEntityAttentionMap({ inbox, includeFixTier: true });
  const roster = partitionMobileRoster({
    bots,
    groupChats: [],
    botGroups: groups,
    sidebarPrefs: {
      id: 'default',
      version: 1,
      sortMode: 'recent',
      pins: [{ kind: 'bot', id: 'b-pinned-invest' }],
      itemOrder: [],
    },
    attentionMap,
    ownerAccess: true,
  });

  const ownerPills = buildMobileRosterGroupFilterPills({
    allEntries: roster.allEntries,
    botGroups: groups,
    attentionMap,
    ownerAccess: true,
  });
  assert.deepEqual(
    ownerPills.map((p) => [p.id, p.count, p.unreadCount, p.attentionTier]),
    [
      ['grp-invest', 2, 3, 'fix'],
      ['grp-health', 2, 3, 'decide'],
      ['grp-empty', 0, 0, null],
    ],
  );

  // Non-owner omits empty groups.
  const guestPills = buildMobileRosterGroupFilterPills({
    allEntries: roster.allEntries,
    botGroups: groups,
    attentionMap,
    ownerAccess: false,
  });
  assert.deepEqual(
    guestPills.map((p) => p.id),
    ['grp-invest', 'grp-health'],
  );

  // Stale group ID falls back to null (`All`).
  const validIds = new Set(ownerPills.map((p) => p.id));
  assert.equal(resolveEffectiveGroupFilter('grp-invest', validIds), 'grp-invest');
  assert.equal(resolveEffectiveGroupFilter('grp-deleted', validIds), null);
});

test('focused group views place waiting items first (decide > fix) and include pinned members without duplicates', () => {
  const bots: MobileBotSummary[] = [
    makeBot({ id: 'b-pinned', name: 'Pinned', groupId: 'g1', lastActivityAt: 1000 }),
    makeBot({ id: 'b-fix', name: 'Fix', groupId: 'g1', lastActivityAt: 5000 }),
    makeBot({ id: 'b-decide', name: 'Decide', groupId: 'g1', lastActivityAt: 2000 }),
    makeBot({ id: 'b-normal', name: 'Normal', groupId: 'g1', lastActivityAt: 4000 }),
    makeBot({ id: 'b-other', name: 'Other', groupId: 'g2', lastActivityAt: 9000 }),
  ];
  const inbox = {
    items: [
      {
        id: 'i-fix',
        group: 'fix',
        kind: 'turn_failed',
        blocking: false,
        title: 'Err',
        summary: 'Err',
        createdAt: 9000,
        entity: { kind: 'bot', id: 'b-fix' },
      },
      {
        id: 'i-decide',
        group: 'decide',
        kind: 'approval',
        blocking: true,
        title: 'Approve',
        summary: 'Approve',
        createdAt: 8000,
        entity: { kind: 'bot', id: 'b-decide' },
      },
    ],
  } as unknown as UnifiedInboxSnapshot;
  const attentionMap = deriveEntityAttentionMap({ inbox, includeFixTier: true });
  const sidebarPrefs: MobileSidebarPrefs = {
    id: 'default',
    version: 1,
    sortMode: 'recent',
    pins: [{ kind: 'bot', id: 'b-pinned' }],
    itemOrder: [],
  };
  const roster = partitionMobileRoster({
    bots,
    groupChats: [],
    botGroups: [{ id: 'g1', version: 1, name: 'G1', order: 1 }],
    sidebarPrefs,
    attentionMap,
  });

  const focused = buildFocusedMobileRosterEntries({
    allEntries: roster.allEntries,
    groupId: 'g1',
    sidebarPrefs,
    attentionMap,
  });
  assert.deepEqual(
    focused.map((e) => e.id),
    ['b-decide', 'b-fix', 'b-normal', 'b-pinned'],
  );

  // Flow filter pills & focused flow view.
  const flows: MobileFlowSummary[] = [
    makeFlow({ id: 'f-normal', name: 'Normal Flow', groupId: 'fg1', updatedAt: 2000 }),
    makeFlow({ id: 'f-fix', name: 'Failed Flow', groupId: 'fg1', updatedAt: 1000 }),
  ];
  const flowGroups: MobileFlowGroup[] = [{ id: 'fg1', version: 1, name: 'Ops', order: 1, createdAt: 1, updatedAt: 1 }];
  const flowInbox = {
    items: [
      {
        id: 'fi-1',
        group: 'fix',
        kind: 'turn_failed',
        blocking: false,
        title: 'Flow failed',
        summary: 'Err',
        createdAt: 9000,
        entity: { kind: 'flow', id: 'f-fix' },
      },
    ],
  } as unknown as UnifiedInboxSnapshot;
  const flowAttention = deriveEntityAttentionMap({ inbox: flowInbox, includeFixTier: true });
  const flowPills = buildMobileFlowGroupFilterPills({ flows, flowGroups, attentionMap: flowAttention });
  assert.deepEqual(flowPills, [{ id: 'fg1', name: 'Ops', count: 2, unreadCount: 0, attentionTier: 'fix' }]);
  assert.deepEqual(
    buildFocusedMobileFlowItems({ flows, groupId: 'fg1', attentionMap: flowAttention }).map((f) => f.id),
    ['f-fix', 'f-normal'],
  );
});

test('buildPhoneRosterFlatRows emits 48px pinnedDock, collapsed group unread counts, and focused group rows accurately', () => {
  const bots: MobileBotSummary[] = [
    makeBot({
      id: 'b-pin',
      name: 'Pinned Bot',
      groupId: 'g-invest',
      lastMessagePreview: 'Morning brief',
      lastActivityAt: 5000,
    }),
    makeBot({ id: 'b-wait', name: 'Waiting Bot', groupId: 'g-invest', lastActivityAt: 4000 }),
    makeBot({
      id: 'b-col-1',
      name: 'Trader',
      groupId: 'g-invest',
      lastMessagePreview: 'Closed +2%',
      lastActivityAt: 3000,
    }),
    makeBot({ id: 'b-col-2', name: 'Analyst', groupId: 'g-invest', lastActivityAt: 2000 }),
  ];
  const groupChats: MobileGroupChat[] = [];
  const botGroups: MobileBotGroup[] = [{ id: 'g-invest', version: 1, name: 'Invest', order: 1 }];
  const sidebarPrefs: MobileSidebarPrefs = {
    id: 'default',
    version: 1,
    sortMode: 'recent',
    pins: [{ kind: 'bot', id: 'b-pin' }],
    itemOrder: [],
  };
  const unreadConversations: UnreadConversationItem[] = [
    { entityKind: 'bot', entityId: 'b-pin', sessionId: 's-pin', lastMessageAt: 5000 },
    { entityKind: 'bot', entityId: 'b-col-1', sessionId: 's-1', lastMessageAt: 3000 },
    { entityKind: 'bot', entityId: 'b-col-1', sessionId: 's-2', lastMessageAt: 3100 },
    { entityKind: 'bot', entityId: 'b-col-2', sessionId: 's-3', lastMessageAt: 2000 },
  ] as UnreadConversationItem[];
  const inbox = {
    items: [
      {
        id: 'att-1',
        group: 'decide',
        kind: 'approval',
        blocking: true,
        title: 'Approve order',
        summary: 'Confirm',
        createdAt: 6000,
        entity: { kind: 'bot', id: 'b-wait' },
      },
    ],
    unreadConversations,
  } as unknown as UnifiedInboxSnapshot;

  const attentionMap = deriveEntityAttentionMap({ inbox, includeFixTier: true });
  const inboxUnreadCounts = indexMobileUnreadCounts(unreadConversations);
  const roster = partitionMobileRoster({
    bots,
    groupChats,
    botGroups,
    sidebarPrefs,
    attentionMap,
    ownerAccess: true,
  });
  const botsById = new Map(bots.map((b) => [b.id, b]));
  const pinnedDockItems = buildMobilePinnedRosterDockItems({
    pinnedEntries: roster.pinnedEntries,
    botsById,
    activeRunsByKey: new Map(),
    activeBotIds: new Set(),
    hostOnline: true,
    inboxUnreadCounts,
    hasAuthoritativeInbox: true,
  });

  assert.equal(pinnedDockItems.length, 1);
  assert.equal(pinnedDockItems[0]?.unreadCount, 1);
  assert.equal(countMobileRosterEntriesUnread(roster.groupedSections[0]!.items, inboxUnreadCounts, true), 3);

  // All view with Invest group collapsed -> Needs Attention, Pinned Dock, Collapsed Group Header (3 unread).
  const allRows = buildPhoneRosterFlatRows({
    roster,
    pinnedDockItems,
    effectiveGroupFilter: null,
    sidebarPrefs,
    attentionMap,
    activeRunMap: new Map(),
    activeBotIds: new Set(),
    botsById,
    pinSet: new Set(['bot:b-pin']),
    collapsedGroups: { 'g-invest': true },
    inboxUnreadCounts,
    hasAuthoritativeInbox: true,
    effectiveAcl: null,
    ownerAccess: true,
    isOnline: true,
    language: 'en',
    archivedOpen: false,
    archivedLoading: false,
    archivedBots: [],
    archivedGroups: [],
  });

  assert.deepEqual(
    allRows.map((r) => r.kind),
    ['attentionHeader', 'bot', 'sectionLabel', 'pinnedDock', 'groupHeader', 'archivedToggle'],
  );
  const gh = allRows.find((r) => r.kind === 'groupHeader');
  assert.equal(gh?.kind, 'groupHeader');
  assert.equal(gh.unreadCount, 3);

  // Focused group view -> hides Pinned Dock / global headers, lists all 4 Invest members (waiting first, pinned mark shown).
  const focusedRows = buildPhoneRosterFlatRows({
    roster,
    pinnedDockItems,
    effectiveGroupFilter: 'g-invest',
    sidebarPrefs,
    attentionMap,
    activeRunMap: new Map(),
    activeBotIds: new Set(),
    botsById,
    pinSet: new Set(['bot:b-pin']),
    collapsedGroups: { 'g-invest': true },
    inboxUnreadCounts,
    hasAuthoritativeInbox: true,
    effectiveAcl: null,
    ownerAccess: true,
    isOnline: true,
    language: 'en',
    archivedOpen: false,
    archivedLoading: false,
    archivedBots: [],
    archivedGroups: [],
  });

  assert.deepEqual(
    focusedRows.map((r) => (r.kind === 'bot' ? r.entry.id : r.kind)),
    ['b-wait', 'b-pin', 'b-col-1', 'b-col-2'],
  );
  const pinnedInFocus = focusedRows.find((r) => r.kind === 'bot' && r.entry.id === 'b-pin');
  assert.equal(pinnedInFocus?.kind === 'bot' && pinnedInFocus.pinnedMark, true);
  assert.equal(pinnedInFocus?.kind === 'bot' && pinnedInFocus.unreadCount, 1);
  // Analyst has no lastMessagePreview -> subtitle is empty string, unreadCount is 1.
  const emptySubtitleRow = focusedRows.find((r) => r.kind === 'bot' && r.entry.id === 'b-col-2');
  assert.equal(emptySubtitleRow?.kind === 'bot' && emptySubtitleRow.subtitle, '');
  assert.equal(emptySubtitleRow?.kind === 'bot' && emptySubtitleRow.unreadCount, 1);
});
