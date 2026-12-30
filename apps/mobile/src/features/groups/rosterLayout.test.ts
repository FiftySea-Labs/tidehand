import assert from 'node:assert/strict';
import test from 'node:test';
import { deriveEntityAttentionMap, type UnifiedInboxSnapshot } from '@tidehand/remote-protocol';
import type { MobileBotSummary } from '../bots/botChatStore';
import type { MobileFlowGroup, MobileFlowSummary } from '../flows/flowStore';
import type { MobileBotGroup, MobileGroupChat, MobileSidebarPrefs } from './groupChatStore';
import {
  formatMobileAttentionChip,
  resolveMobileBotAvatarState,
  resolveMobileBotSubtitle,
  resolveMobileFlowAvatarState,
  resolveMobileFlowSubtitle,
} from './mobileListPresentation';
import { useRunStreamStore } from '../../stores/remoteStores';
import {
  listOrderedPinnedFlowItems,
  listOrderedPinnedRosterItems,
  movePinnedItemInOrder,
  partitionMobileFlows,
  partitionMobileRoster,
} from './rosterLayout';

function makeBot(overrides: Partial<MobileBotSummary> & { id: string; name: string }): MobileBotSummary {
  return {
    id: overrides.id,
    name: overrides.name,
    summary: overrides.summary ?? 'Static bio that must never appear in lists',
    role: overrides.role ?? 'Static role',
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
    goal: overrides.goal ?? 'Static goal paragraph that must never appear in lists',
    groupId: overrides.groupId,
    archived: overrides.archived,
    paused: overrides.paused,
    latestRunStatus: overrides.latestRunStatus,
    latestRunAt: overrides.latestRunAt,
    latestRunId: overrides.latestRunId,
    activeRunStatus: overrides.activeRunStatus,
    activeStepProgress: overrides.activeStepProgress,
    cachedStepCount: overrides.cachedStepCount ?? 3,
    updatedAt: overrides.updatedAt ?? 1000,
  };
}

test('partitionMobileRoster promotes Needs Attention above Pinned with single-instance dedup and decide > fix order', () => {
  const bots: MobileBotSummary[] = [
    makeBot({ id: 'b-pinned-ok', name: 'Pinned OK', lastActivityAt: 5000 }),
    makeBot({ id: 'b-pinned-fix', name: 'Pinned Fix', lastActivityAt: 4000 }),
    makeBot({ id: 'b-regular-decide', name: 'Regular Decide', lastActivityAt: 3000 }),
    makeBot({ id: 'b-regular-ok', name: 'Regular OK', lastActivityAt: 2000 }),
  ];
  const groupChats: MobileGroupChat[] = [
    {
      id: 'g-1',
      version: 1,
      name: 'Ops Group',
      memberBotIds: ['b-pinned-ok'],
      leadBotId: 'b-pinned-ok',
      defaultResponder: 'lead',
      lastActivityAt: 2500,
      updatedAt: 2500,
    },
  ];
  const botGroups: MobileBotGroup[] = [];
  const sidebarPrefs: MobileSidebarPrefs = {
    id: 'default',
    version: 1,
    sortMode: 'recent',
    pins: [
      { kind: 'bot', id: 'b-pinned-fix' },
      { kind: 'bot', id: 'b-pinned-ok' },
    ],
    itemOrder: [],
  };
  const inbox = {
    items: [
      {
        id: 'i-fix',
        group: 'fix',
        kind: 'turn_failed',
        blocking: false,
        title: 'Rate limited',
        summary: 'Retry later',
        createdAt: 9000,
        entity: { kind: 'bot', id: 'b-pinned-fix' },
      },
      {
        id: 'i-decide',
        group: 'decide',
        kind: 'approval',
        blocking: true,
        title: 'Approve shell',
        summary: 'Needs confirmation',
        createdAt: 8000,
        entity: { kind: 'bot', id: 'b-regular-decide' },
      },
    ],
  } as unknown as UnifiedInboxSnapshot;

  const attentionMap = deriveEntityAttentionMap({ inbox, includeFixTier: true });
  const result = partitionMobileRoster({
    bots,
    groupChats,
    botGroups,
    sidebarPrefs,
    attentionMap,
    ownerAccess: true,
  });

  // decide tier sorts ahead of fix tier even if fix is newer
  assert.deepEqual(
    result.pendingEntries.map((e) => `${e.kind}:${e.id}`),
    ['bot:b-regular-decide', 'bot:b-pinned-fix'],
  );
  // Pinned item promoted to pending does NOT duplicate inside pinnedEntries
  assert.deepEqual(
    result.pinnedEntries.map((e) => `${e.kind}:${e.id}`),
    ['bot:b-pinned-ok'],
  );
  // Neither pending nor pinned items appear in regularEntries
  assert.deepEqual(
    result.regularEntries.map((e) => `${e.kind}:${e.id}`),
    ['group:g-1', 'bot:b-regular-ok'],
  );
});

