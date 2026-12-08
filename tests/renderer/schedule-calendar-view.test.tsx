import { createSignal } from 'solid-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Bot } from '../../src/renderer/features/bots/live-types';
import type { Flow } from '../../src/renderer/features/flows/live-types';
import type { Occurrence, Schedule } from '../../src/renderer/features/operations/live-types';
import { ScheduleCalendarView } from '../../src/renderer/features/operations/ScheduleCalendarView';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

function makeBot(id: string, name: string, tone: 'coral' | 'cobalt' | 'sage' | 'amber' | 'violet'): Bot {
  return {
    id,
    version: 1,
    name,
    role: 'assistant',
    avatar: { kind: 'tidekin', shape: 'tide', tone },
    archived: false,
    updatedAt: 1,
  };
}

function makeFlow(id: string, name: string, tone: 'teal' | 'sage' | 'rose'): Flow {
  return {
    id,
    version: 1,
    name,
    goal: 'flow',
    steps: [],
    inputFields: [],
    output: '',
    completion: '',
    avatar: { kind: 'symbol', symbol: 'clock', tone },
    archived: false,
    updatedAt: 1,
  } as Flow;
}

function makeRule(overrides: Partial<Schedule> & { id: string; name: string }): Schedule {
  return {
    version: 1,
    owner: { kind: overrides.mode ?? 'bot', id: overrides.targetId ?? 'bot-a' },
    mode: overrides.mode ?? 'bot',
    targetId: overrides.targetId ?? 'bot-a',
    timeZone: 'Asia/Shanghai',
    frequency: 'daily',
    time: '09:00',
    enabled: true,
    ...overrides,
  };
}

