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

test('CR P0-1 & P1-1: skill bind/unbind, MCP tool toggle, desktop_behavior, rename fallback, fields, and settings_link localize accurately', () => {
  // P0-1: bind_skill / unbind_skill must never invert into Disabled skill
  const legacyBound = makeAction({
    kind: 'skill_settings_update',
    targetId: 'skill-1',
    targetName: 'GitHelper',
    summary: 'Bound skill "GitHelper" to BOT "Dev"',
    summaryMeta: undefined,
  });
  assert.equal(formatControlActionSummary(legacyBound, 'en'), 'Bound skill "GitHelper" to "Dev"');
  assert.equal(formatControlActionSummary(legacyBound, 'zh-CN'), '将技能「GitHelper」绑定到「Dev」');

  const metaUnbound = makeAction({
    kind: 'skill_settings_update',
    targetId: 'skill-1',
    targetName: 'GitHelper',
    summary: 'Unbound skill "GitHelper" from BOT "Dev"',
    summaryMeta: { op: 'unbind', secondaryName: 'Dev' },
  });
  assert.equal(formatControlActionSummary(metaUnbound, 'en'), 'Unbound skill "GitHelper" from "Dev"');
  assert.equal(formatControlActionSummary(metaUnbound, 'zh-CN'), '将技能「GitHelper」从「Dev」解绑');

  // P1-1: desktop_behavior section
  const desktopBehavior = makeAction({
    kind: 'app_settings_update',
    targetId: 'desktop_behavior',
    targetName: 'Desktop Behavior',
    summary: 'Updated desktop behavior',
  });
  assert.equal(formatControlActionSummary(desktopBehavior, 'zh-CN'), '更新设置 · 桌面行为');

  // P1-1: MCP tool toggle
  const mcpToolOff = makeAction({
    kind: 'mcp_settings_update',
    targetId: 'mcp-1',
    targetName: 'Notion · write_page',
    summary: 'Disabled MCP tool "write_page" on "Notion"',
    summaryMeta: { op: 'tool_disabled', enabled: false },
  });
  assert.equal(formatControlActionSummary(mcpToolOff, 'zh-CN'), '停用 MCP 工具「Notion · write_page」');
  assert.equal(formatControlActionSummary(mcpToolOff, 'en'), 'Disabled MCP tool "Notion · write_page"');

  // P1-1: bot_group_manage rename without `from` uses botGroupRenamedTo (not botGroupCreated)
  const renameNoFrom = makeAction({
    kind: 'bot_group_manage',
    targetId: 'grp-1',
    targetName: 'Research',
    summary: 'Renamed BOT group',
    summaryMeta: { op: 'rename' },
  });
  assert.equal(formatControlActionSummary(renameNoFrom, 'zh-CN'), '将助手分组重命名为「Research」');
  assert.equal(formatControlActionSummary(renameNoFrom, 'en'), 'Renamed BOT group to "Research"');

  // P1-1: bot_update field localization
  const botUpdate = makeAction({
    kind: 'bot_update',
    targetId: 'bot-1',
    targetName: '助手A',
    summary: 'Updated BOT "助手A" (name, role)',
    summaryMeta: { op: 'updated', fields: ['name', 'role'] },
  });
  assert.equal(formatControlActionSummary(botUpdate, 'zh-CN'), '更新助手「助手A」· 名称、职责');

  // P1-1: settings_link localization (page & executor inspector, structured & legacy)
  const browserLink = makeAction({
    kind: 'settings_link',
    targetId: 'browser',
    targetName: 'Browser',
    summary: 'Open Settings · Browser',
  });
  assert.equal(formatControlActionSummary(browserLink, 'zh-CN'), '打开设置 · 浏览器');

  const inspectorLink = makeAction({
    kind: 'settings_link',
    targetId: 'inspector:permissions',
    targetName: 'BOT · Permissions & Safety',
    summary: 'Open BOT Inspector · Permissions & Safety',
    summaryMeta: { op: 'executor_inspector', fields: ['bot', 'permissions'] },
  });
  assert.equal(formatControlActionSummary(inspectorLink, 'zh-CN'), '打开助手设置 · 权限与安全');
});

test('CR P0-2: resolveControlActionUndoStates handles shared locks (bot+group_move, desktop_settings) and unsorted createdAt', () => {
  // 1. bot_update + bot_group_manage(move) share bots.version on targetId='bot-1'
  const botUpd = makeAction({
    id: 'b1',
    kind: 'bot_update',
    targetId: 'bot-1',
    createdAt: 1000,
  });
  const botMove = makeAction({
    id: 'b2',
    kind: 'bot_group_manage',
    targetId: 'bot-1',
    summary: 'Moved "Dev" to group "Core"',
    summaryMeta: { op: 'move', secondaryName: 'Core' },
    createdAt: 2000,
  });
  // Intentionally pass in descending order to verify createdAt ASC sorting!
  const botStates = resolveControlActionUndoStates([botMove, botUpd]);
  assert.deepEqual(botStates.get('b1'), { status: 'blocked_by_newer', blockingActionId: 'b2' });
  assert.deepEqual(botStates.get('b2'), { status: 'undoable' });

  // 2. Non-appearance app_settings share desktop_settings:global version lock, while appearance is independent
  const langUpd = makeAction({ id: 's1', kind: 'app_settings_update', targetId: 'language', createdAt: 1000 });
  const appUpd = makeAction({ id: 's2', kind: 'app_settings_update', targetId: 'appearance', createdAt: 1500 });
  const notifUpd = makeAction({ id: 's3', kind: 'app_settings_update', targetId: 'notifications', createdAt: 2000 });
  const settingsStates = resolveControlActionUndoStates([notifUpd, appUpd, langUpd]);
  assert.deepEqual(settingsStates.get('s1'), { status: 'blocked_by_newer', blockingActionId: 's3' });
  assert.deepEqual(settingsStates.get('s2'), { status: 'undoable' });
  assert.deepEqual(settingsStates.get('s3'), { status: 'undoable' });
});