test('partitionMobileFlows orders Needs Attention above Pinned, preserves pinOrder and flowGroups.order', () => {
  const flows: MobileFlowSummary[] = [
    makeFlow({ id: 'f-1', name: 'Flow 1', groupId: 'fg-b' }),
    makeFlow({ id: 'f-2', name: 'Flow 2', groupId: 'fg-a' }),
    makeFlow({ id: 'f-3', name: 'Flow 3' }),
    makeFlow({ id: 'f-4', name: 'Flow 4' }),
  ];
  const flowGroups: MobileFlowGroup[] = [
    { id: 'fg-b', version: 1, name: 'Second', order: 2, createdAt: 1, updatedAt: 1 },
    { id: 'fg-a', version: 1, name: 'First', order: 1, createdAt: 1, updatedAt: 1 },
  ];
  const sidebarPrefs: MobileSidebarPrefs = {
    id: 'default',
    version: 1,
    sortMode: 'recent',
    pins: [
      { kind: 'flow', id: 'f-4' },
      { kind: 'flow', id: 'f-3' },
    ],
    itemOrder: [],
  };
  const inbox = {
    items: [
      {
        id: 'i-f3',
        group: 'fix',
        kind: 'flow_failed',
        blocking: false,
        title: 'Flow step failed',
        summary: 'Exit code 1',
        createdAt: 5000,
        entity: { kind: 'flow', id: 'f-3' },
        runId: 'run-42',
      },
    ],
  } as unknown as UnifiedInboxSnapshot;

  const attentionMap = deriveEntityAttentionMap({ inbox, includeFixTier: true });
  const result = partitionMobileFlows({
    flows,
    flowGroups,
    sidebarPrefs,
    attentionMap,
    ownerAccess: true,
  });

  assert.deepEqual(
    result.pendingFlows.map((f) => f.id),
    ['f-3'],
  );
  // f-3 promoted to pending -> only f-4 stays in pinnedFlows
  assert.deepEqual(
    result.pinnedFlows.map((f) => f.id),
    ['f-4'],
  );
  assert.deepEqual(
    result.groupedSections.map((s) => s.group.id),
    ['fg-a', 'fg-b'],
  );
  assert.deepEqual(
    result.groupedSections.map((s) => s.items.map((f) => f.id)),
    [['f-2'], ['f-1']],
  );
});

test('mobileListPresentation omits static bot bio and maps waiting/error/working/idle subtitles cleanly', () => {
  const bot = makeBot({ id: 'b1', name: 'Helper', summary: 'Should be hidden' });
  const inbox = {
    items: [
      {
        id: 'a1',
        group: 'decide',
        kind: 'ask_user',
        blocking: true,
        title: 'Choose target env',
        summary: 'Staging or Prod?',
        createdAt: 1000,
        entity: { kind: 'bot', id: 'b1' },
      },
      {
        id: 'a2',
        group: 'fix',
        kind: 'turn_failed',
        blocking: false,
        title: 'Network timeout',
        summary: 'Upstream error',
        createdAt: 2000,
        entity: { kind: 'bot', id: 'b2' },
      },
    ],
  } as unknown as UnifiedInboxSnapshot;

  const map = deriveEntityAttentionMap({ inbox, includeFixTier: true });
  const decideEntry = map.get('bot:b1')!;
  const fixEntry = map.get('bot:b2')!;

  assert.equal(formatMobileAttentionChip(decideEntry, 'en'), 'Answer');
  assert.equal(formatMobileAttentionChip(fixEntry, 'zh-CN'), '失败');

  assert.equal(resolveMobileBotAvatarState({ bot, attention: decideEntry, hostOnline: true }), 'waiting');
  assert.equal(resolveMobileBotAvatarState({ bot, attention: fixEntry, hostOnline: true }), 'error');
  assert.equal(
    resolveMobileBotAvatarState({
      bot: { archived: false, unreadCount: 0 },
      hostOnline: true,
    }),
    'idle',
  );

  // D1 = A1: idle bot without lastMessagePreview returns empty string (never static bio)
  assert.equal(
    resolveMobileBotSubtitle({
      avatarState: 'idle',
      lastMessagePreview: undefined,
      language: 'en',
    }),
    '',
  );
  // Idle bot with preview returns preview
  assert.equal(
    resolveMobileBotSubtitle({
      avatarState: 'idle',
      lastMessagePreview: 'Deployment completed.',
      language: 'en',
    }),
    'Deployment completed.',
  );

  // Flow subtitle prioritizes live progress and localized status over static goal
  const flow = makeFlow({
    id: 'f1',
    name: 'Daily Sync',
    goal: 'Should never appear',
    activeRunStatus: 'running',
    activeStepProgress: '2/5',
  });
  const flowState = resolveMobileFlowAvatarState({ flow, hostOnline: true });
  assert.equal(flowState, 'working');
  assert.equal(resolveMobileFlowSubtitle({ flow, avatarState: flowState, language: 'en' }), 'Running step 2/5');
  assert.equal(resolveMobileFlowSubtitle({ flow, avatarState: flowState, language: 'zh-CN' }), '正在执行第 2/5 步');
});

