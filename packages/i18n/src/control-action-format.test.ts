import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatControlActionGroupSummary,
  formatControlActionSummary,
  partitionControlActions,
  resolveControlActionDomain,
  resolveControlActionUndoStates,
  type ControlActionFormattable,
} from './control-action-format';

function makeAction(overrides: Partial<ControlActionFormattable>): ControlActionFormattable {
  return {
    id: 'act-1',
    kind: 'schedule_create',
    targetId: 'sched-1',
    targetName: 'Morning check',
    summary: 'Created schedule "Morning check" (daily 08:30)',
    undone: false,
    createdAt: 1000,
    afterVersion: 1,
    ...overrides,
  };
}

test('resolveControlActionDomain maps all control action domains accurately', () => {
  assert.equal(resolveControlActionDomain('schedule_create'), 'schedule');
  assert.equal(resolveControlActionDomain('schedule_update'), 'schedule');
  assert.equal(resolveControlActionDomain('schedule_set_enabled'), 'schedule');
  assert.equal(resolveControlActionDomain('save_memory'), 'memory');
  assert.equal(resolveControlActionDomain('forget_memory'), 'memory');
  assert.equal(resolveControlActionDomain('create_flow'), 'flow');
  assert.equal(resolveControlActionDomain('flow_update'), 'flow');
  assert.equal(resolveControlActionDomain('delete_flow'), 'flow');
  assert.equal(resolveControlActionDomain('bot_create'), 'bot');
  assert.equal(resolveControlActionDomain('bot_settings_update'), 'bot');
  assert.equal(resolveControlActionDomain('skill_settings_update'), 'skill');
  assert.equal(resolveControlActionDomain('session_rename'), 'session');
  assert.equal(resolveControlActionDomain('app_settings_update'), 'settings');
  assert.equal(resolveControlActionDomain('settings_link'), 'settings');
});

test('partitionControlActions keeps settings_link outside collapsible changeActions', () => {
  const actions = [
    makeAction({ id: 'a1', kind: 'schedule_create' }),
    makeAction({ id: 'l1', kind: 'settings_link', targetId: 'browser' }),
    makeAction({ id: 'a2', kind: 'save_memory', targetId: 'mem-1' }),
  ];
  const { changeActions, linkActions } = partitionControlActions(actions);
  assert.deepEqual(
    changeActions.map((a) => a.id),
    ['a1', 'a2'],
  );
  assert.deepEqual(
    linkActions.map((a) => a.id),
    ['l1'],
  );
});

test('resolveControlActionUndoStates blocks older same-target actions until newer ones are undone', () => {
  const created = makeAction({ id: 'a1', kind: 'schedule_create', targetId: 's1', undone: false });
  const other = makeAction({ id: 'a2', kind: 'schedule_update', targetId: 's2', undone: false });
  const paused = makeAction({ id: 'a3', kind: 'schedule_set_enabled', targetId: 's1', undone: false });
  const memory = makeAction({ id: 'a4', kind: 'save_memory', targetId: 'm1', undone: false });

  const statesBefore = resolveControlActionUndoStates([created, other, paused, memory]);
  assert.deepEqual(statesBefore.get('a1'), { status: 'blocked_by_newer', blockingActionId: 'a3' });
  assert.deepEqual(statesBefore.get('a2'), { status: 'undoable' });
  assert.deepEqual(statesBefore.get('a3'), { status: 'undoable' });
  assert.deepEqual(statesBefore.get('a4'), { status: 'undoable' });

  // Once the newer pause is undone, the earlier create unlocks automatically.
  const statesAfter = resolveControlActionUndoStates([created, other, { ...paused, undone: true }, memory]);
  assert.deepEqual(statesAfter.get('a1'), { status: 'undoable' });
  assert.deepEqual(statesAfter.get('a3'), { status: 'undone' });
});