describe('ScheduleCalendarView', () => {
  const views: RenderedView[] = [];

  afterEach(() => {
    while (views.length > 0) {
      views.pop()?.unmount();
    }
    document.querySelectorAll('[data-anchored-menu-portal]').forEach((node) => {
      node.remove();
    });
  });

  it('color-codes pills by target Bot/Flow tone, highlights issues/paused/once, filters by legend, and opens accessible +N dialog popover', async () => {
    const bots = new Map<string, Bot>([
      ['bot-a', makeBot('bot-a', '投研助手', 'cobalt')],
      ['bot-b', makeBot('bot-b', '资讯助手', 'coral')],
    ]);
    const flows = new Map<string, Flow>([['flow-a', makeFlow('flow-a', '微信读书同步', 'sage')]]);

    const today = new Date();
    const todayIso = [
      today.getFullYear(),
      String(today.getMonth() + 1).padStart(2, '0'),
      String(today.getDate()).padStart(2, '0'),
    ].join('-');

    const rules: Schedule[] = [
      makeRule({ id: 'r1', name: '每日持仓', mode: 'bot', targetId: 'bot-a', time: '02:00', timeZone: 'UTC' }),
      makeRule({ id: 'r2', name: '微信读书', mode: 'flow', targetId: 'flow-a', time: '03:00' }),
      makeRule({
        id: 'r3',
        name: '早晚九点播报',
        mode: 'bot',
        targetId: 'bot-b',
        frequency: 'cron',
        time: '00:00',
        cronExpr: '0 9,21 * * *',
      }),
      makeRule({
        id: 'r4',
        name: '临时复盘',
        mode: 'bot',
        targetId: 'bot-a',
        frequency: 'once',
        date: todayIso,
        time: '15:00',
      }),
      makeRule({
        id: 'r5',
        name: '已暂停任务',
        mode: 'bot',
        targetId: 'bot-b',
        time: '01:00',
        enabled: false,
      }),
    ];

    const latestBySchedule = new Map<string, Occurrence>([
      [
        'r1',
        {
          id: 'occ-1',
          scheduleId: 'r1',
          nominalLocal: `${todayIso}T02:00`,
          status: 'claimed',
          runStatus: 'failed',
          reason: 'Network timeout',
        },
      ],
    ]);

    const onQuickAddDate = vi.fn();

    const view = renderWithProviders(
      () => (
        <ScheduleCalendarView
          rules={rules}
          botsById={bots}
          flowsById={flows}
          latestBySchedule={latestBySchedule}
          localTimeZone="Asia/Shanghai"
          onQuickAddDate={onQuickAddDate}
        />
      ),
      { language: 'zh-CN' },
    );
    views.push(view);
    await flushUi();

    // WAI-ARIA 1.2 grid structure: 1 header row + 6 week rows = 7 rows
    const grid = view.container.querySelector('[role="grid"]');
    expect(grid).not.toBeNull();
    const rows = grid!.querySelectorAll(':scope > [role="row"]');
    expect(rows).toHaveLength(7);
    expect(rows[0].querySelectorAll('[role="columnheader"]')).toHaveLength(7);
    expect(rows[1].querySelectorAll('[role="gridcell"]')).toHaveLength(7);

    const todayCell = view.container.querySelector<HTMLElement>('.schedule-cal-cell.is-today');
    expect(todayCell).not.toBeNull();

    // Top 3 pills on today should be ordered: 02:00 (cobalt + danger), 03:00 (sage), 09:00+ (coral)
    const todayPills = [...todayCell!.querySelectorAll<HTMLAnchorElement>('.schedule-cal-pill')];
    expect(todayPills).toHaveLength(3);
    expect(todayPills[0].dataset.tone).toBe('cobalt');
    expect(todayPills[0].classList.contains('has-danger')).toBe(true);
    expect(todayPills[0].querySelector('.schedule-cal-issue-dot.is-danger')).not.toBeNull();
    expect(todayPills[0].querySelector('.schedule-cal-time')?.textContent).toBe('02:00');

    expect(todayPills[1].dataset.tone).toBe('sage');
    expect(todayPills[2].dataset.tone).toBe('coral');
    expect(todayPills[2].querySelector('.schedule-cal-time')?.textContent).toBe('09:00+');

    // +2 overflow button opens L3 dialog popover listing all 5 sorted rules including once, foreign tz & paused
    const moreBtn = todayCell!.querySelector<HTMLButtonElement>('.schedule-cal-more');
    expect(moreBtn?.textContent).toBe('+2');
    moreBtn!.click();
    await flushUi();

    const popover = document.querySelector<HTMLElement>('.schedule-cal-day-popover');
    expect(popover).not.toBeNull();
    expect(popover!.getAttribute('role')).toBe('dialog');
    const dayRows = [...popover!.querySelectorAll<HTMLAnchorElement>('.schedule-cal-day-row')];
    expect(dayRows).toHaveLength(5);
    expect(dayRows[0].textContent).toContain('UTC');
    expect(dayRows[0].title).toContain('Network timeout');
    expect(dayRows[3].querySelector('.schedule-cal-once')).not.toBeNull();
    expect(dayRows[4].classList.contains('is-paused')).toBe(true);

    // Pressing Escape dismisses the popover and returns focus to the trigger button
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flushUi();
    expect(document.querySelector('.schedule-cal-day-popover')).toBeNull();
    expect(document.activeElement).toBe(moreBtn);

    // Clicking the Flow legend chip filters calendar cells to only Flow rules
    const legendBtns = [...view.container.querySelectorAll<HTMLButtonElement>('.schedule-cal-legend-item')];
    const flowBtn = legendBtns.find((btn) => btn.textContent?.includes('微信读书同步'));
    expect(flowBtn).toBeDefined();
    flowBtn!.click();
    await flushUi();

    const filteredTodayCell = view.container.querySelector<HTMLElement>('.schedule-cal-cell.is-today');
    const filteredTodayPills = [...filteredTodayCell!.querySelectorAll<HTMLAnchorElement>('.schedule-cal-pill')];
    expect(filteredTodayPills).toHaveLength(1);
    expect(filteredTodayPills[0].dataset.tone).toBe('sage');

    // Hover quick-add button emits the clicked cell's ISO date
    const addBtn = filteredTodayCell!.querySelector<HTMLButtonElement>('.schedule-cal-cell-add');
    addBtn!.click();
    expect(onQuickAddDate).toHaveBeenCalledWith(todayIso);
  });

  it('clears entity filter permanently on upstream mode switch, handles >6 legend collapse, missing targets, and month stepping', async () => {
    const bots = new Map<string, Bot>([
      ['b1', makeBot('b1', '助手1', 'cobalt')],
      ['b2', makeBot('b2', '助手2', 'coral')],
      ['b3', makeBot('b3', '助手3', 'sage')],
      ['b4', makeBot('b4', '助手4', 'amber')],
      ['b5', makeBot('b5', '助手5', 'violet')],
    ]);
    const flows = new Map<string, Flow>([['f1', makeFlow('f1', '流程1', 'teal')]]);

    // 7 unique entities (including 1 missing bot target 'b-missing') -> triggers legend overflow (+1)
    const allRules: Schedule[] = [
      makeRule({ id: 'r1', name: '任务1', mode: 'bot', targetId: 'b1', time: '01:00' }),
      makeRule({ id: 'r2', name: '任务2', mode: 'bot', targetId: 'b2', time: '02:00' }),
      makeRule({ id: 'r3', name: '任务3', mode: 'bot', targetId: 'b3', time: '03:00' }),
      makeRule({ id: 'r4', name: '任务4', mode: 'bot', targetId: 'b4', time: '04:00' }),
      makeRule({ id: 'r5', name: '任务5', mode: 'bot', targetId: 'b5', time: '05:00' }),
      makeRule({ id: 'r6', name: '任务6', mode: 'flow', targetId: 'f1', time: '06:00' }),
      makeRule({ id: 'r7', name: '缺失目标任务', mode: 'bot', targetId: 'b-missing', time: '07:00' }),
    ];

    const [activeRules, setActiveRules] = createSignal<Schedule[]>(allRules);

    const view = renderWithProviders(
      () => (
        <ScheduleCalendarView
          rules={activeRules()}
          botsById={bots}
          flowsById={flows}
          latestBySchedule={new Map()}
          localTimeZone="Asia/Shanghai"
          onQuickAddDate={() => {}}
        />
      ),
      { language: 'zh-CN' },
    );
    views.push(view);
    await flushUi();

    // Collapsed legend shows 6 entities + "+1" toggle button
    expect(view.container.querySelectorAll('.schedule-cal-legend-item')).toHaveLength(6);
    const expandBtn = view.container.querySelector<HTMLButtonElement>('.schedule-cal-legend-toggle');
    expect(expandBtn?.textContent).toContain('+1');
    expandBtn!.click();
    await flushUi();
    expect(view.container.querySelectorAll('.schedule-cal-legend-item')).toHaveLength(7);

    // Select the 7th entity ('b-missing'), collapse legend -> selected entity stays visible!
    const missingBtn = [...view.container.querySelectorAll<HTMLButtonElement>('.schedule-cal-legend-item')].find(
      (btn) => btn.textContent?.includes('b-missing'),
    );
    expect(missingBtn).toBeDefined();
    missingBtn!.click();
    await flushUi();
    view.container.querySelector<HTMLButtonElement>('.schedule-cal-legend-toggle')!.click();
    await flushUi();
    const visibleAfterCollapse = [...view.container.querySelectorAll<HTMLButtonElement>('.schedule-cal-legend-item')];
    expect(visibleAfterCollapse.some((btn) => btn.textContent?.includes('b-missing'))).toBe(true);

    // Simulate switching top mode filter to Flow only, then back to All:
    // the previous Bot entity selection MUST NOT ghost-resurrect!
    setActiveRules(allRules.filter((r) => r.mode === 'flow'));
    await flushUi();
    setActiveRules(allRules);
    await flushUi();

    const todayPillsAfterReturn = view.container.querySelectorAll('.schedule-cal-cell.is-today .schedule-cal-pill');
    expect(todayPillsAfterReturn).toHaveLength(3);
    expect(view.container.querySelector('.schedule-cal-legend-item.is-active')).toBeNull();

    // Open +N popover on today and verify missing target falls back safely to fallback avatar
    view.container.querySelector<HTMLButtonElement>('.schedule-cal-cell.is-today .schedule-cal-more')!.click();
    await flushUi();
    expect(document.querySelector('.schedule-cal-day-popover .schedule-fallback-bot')).not.toBeNull();

    // Stepping to next month closes popover and updates month heading
    const headingBefore = view.container.querySelector('.schedule-cal-month')?.textContent;
    const navBtns = [...view.container.querySelectorAll<HTMLButtonElement>('.schedule-cal-nav button')];
    navBtns[2]!.click();
    await flushUi();
    expect(document.querySelector('.schedule-cal-day-popover')).toBeNull();
    expect(view.container.querySelector('.schedule-cal-month')?.textContent).not.toBe(headingBefore);
  });
});