test('activeEntityRuns clears on run settlement / flow overview reconciliation and ignores stale activeRun on settled flows', () => {
  const store = useRunStreamStore.getState();
  store.setActiveEntityRuns([
    { entityKind: 'bot', entityId: 'b1', runId: 'run-b1', status: 'running', hasActiveToolStep: true },
    { entityKind: 'flow', entityId: 'f1', runId: 'run-f1', status: 'running', hasActiveToolStep: true },
    { entityKind: 'group', entityId: 'g1', runId: 'run-g1', status: 'running', hasActiveToolStep: true },
  ]);

  useRunStreamStore.getState().removeActiveEntityRunByRunId('run-b1');
  assert.deepEqual(
    useRunStreamStore.getState().activeEntityRuns.map((r) => r.runId),
    ['run-f1', 'run-g1'],
  );

  useRunStreamStore.getState().reconcileActiveFlowRuns([{ id: 'f1', activeRunStatus: undefined }]);
  assert.deepEqual(
    useRunStreamStore.getState().activeEntityRuns.map((r) => r.runId),
    ['run-g1'],
  );

  useRunStreamStore.getState().removeActiveEntityRunByEntity('group', 'g1');
  assert.equal(useRunStreamStore.getState().activeEntityRuns.length, 0);

  const settledFlow = makeFlow({
    id: 'f1',
    name: 'Daily Sync',
    latestRunId: 'run-f1',
    latestRunStatus: 'succeeded',
    activeRunStatus: undefined,
  });
  assert.equal(
    resolveMobileFlowAvatarState({
      flow: settledFlow,
      activeRun: { entityKind: 'flow', entityId: 'f1', runId: 'run-f1', status: 'running', hasActiveToolStep: true },
      hostOnline: true,
    }),
    'idle',
  );
});

