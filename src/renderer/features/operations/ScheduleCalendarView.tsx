import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
import { formatScheduleHuman } from '../../../shared/schedule-human';
import { buildMonthCalendarGrid, type CalendarDayCell } from '../../../shared/schedule-ics';
import { href } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { AnchoredMenuPortal } from '../../ui/AnchoredMenuPortal';
import { Action, Empty } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { Avatar } from '../bots/Avatar';
import type { Bot } from '../bots/live-types';
import { FlowAvatar } from '../flows/FlowAvatar';
import type { Flow } from '../flows/live-types';
import type { Occurrence, Schedule } from './live-types';
import {
  buildCalendarEntityLegend,
  buildCalendarRuleTooltip,
  resolveCalendarTimeSpec,
  resolveScheduleEntityName,
  resolveScheduleEntityTone,
  resolveScheduleIssue,
  type ScheduleEntityKey,
  type ScheduleIssueSummary,
  scheduleEntityKey,
  sortCalendarDayRules,
} from './schedule-calendar-utils';

const WEEKDAY_HEADER_KEYS = [
  'schedule.weekday.short.0',
  'schedule.weekday.short.1',
  'schedule.weekday.short.2',
  'schedule.weekday.short.3',
  'schedule.weekday.short.4',
  'schedule.weekday.short.5',
  'schedule.weekday.short.6',
] as const;

const MAX_CELL_PILLS = 3;
const DEFAULT_LEGEND_LIMIT = 6;

interface OpenDayPopoverState {
  isoDate: string;
  year: number;
  month: number;
  day: number;
  anchorEl: HTMLElement;
}

