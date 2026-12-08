import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { resolveDefaultBotAvatar, resolveDefaultFlowAvatar } from '@tidehand/avatar-kit';
import type { Bot } from '../bots/live-types';
import type { Flow } from '../flows/live-types';
import type { Occurrence, Schedule } from './live-types';
import {
  buildCalendarEntityLegend,
  buildCalendarRuleTooltip,
  parseCronTimeSummary,
  resolveCalendarTimeSpec,
  resolveScheduleEntityTone,
  resolveScheduleIssue,
  sortCalendarDayRules,
} from './schedule-calendar-utils';

function makeSchedule(overrides: Partial<Schedule> & { id: string; name: string }): Schedule {
  return {
    version: 1,
    owner: { kind: overrides.mode ?? 'bot', id: overrides.targetId ?? 'bot-1' },
    mode: overrides.mode ?? 'bot',
    targetId: overrides.targetId ?? 'bot-1',
    timeZone: 'Asia/Shanghai',
    frequency: 'daily',
    time: '09:00',
    enabled: true,
    ...overrides,
  };
}

function makeBot(id: string, name: string, tone?: 'coral' | 'cobalt' | 'sage' | 'amber' | 'violet'): Bot {
  return {
    id,
    version: 1,
    name,
    role: 'assistant',
    avatar: tone ? { kind: 'tidekin', shape: 'tide', tone } : undefined,
    archived: false,
    updatedAt: 1,
  };
}

function makeFlow(id: string, name: string, tone?: 'coral' | 'cobalt' | 'sage' | 'teal'): Flow {
  return {
    id,
    version: 1,
    name,
    goal: 'test',
    steps: [],
    inputFields: [],
    output: '',
    completion: '',
    avatar: tone ? { kind: 'symbol', symbol: 'clock', tone } : undefined,
    archived: false,
    updatedAt: 1,
  } as Flow;
}

