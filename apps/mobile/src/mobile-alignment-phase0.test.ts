import assert from 'node:assert/strict';
import test from 'node:test';
import type { RemoteRpcClient, RemoteTopic } from '@tidehand/remote-protocol';
import { createBotChatController } from './features/bots/botChatStore';
import { resolveMobileSettingsTarget } from './features/bots/controlAndInsightsStore';
import { createFlowController, normalizeMobileFlow } from './features/flows/flowStore';
import { moveRosterItemInOrder, partitionMobileRoster } from './features/groups/rosterLayout';

type TopicEventArg = Parameters<Parameters<RemoteRpcClient['onTopicEvent']>[0]>[0];

function createMockRpc(handlers: Record<string, (input: Record<string, unknown>) => unknown>) {
  const listeners = new Set<(ev: TopicEventArg) => void>();
  const calls: Array<{ method: string; input: Record<string, unknown> }> = [];
  const client = {
    async invoke<T>(method: string, input: Record<string, unknown>) {
      calls.push({ method, input });
      const fn = handlers[method];
      if (!fn) throw new Error(`Unhandled mock RPC: ${method}`);
      return fn(input) as T;
    },
    async subscribe(topics: RemoteTopic[]) {
      return { topics };
    },
    async unsubscribe(topics: RemoteTopic[]) {
      return { topics };
    },
    onTopicEvent(listener: (ev: TopicEventArg) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  } as unknown as RemoteRpcClient;
  return {
    client,
    calls,
    emit(ev: TopicEventArg) {
      for (const fn of listeners) fn(ev);
    },
  };
}

test('partitionMobileRoster respects recent/manual sort modes, pin order, and non-owner empty group hiding (BUG-5)', () => {
  const bots = [
    { id: 'b1', name: 'Alpha', updatedAt: 100, groupId: 'g1' },
    { id: 'b2', name: 'Beta', updatedAt: 300, groupId: 'g1' },
    { id: 'b3', name: 'Gamma', updatedAt: 200 },
  ];
  const groupChats = [
    {
      id: 'gc1',
      version: 1,
      name: 'Release Room',
      memberBotIds: ['b1', 'b2'],
      leadBotId: 'b1',
      defaultResponder: 'lead' as const,
      lastActivityAt: 400,
    },
  ];
  const botGroups = [
    { id: 'g2', version: 1, name: 'Empty Group', order: 1 },
    { id: 'g1', version: 1, name: 'Engineering', order: 0 },
  ];

  // Recent mode + pin order
  const recentOwner = partitionMobileRoster({
    bots,
    groupChats,
    botGroups,
    sidebarPrefs: {
      id: 'owner',
      version: 1,
      sortMode: 'recent',
      pins: [
        { kind: 'group', id: 'gc1' },
        { kind: 'bot', id: 'b3' },
      ],
      itemOrder: [],
    },
    ownerAccess: true,
  });

  assert.deepEqual(
    recentOwner.pinnedEntries.map((e) => `${e.kind}:${e.id}`),
    ['group:gc1', 'bot:b3'],
  );
  assert.deepEqual(
    recentOwner.groupedSections.map((g) => g.group.id),
    ['g1', 'g2'],
  );
  // Beta (300) comes before Alpha (100) in recent mode
  assert.deepEqual(
    recentOwner.groupedSections[0]?.items.map((e) => e.id),
    ['b2', 'b1'],
  );

  // Non-owner hides empty groups
  const nonOwner = partitionMobileRoster({
    bots,
    groupChats,
    botGroups,
    sidebarPrefs: { id: 'member:1', version: 1, sortMode: 'recent', pins: [], itemOrder: [] },
    ownerAccess: false,
  });
  assert.deepEqual(
    nonOwner.groupedSections.map((g) => g.group.id),
    ['g1'],
  );

  // Manual mode obeys itemOrder and supports shifting
  const manualPrefs = {
    id: 'owner',
    version: 2,
    sortMode: 'manual' as const,
    pins: [],
    itemOrder: [
      { kind: 'bot' as const, id: 'b3' },
      { kind: 'bot' as const, id: 'b1' },
      { kind: 'bot' as const, id: 'b2' },
    ],
  };
  const manual = partitionMobileRoster({
    bots,
    groupChats: [],
    botGroups: [],
    sidebarPrefs: manualPrefs,
    ownerAccess: true,
  });
  assert.deepEqual(
    manual.regularEntries.map((e) => e.id),
    ['b3', 'b1', 'b2'],
  );

  const moved = moveRosterItemInOrder(manual.regularEntries, manualPrefs, { kind: 'bot', id: 'b2' }, 'up');
  assert.deepEqual(
    moved.map((r) => r.id),
    ['b3', 'b2', 'b1'],
  );
});

test('flowStore normalizes Desktop flow inputs, coerces payload on startFlow, and queries version/occurrences (BUG-1)', async () => {
  const rawFlow = {
    id: 'flow_1',
    version: 3,
    name: 'Weekly Digest',
    goal: 'Summarize commits',
    outputMode: 'table',
    steps: [{ id: 's1', instruction: 'Collect git log' }],
    inputFields: [
      { name: 'days', label: 'Days', type: 'number', required: true, defaultValue: 7 },
      { name: 'notes', type: 'textarea' },
      { name: 'scopes', type: 'select', multiple: true, options: ['web', 'mobile'] },
      { name: 'extra', type: 'json' },
    ],
    inputPresets: [{ id: 'p1', name: 'Last 14d', values: { days: 14 } }],
  };

  const normalized = normalizeMobileFlow(rawFlow);
  assert.ok(normalized);
  assert.equal(normalized.outputMode, 'table');
  assert.equal(normalized.steps?.length, 1);
  assert.equal(normalized.inputFields?.[0]?.name, 'days');
  assert.equal(normalized.inputFields?.[0]?.key, 'days');
  assert.equal(normalized.inputPresets?.[0]?.name, 'Last 14d');

  const mock = createMockRpc({
    'flows.start': (input) => ({ runId: 'run_99', echo: input }),
    'flows.version': () => ({ ...rawFlow, version: 2, goal: 'Old goal v2' }),
    'schedules.occurrences': () => [
      { id: 'occ_1', scheduleId: 'sch_1', scheduledAt: 1700000000000, status: 'claimed', runId: 'run_5' },
    ],
  });

  const ctrl = createFlowController(mock.client);
  const started = await ctrl.startFlow({
    flowId: 'flow_1',
    fields: normalized.inputFields,
    input: { days: '14', notes: 'Focus mobile', scopes: ['mobile'], extra: '{"team":"core"}' },
  });
  assert.equal(started.runId, 'run_99');

  const startCall = mock.calls.find((c) => c.method === 'flows.start');
  assert.deepEqual(startCall?.input.input, {
    days: 14,
    notes: 'Focus mobile',
    scopes: ['mobile'],
    extra: { team: 'core' },
  });

  const v2 = await ctrl.getFlowVersion('flow_1', 2);
  assert.equal(v2?.version, 2);
  assert.equal(v2?.goal, 'Old goal v2');

  const occs = await ctrl.listScheduleOccurrences('sch_1', 10);
  assert.equal(occs.length, 1);
  assert.equal(occs[0]?.status, 'claimed');
});

test('resolveMobileSettingsTarget maps mobile-supported settings to exact sub-routes and marks host-only pages (BUG-6)', () => {
  assert.deepEqual(resolveMobileSettingsTarget('settings/overview'), {
    kind: 'mobile_settings',
    route: '/(tabs)/settings',
  });
  assert.deepEqual(resolveMobileSettingsTarget('settings/appearance?target=appearance.reduceMotion'), {
    kind: 'mobile_settings',
    route: '/settings/appearance',
  });
  assert.deepEqual(resolveMobileSettingsTarget('/settings/general?target=general.language'), {
    kind: 'mobile_settings',
    route: '/(tabs)/settings',
  });
  assert.deepEqual(resolveMobileSettingsTarget('settings/notifications'), {
    kind: 'mobile_settings',
    route: '/settings/notifications',
  });
  assert.deepEqual(resolveMobileSettingsTarget('settings/remote'), {
    kind: 'mobile_settings',
    route: '/settings/host',
  });
  assert.deepEqual(resolveMobileSettingsTarget('settings/usage'), {
    kind: 'mobile_settings',
    route: '/settings/usage',
  });
  assert.deepEqual(resolveMobileSettingsTarget('settings/mcp'), {
    kind: 'mobile_settings',
    route: '/settings/capabilities',
    initialTab: 'mcp',
  });
  assert.deepEqual(resolveMobileSettingsTarget('settings/updates'), {
    kind: 'mobile_settings',
    route: '/settings/updates',
  });
  assert.deepEqual(resolveMobileSettingsTarget('settings/diagnostics'), {
    kind: 'mobile_settings',
    route: '/settings/diagnostics',
  });
  assert.deepEqual(resolveMobileSettingsTarget('settings/models?focus=conn-1&action=focus_credential'), {
    kind: 'desktop_only',
    page: 'models',
  });
  assert.deepEqual(resolveMobileSettingsTarget('settings/permissions'), {
    kind: 'desktop_only',
    page: 'permissions',
  });
  assert.equal(resolveMobileSettingsTarget('not-a-settings-path'), null);
});

test('botChatController accumulates concurrent group member run streams independently (BUG-2)', () => {
  const mock = createMockRpc({});
  const ctrl = createBotChatController(mock.client);

  mock.emit({ kind: 'topic.event', topic: 'run:grp_r1', type: 'delta', seq: 1, payload: { text: 'Hello from A' } });
  mock.emit({ kind: 'topic.event', topic: 'run:grp_r2', type: 'delta', seq: 1, payload: { text: 'Hello from B' } });
  mock.emit({
    kind: 'topic.event',
    topic: 'run:grp_r1',
    type: 'step',
    seq: 2,
    payload: { id: 'st1', title: 'Read file', status: 'done' },
  });
  mock.emit({ kind: 'topic.event', topic: 'run:grp_r2', type: 'settled', seq: 2, payload: { status: 'succeeded' } });

  assert.equal(ctrl.getActiveRun('grp_r1')?.text, 'Hello from A');
  assert.equal(ctrl.getActiveRun('grp_r1')?.steps.length, 1);
  assert.equal(ctrl.getActiveRun('grp_r1')?.status, 'running');
  assert.equal(ctrl.getActiveRun('grp_r2')?.text, 'Hello from B');
  assert.equal(ctrl.getActiveRun('grp_r2')?.status, 'succeeded');
  ctrl.dispose();
});
