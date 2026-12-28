import { firstReply } from '../onboarding/first-visit';
import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
import type { ObjectRef } from '../../../shared/host';
import { formatScheduleHuman } from '../../../shared/schedule-human';
import { buildSchedulesIcs } from '../../../shared/schedule-ics';
import { createHostQuery, invoke, refreshHostViews, requestId } from '../../app/host';
import { go, href } from '../../app/navigation';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Action, ChoiceGroup, Empty, KeyValues, Modal, PageHead } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { CommandButton, ErrorNotice, Loading, Status, SwitchControl, timestamp } from '../../ui/live';
import { toast } from '../../ui/toast';
import { Avatar } from '../bots/Avatar';
import type { Bot } from '../bots/live-types';
import { FlowAvatar } from '../flows/FlowAvatar';
import type { Flow } from '../flows/live-types';
import { ScheduleCalendarView } from './ScheduleCalendarView';
import { ScheduleDeliveryReceipts } from './ScheduleDeliveryReceipts';
import { ScheduleEditor } from './ScheduleEditor';
import type { Occurrence, Schedule, ScheduleListResult } from './live-types';
import { resolveScheduleIssue } from './schedule-calendar-utils';
import { isRunNowOutcomeUnknownError } from './schedule-run-now';

type ScheduleModeFilter = 'all' | 'bot' | 'flow';
type ScheduleArchiveTab = 'active' | 'archived';

function resolveLocalTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || '';
  } catch {
    return '';
  }
}

function archivedReasonLabelKey(reason: Schedule['archivedReason'] | Schedule['endedReason']) {
  switch (reason) {
    case 'completed_once':
      return 'desktop.operations.scheduleReasonCompletedOnce' as const;
    case 'end_time_reached':
      return 'desktop.operations.scheduleReasonEndTimeReached' as const;
    case 'max_runs_reached':
      return 'desktop.operations.scheduleReasonMaxRunsReached' as const;
    case 'completed_by_agent':
      return 'desktop.operations.scheduleReasonCompletedByAgent' as const;
    default:
      return 'desktop.operations.scheduleReasonManualArchive' as const;
  }
}

export function sortSchedulesForList(rules: readonly Schedule[]): Schedule[] {
  return [...rules].sort((a, b) => {
    const aIssue = !a.archived && Boolean(a.terminalIssue) ? 1 : 0;
    const bIssue = !b.archived && Boolean(b.terminalIssue) ? 1 : 0;
    if (aIssue !== bIssue) return bIssue - aIssue;
    if (a.archived !== b.archived) return a.archived ? 1 : -1;
    if (a.archived && b.archived) {
      return (b.archivedAt ?? b.endedAt ?? 0) - (a.archivedAt ?? a.endedAt ?? 0);
    }
    if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
    if (a.enabled && b.enabled) {
      const aNext = a.nextAt ?? Number.MAX_SAFE_INTEGER;
      const bNext = b.nextAt ?? Number.MAX_SAFE_INTEGER;
      if (aNext !== bNext) return aNext - bNext;
    }
    return a.name.localeCompare(b.name);
  });
}

function latestOccurrenceMap(occurrences: readonly Occurrence[]): Map<string, Occurrence> {
  const map = new Map<string, Occurrence>();
  for (const occ of occurrences) {
    const existing = map.get(occ.scheduleId);
    const occTime = occ.actualStartedAt ?? occ.scheduledForUtc ?? 0;
    const prevTime = existing ? (existing.actualStartedAt ?? existing.scheduledForUtc ?? 0) : -1;
    if (!existing || occTime > prevTime) {
      map.set(occ.scheduleId, occ);
    }
  }
  return map;
}

