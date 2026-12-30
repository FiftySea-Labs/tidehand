import assert from 'node:assert/strict';
import test from 'node:test';
import type { EffectiveAclView, EntityAttentionEntry } from '@tidehand/remote-protocol';
import type { MobileBotSummary } from '../bots/botChatStore';
import type { MobileGlobalSearchHit } from '../bots/controlAndInsightsStore';
import type { MobileFlowGroup, MobileFlowSummary, MobileScheduleSummary } from '../flows/flowStore';
import type { MobileBotGroup, MobileGroupChat, MobileSidebarPrefs } from '../groups/groupChatStore';
import { buildMobilePinnedFlowDockItems, buildMobilePinnedRosterDockItems } from '../groups/mobileListRedesignHelpers';
import { partitionMobileFlows, partitionMobileRoster } from '../groups/rosterLayout';
import {
  buildBotsRosterFlatRows,
  buildFlowsRosterFlatRows,
  buildPinnedFlowIdSet,
  buildPinnedKeySet,
  flowNeedsRunInput,
  indexScheduleCountsByFlow,
  partitionFlowsByArchive,
  resolveGlobalSearchNavigationHref,
  resolveGlobalSearchTarget,
} from './rosterHelpers';

const OWNER_ACL: EffectiveAclView = {
  principalId: 'owner-1',
  displayName: 'Owner',
  preset: 'owner',
  aclVersion: 1,
  isOwner: true,
  botModes: {},
  flowModes: {},
  capabilities: {
    canApproveTools: 'full',
    workspaceBrowseAndDiff: true,
    workspaceApplyUndo: true,
    artifactDownload: true,
    attachmentUpload: true,
    canSelectBotModel: true,
    canToggleSchedules: true,
  },
};