test('listOrderedPinnedRosterItems, listOrderedPinnedFlowItems, and movePinnedItemInOrder preserve cross-scope pins', () => {
  const sidebarPrefs: MobileSidebarPrefs = {
    id: 'owner',
    version: 3,
    sortMode: 'recent',
    pins: [
      { kind: 'bot', id: 'b1' },
      { kind: 'flow', id: 'f1' },
      { kind: 'group', id: 'g1' },
      { kind: 'flow', id: 'f2' },
    ],
    itemOrder: [],
  };
  const roster = partitionMobileRoster({
    bots: [
      makeBot({ id: 'b1', name: 'Bot One' }),
      makeBot({ id: 'b2', name: 'Bot Two' }),
      makeBot({ id: 'b-arch', name: 'Archived Bot', archived: true }),
    ],
    groupChats: [
      {
        id: 'g1',
        version: 1,
        name: 'Team Room',
        memberBotIds: ['b1'],
        leadBotId: 'b1',
        defaultResponder: 'lead',
        updatedAt: 1000,
      },
    ],
    botGroups: [],
    sidebarPrefs: {
      ...sidebarPrefs,
      pins: [...sidebarPrefs.pins, { kind: 'bot', id: 'b-arch' }],
    },
  });

  const pinnedRoster = listOrderedPinnedRosterItems(roster.allEntries, {
    ...sidebarPrefs,
    pins: [...sidebarPrefs.pins, { kind: 'bot', id: 'b-arch' }],
  });
  assert.deepEqual(
    pinnedRoster.map((item) => `${item.kind}:${item.id}`),
    ['bot:b1', 'group:g1'],
  );

  // Moving b1 down below g1 keeps flow pins f1 and f2 intact.
  const nextBotPins = movePinnedItemInOrder(
    sidebarPrefs.pins,
    pinnedRoster.map((item) => ({ kind: item.kind, id: item.id })),
    { kind: 'bot', id: 'b1' },
    'down',
  );
  assert.deepEqual(nextBotPins, [
    { kind: 'flow', id: 'f1' },
    { kind: 'group', id: 'g1' },
    { kind: 'bot', id: 'b1' },
    { kind: 'flow', id: 'f2' },
  ]);

  const pinnedFlows = listOrderedPinnedFlowItems(
    [
      makeFlow({ id: 'f1', name: 'Flow One' }),
      makeFlow({ id: 'f2', name: 'Flow Two' }),
      makeFlow({ id: 'f3', name: 'Archived Flow', archived: true }),
    ],
    sidebarPrefs,
  );
  assert.deepEqual(
    pinnedFlows.map((item) => item.id),
    ['f1', 'f2'],
  );

  // Moving f2 up above f1 keeps bot/group pins intact.
  const nextFlowPins = movePinnedItemInOrder(
    sidebarPrefs.pins,
    pinnedFlows.map((item) => ({ kind: item.kind, id: item.id })),
    { kind: 'flow', id: 'f2' },
    'up',
  );
  assert.deepEqual(nextFlowPins, [
    { kind: 'bot', id: 'b1' },
    { kind: 'flow', id: 'f2' },
    { kind: 'flow', id: 'f1' },
    { kind: 'group', id: 'g1' },
  ]);

  // Moving first item up returns null no-op.
  assert.equal(
    movePinnedItemInOrder(
      sidebarPrefs.pins,
      pinnedFlows.map((item) => ({ kind: item.kind, id: item.id })),
      { kind: 'flow', id: 'f1' },
      'up',
    ),
    null,
  );
});

test('Flow rows show live DAG work and prefer its current step over stale list progress', () => {
  const flow = makeFlow({ id: 'f1', name: 'Archive', activeRunStatus: 'running', activeStepProgress: '1/3' });
  for (const status of ['succeeded', 'skipped', 'cached'] as const) {
    const liveFlowStream = {
      runId: 'r1',
      status: 'running',
      text: '',
      reasoningText: '',
      lastSeq: 3,
      steps: [],
      stepResults: {
        read: { status, required: true },
        archive: { status: 'running' as const, required: true },
      },
    };
    const avatarState = resolveMobileFlowAvatarState({ flow, liveFlowStream });
    assert.equal(avatarState, 'working');
    assert.equal(resolveMobileFlowSubtitle({ flow, avatarState, liveFlowStream, language: 'en' }), 'Running step 2/3');
    const queued = { ...liveFlowStream, status: 'queued' };
    assert.notEqual(resolveMobileFlowAvatarState({ flow, liveFlowStream: queued }), 'working');
    const settled = { ...liveFlowStream, status: 'succeeded' };
    assert.equal(
      resolveMobileFlowSubtitle({ flow, avatarState, liveFlowStream: settled, language: 'en' }),
      'Running step 1/3',
    );
  }
});

test('A running Flow is working before the first tool or DAG event arrives', () => {
  const flow = makeFlow({ id: 'f1', name: 'Archive' });
  const stream = { runId: 'r1', status: 'running', steps: [], text: '', reasoningText: '', lastSeq: 0 };
  assert.equal(resolveMobileFlowAvatarState({ flow, liveFlowStream: stream }), 'working');
  const summary = { entityKind: 'flow' as const, entityId: flow.id, runId: 'r1', status: 'running' as const };
  assert.equal(resolveMobileFlowAvatarState({ flow, activeRun: { ...summary, hasActiveToolStep: false } }), 'working');
  assert.equal(resolveMobileFlowAvatarState({ flow, liveFlowStream: { ...stream, status: 'queued' } }), 'thinking');
  assert.equal(
    resolveMobileFlowAvatarState({ flow, liveFlowStream: { ...stream, status: 'waiting_input' } }),
    'waiting',
  );
});
