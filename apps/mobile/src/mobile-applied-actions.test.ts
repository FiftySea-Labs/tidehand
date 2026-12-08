import assert from 'node:assert/strict';
import test from 'node:test';
import { projectMobileAppliedActions, resolveMobileControlActionIcon } from './features/bots/appliedActionPresentation';
import type { MobileControlActionRecord } from './features/bots/controlAndInsightsStore';

function makeRecord(overrides: Partial<MobileControlActionRecord>): MobileControlActionRecord {
  return {
    id: 'act-1',
    version: 1,
    runId: 'run-1',
    botId: 'bot-1',
    sessionId: 'sess-1',
    kind: 'schedule_create',
    targetId: 'sched-1',
    targetName: 'MCP Probe',
    summary: 'Created schedule "MCP Probe" (once 16:48)',
    afterVersion: 1,
    undone: false,
    createdAt: 1000,
    ...overrides,
  };
}

test('resolveMobileControlActionIcon maps every domain and switches to undo when undone', () => {
  assert.equal(resolveMobileControlActionIcon('schedule', false), 'clock');
  assert.equal(resolveMobileControlActionIcon('memory', false), 'sparkles');
  assert.equal(resolveMobileControlActionIcon('flow', false), 'flows');
  assert.equal(resolveMobileControlActionIcon('bot', false), 'bots');
  assert.equal(resolveMobileControlActionIcon('skill', false), 'layers');
  assert.equal(resolveMobileControlActionIcon('session', false), 'messageSquare');
  assert.equal(resolveMobileControlActionIcon('settings', false), 'settings');
  assert.equal(resolveMobileControlActionIcon('schedule', true), 'undo');
});

test('projectMobileAppliedActions switches between single inline mode and sheet mode while keeping settings_link uncollapsed', () => {
  const single = projectMobileAppliedActions(
    [
      makeRecord({
        id: 'a1',
        kind: 'save_memory',
        targetId: 'm1',
        targetName: '同步策略',
        summary: 'Saved memory "同步策略"',
      }),
      makeRecord({
        id: 'l1',
        kind: 'settings_link',
        targetId: 'browser',
        targetName: 'Browser',
        summary: 'Open Settings · Browser',
      }),
    ],
    'zh-CN',
  );
  assert.equal(single.mode, 'single');
  assert.equal(single.changeActions.length, 1);
  assert.equal(single.linkActions.length, 1);
  assert.equal(single.items[0]?.summaryText, '保存记忆「同步策略」');
  assert.equal(single.items[0]?.icon, 'sparkles');

  const multi = projectMobileAppliedActions(
    [
      makeRecord({
        id: 'a1',
        kind: 'schedule_create',
        targetId: 's1',
        targetName: '一次性自检',
        summary: 'Created schedule "一次性自检" (once 16:48)',
        createdAt: 1000,
      }),
      makeRecord({
        id: 'a2',
        kind: 'schedule_update',
        targetId: 's2',
        targetName: '每日同步',
        summary: 'Updated schedule "每日同步" (daily 02:00)',
        createdAt: 2000,
      }),
      makeRecord({
        id: 'a3',
        kind: 'schedule_set_enabled',
        targetId: 's1',
        targetName: '一次性自检',
        summary: 'Paused schedule "一次性自检"',
        afterVersion: 2,
        createdAt: 3000,
      }),
      makeRecord({
        id: 'a4',
        kind: 'save_memory',
        targetId: 'm1',
        targetName: '走 Notion MCP',
        summary: 'Saved memory "走 Notion MCP"',
        createdAt: 4000,
      }),
    ],
    'zh-CN',
  );
  assert.equal(multi.mode, 'sheet');
  assert.equal(multi.groupSummary.title, '已完成 4 项变更 · 3 项定时任务 · 1 条记忆');
  assert.equal(multi.undoStates.get('a1')?.status, 'blocked_by_newer');
  assert.equal(multi.undoStates.get('a3')?.status, 'undoable');
});