function makeBot(id: string, overrides: Partial<MobileBotSummary> = {}): MobileBotSummary {
  return {
    id,
    name: `Bot ${id}`,
    unreadCount: 0,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function makeGroupChat(id: string, memberBotIds: string[], overrides: Partial<MobileGroupChat> = {}): MobileGroupChat {
  return {
    id,
    name: `Group ${id}`,
    memberBotIds,
    leadBotId: memberBotIds[0] ?? 'b1',
    defaultResponder: 'auto',
    version: 1,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function makeFlow(id: string, overrides: Partial<MobileFlowSummary> = {}): MobileFlowSummary {
  return {
    id,
    name: `Flow ${id}`,
    version: 1,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function makeSidebarPrefs(pins: MobileSidebarPrefs['pins']): MobileSidebarPrefs {
  return {
    id: 'prefs-1',
    version: 1,
    sortMode: 'recent',
    pins,
    itemOrder: [],
  };
}

function makeAttention(params: {
  entityKind: 'bot' | 'group' | 'flow';
  entityId: string;
  tier: 'decide' | 'fix';
  chipKind: EntityAttentionEntry['chipKind'];
  updatedAt: number;
}): EntityAttentionEntry {
  return {
    entityKey: `${params.entityKind}:${params.entityId}`,
    entityKind: params.entityKind,
    entityId: params.entityId,
    tier: params.tier,
    chipKind: params.chipKind,
    count: 1,
    decideCount: params.tier === 'decide' ? 1 : 0,
    fixCount: params.tier === 'fix' ? 1 : 0,
    title: 'Action required',
    summary: 'Action required',
    createdAt: params.updatedAt,
    updatedAt: params.updatedAt,
  };
}

test('buildPinnedKeySet and buildPinnedFlowIdSet index sidebar pins accurately', () => {
  const prefs = makeSidebarPrefs([
    { kind: 'bot', id: 'b1' },
    { kind: 'group', id: 'g1' },
    { kind: 'flow', id: 'f1' },
    { kind: 'flow', id: 'f2' },
  ]);

  assert.deepEqual([...buildPinnedKeySet(prefs)].sort(), ['bot:b1', 'flow:f1', 'flow:f2', 'group:g1']);
  assert.deepEqual([...buildPinnedFlowIdSet(prefs)].sort(), ['f1', 'f2']);
  assert.equal(buildPinnedKeySet(null).size, 0);
  assert.equal(buildPinnedFlowIdSet(undefined).size, 0);
});

test('indexScheduleCountsByFlow counts only flow-mode rules with targetId', () => {
  const schedules: Pick<MobileScheduleSummary, 'mode' | 'targetId'>[] = [
    { mode: 'flow', targetId: 'f1' },
    { mode: 'flow', targetId: 'f1' },
    { mode: 'bot', targetId: 'b1' },
    { mode: 'flow', targetId: '' },
  ];

  const counts = indexScheduleCountsByFlow(schedules);
  assert.equal(counts.get('f1'), 2);
  assert.equal(counts.get('b1'), undefined);
  assert.equal(indexScheduleCountsByFlow(undefined).size, 0);
});

test('partitionFlowsByArchive splits active and archived flows safely', () => {
  const f1 = makeFlow('f1', { archived: false });
  const f2 = makeFlow('f2', { archived: true });
  const f3 = makeFlow('f3');

  const res = partitionFlowsByArchive([f1, f2, f3]);
  assert.deepEqual(
    res.activeFlows.map((f) => f.id),
    ['f1', 'f3'],
  );
  assert.deepEqual(
    res.archivedFlows.map((f) => f.id),
    ['f2'],
  );
  assert.deepEqual(partitionFlowsByArchive(undefined), { safeFlows: [], activeFlows: [], archivedFlows: [] });
});

test('flowNeedsRunInput detects inputFields, inputPresets, and cachedHasInputs', () => {
  assert.equal(flowNeedsRunInput(makeFlow('f0')), false);
  assert.equal(
    flowNeedsRunInput(
      makeFlow('f1', { inputFields: [{ key: 'topic', name: 'topic', label: 'Topic', type: 'text', required: false }] }),
    ),
    true,
  );
  assert.equal(flowNeedsRunInput(makeFlow('f2', { inputPresets: [{ id: 'p1', name: 'Default', values: {} }] })), true);
  assert.equal(flowNeedsRunInput(makeFlow('f3', { cachedHasInputs: true })), true);
});

test('resolveGlobalSearchNavigationHref routes group_chat, flow, schedule, and bot/session hits', () => {
  const baseHit = { snippet: '', path: '' };
  const groupHit: MobileGlobalSearchHit = {
    ...baseHit,
    kind: 'group_chat',
    id: 'gc-1',
    groupChatId: 'gc-9',
    title: 'Design Team',
  };
  assert.equal(resolveGlobalSearchNavigationHref(groupHit), '/groups/gc-9');

  const flowHit: MobileGlobalSearchHit = { ...baseHit, kind: 'flow', id: 'flow/1', title: 'Daily Digest' };
  assert.equal(resolveGlobalSearchNavigationHref(flowHit), '/flows/flow%2F1');

  const schedHit: MobileGlobalSearchHit = { ...baseHit, kind: 'schedule', id: 'sch-1', title: 'Morning' };
  assert.equal(resolveGlobalSearchNavigationHref(schedHit), '/schedules/sch-1');

  const botSessionHit: MobileGlobalSearchHit = {
    ...baseHit,
    kind: 'message',
    id: 'm1',
    botId: 'bot-1',
    sessionId: 'sess-2',
    title: 'Hello',
  };
  assert.equal(resolveGlobalSearchNavigationHref(botSessionHit), '/bots/bot-1?sessionId=sess-2');

  const botHit: MobileGlobalSearchHit = { ...baseHit, kind: 'bot', id: 'bot-1', botId: 'bot-1', title: 'Writer' };
  assert.equal(resolveGlobalSearchNavigationHref(botHit), '/bots/bot-1');
});

test('buildBotsRosterFlatRows orders attention, pinned dock, collapsed group unread, and optional archived rows', () => {
  const b1 = makeBot('b1', { groupId: 'grp-1', unreadCount: 2 });
  const b2 = makeBot('b2', { groupId: 'grp-1', unreadCount: 3 });
  const b3 = makeBot('b3');
  const gc1 = makeGroupChat('gc1', ['b1', 'b2'], { groupId: 'grp-1' });
  const botGroups: MobileBotGroup[] = [{ id: 'grp-1', version: 1, name: 'Core', order: 0 }];
  const sidebarPrefs = makeSidebarPrefs([{ kind: 'bot', id: 'b2' }]);
  const attentionMap = new Map<string, EntityAttentionEntry>([
    [
      'bot:b1',
      makeAttention({ entityKind: 'bot', entityId: 'b1', tier: 'decide', chipKind: 'approval', updatedAt: 100 }),
    ],
  ]);
  const roster = partitionMobileRoster({
    bots: [b1, b2, b3],
    groupChats: [gc1],
    botGroups,
    sidebarPrefs,
    attentionMap,
    ownerAccess: true,
  });
  const botsById = new Map([b1, b2, b3].map((b) => [b.id, b]));
  const pinnedDockItems = buildMobilePinnedRosterDockItems({
    pinnedEntries: roster.pinnedEntries,
    botsById,
    activeRunsByKey: new Map(),
    activeBotIds: new Set(),
    hostOnline: true,
    inboxUnreadCounts: new Map([['bot:b2', 4]]),
    hasAuthoritativeInbox: true,
  });

  // Phone mode with collapsed group & archived section open
  const phoneRows = buildBotsRosterFlatRows({
    roster,
    pinnedDockItems,
    effectiveGroupFilter: null,
    sidebarPrefs,
    attentionMap,
    activeRunMap: new Map(),
    activeBotIds: new Set(),
    botsById,
    pinSet: buildPinnedKeySet(sidebarPrefs),
    collapsedGroups: { 'grp-1': true },
    inboxUnreadCounts: new Map([['group:gc1', 5]]),
    hasAuthoritativeInbox: true,
    effectiveAcl: OWNER_ACL,
    ownerAccess: true,
    isOnline: true,
    language: 'en',
    includeArchivedSection: true,
    archivedOpen: true,
    archivedLoading: false,
    archivedBots: [makeBot('arch-1')],
    archivedGroups: [],
  });

  assert.deepEqual(
    phoneRows.map((r) => r.kind),
    [
      'attentionHeader',
      'bot',
      'sectionLabel',
      'pinnedDock',
      'groupHeader',
      'groupHeader',
      'bot',
      'archivedToggle',
      'archivedBot',
    ],
  );
  const coreHeader = phoneRows.find((r) => r.kind === 'groupHeader' && r.groupId === 'grp-1');
  if (coreHeader?.kind !== 'groupHeader') {
    throw new Error('expected core group header');
  }
  assert.equal(coreHeader.collapsed, true);
  assert.equal(coreHeader.unreadCount, 5);
  assert.equal(coreHeader.canManage, true);

  // Tablet mode excludes archived rows even when owner is online
  const tabletRows = buildBotsRosterFlatRows({
    roster,
    pinnedDockItems,
    effectiveGroupFilter: null,
    sidebarPrefs,
    attentionMap,
    activeRunMap: new Map(),
    activeBotIds: new Set(),
    botsById,
    pinSet: buildPinnedKeySet(sidebarPrefs),
    collapsedGroups: {},
    inboxUnreadCounts: new Map(),
    hasAuthoritativeInbox: true,
    effectiveAcl: OWNER_ACL,
    ownerAccess: true,
    isOnline: true,
    language: 'en',
    includeArchivedSection: false,
  });
  assert.equal(
    tabletRows.some((r) => r.kind === 'archivedToggle'),
    false,
  );
});

test('buildFlowsRosterFlatRows handles active, focused group, and archived filter modes', () => {
  const f1 = makeFlow('f1', { groupId: 'fg-1', cachedHasInputs: true });
  const f2 = makeFlow('f2', { groupId: 'fg-1' });
  const fArch = makeFlow('f-arch', { archived: true });
  const flowGroups: MobileFlowGroup[] = [{ id: 'fg-1', version: 1, name: 'Ops', order: 0, createdAt: 1, updatedAt: 1 }];
  const sidebarPrefs = makeSidebarPrefs([{ kind: 'flow', id: 'f2' }]);
  const attentionMap = new Map<string, EntityAttentionEntry>([
    ['flow:f1', makeAttention({ entityKind: 'flow', entityId: 'f1', tier: 'fix', chipKind: 'failed', updatedAt: 200 })],
  ]);

  const partition = partitionMobileFlows({
    flows: [f1, f2],
    flowGroups,
    sidebarPrefs,
    attentionMap,
    ownerAccess: true,
  });
  const pinnedDockItems = buildMobilePinnedFlowDockItems({
    pinnedFlows: partition.pinnedFlows,
    activeRunsByKey: new Map(),
    activeRunByFlow: {},
    hostOnline: true,
  });

  const activeRows = buildFlowsRosterFlatRows({
    flowFilter: 'active',
    activeFlows: [f1, f2],
    archivedFlows: [fArch],
    partition,
    pinnedDockItems,
    effectiveGroupFilter: null,
    attentionMap,
    activeRunsByKey: new Map(),
    activeRunByFlow: {},
    scheduleCountByFlow: new Map([['f1', 1]]),
    pinnedFlowIds: buildPinnedFlowIdSet(sidebarPrefs),
    collapsedGroups: {},
    effectiveAcl: OWNER_ACL,
    hostOnline: true,
    language: 'en',
  });

  assert.deepEqual(
    activeRows.map((r) => r.kind),
    ['attentionHeader', 'flow', 'sectionLabel', 'pinnedDock', 'groupHeader'],
  );
  const firstFlowRow = activeRows.find((r) => r.kind === 'flow');
  if (firstFlowRow?.kind !== 'flow') {
    throw new Error('expected flow row');
  }
  assert.equal(firstFlowRow.needsInput, true);
  assert.equal(firstFlowRow.runnable, true);

  const focusedRows = buildFlowsRosterFlatRows({
    flowFilter: 'active',
    activeFlows: [f1, f2],
    archivedFlows: [fArch],
    partition,
    pinnedDockItems,
    effectiveGroupFilter: 'fg-1',
    attentionMap,
    activeRunsByKey: new Map(),
    activeRunByFlow: {},
    scheduleCountByFlow: new Map(),
    pinnedFlowIds: buildPinnedFlowIdSet(sidebarPrefs),
    collapsedGroups: {},
    effectiveAcl: OWNER_ACL,
    hostOnline: true,
    language: 'en',
  });
  assert.deepEqual(
    focusedRows.map((r) => (r.kind === 'flow' ? r.flow.id : r.kind)),
    ['f1', 'f2'],
  );

  const archivedRows = buildFlowsRosterFlatRows({
    flowFilter: 'archived',
    activeFlows: [f1, f2],
    archivedFlows: [fArch],
    partition,
    pinnedDockItems,
    effectiveGroupFilter: null,
    attentionMap,
    activeRunsByKey: new Map(),
    activeRunByFlow: {},
    scheduleCountByFlow: new Map(),
    pinnedFlowIds: buildPinnedFlowIdSet(sidebarPrefs),
    collapsedGroups: {},
    effectiveAcl: OWNER_ACL,
    hostOnline: true,
    language: 'en',
    allowArchivedRunnable: false,
  });
  assert.equal(archivedRows.length, 1);
  const archivedRow = archivedRows[0];
  if (archivedRow?.kind !== 'flow') {
    throw new Error('expected archived flow row');
  }
  assert.equal(archivedRow.runnable, false);
});

test('buildFlowsRosterFlatRows uses singular English grammar for 1 step and 1 schedule', () => {
  const oneStepFlow: MobileFlowSummary = {
    id: 'f-one',
    version: 1,
    name: 'Single Step Flow',
    goal: 'Quick check',
    steps: [{ id: 's1', kind: 'instruction', title: 'Check', instruction: 'Check' }],
    edges: [],
  };
  const twoStepFlow: MobileFlowSummary = {
    id: 'f-two',
    version: 1,
    name: 'Two Step Flow',
    goal: 'Double check',
    steps: [
      { id: 's1', kind: 'instruction', title: 'One', instruction: 'One' },
      { id: 's2', kind: 'instruction', title: 'Two', instruction: 'Two' },
    ],
    edges: [],
  };
  const partition = partitionMobileFlows({
    flows: [oneStepFlow, twoStepFlow],
    flowGroups: [],
    sidebarPrefs: undefined,
    attentionMap: new Map(),
    ownerAccess: true,
  });
  const rows = buildFlowsRosterFlatRows({
    flowFilter: 'active',
    activeFlows: [oneStepFlow, twoStepFlow],
    archivedFlows: [],
    partition,
    pinnedDockItems: [],
    effectiveGroupFilter: null,
    attentionMap: new Map(),
    activeRunsByKey: new Map(),
    activeRunByFlow: {},
    scheduleCountByFlow: new Map([['f-two', 1]]),
    pinnedFlowIds: new Set(),
    collapsedGroups: {},
    effectiveAcl: OWNER_ACL,
    hostOnline: true,
    language: 'en',
  });
  const byId = new Map(
    rows.filter((r): r is Extract<typeof r, { kind: 'flow' }> => r.kind === 'flow').map((r) => [r.flow.id, r.subtitle]),
  );
  assert.equal(byId.get('f-one'), '1 step');
  assert.equal(byId.get('f-two'), '1 schedule');
});

test('group message hits keep the archived session and never route using a message id', () => {
  const hit = {
    kind: 'message' as const,
    id: 'message',
    title: 'Archived',
    snippet: 'match',
    path: 'groups/g/s',
    groupChatId: 'g/1',
    sessionId: 's?2',
    archived: true,
  };
  assert.equal(resolveGlobalSearchNavigationHref(hit), '/groups/g%2F1?sessionId=s%3F2');
  assert.equal(
    resolveGlobalSearchNavigationHref({ ...hit, archived: false, botId: 'wrong' }),
    '/groups/g%2F1?sessionId=s%3F2',
  );
  assert.equal(resolveGlobalSearchNavigationHref({ ...hit, sessionId: undefined }), null);
  assert.equal(resolveGlobalSearchNavigationHref({ ...hit, groupChatId: undefined }), null);
  assert.deepEqual(resolveGlobalSearchTarget(hit), {
    kind: 'group',
    id: 'g/1',
    sessionId: 's?2',
    href: '/groups/g%2F1?sessionId=s%3F2',
  });
  assert.equal(resolveGlobalSearchTarget(hit, { isOwner: false, groupModes: {} } as never), null);
});
