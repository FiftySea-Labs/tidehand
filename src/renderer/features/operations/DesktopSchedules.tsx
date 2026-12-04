import { createSignal, For, Show } from 'solid-js';
import type { ObjectRef, Run } from '../../../shared/host';
import { formatScheduleHuman } from '../../../shared/schedule-human';
import { buildMonthCalendarGrid, buildSchedulesIcs } from '../../../shared/schedule-ics';
import { createHostQuery, requestId } from '../../app/host';
import { go, href } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { Action, ChoiceGroup, Empty, KeyValues, Modal, PageHead } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { CommandButton, ErrorNotice, Loading, Status, timestamp } from '../../ui/live';
import type { Bot } from '../bots/live-types';
import type { Flow } from '../flows/live-types';
import { ScheduleEditor } from './ScheduleEditor';
import type { Schedule, ScheduleListResult } from './live-types';

const WEEKDAY_HEADER_KEYS = [
  'schedule.weekday.short.0',
  'schedule.weekday.short.1',
  'schedule.weekday.short.2',
  'schedule.weekday.short.3',
  'schedule.weekday.short.4',
  'schedule.weekday.short.5',
  'schedule.weekday.short.6',
] as const;

export function DesktopSchedules(props: {
  id?: string;
  newOwner?: ObjectRef;
  bots: Bot[];
  flows: Flow[];
  onNew: () => void;
}) {
  const { t, language } = usePreferences();
  const list = createHostQuery<ScheduleListResult>('schedules.list', () => ({}), true);
  const rules = () => {
    const listRules = list.data()?.rules;
    return Array.isArray(listRules) ? listRules : [];
  };
  const current = () => rules().find((item) => item.id === props.id);
  const [viewMode, setViewMode] = createSignal<'list' | 'calendar'>('list');
  const now = new Date();
  const [cursor, setCursor] = createSignal({ year: now.getFullYear(), month: now.getMonth() });
  const calendarCells = () => buildMonthCalendarGrid(cursor().year, cursor().month, rules());

  function stepMonth(delta: number) {
    const d = new Date(cursor().year, cursor().month + delta, 1);
    setCursor({ year: d.getFullYear(), month: d.getMonth() });
  }

  function resetToday() {
    const d = new Date();
    setCursor({ year: d.getFullYear(), month: d.getMonth() });
  }

  function exportIcs() {
    const ics = buildSchedulesIcs(rules());
    const blob = new Blob([ics], { type: 'text/calendar;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'tidehand-schedules.ics';
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1_000);
  }

  const monthHeading = () => {
    const d = new Date(cursor().year, cursor().month, 1);
    return new Intl.DateTimeFormat(t('desktop.operations.enUs'), {
      year: 'numeric',
      month: 'long',
    }).format(d);
  };

  return (
    <section class="page">
      <Loading active={list.loading()} />
      <ErrorNotice error={list.error()} onRetry={list.refresh} />
      <Show
        when={current()}
        fallback={
          <>
            <PageHead
              title={t('desktop.base.schedules')}
              actions={
                <>
                  <ChoiceGroup
                    label={t('desktop.operations.scheduleView')}
                    value={viewMode()}
                    onChange={setViewMode}
                    items={[
                      { value: 'list', label: t('desktop.operations.list') },
                      { value: 'calendar', label: t('desktop.operations.calendar') },
                    ]}
                  />
                  <Show when={rules().length > 0}>
                    <Action icon="calendar" onClick={exportIcs}>
                      {t('desktop.operations.exportIcs')}
                    </Action>
                  </Show>
                  <Action primary icon="plus" onClick={props.onNew}>
                    {t('desktop.base.newSchedule')}
                  </Action>
                </>
              }
            />
            <Show
              when={rules().length}
              fallback={
                <Show when={!list.loading()}>
                  <Empty icon="calendar" label={t('desktop.base.noSchedules')} />
                </Show>
              }
            >
              <Show
                when={viewMode() === 'list'}
                fallback={
                  <div class="schedule-calendar">
                    <div class="schedule-cal-bar">
                      <strong class="schedule-cal-month">{monthHeading()}</strong>
                      <div class="schedule-cal-nav">
                        <Action onClick={() => stepMonth(-1)}>{t('desktop.operations.prev')}</Action>
                        <Action onClick={resetToday}>{t('desktop.operations.today')}</Action>
                        <Action onClick={() => stepMonth(1)}>{t('desktop.operations.next')}</Action>
                      </div>
                    </div>
                    <div class="schedule-cal-grid" role="grid" aria-label={monthHeading()}>
                      <For each={WEEKDAY_HEADER_KEYS}>
                        {(key) => (
                          <div class="schedule-cal-weekday" role="columnheader">
                            {t(key)}
                          </div>
                        )}
                      </For>
                      <For each={calendarCells()}>
                        {(cell) => (
                          <div
                            class={['schedule-cal-cell', { 'is-outside': !cell.inMonth, 'is-today': cell.isToday }]}
                            role="gridcell"
                          >
                            <span class="schedule-cal-day">{cell.day}</span>
                            <div class="schedule-cal-items">
                              <For each={cell.rules.slice(0, 3)}>
                                {(rule) => (
                                  <a
                                    class={['schedule-cal-pill', { 'is-paused': !rule.enabled }]}
                                    href={href(`schedules/${rule.id}`)}
                                    title={`${rule.name} · ${formatScheduleHuman(rule, language())}`}
                                  >
                                    <span class="schedule-cal-time">{rule.time || '—'}</span>
                                    <span class="schedule-cal-name">{rule.name}</span>
                                  </a>
                                )}
                              </For>
                              <Show when={cell.rules.length > 3}>
                                <span class="schedule-cal-more">+{cell.rules.length - 3}</span>
                              </Show>
                            </div>
                          </div>
                        )}
                      </For>
                    </div>
                  </div>
                }
              >
                <div class="entry-list">
                  <For each={rules()}>
                    {(item) => (
                      <a class="entry" href={href(`schedules/${item.id}`)}>
                        <span class="item-mark">
                          <Icon name="calendar" />
                        </span>
                        <span class="entry-copy">
                          <strong>{item.name}</strong>
                          <span>
                            {timestamp(item.nextAt, language(), item.timeZone)} · {item.timeZone}
                          </span>
                        </span>
                        <span class="live-status">
                          {t(item.enabled ? 'desktop.base.enabled' : 'desktop.base.paused')}
                        </span>
                        <Icon name="next" />
                      </a>
                    )}
                  </For>
                </div>
              </Show>
            </Show>
          </>
        }
      >
        {(value) => (
          <ScheduleDetail
            rule={value()}
            items={list.data() ?? { rules: [], occurrences: [] }}
            bots={props.bots}
            flows={props.flows}
          />
        )}
      </Show>
      <Show when={props.id === 'new'}>
        <Modal title={t('desktop.base.newSchedule')} onClose={() => go('schedules')}>
          <ScheduleEditor
            bots={props.bots}
            flows={props.flows}
            owner={props.newOwner}
            onSave={(item) => go(`schedules/${item.id}`)}
          />
        </Modal>
      </Show>
    </section>
  );
}

function ScheduleDetail(props: { rule: Schedule; items: ScheduleListResult; bots: Bot[]; flows: Flow[] }) {
  const { t, language } = usePreferences();
  const [editing, setEditing] = createSignal(false);
  const runs = createHostQuery<Run[]>('runs.list', () => ({}), true);
  const name = (kind: 'bot' | 'flow', id: string) =>
    (kind === 'bot' ? props.bots : props.flows).find((item) => item.id === id)?.name ?? id;
  const history = () => props.items.occurrences.filter((item) => item.scheduleId === props.rule.id);
  const trials = () =>
    runs
      .data()
      ?.filter((run) => run.request.trigger === 'schedule_trial' && run.request.origin?.scheduleId === props.rule.id) ??
    [];
  const input = () => ({ id: props.rule.id, expectedVersion: props.rule.version });

  return (
    <>
      <a class="breadcrumb" href={href('schedules')}>
        <Icon name="back" />
        {t('desktop.base.schedules')}
      </a>
      <PageHead
        title={props.rule.name}
        actions={
          <>
            <CommandButton
              primary
              action="schedules.runNow"
              label={t('desktop.operations.runNow')}
              input={() => ({ ...input(), requestId: requestId() })}
              onSuccess={(result) => {
                const runId = (result as { runId?: string; id?: string })?.runId ?? (result as { id?: string })?.id;
                if (runId) go(`runs/${runId}`);
              }}
            />
            <Action onClick={() => setEditing(true)}>{t('desktop.base.edit')}</Action>
          </>
        }
      />
      <KeyValues
        items={[
          [t('desktop.base.status'), t(props.rule.enabled ? 'desktop.base.enabled' : 'desktop.base.paused')],
          [t('desktop.operations.createdFor'), name(props.rule.owner.kind, props.rule.owner.id)],
          [t('desktop.base.mode'), t(props.rule.mode === 'bot' ? 'desktop.base.botMode' : 'desktop.base.flowMode')],
          [
            t('desktop.base.executor'),
            <a class="text-link" href={href(`${props.rule.mode === 'bot' ? 'bots' : 'flows'}/${props.rule.targetId}`)}>
              {name(props.rule.mode, props.rule.targetId)}
            </a>,
          ],
          [
            t('desktop.base.session'),
            props.rule.mode === 'bot' ? (
              props.rule.sessionId ? (
                <a class="text-link" href={href(`bots/${props.rule.targetId}/${props.rule.sessionId}`)}>
                  {t('desktop.base.existingSession')}
                </a>
              ) : (
                t('desktop.base.dedicatedSession')
              )
            ) : (
              '—'
            ),
          ],
          [t('desktop.base.frequency'), formatScheduleHuman(props.rule, language())],
          [t('desktop.base.time'), `${props.rule.time || '—'} · ${props.rule.timeZone}`],
          [t('desktop.base.nextRun'), timestamp(props.rule.nextAt, language(), props.rule.timeZone)],
        ]}
      />
      <div class="page-sections">
        <Show when={props.rule.instruction}>
          <section>
            <h2>{t('desktop.base.instructions')}</h2>
            <p class="live-wrap">{props.rule.instruction}</p>
          </section>
        </Show>
        <section>
          <h2>{t('desktop.base.runHistory')}</h2>
          <Show
            when={history().length || trials().length}
            fallback={<Empty icon="clock" compact label={t('desktop.base.noRecentRun')} />}
          >
            <ul class="live-rows">
              <For each={history()}>
                {(item) => (
                  <li class="live-row">
                    <span>
                      {item.nominalLocal || timestamp(item.scheduledForUtc, language(), props.rule.timeZone)} ·{' '}
                      {props.rule.timeZone}
                    </span>
                    <Status value={item.status} />
                    <Show when={item.actualStartedAt}>
                      <p class="muted">
                        {t('desktop.base.started')} {timestamp(item.actualStartedAt, language(), props.rule.timeZone)}
                      </p>
                    </Show>
                    <Show when={item.reason}>
                      <p class="muted">{item.reason}</p>
                    </Show>
                    <Show when={item.runId}>
                      <a class="text-link" href={href(`runs/${item.runId}`)}>
                        {t('desktop.base.runDetails')}
                      </a>
                    </Show>
                  </li>
                )}
              </For>
              <For each={trials()}>
                {(run) => (
                  <li class="live-row">
                    <a class="text-link" href={href(`runs/${run.id}`)}>
                      {t('desktop.flows.trial')} · {timestamp(run.createdAt, language())}
                    </a>
                    <Status value={run.status} />
                  </li>
                )}
              </For>
            </ul>
          </Show>
          <ErrorNotice error={runs.error()} onRetry={runs.refresh} />
        </section>
        <div class="live-actions">
          <CommandButton
            action="schedules.setEnabled"
            label={props.rule.enabled ? t('common.action.pause') : t('desktop.operations.resume')}
            input={() => ({ ...input(), enabled: !props.rule.enabled })}
          />
          <CommandButton
            action="schedules.delete"
            label={t('common.action.delete')}
            confirm={t('desktop.operations.deleteThisSchedule')}
            input={input}
            onSuccess={() => go('schedules')}
          />
        </div>
      </div>
      <Show when={editing()}>
        <Modal title={t('desktop.base.edit')} onClose={() => setEditing(false)}>
          <ScheduleEditor
            existing={props.rule}
            bots={props.bots}
            flows={props.flows}
            onSave={() => setEditing(false)}
            onDelete={() => {
              setEditing(false);
              go('schedules');
            }}
          />
        </Modal>
      </Show>
    </>
  );
}