export function ScheduleCalendarView(props: {
  rules: readonly Schedule[];
  botsById: ReadonlyMap<string, Bot>;
  flowsById: ReadonlyMap<string, Flow>;
  latestBySchedule: ReadonlyMap<string, Occurrence>;
  localTimeZone: string;
  onQuickAddDate: (isoDate: string) => void;
}) {
  const { t, language } = usePreferences();
  const now = new Date();
  const [cursor, setCursor] = createSignal({ year: now.getFullYear(), month: now.getMonth() });
  const [selectedEntity, setSelectedEntity] = createSignal<ScheduleEntityKey | null>(null);
  const [legendExpanded, setLegendExpanded] = createSignal(false);
  const [openDay, setOpenDay] = createSignal<OpenDayPopoverState | null>(null);
  let closePopoverBtnRef: HTMLButtonElement | undefined;

  const legendItems = createMemo(() => buildCalendarEntityLegend(props.rules, props.botsById, props.flowsById));

  // Permanently clear stale entity filter whenever upstream mode filter removes the selected entity.
  createEffect(
    () => {
      const active = selectedEntity();
      return Boolean(active && !legendItems().some((item) => item.key === active));
    },
    (shouldClear) => {
      if (shouldClear) setSelectedEntity(null);
    },
  );

  const effectiveEntity = createMemo<ScheduleEntityKey | null>(() => {
    const active = selectedEntity();
    if (!active) return null;
    return legendItems().some((item) => item.key === active) ? active : null;
  });

  const visibleRules = createMemo(() => {
    const filterKey = effectiveEntity();
    if (!filterKey) return props.rules;
    return props.rules.filter((rule) => scheduleEntityKey(rule) === filterKey);
  });

  const visibleLegendItems = createMemo(() => {
    const all = legendItems();
    if (legendExpanded() || all.length <= DEFAULT_LEGEND_LIMIT) return all;
    const sliced = all.slice(0, DEFAULT_LEGEND_LIMIT);
    const active = effectiveEntity();
    if (active && !sliced.some((item) => item.key === active)) {
      const selectedItem = all.find((item) => item.key === active);
      if (selectedItem) return [...sliced.slice(0, DEFAULT_LEGEND_LIMIT - 1), selectedItem];
    }
    return sliced;
  });

  const hiddenLegendCount = createMemo(() => Math.max(0, legendItems().length - visibleLegendItems().length));

  const monthWeeks = createMemo(() => {
    const slots = buildMonthCalendarGrid<Schedule>(cursor().year, cursor().month, []);
    const weeks: CalendarDayCell<Schedule>[][] = [];
    for (let i = 0; i < slots.length; i += 7) {
      weeks.push(slots.slice(i, i + 7));
    }
    return weeks;
  });

  const rulesByIsoDate = createMemo(() => {
    const populated = buildMonthCalendarGrid(cursor().year, cursor().month, visibleRules());
    const map = new Map<string, Schedule[]>();
    for (const cell of populated) {
      map.set(cell.isoDate, sortCalendarDayRules(cell.rules));
    }
    return map;
  });

  const openDaySortedRules = createMemo(() => {
    const state = openDay();
    if (!state) return [];
    return rulesByIsoDate().get(state.isoDate) ?? [];
  });

  function closeDayPopover(restoreFocus = false) {
    const current = openDay();
    setOpenDay(null);
    if (restoreFocus && current?.anchorEl.isConnected) {
      current.anchorEl.focus();
    }
  }

  // Auto-close day popover if background updates empty that day or unmount its anchor button.
  createEffect(
    () => {
      const current = openDay();
      if (!current) return false;
      return openDaySortedRules().length === 0 || !current.anchorEl.isConnected;
    },
    (shouldClose) => {
      if (shouldClose) setOpenDay(null);
    },
  );

  createEffect(
    () => openDay(),
    (current) => {
      if (!current) return;
      const focusRaf = requestAnimationFrame(() => {
        closePopoverBtnRef?.focus();
      });
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          closeDayPopover(true);
        }
      };
      document.addEventListener('keydown', onKeyDown, true);
      return () => {
        cancelAnimationFrame(focusRaf);
        document.removeEventListener('keydown', onKeyDown, true);
      };
    },
  );

  function stepMonth(delta: number) {
    setOpenDay(null);
    const d = new Date(cursor().year, cursor().month + delta, 1);
    setCursor({ year: d.getFullYear(), month: d.getMonth() });
  }

  function resetToday() {
    setOpenDay(null);
    const d = new Date();
    setCursor({ year: d.getFullYear(), month: d.getMonth() });
  }

  function toggleEntityFilter(key: ScheduleEntityKey) {
    setOpenDay(null);
    setSelectedEntity((prev) => (prev === key ? null : key));
  }

  function formatRuleTimeLabel(rule: Schedule): string {
    const spec = resolveCalendarTimeSpec(rule);
    switch (spec.kind) {
      case 'clock':
      case 'cron_multi':
        return spec.text;
      case 'hourly':
        return t('desktop.operations.calendarTimeHourly');
      case 'interval_hours':
        return t('desktop.operations.calendarTimeEveryHours', { count: spec.count });
      case 'interval_minutes':
        return t('desktop.operations.calendarTimeEveryMinutes', { count: spec.count });
      case 'cron_frequent':
        return t('desktop.operations.calendarTimeMulti');
      case 'cron_fallback':
        return 'Cron';
      case 'none':
        return '—';
    }
  }

  function issueLabel(issue: ScheduleIssueSummary | undefined): string | undefined {
    if (!issue) return undefined;
    switch (issue.kind) {
      case 'failed':
        return t('desktop.operations.scheduleLastFailed');
      case 'blocked':
        return t('desktop.operations.scheduleLastBlocked');
      case 'missed':
        return t('desktop.operations.scheduleLastMissed');
      case 'skipped':
        return t('desktop.operations.scheduleLastSkipped');
    }
  }

  const monthHeading = () => {
    const d = new Date(cursor().year, cursor().month, 1);
    return new Intl.DateTimeFormat(t('desktop.operations.enUs'), {
      year: 'numeric',
      month: 'long',
    }).format(d);
  };

  const formatFullDayHeading = (year: number, month: number, day: number) => {
    const d = new Date(year, month, day);
    return new Intl.DateTimeFormat(t('desktop.operations.enUs'), {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      weekday: 'short',
    }).format(d);
  };

  function toggleDayPopover(cell: CalendarDayCell<Schedule>, anchorEl: HTMLElement) {
    setOpenDay((prev) =>
      prev?.isoDate === cell.isoDate
        ? null
        : { isoDate: cell.isoDate, year: cell.year, month: cell.month, day: cell.day, anchorEl },
    );
  }

  return (
    <Show
      when={props.rules.length > 0}
      fallback={<Empty icon="calendar" compact label={t('desktop.operations.noMatchingSchedules')} />}
    >
      <div class="schedule-calendar">
        <div class="schedule-cal-bar">
          <strong class="schedule-cal-month">{monthHeading()}</strong>
          <div class="schedule-cal-nav">
            <Action onClick={() => stepMonth(-1)}>{t('desktop.operations.prev')}</Action>
            <Action onClick={resetToday}>{t('desktop.operations.today')}</Action>
            <Action onClick={() => stepMonth(1)}>{t('desktop.operations.next')}</Action>
          </div>
        </div>

        <Show when={legendItems().length > 0}>
          <div class="schedule-cal-legend" role="toolbar" aria-label={t('desktop.operations.calendarFilterByEntity')}>
            <Show when={effectiveEntity() !== null}>
              <button
                type="button"
                class="schedule-cal-legend-item is-reset"
                onClick={() => {
                  setOpenDay(null);
                  setSelectedEntity(null);
                }}
              >
                <span>{t('desktop.operations.calendarAllEntities')}</span>
                <span class="schedule-cal-legend-count">{props.rules.length}</span>
              </button>
            </Show>
            <For each={visibleLegendItems()}>
              {(item) => {
                const active = () => effectiveEntity() === item.key;
                const dimmed = () => effectiveEntity() !== null && !active();
                return (
                  <button
                    type="button"
                    class={['schedule-cal-legend-item', { 'is-active': active(), 'is-dimmed': dimmed() }]}
                    data-tone={item.tone}
                    aria-pressed={active() ? 'true' : 'false'}
                    onClick={() => toggleEntityFilter(item.key)}
                  >
                    <span
                      class={['schedule-cal-legend-swatch', item.mode === 'flow' ? 'is-flow' : 'is-bot']}
                      aria-hidden="true"
                    />
                    <span class="schedule-cal-legend-label">{item.name}</span>
                    <span class="schedule-cal-legend-count">{item.count}</span>
                  </button>
                );
              }}
            </For>
            <Show when={hiddenLegendCount() > 0}>
              <button type="button" class="schedule-cal-legend-toggle" onClick={() => setLegendExpanded(true)}>
                {t('desktop.operations.calendarLegendMore', { count: hiddenLegendCount() })}
              </button>
            </Show>
            <Show when={legendExpanded() && legendItems().length > DEFAULT_LEGEND_LIMIT}>
              <button type="button" class="schedule-cal-legend-toggle" onClick={() => setLegendExpanded(false)}>
                {t('desktop.operations.calendarLegendLess')}
              </button>
            </Show>
          </div>
        </Show>

        <div class="schedule-cal-grid-wrap">
          <div class="schedule-cal-grid" role="grid" aria-label={monthHeading()}>
            <div class="schedule-cal-row schedule-cal-weekdays" role="row">
              <For each={WEEKDAY_HEADER_KEYS}>
                {(key) => (
                  <div class="schedule-cal-weekday" role="columnheader">
                    {t(key)}
                  </div>
                )}
              </For>
            </div>
            <For each={monthWeeks()}>
              {(week) => (
                <div class="schedule-cal-row" role="row">
                  <For each={week}>
                    {(cell) => {
                      const sorted = () => rulesByIsoDate().get(cell.isoDate) ?? [];
                      const overflowCount = () => Math.max(0, sorted().length - MAX_CELL_PILLS);
                      const isPopoverOpen = () => openDay()?.isoDate === cell.isoDate;
                      return (
                        <div
                          class={[
                            'schedule-cal-cell',
                            {
                              'is-outside': !cell.inMonth,
                              'is-today': cell.isToday,
                              'is-popover-open': isPopoverOpen(),
                            },
                          ]}
                          role="gridcell"
                          aria-current={cell.isToday ? 'date' : undefined}
                        >
                          <div class="schedule-cal-cell-head">
                            <span class="schedule-cal-day">{cell.day}</span>
                            <button
                              type="button"
                              class="schedule-cal-cell-add"
                              title={t('desktop.operations.calendarAddOnDate', { date: cell.isoDate })}
                              aria-label={t('desktop.operations.calendarAddOnDate', { date: cell.isoDate })}
                              onClick={() => props.onQuickAddDate(cell.isoDate)}
                            >
                              <Icon name="plus" size="xs" />
                            </button>
                          </div>
                          <div class="schedule-cal-items">
                            <For each={sorted().slice(0, MAX_CELL_PILLS)}>
                              {(rule) => {
                                const tone = () => resolveScheduleEntityTone(rule, props.botsById, props.flowsById);
                                const entityName = () =>
                                  resolveScheduleEntityName(rule, props.botsById, props.flowsById);
                                const timeLabel = () => formatRuleTimeLabel(rule);
                                const issue = () => resolveScheduleIssue(props.latestBySchedule.get(rule.id));
                                const tooltip = () =>
                                  buildCalendarRuleTooltip({
                                    rule,
                                    entityName: entityName(),
                                    modeLabel: t(
                                      rule.mode === 'flow' ? 'desktop.base.flowMode' : 'desktop.base.botMode',
                                    ),
                                    language: language(),
                                    localTimeZone: props.localTimeZone,
                                    pausedLabel: t('desktop.base.paused'),
                                    issueLabel: issueLabel(issue()),
                                    issueReason: issue()?.reason,
                                  });
                                return (
                                  <a
                                    class={[
                                      'schedule-cal-pill',
                                      {
                                        'is-paused': !rule.enabled,
                                        'has-danger': issue()?.tone === 'danger',
                                        'has-warning': issue()?.tone === 'warning',
                                      },
                                    ]}
                                    data-tone={tone()}
                                    href={href(`schedules/${rule.id}`)}
                                    title={tooltip()}
                                  >
                                    <span class="schedule-cal-time">{timeLabel()}</span>
                                    <span class="schedule-cal-name">{rule.name}</span>
                                    <Show when={rule.frequency === 'once'}>
                                      <span class="schedule-cal-once" aria-hidden="true">
                                        1×
                                      </span>
                                    </Show>
                                    <Show when={issue()}>
                                      {(itemIssue) => (
                                        <span
                                          class={['schedule-cal-issue-dot', `is-${itemIssue().tone}`]}
                                          aria-hidden="true"
                                        />
                                      )}
                                    </Show>
                                  </a>
                                );
                              }}
                            </For>
                            <Show when={overflowCount() > 0}>
                              <button
                                type="button"
                                class={['schedule-cal-more', { 'is-open': isPopoverOpen() }]}
                                aria-haspopup="dialog"
                                aria-expanded={isPopoverOpen() ? 'true' : 'false'}
                                aria-label={t('desktop.operations.calendarShowMoreTasks', {
                                  date: cell.isoDate,
                                  count: overflowCount(),
                                })}
                                onClick={(event) => toggleDayPopover(cell, event.currentTarget)}
                              >
                                +{overflowCount()}
                              </button>
                            </Show>
                          </div>
                        </div>
                      );
                    }}
                  </For>
                </div>
              )}
            </For>
          </div>
        </div>

        <AnchoredMenuPortal
          open={Boolean(openDay())}
          anchorEl={openDay()?.anchorEl}
          role="dialog"
          ariaLabel={openDay() ? formatFullDayHeading(openDay()!.year, openDay()!.month, openDay()!.day) : undefined}
          align="start"
          minWidth={260}
          maxHeight={420}
          class="schedule-cal-day-popover"
          onClose={() => closeDayPopover(false)}
        >
          <Show when={openDay()}>
            {(day) => (
              <div class="schedule-cal-day-sheet">
                <div class="schedule-cal-day-sheet-head">
                  <div class="schedule-cal-day-sheet-title">
                    <strong>{formatFullDayHeading(day().year, day().month, day().day)}</strong>
                    <span class="schedule-cal-day-sheet-count">
                      {t('desktop.operations.calendarDayTasksCount', { count: openDaySortedRules().length })}
                    </span>
                  </div>
                  <div class="schedule-cal-day-sheet-actions">
                    <button
                      type="button"
                      class="mini-icon-btn"
                      title={t('desktop.operations.calendarAddOnDate', { date: day().isoDate })}
                      aria-label={t('desktop.operations.calendarAddOnDate', { date: day().isoDate })}
                      onClick={() => {
                        const date = day().isoDate;
                        closeDayPopover(false);
                        props.onQuickAddDate(date);
                      }}
                    >
                      <Icon name="plus" size="sm" />
                    </button>
                    <button
                      ref={closePopoverBtnRef}
                      type="button"
                      class="mini-icon-btn"
                      title={t('desktop.operations.calendarCloseDayPopover')}
                      aria-label={t('desktop.operations.calendarCloseDayPopover')}
                      onClick={() => closeDayPopover(true)}
                    >
                      <Icon name="close" size="sm" />
                    </button>
                  </div>
                </div>
                <div class="schedule-cal-day-sheet-list">
                  <For each={openDaySortedRules()}>
                    {(rule) => {
                      const tone = () => resolveScheduleEntityTone(rule, props.botsById, props.flowsById);
                      const bot = () => (rule.mode === 'bot' ? props.botsById.get(rule.targetId) : undefined);
                      const flow = () => (rule.mode === 'flow' ? props.flowsById.get(rule.targetId) : undefined);
                      const entityName = () => resolveScheduleEntityName(rule, props.botsById, props.flowsById);
                      const timeLabel = () => formatRuleTimeLabel(rule);
                      const issue = () => resolveScheduleIssue(props.latestBySchedule.get(rule.id));
                      const showTz = () => Boolean(rule.timeZone && rule.timeZone !== props.localTimeZone);
                      const tooltip = () =>
                        buildCalendarRuleTooltip({
                          rule,
                          entityName: entityName(),
                          modeLabel: t(rule.mode === 'flow' ? 'desktop.base.flowMode' : 'desktop.base.botMode'),
                          language: language(),
                          localTimeZone: props.localTimeZone,
                          pausedLabel: t('desktop.base.paused'),
                          issueLabel: issueLabel(issue()),
                          issueReason: issue()?.reason,
                        });
                      return (
                        <a
                          class={[
                            'schedule-cal-day-row',
                            {
                              'is-paused': !rule.enabled,
                              'has-danger': issue()?.tone === 'danger',
                            },
                          ]}
                          data-tone={tone()}
                          href={href(`schedules/${rule.id}`)}
                          title={tooltip()}
                          onClick={() => closeDayPopover(false)}
                        >
                          <span class="schedule-cal-day-row-avatar">
                            <Show
                              when={rule.mode === 'flow'}
                              fallback={
                                <Show
                                  when={bot()}
                                  fallback={
                                    <span class="item-mark schedule-fallback-bot">
                                      <Icon name="user" size="xs" />
                                    </span>
                                  }
                                >
                                  {(b) => <Avatar bot={b()} size="sm" />}
                                </Show>
                              }
                            >
                              <Show
                                when={flow()}
                                fallback={
                                  <span class="item-mark schedule-fallback-flow">
                                    <Icon name="checklist" size="xs" />
                                  </span>
                                }
                              >
                                {(f) => <FlowAvatar flow={f()} size="sm" />}
                              </Show>
                            </Show>
                          </span>
                          <span class="schedule-cal-day-row-copy">
                            <span class="schedule-cal-day-row-top">
                              <span class="schedule-cal-day-row-time">{timeLabel()}</span>
                              <strong class="schedule-cal-day-row-name">{rule.name}</strong>
                              <Show when={rule.frequency === 'once'}>
                                <span class="schedule-cal-once">{t('desktop.operations.calendarOnceBadge')}</span>
                              </Show>
                            </span>
                            <span class="schedule-cal-day-row-meta">
                              <span>{entityName()}</span>
                              <span class="schedule-meta-sep" aria-hidden="true">
                                ·
                              </span>
                              <span>{formatScheduleHuman(rule, language())}</span>
                              <Show when={showTz()}>
                                <span class="schedule-meta-sep" aria-hidden="true">
                                  ·
                                </span>
                                <span>{rule.timeZone}</span>
                              </Show>
                              <Show when={!rule.enabled}>
                                <span class="schedule-meta-sep" aria-hidden="true">
                                  ·
                                </span>
                                <span>{t('desktop.base.paused')}</span>
                              </Show>
                              <Show when={issue()}>
                                {(itemIssue) => (
                                  <span
                                    class={['schedule-issue-pill', `is-${itemIssue().tone}`]}
                                    title={itemIssue().reason}
                                  >
                                    {issueLabel(itemIssue())}
                                  </span>
                                )}
                              </Show>
                            </span>
                          </span>
                        </a>
                      );
                    }}
                  </For>
                </div>
              </div>
            )}
          </Show>
        </AnchoredMenuPortal>
      </div>
    </Show>
  );
}