test('formatControlActionSummary localizes structured summaryMeta in en and zh-CN', () => {
  const schedCreate = makeAction({
    kind: 'schedule_create',
    targetName: 'MCP Probe',
    summaryMeta: { op: 'created', schedule: { frequency: 'once', time: '16:48' } },
  });
  assert.equal(formatControlActionSummary(schedCreate, 'en'), 'Created schedule "MCP Probe" · Once at 16:48');
  assert.equal(formatControlActionSummary(schedCreate, 'zh-CN'), '新建定时任务「MCP Probe」· 一次性 16:48');

  const schedDaily = makeAction({
    kind: 'schedule_update',
    targetName: 'Holdings Sync',
    summaryMeta: { op: 'updated', schedule: { frequency: 'daily', time: '02:00' } },
  });
  assert.equal(formatControlActionSummary(schedDaily, 'en'), 'Updated schedule "Holdings Sync" · Daily at 02:00');
  assert.equal(formatControlActionSummary(schedDaily, 'zh-CN'), '更新定时任务「Holdings Sync」· 每天 02:00');

  const schedPaused = makeAction({
    kind: 'schedule_set_enabled',
    targetName: 'MCP Probe',
    summaryMeta: { op: 'paused', enabled: false },
  });
  assert.equal(formatControlActionSummary(schedPaused, 'zh-CN'), '暂停定时任务「MCP Probe」');

  const memSaved = makeAction({
    kind: 'save_memory',
    targetName: 'Uses Notion MCP path',
    summaryMeta: { op: 'created' },
  });
  assert.equal(formatControlActionSummary(memSaved, 'en'), 'Saved memory "Uses Notion MCP path"');
  assert.equal(formatControlActionSummary(memSaved, 'zh-CN'), '保存记忆「Uses Notion MCP path」');
});

test('formatControlActionSummary gracefully localizes legacy records without summaryMeta', () => {
  const legacyOnce = makeAction({
    kind: 'schedule_create',
    targetName: '一次性自检：无人值守 MCP 写权限探针',
    summary: 'Created schedule "一次性自检：无人值守 MCP 写权限探针" (once 16:48)',
    summaryMeta: undefined,
  });
  assert.equal(
    formatControlActionSummary(legacyOnce, 'zh-CN'),
    '新建定时任务「一次性自检：无人值守 MCP 写权限探针」· 一次性 16:48',
  );

  const legacyDaily = makeAction({
    kind: 'schedule_update',
    targetName: '每日持仓与关注同步',
    summary: 'Updated schedule "每日持仓与关注同步" (daily 02:00)',
    summaryMeta: undefined,
  });
  assert.equal(formatControlActionSummary(legacyDaily, 'zh-CN'), '更新定时任务「每日持仓与关注同步」· 每天 02:00');

  const legacyPaused = makeAction({
    kind: 'schedule_set_enabled',
    targetName: '一次性自检：无人值守 MCP 写权限探针',
    summary: 'Paused schedule "一次性自检：无人值守 MCP 写权限探针"',
    summaryMeta: undefined,
  });
  assert.equal(
    formatControlActionSummary(legacyPaused, 'zh-CN'),
    '暂停定时任务「一次性自检：无人值守 MCP 写权限探针」',
  );

  const legacyMemory = makeAction({
    kind: 'save_memory',
    targetName: '每日持仓与关注同步自 2026-12-08 起走 Notion MCP 路径',
    summary: 'Saved memory "每日持仓与关注同步自 2026-12-08 起走 Notion MCP 路径"',
    summaryMeta: undefined,
  });
  assert.equal(
    formatControlActionSummary(legacyMemory, 'zh-CN'),
    '保存记忆「每日持仓与关注同步自 2026-12-08 起走 Notion MCP 路径」',
  );
});

test('formatControlActionGroupSummary formats multi-domain, single-domain, partial, and all-undone states', () => {
  const multi = [
    makeAction({ id: '1', kind: 'schedule_create', undone: false }),
    makeAction({ id: '2', kind: 'schedule_update', undone: false }),
    makeAction({ id: '3', kind: 'schedule_set_enabled', undone: false }),
    makeAction({ id: '4', kind: 'save_memory', undone: false }),
  ];

  assert.equal(formatControlActionGroupSummary(multi, 'zh-CN').title, '已完成 4 项变更 · 3 项定时任务 · 1 条记忆');
  assert.equal(formatControlActionGroupSummary(multi, 'en').title, '4 changes applied · 3 schedules · 1 memory');

  const partial = multi.map((a, idx) => (idx === 2 ? { ...a, undone: true } : a));
  assert.equal(
    formatControlActionGroupSummary(partial, 'zh-CN').title,
    '4 项变更 · 3 项定时任务 · 1 条记忆 · 已撤销 1/4',
  );
  assert.equal(formatControlActionGroupSummary(partial, 'en').title, '4 changes · 3 schedules · 1 memory · 1/4 undone');

  const allUndone = multi.map((a) => ({ ...a, undone: true }));
  assert.equal(formatControlActionGroupSummary(allUndone, 'zh-CN').title, '已撤销全部 4 项变更');
  assert.equal(formatControlActionGroupSummary(allUndone, 'en').title, 'All 4 changes undone');

  const singleDomain = multi.slice(0, 3);
  assert.equal(formatControlActionGroupSummary(singleDomain, 'zh-CN').title, '已完成 3 项定时任务变更');
  assert.equal(formatControlActionGroupSummary(singleDomain, 'en').title, '3 schedule changes applied');
});