export function DesktopSchedules(props: {
  id?: string;
  newOwner?: ObjectRef;
  weekly?: boolean;
  bots: Bot[];
  flows: Flow[];
  onNew: () => void;
}) {
  const { t, language } = usePreferences();
  const remote = useRemoteContext();
  const archiveSupported = () =>
    !remote.isRemote() || Boolean(remote.activeHost()?.capabilities?.includes('schedule-archive-v1'));
  const list = createHostQuery<ScheduleListResult>('schedules.list', () => ({}), true);
  const rules = () => {
    const listRules = list.data()?.rules;
    return Array.isArray(listRules) ? listRules : [];
  };
  const current = () => rules().find((item) => item.id === props.id);
  const [viewMode, setViewMode] = createSignal<'list' | 'calendar'>('list');
  const [archiveTab, setArchiveTab] = createSignal<ScheduleArchiveTab>('active');
  const [modeFilter, setModeFilter] = createSignal<ScheduleModeFilter>('all');
  const [busyIds, setBusyIds] = createSignal<ReadonlySet<string>>(new Set());
  const [rowError, setRowError] = createSignal<unknown>();
  const [quickAddDate, setQuickAddDate] = createSignal<string | undefined>();
  const [duplicatingRule, setDuplicatingRule] = createSignal<Schedule | undefined>();
  const localTimeZone = resolveLocalTimeZone();

  createEffect(
    () => props.id,
    (id) => {
      if (id !== 'new') setQuickAddDate(undefined);
    },
  );

  const botsById = createMemo(() => new Map(props.bots.map((item) => [item.id, item])));
  const flowsById = createMemo(() => new Map(props.flows.map((item) => [item.id, item])));
  const latestBySchedule = createMemo(() => latestOccurrenceMap(list.data()?.occurrences ?? []));

  const activeRules = createMemo(() => rules().filter((item) => item.archived !== true));
  const archivedRules = createMemo(() => rules().filter((item) => item.archived === true));
  const scopedRules = createMemo(() => (archiveTab() === 'archived' ? archivedRules() : activeRules()));

  const botScheduleCount = createMemo(() => scopedRules().filter((item) => item.mode === 'bot').length);
  const flowScheduleCount = createMemo(() => scopedRules().filter((item) => item.mode === 'flow').length);

  const filteredRules = createMemo(() => {
    const mode = modeFilter();
    const matched = mode === 'all' ? scopedRules() : scopedRules().filter((item) => item.mode === mode);
    return sortSchedulesForList(matched);
  });

  async function archiveSchedule(item: Schedule) {
    if (busyIds().has(item.id)) return;
    setBusyIds((prev) => new Set(prev).add(item.id));
    setRowError(undefined);
    try {
      await invoke('schedules.archive', { id: item.id, expectedVersion: item.version });
      refreshHostViews();
    } catch (err) {
      setRowError(err);
    } finally {
      setBusyIds((prev) => {
        const next = new Set(prev);
        next.delete(item.id);
        return next;
      });
    }
  }

  async function toggleScheduleEnabled(item: Schedule, enabled: boolean) {
    if (busyIds().has(item.id)) return;
    setBusyIds((prev) => new Set(prev).add(item.id));
    setRowError(undefined);
    try {
      await invoke('schedules.setEnabled', { id: item.id, expectedVersion: item.version, enabled });
      refreshHostViews();
    } catch (err) {
      if (isRunNowOutcomeUnknownError(err)) {
        refreshHostViews();
        toast.info(t('desktop.operations.scheduleToggleOutcomeUnknown'), {
          id: `schedule-toggle-unknown-${item.id}`,
        });
      } else {
        setRowError(err);
      }
    } finally {
      setBusyIds((prev) => {
        const next = new Set(prev);
        next.delete(item.id);
        return next;
      });
    }
  }

  async function runScheduleNow(item: Schedule) {
    if (busyIds().has(item.id)) return;
    setBusyIds((prev) => new Set(prev).add(item.id));
    setRowError(undefined);
    try {
      const result = await invoke<{ runId?: string; id?: string }>('schedules.runNow', {
        id: item.id,
        expectedVersion: item.version,
        requestId: requestId(),
      });
      refreshHostViews();
      const runId = result?.runId ?? result?.id;
      if (runId) go(`runs/${runId}`);
    } catch (err) {
      if (isRunNowOutcomeUnknownError(err)) {
        refreshHostViews();
        toast.info(t('desktop.operations.scheduleRunNowOutcomeUnknown'), {
          id: `schedule-run-now-unknown-${item.id}`,
        });
      } else {
        setRowError(err);
      }
    } finally {
      setBusyIds((prev) => {
        const next = new Set(prev);
        next.delete(item.id);
        return next;
      });
    }
  }

  function occurrenceIssueBadge(
    item: Schedule,
    occ: Occurrence | undefined,
  ): { label: string; tone: 'danger' | 'warning' } | undefined {
    if (item.archived) return undefined;
    if (item.terminalIssue) {
      const kind = item.terminalIssue.kind;
      const labelKey =
        kind === 'failed'
          ? 'desktop.operations.scheduleIssueFailed'
          : kind === 'missed'
            ? 'desktop.operations.scheduleIssueMissed'
            : 'desktop.operations.scheduleIssueBlocked';
      return { label: t(labelKey), tone: kind === 'missed' ? 'warning' : 'danger' };
    }
    const issue = resolveScheduleIssue(occ);
    if (!issue) return undefined;
    const labelKey =
      issue.kind === 'failed'
        ? 'desktop.operations.scheduleLastFailed'
        : issue.kind === 'blocked'
          ? 'desktop.operations.scheduleLastBlocked'
          : issue.kind === 'missed'
            ? 'desktop.operations.scheduleLastMissed'
            : 'desktop.operations.scheduleLastSkipped';
    return { label: t(labelKey), tone: issue.tone };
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

  function handleQuickAddDate(isoDate: string) {
    setQuickAddDate(isoDate);
    props.onNew();
  }

  function closeNewScheduleModal() {
    setQuickAddDate(undefined);
    go('schedules');
  }

  return (
    <section class={['page', { 'page--calendar': !current() && viewMode() === 'calendar' }]}>
      <Loading active={list.loading()} />
      <ErrorNotice error={list.error() ?? rowError()} onRetry={list.refresh} />
      <Show
        when={current()}
        fallback={
          <>
            <PageHead
              title={t('desktop.base.schedules')}
              actions={
                <>
                  <Show when={archiveTab() !== 'archived'}>
                    <ChoiceGroup
                      label={t('desktop.operations.scheduleView')}
                      value={viewMode()}
                      onChange={setViewMode}
                      items={[
                        { value: 'list', label: t('desktop.operations.list') },
                        { value: 'calendar', label: t('desktop.operations.calendar') },
                      ]}
                    />
                  </Show>
                  <Show when={rules().length > 0}>
                    <Action icon="calendar" onClick={exportIcs}>
                      {t('desktop.operations.exportIcs')}
                    </Action>
                  </Show>
                  <Action
                    primary
                    icon="plus"
                    onClick={() => {
                      setQuickAddDate(undefined);
                      props.onNew();
                    }}
                  >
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
              <div class="schedule-list-toolbar">
                <ChoiceGroup<ScheduleArchiveTab>
                  label={t('desktop.base.status')}
                  value={archiveTab()}
                  onChange={(tab) => {
                    setArchiveTab(tab);
                    if (tab === 'archived' && viewMode() === 'calendar') setViewMode('list');
                  }}
                  items={[
                    { value: 'active', label: `${t('desktop.operations.scheduleTabActive')} ${activeRules().length}` },
                    {
                      value: 'archived',
                      label: `${t('desktop.operations.scheduleTabArchived')} ${archivedRules().length}`,
                    },
                  ]}
                />
                <ChoiceGroup<ScheduleModeFilter>
                  label={t('desktop.base.mode')}
                  value={modeFilter()}
                  onChange={setModeFilter}
                  items={[
                    { value: 'all', label: `${t('desktop.base.all')} ${scopedRules().length}` },
                    { value: 'bot', label: `${t('desktop.base.botMode')} ${botScheduleCount()}` },
                    { value: 'flow', label: `${t('desktop.base.flowMode')} ${flowScheduleCount()}` },
                  ]}
                />
              </div>
              <Show
                when={viewMode() === 'list' || archiveTab() === 'archived'}
                fallback={
                  <ScheduleCalendarView
                    rules={activeRules().filter((item) => modeFilter() === 'all' || item.mode === modeFilter())}
                    botsById={botsById()}
                    flowsById={flowsById()}
                    latestBySchedule={latestBySchedule()}
                    localTimeZone={localTimeZone}
                    onQuickAddDate={handleQuickAddDate}
                  />
                }
              >
                <Show
                  when={filteredRules().length > 0}
                  fallback={
                    <Empty
                      icon="calendar"
                      compact
                      label={t(
                        archiveTab() === 'archived'
                          ? 'desktop.operations.scheduleNoArchived'
                          : 'desktop.operations.noMatchingSchedules',
                      )}
                    />
                  }
                >
                  <div class="entry-list schedule-entry-list">
                    <For each={filteredRules()}>
                      {(item) => {
                        const bot = () => (item.mode === 'bot' ? botsById().get(item.targetId) : undefined);
                        const flow = () => (item.mode === 'flow' ? flowsById().get(item.targetId) : undefined);
                        const targetName = () =>
                          item.mode === 'bot' ? (bot()?.name ?? item.targetId) : (flow()?.name ?? item.targetId);
                        const cadence = () => formatScheduleHuman(item, language());
                        const showTz = () => Boolean(item.timeZone && item.timeZone !== localTimeZone);
                        const issue = () => occurrenceIssueBadge(item, latestBySchedule().get(item.id));
                        return (
                          <div class={['entry', 'schedule-entry', { 'is-paused': !item.enabled || item.archived }]}>
                            <a class="schedule-entry-main" href={href(`schedules/${item.id}`)}>
                              <Show
                                when={item.mode === 'flow'}
                                fallback={
                                  <Show
                                    when={bot()}
                                    fallback={
                                      <span class="item-mark schedule-fallback-bot">
                                        <Icon name="user" size="md" />
                                      </span>
                                    }
                                  >
                                    {(b) => <Avatar bot={b()} size="medium" />}
                                  </Show>
                                }
                              >
                                <Show
                                  when={flow()}
                                  fallback={
                                    <span class="item-mark schedule-fallback-flow">
                                      <Icon name="checklist" size="md" />
                                    </span>
                                  }
                                >
                                  {(f) => <FlowAvatar flow={f()} size="medium" />}
                                </Show>
                              </Show>
                              <span class="entry-copy schedule-entry-copy">
                                <span class="schedule-entry-title-row">
                                  <strong>{item.name}</strong>
                                  <span class={['schedule-target-pill', item.mode === 'flow' ? 'is-flow' : 'is-bot']}>
                                    <Icon name={item.mode === 'flow' ? 'checklist' : 'user'} size="xs" />
                                    <span>
                                      {t(item.mode === 'flow' ? 'desktop.base.flowMode' : 'desktop.base.botMode')} ·{' '}
                                      {targetName()}
                                    </span>
                                  </span>
                                </span>
                                <span class="schedule-entry-meta">
                                  <span>{cadence()}</span>
                                  <Show when={typeof item.maxRuns === 'number'}>
                                    <span class="schedule-meta-sep" aria-hidden="true">
                                      ·
                                    </span>
                                    <span>
                                      {t('desktop.operations.scheduleRunsProgress', {
                                        completed: item.completedRuns ?? 0,
                                        max: item.maxRuns!,
                                      })}
                                    </span>
                                  </Show>
                                  <Show when={item.archived}>
                                    <span class="schedule-meta-sep" aria-hidden="true">
                                      ·
                                    </span>
                                    <span>{t(archivedReasonLabelKey(item.archivedReason ?? item.endedReason))}</span>
                                    <Show when={item.archivedAt ?? item.endedAt}>
                                      <span class="schedule-meta-sep" aria-hidden="true">
                                        ·
                                      </span>
                                      <span>
                                        {timestamp(item.archivedAt ?? item.endedAt, language(), item.timeZone)}
                                      </span>
                                    </Show>
                                  </Show>
                                  <Show when={!item.archived && item.enabled && item.nextAt}>
                                    <span class="schedule-meta-sep" aria-hidden="true">
                                      ·
                                    </span>
                                    <span>
                                      {t('desktop.operations.next2')}{' '}
                                      {timestamp(item.nextAt, language(), item.timeZone)}
                                    </span>
                                  </Show>
                                  <Show when={!item.archived && !item.enabled && !item.terminalIssue}>
                                    <span class="schedule-meta-sep" aria-hidden="true">
                                      ·
                                    </span>
                                    <span>{t('desktop.base.paused')}</span>
                                  </Show>
                                  <Show when={showTz()}>
                                    <span class="schedule-meta-sep" aria-hidden="true">
                                      ·
                                    </span>
                                    <span>{item.timeZone}</span>
                                  </Show>
                                  <Show when={issue()}>
                                    {(badge) => (
                                      <span class={['schedule-issue-pill', `is-${badge().tone}`]}>{badge().label}</span>
                                    )}
                                  </Show>
                                </span>
                              </span>
                            </a>
                            <div class="schedule-entry-end">
                              <div class="schedule-row-actions">
                                <button
                                  type="button"
                                  class="mini-icon-btn"
                                  title={t(
                                    item.terminalIssue
                                      ? 'desktop.operations.scheduleRerunNow'
                                      : 'desktop.operations.runNow',
                                  )}
                                  aria-label={t(
                                    item.terminalIssue
                                      ? 'desktop.operations.scheduleRerunNow'
                                      : 'desktop.operations.runNow',
                                  )}
                                  disabled={busyIds().has(item.id)}
                                  onClick={(event) => {
                                    event.stopPropagation();
                                    void runScheduleNow(item);
                                  }}
                                >
                                  <Icon name="play" size="sm" />
                                </button>
                                <Show when={item.archived}>
                                  <button
                                    type="button"
                                    class="mini-icon-btn"
                                    title={t('desktop.operations.scheduleDuplicate')}
                                    aria-label={t('desktop.operations.scheduleDuplicate')}
                                    onClick={(event) => {
                                      event.stopPropagation();
                                      setDuplicatingRule(item);
                                    }}
                                  >
                                    <Icon name="copy" size="sm" />
                                  </button>
                                </Show>
                                <Show when={archiveSupported() && !item.archived && Boolean(item.terminalIssue)}>
                                  <button
                                    type="button"
                                    class="mini-icon-btn"
                                    title={t('desktop.operations.scheduleArchive')}
                                    aria-label={t('desktop.operations.scheduleArchive')}
                                    disabled={busyIds().has(item.id)}
                                    onClick={(event) => {
                                      event.stopPropagation();
                                      void archiveSchedule(item);
                                    }}
                                  >
                                    <Icon name="archive" size="sm" />
                                  </button>
                                </Show>
                              </div>
                              <Show when={!item.archived && !item.terminalIssue}>
                                <SwitchControl
                                  size="sm"
                                  label={item.name}
                                  checked={item.enabled}
                                  disabled={busyIds().has(item.id)}
                                  onChange={(checked) => void toggleScheduleEnabled(item, checked)}
                                />
                              </Show>
                              <Icon name="next" class="schedule-entry-chevron" />
                            </div>
                          </div>
                        );
                      }}
                    </For>
                  </div>
                </Show>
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
            onDuplicate={(rule) => setDuplicatingRule(rule)}
          />
        )}
      </Show>
      <Show when={duplicatingRule()}>
        {(source) => (
          <Modal
            title={t('desktop.operations.scheduleDuplicate')}
            class="modal-wide"
            onClose={() => setDuplicatingRule(undefined)}
          >
            <ScheduleEditor
              bots={props.bots}
              flows={props.flows}
              duplicateFrom={source()}
              onSave={(item) => {
                setDuplicatingRule(undefined);
                setArchiveTab('active');
                go(`schedules/${item.id}`);
              }}
            />
          </Modal>
        )}
      </Show>
      <Show when={props.id === 'new'}>
        <Modal title={t('desktop.base.newSchedule')} class="modal-wide" onClose={closeNewScheduleModal}>
          <ScheduleEditor
            bots={props.bots}
            flows={props.flows}
            owner={props.newOwner}
            defaultFrequency={props.weekly ? 'weekly' : undefined}
            defaultSessionId={
              props.weekly && props.newOwner?.id === firstReply()?.botId ? firstReply()?.sessionId : undefined
            }
            weeklyReport={
              props.weekly
                ? {
                    name: t('desktop.onboarding.firstWeeklyName'),
                    instruction: t('desktop.onboarding.firstWeeklyInstruction'),
                  }
                : undefined
            }
            defaultDate={quickAddDate()}
            onSave={(item) => {
              setQuickAddDate(undefined);
              go(`schedules/${item.id}`);
            }}
          />
        </Modal>
      </Show>
    </section>
  );
}

function ScheduleDetail(props: {
  rule: Schedule;
  items: ScheduleListResult;
  bots: Bot[];
  flows: Flow[];
  onDuplicate: (rule: Schedule) => void;
}) {
  const { t, language } = usePreferences();
  const remote = useRemoteContext();
  const archiveSupported = () =>
    !remote.isRemote() || Boolean(remote.activeHost()?.capabilities?.includes('schedule-archive-v1'));
  const [editing, setEditing] = createSignal(false);
  const occurrences = createHostQuery<Occurrence[]>(
    'schedules.occurrences',
    () => ({ scheduleId: props.rule.id, limit: 50 }),
    true,
  );
  const name = (kind: 'bot' | 'flow', id: string) =>
    (kind === 'bot' ? props.bots : props.flows).find((item) => item.id === id)?.name ?? id;
  const history = () =>
    occurrences.data() ?? props.items.occurrences.filter((item) => item.scheduleId === props.rule.id);
  const input = () => ({ id: props.rule.id, expectedVersion: props.rule.version });
  const statusText = () => {
    if (props.rule.archived) {
      return `${t('desktop.operations.scheduleTabArchived')} · ${t(archivedReasonLabelKey(props.rule.archivedReason ?? props.rule.endedReason))}`;
    }
    if (props.rule.terminalIssue) {
      const k = props.rule.terminalIssue.kind;
      return t(
        k === 'failed'
          ? 'desktop.operations.scheduleIssueFailed'
          : k === 'missed'
            ? 'desktop.operations.scheduleIssueMissed'
            : 'desktop.operations.scheduleIssueBlocked',
      );
    }
    return t(props.rule.enabled ? 'desktop.base.enabled' : 'desktop.base.paused');
  };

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
              label={t(props.rule.terminalIssue ? 'desktop.operations.scheduleRerunNow' : 'desktop.operations.runNow')}
              input={() => ({ ...input(), requestId: requestId() })}
              onSuccess={(result) => {
                const runId = (result as { runId?: string; id?: string })?.runId ?? (result as { id?: string })?.id;
                if (runId) go(`runs/${runId}`);
              }}
            />
            <Show when={props.rule.archived}>
              <Action onClick={() => props.onDuplicate(props.rule)}>{t('desktop.operations.scheduleDuplicate')}</Action>
            </Show>
            <Action onClick={() => setEditing(true)}>
              {t(
                props.rule.archived || props.rule.terminalIssue
                  ? 'desktop.operations.scheduleReschedule'
                  : 'desktop.base.edit',
              )}
            </Action>
            <Show
              when={!props.rule.archived}
              fallback={
                <Show when={archiveSupported()}>
                  <CommandButton
                    action="schedules.unarchive"
                    label={t('desktop.operations.scheduleUnarchive')}
                    input={() => ({ ...input(), enable: false })}
                  />
                </Show>
              }
            >
              <Show when={!props.rule.terminalIssue}>
                <CommandButton
                  action="schedules.setEnabled"
                  label={props.rule.enabled ? t('common.action.pause') : t('desktop.operations.resume')}
                  input={() => ({ ...input(), enabled: !props.rule.enabled })}
                />
              </Show>
              <Show when={archiveSupported()}>
                <CommandButton
                  action="schedules.archive"
                  label={t('desktop.operations.scheduleArchive')}
                  input={input}
                />
              </Show>
            </Show>
            <CommandButton
              action="schedules.delete"
              label={t('common.action.delete')}
              confirm={t('desktop.operations.deleteThisSchedule')}
              input={input}
              onSuccess={() => go('schedules')}
            />
          </>
        }
      />
      <KeyValues
        items={[
          [t('desktop.base.status'), statusText()],
          ...(typeof props.rule.maxRuns === 'number'
            ? [
                [
                  t('desktop.operations.scheduleMaxRuns'),
                  t('desktop.operations.scheduleRunsProgress', {
                    completed: props.rule.completedRuns ?? 0,
                    max: props.rule.maxRuns,
                  }),
                ] as [string, string],
              ]
            : []),
          ...(typeof props.rule.endAt === 'number'
            ? [
                [
                  t('desktop.operations.scheduleEndAt'),
                  timestamp(props.rule.endAt, language(), props.rule.timeZone),
                ] as [string, string],
              ]
            : []),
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
            when={history().length > 0}
            fallback={
              <Show when={!occurrences.loading()}>
                <Empty icon="clock" compact label={t('desktop.base.noRecentRun')} />
              </Show>
            }
          >
            <ul class="live-rows">
              <For each={history()}>
                {(item) => (
                  <li class="live-row">
                    <span>
                      {item.nominalLocal
                        ? item.nominalLocal.replace('T', ' ')
                        : timestamp(item.actualStartedAt ?? item.scheduledForUtc, language(), props.rule.timeZone)}{' '}
                      · {props.rule.timeZone} ·{' '}
                      {t(
                        item.trigger === 'schedule_trial' ? 'common.trigger.scheduleTrial' : 'common.trigger.schedule',
                      )}
                    </span>
                    <Status value={item.runStatus ?? item.status} />
                    <Show when={item.actualStartedAt}>
                      <p class="muted">
                        {t('desktop.base.started')} {timestamp(item.actualStartedAt, language(), props.rule.timeZone)}
                      </p>
                    </Show>
                    <Show when={item.reason}>
                      <p class="muted">{item.reason}</p>
                    </Show>
                    <ScheduleDeliveryReceipts deliveries={item.channelDeliveries} />
                    <Show when={item.runId}>
                      <a class="text-link" href={href(`runs/${item.runId}`)}>
                        {t('desktop.base.runDetails')}
                      </a>
                    </Show>
                  </li>
                )}
              </For>
            </ul>
          </Show>
          <ErrorNotice error={occurrences.error()} onRetry={occurrences.refresh} />
        </section>
      </div>
      <Show when={editing()}>
        <Modal
          title={t(
            props.rule.archived || props.rule.terminalIssue
              ? 'desktop.operations.scheduleReschedule'
              : 'desktop.base.edit',
          )}
          class="modal-wide"
          onClose={() => setEditing(false)}
        >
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