describe('schedule-calendar-utils', () => {
  it('resolves entity tones from configured Bot/Flow avatars with deterministic fallbacks', () => {
    const bots = new Map<string, Bot>([['bot-alpha', makeBot('bot-alpha', 'Alpha', 'cobalt')]]);
    const flows = new Map<string, Flow>([['flow-sync', makeFlow('flow-sync', 'Read Sync', 'sage')]]);

    assert.equal(resolveScheduleEntityTone({ mode: 'bot', targetId: 'bot-alpha' }, bots, flows), 'cobalt');
    assert.equal(resolveScheduleEntityTone({ mode: 'flow', targetId: 'flow-sync' }, bots, flows), 'sage');

    // Missing entities fall back deterministically to avatar-kit defaults
    assert.equal(
      resolveScheduleEntityTone({ mode: 'bot', targetId: 'bot-missing' }, bots, flows),
      resolveDefaultBotAvatar('bot-missing').tone,
    );
    assert.equal(
      resolveScheduleEntityTone({ mode: 'flow', targetId: 'flow-missing' }, bots, flows),
      resolveDefaultFlowAvatar('flow-missing').tone,
    );
  });

  it('parses cron expressions into accurate compact calendar labels instead of 00:00', () => {
    assert.deepEqual(parseCronTimeSummary('0 9,21 * * *'), {
      kind: 'multi',
      hour: 9,
      minute: 0,
      sortMinutes: 540,
    });
    assert.deepEqual(parseCronTimeSummary('30 8 * * 1-5'), {
      kind: 'single',
      hour: 8,
      minute: 30,
      sortMinutes: 510,
    });
    assert.deepEqual(parseCronTimeSummary('15 * * * *'), {
      kind: 'hourly',
      minute: 15,
      sortMinutes: 1440,
    });
    assert.deepEqual(parseCronTimeSummary('*/15 * * * *'), {
      kind: 'frequent',
      sortMinutes: 1442,
    });
    assert.equal(parseCronTimeSummary('not-a-cron'), undefined);

    const multiCron = makeSchedule({
      id: 's-cron-multi',
      name: '早晚九点播报',
      frequency: 'cron',
      time: '00:00',
      cronExpr: '0 9,21 * * *',
    });
    assert.deepEqual(resolveCalendarTimeSpec(multiCron), {
      kind: 'cron_multi',
      text: '09:00+',
      sortMinutes: 540,
    });

    const hourlyRule = makeSchedule({
      id: 's-hourly',
      name: '每小时巡检',
      frequency: 'hourly',
      time: '00:15',
      minute: 15,
    });
    assert.deepEqual(resolveCalendarTimeSpec(hourlyRule), { kind: 'hourly', sortMinutes: 1440 });

    const interval2h = makeSchedule({
      id: 's-int-2h',
      name: '2小时轮询',
      frequency: 'interval',
      time: '00:00',
      intervalMinutes: 120,
    });
    assert.deepEqual(resolveCalendarTimeSpec(interval2h), {
      kind: 'interval_hours',
      count: 2,
      sortMinutes: 1441,
    });

    const interval30m = makeSchedule({
      id: 's-int-30m',
      name: '30分钟轮询',
      frequency: 'interval',
      time: '00:00',
      intervalMinutes: 30,
    });
    assert.deepEqual(resolveCalendarTimeSpec(interval30m), {
      kind: 'interval_minutes',
      count: 30,
      sortMinutes: 1441,
    });

    const intervalNaN = makeSchedule({
      id: 's-int-nan',
      name: '脏间隔',
      frequency: 'interval',
      time: '00:00',
      intervalMinutes: Number.NaN,
    });
    assert.deepEqual(resolveCalendarTimeSpec(intervalNaN), {
      kind: 'interval_hours',
      count: 1,
      sortMinutes: 1441,
    });
  });

  it('sorts calendar day rules with enabled first, chronological order, frequent after clock-pinned, and paused last', () => {
    const rules = [
      makeSchedule({ id: 'paused-early', name: 'A Paused', time: '01:00', enabled: false }),
      makeSchedule({ id: 'hourly', name: 'Hourly Check', frequency: 'hourly', time: '00:00', enabled: true }),
      makeSchedule({ id: 'cron-9', name: '早晚九点', frequency: 'cron', time: '00:00', cronExpr: '0 9,21 * * *' }),
      makeSchedule({ id: 'daily-2', name: '每日持仓', frequency: 'daily', time: '02:00' }),
      makeSchedule({ id: 'daily-3', name: '微信读书', frequency: 'daily', time: '03:00' }),
    ];

    const sorted = sortCalendarDayRules(rules);
    assert.deepEqual(
      sorted.map((item) => item.id),
      ['daily-2', 'daily-3', 'cron-9', 'hourly', 'paused-early'],
    );
  });

  it('aggregates unique Bot/Flow legend entries sorted by rule count descending', () => {
    const bots = new Map<string, Bot>([
      ['bot-1', makeBot('bot-1', '投研助手', 'cobalt')],
      ['bot-2', makeBot('bot-2', '阅读助手', 'amber')],
    ]);
    const flows = new Map<string, Flow>([['flow-1', makeFlow('flow-1', '微信读书同步', 'sage')]]);

    const rules = [
      makeSchedule({ id: 'r1', name: 'R1', mode: 'bot', targetId: 'bot-1' }),
      makeSchedule({ id: 'r2', name: 'R2', mode: 'bot', targetId: 'bot-1' }),
      makeSchedule({ id: 'r3', name: 'R3', mode: 'flow', targetId: 'flow-1' }),
      makeSchedule({ id: 'r4', name: 'R4', mode: 'bot', targetId: 'bot-2' }),
      makeSchedule({ id: 'r5', name: 'R5', mode: 'bot', targetId: 'bot-1' }),
    ];

    const legend = buildCalendarEntityLegend(rules, bots, flows);
    assert.deepEqual(
      legend.map((entry) => ({ key: entry.key, name: entry.name, tone: entry.tone, count: entry.count })),
      [
        { key: 'bot:bot-1', name: '投研助手', tone: 'cobalt', count: 3 },
        { key: 'flow:flow-1', name: '微信读书同步', tone: 'sage', count: 1 },
        { key: 'bot:bot-2', name: '阅读助手', tone: 'amber', count: 1 },
      ],
    );
  });

  it('summarizes failed/warning occurrences and builds rich tooltips', () => {
    const failedOcc: Occurrence = {
      id: 'occ-1',
      scheduleId: 'r1',
      nominalLocal: '2026-12-08T02:00',
      status: 'claimed',
      runStatus: 'failed',
      reason: 'Timeout',
      runId: 'run-1',
    };
    const issue = resolveScheduleIssue(failedOcc);
    assert.deepEqual(issue, { kind: 'failed', tone: 'danger', reason: 'Timeout', runId: 'run-1' });

    const blockedOcc: Occurrence = {
      id: 'occ-2',
      scheduleId: 'r2',
      nominalLocal: '2026-12-08T03:00',
      status: 'blocked',
      reason: 'Approval required',
    };
    assert.equal(resolveScheduleIssue(blockedOcc)?.tone, 'warning');

    const tooltip = buildCalendarRuleTooltip({
      rule: makeSchedule({ id: 'r1', name: '每日持仓', time: '02:00', timeZone: 'UTC', enabled: false }),
      entityName: '投研助手',
      modeLabel: '助手',
      language: 'zh-CN',
      localTimeZone: 'Asia/Shanghai',
      pausedLabel: '已暂停',
      issueLabel: '最近失败',
      issueReason: 'Timeout',
    });
    assert.ok(tooltip.includes('每日持仓'));
    assert.ok(tooltip.includes('助手 · 投研助手'));
    assert.ok(tooltip.includes('UTC'));
    assert.ok(tooltip.includes('已暂停'));
    assert.ok(tooltip.includes('最近失败: Timeout'));
  });
});
