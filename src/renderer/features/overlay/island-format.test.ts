import assert from 'node:assert/strict';
import test from 'node:test';
import type { OverlayStateSnapshot } from '../../../shared/overlay';
import { routesMatchForQuietSuppression } from '../../../shared/overlay';
import { formatIslandElapsed, resolveCollapsedIslandViewModel } from './island-format';

function baseSnapshot(overrides: Partial<OverlayStateSnapshot> = {}): OverlayStateSnapshot {
  return {
    statusIslandEnabled: true,
    islandPinned: false,
    islandExpanded: false,
    miniDockOpen: false,
    activeHostId: 'local',
    activeRunCount: 0,
    actionableCount: 0,
    activeRunSummaries: [],
    actionableItems: [],
    updatedAt: 1_000,
    ...overrides,
  };
}

test('formatIslandElapsed formats compact tabular durations cleanly', () => {
  assert.equal(formatIslandElapsed(10_000, 10_000), '0:00');
  assert.equal(formatIslandElapsed(10_000, 22_000), '0:12');
  assert.equal(formatIslandElapsed(10_000, 138_000), '2:08');
  assert.equal(formatIslandElapsed(0, 3_600_000), '1h');
  assert.equal(formatIslandElapsed(0, 4_500_000), '1h15m');
});

test('resolveCollapsedIslandViewModel prioritizes high-risk attention, then active run, then completion receipt', () => {
  const highRiskState = baseSnapshot({
    activeRunCount: 2,
    actionableCount: 2,
    activeRunSummaries: [
      {
        runId: 'r1',
        executorKind: 'bot',
        executorId: 'b1',
        executorName: '阿斗',
        detail: '正在查看系统时间',
        startedAt: 1_000,
      },
    ],
    actionableItems: [
      {
        id: 'att:low',
        kind: 'attention_approval',
        title: '请求修改工作区文件',
        riskLevel: 'low',
        route: 'bots/b2/s2',
      },
      {
        id: 'att:high',
        kind: 'attention_approval',
        entity: { kind: 'bot', id: 'b1', name: '阿斗' },
        title: '请求执行终端命令',
        riskLevel: 'high',
        route: 'bots/b1/s1',
      },
    ],
  });

  const vmHigh = resolveCollapsedIslandViewModel(highRiskState, '空闲');
  assert.equal(vmHigh.mode, 'attention');
  assert.equal(vmHigh.tone, 'high');
  assert.equal(vmHigh.entityName, '阿斗');
  assert.equal(vmHigh.detail, '请求执行终端命令');
  assert.equal(vmHigh.attentionBadge, 2);
  assert.equal(vmHigh.extraCount, 2);

  // Single actionable item omits redundant "1" badge.
  const singleAttentionState = baseSnapshot({
    actionableCount: 1,
    actionableItems: [
      {
        id: 'att:only',
        kind: 'attention_approval',
        title: '请求修改工作区文件',
        riskLevel: 'low',
        route: 'bots/b2/s2',
      },
    ],
  });
  const vmSingle = resolveCollapsedIslandViewModel(singleAttentionState, '空闲');
  assert.equal(vmSingle.mode, 'attention');
  assert.equal(vmSingle.attentionBadge, undefined);

  const flowRunState = baseSnapshot({
    activeRunCount: 1,
    activeRunSummaries: [
      {
        runId: 'rf1',
        executorKind: 'flow',
        executorId: 'f1',
        executorName: '夜间发布',
        detail: '运行集成测试',
        progressMode: 'determinate',
        stepCompleted: 2,
        stepTotal: 5,
        startedAt: 1_000,
      },
    ],
  });

  const vmFlow = resolveCollapsedIslandViewModel(flowRunState, '空闲');
  assert.equal(vmFlow.mode, 'run');
  assert.equal(vmFlow.progressRatio, '2/5');
  assert.equal(vmFlow.progressPercent, 40);
  assert.equal(vmFlow.startedAt, undefined);
  assert.equal(vmFlow.extraCount, undefined);

  const completionState = baseSnapshot({
    recentCompletion: {
      runId: 'r1',
      status: 'completed',
      identity: { kind: 'bot', id: 'b1', name: '阿斗' },
      detail: '回复已就绪',
      route: 'bots/b1/s1',
      endedAt: 5_000,
    },
  });

  const vmDone = resolveCollapsedIslandViewModel(completionState, '空闲');
  assert.equal(vmDone.mode, 'completion');
  assert.equal(vmDone.tone, 'completed');
  assert.equal(vmDone.entityName, '阿斗');
  assert.equal(vmDone.detail, '回复已就绪');
});

test('routesMatchForQuietSuppression matches same BOT/Group/Flow routes without false positives', () => {
  assert.equal(routesMatchForQuietSuppression('bots/b1/s1', 'bots/b1/s1'), true);
  assert.equal(routesMatchForQuietSuppression('bots/b1', 'bots/b1/s1'), true);
  assert.equal(routesMatchForQuietSuppression('bots/b1/s2', 'bots/b1/s1'), false);
  assert.equal(routesMatchForQuietSuppression('bots/b2/s1', 'bots/b1/s1'), false);
  assert.equal(routesMatchForQuietSuppression('flows/f1', 'flows/f1/runs/r9'), true);
  assert.equal(routesMatchForQuietSuppression('groups/g1/s1', 'groups/g1/s1'), true);
  assert.equal(routesMatchForQuietSuppression('inbox', 'bots/b1/s1'), false);
});
