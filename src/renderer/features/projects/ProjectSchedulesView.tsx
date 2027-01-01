import { createMemo, createSignal, For, Show } from 'solid-js';
import { createHostQuery, invoke, refreshHostViews, requestId } from '../../app/host';
import { go, href } from '../../app/navigation';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Collapse } from '../../ui/Collapse';
import { Action, Field, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { SelectMenu } from '../../ui/SelectMenu';
import { toast } from '../../ui/toast';
import type { Bot } from '../bots/live-types';
import type { ProjectRecord, ProjectScheduleItem, ProjectSchedulesSummary } from './live-types';
import { ProjectDirectoryPicker } from './settings/ProjectDirectoryPicker';
import { SlidingSegmentedControl } from './SlidingSegmentedControl';

function formatNextAt(ts?: number): string {
  if (!ts) return '—';
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function ProjectSchedulesView(props: { project: ProjectRecord; bots?: readonly Bot[]; canManage: boolean }) {
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const [filter, setFilter] = createSignal<'all' | 'failed' | 'schedule' | 'watcher'>('all');
  const [expandedConsentKey, setExpandedConsentKey] = createSignal<string>();
  const [dismissedConsentKeys, setDismissedConsentKeys] = createSignal<ReadonlySet<string>>(new Set());
  const [hoveredDotKey, setHoveredDotKey] = createSignal<string>();
  const [createOpen, setCreateOpen] = createSignal<'schedule' | 'watcher' | undefined>();
  const [newName, setNewName] = createSignal('');
  const [freqPreset, setFreqPreset] = createSignal<'daily' | 'weekdays' | 'weekly' | 'custom'>('weekdays');
  const [runTime, setRunTime] = createSignal('09:00');
  const [newCron, setNewCron] = createSignal('0 9 * * 1-5');
  const [executorBotId, setExecutorBotId] = createSignal(props.project.leadBotId);
  const [newRelDir, setNewRelDir] = createSignal('');
  const [dirPickerOpen, setDirPickerOpen] = createSignal(false);
  const [newGlob, setNewGlob] = createSignal('**/*.pdf');
  const [newPrompt, setNewPrompt] = createSignal('');
  const [inspectItem, setInspectItem] = createSignal<ProjectScheduleItem>();
  const [showArchived, setShowArchived] = createSignal(false);

  const boundBots = createMemo(() => {
    const ids = new Set([props.project.leadBotId, ...(props.project.memberBotIds ?? [])]);
    return (props.bots ?? []).filter((b) => ids.has(b.id) && !b.archived);
  });

  const activeExecutorBotId = createMemo(() => {
    const cur = executorBotId();
    const list = boundBots();
    if (list.some((b) => b.id === cur)) return cur;
    if (list.some((b) => b.id === props.project.leadBotId)) return props.project.leadBotId;
    return list[0]?.id ?? props.project.leadBotId;
  });

  function openCreateModal(kind: 'schedule' | 'watcher') {
    setExecutorBotId(props.project.leadBotId);
    setDirPickerOpen(false);
    setCreateOpen(kind);
  }

  function resolveCronFromPreset(): string {
    if (freqPreset() === 'custom') return newCron().trim() || '0 9 * * 1-5';
    const [hhRaw = '9', mmRaw = '0'] = runTime().split(':');
    const hhParsed = Number.parseInt(hhRaw, 10);
    const mmParsed = Number.parseInt(mmRaw, 10);
    const hh = Math.max(0, Math.min(23, Number.isFinite(hhParsed) ? hhParsed : 9));
    const mm = Math.max(0, Math.min(59, Number.isFinite(mmParsed) ? mmParsed : 0));
    if (freqPreset() === 'daily') return `${mm} ${hh} * * *`;
    if (freqPreset() === 'weekly') return `${mm} ${hh} * * 1`;
    return `${mm} ${hh} * * 1-5`;
  }

  const summary = createHostQuery<ProjectSchedulesSummary>(
    'projects.schedules.list',
    () => ({ projectId: props.project.id }),
    true,
  );

  const inspectRunEvents = createHostQuery<
    | Array<{ seq: number; type: string; payload?: Record<string, unknown> }>
    | { events?: Array<{ seq: number; type: string; payload?: Record<string, unknown> }> }
  >(
    'runs.events',
    () => (inspectItem()?.lastRunId ? { runId: inspectItem()!.lastRunId, afterSeq: 0, limit: 80 } : undefined),
    false,
  );

  const inspectEventsList = () => {
    const raw = inspectRunEvents.data();
    return Array.isArray(raw) ? raw : (raw?.events ?? []);
  };

  const activeItems = createMemo(() => (summary.data()?.items ?? []).filter((i) => i.archived !== true));
  const archivedItems = createMemo(() => (summary.data()?.items ?? []).filter((i) => i.archived === true));

  const filteredItems = createMemo(() => {
    const items = activeItems();
    const f = filter();
    if (f === 'failed') return items.filter((i) => i.hasFailure);
    if (f === 'schedule') return items.filter((i) => i.kind === 'schedule');
    if (f === 'watcher') return items.filter((i) => i.kind === 'watcher');
    return items;
  });

  async function handleApprove(key: string, sha256: string) {
    try {
      await invoke('projects.automations.approve', {
        projectId: props.project.id,
        automationKey: key,
        sha256,
      });
      summary.refresh();
      refreshHostViews();
      toast.success(t('desktop.projects.approveAutomation'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleRunNow(scheduleId: string, expectedVersion?: number) {
    try {
      await invoke('schedules.runNow', {
        id: scheduleId,
        requestId: requestId(),
        ...(typeof expectedVersion === 'number' ? { expectedVersion } : {}),
      });
      summary.refresh();
      toast.success(t('desktop.projects.runNow'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleToggle(item: ProjectScheduleItem) {
    try {
      if (item.kind === 'schedule') {
        await invoke('schedules.setEnabled', {
          id: item.id,
          enabled: !item.enabled,
          ...(typeof item.version === 'number' ? { expectedVersion: item.version } : {}),
        });
      } else {
        await invoke('watchers.setEnabled', {
          id: item.id,
          enabled: !item.enabled,
          ...(typeof item.version === 'number' ? { expectedVersion: item.version } : {}),
        });
      }
      summary.refresh();
      toast.success(t('desktop.projects.saved'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  async function submitCreateAutomation(e: Event) {
    e.preventDefault();
    const kind = createOpen();
    if (!kind || !newName().trim() || !newPrompt().trim()) return;
    const targetBot = activeExecutorBotId();
    try {
      if (kind === 'schedule') {
        const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
        await invoke('schedules.save', {
          name: newName().trim(),
          mode: 'bot',
          targetId: targetBot,
          projectId: props.project.id,
          owner: { kind: 'bot', id: targetBot },
          frequency: 'cron',
          cronExpr: resolveCronFromPreset(),
          timeZone,
          instruction: newPrompt().trim(),
          enabled: true,
        });
      } else {
        await invoke('watchers.save', {
          name: newName().trim(),
          botId: targetBot,
          projectId: props.project.id,
          kind: 'file_added',
          relativePath: newRelDir().trim(),
          glob: newGlob().trim() || undefined,
          instruction: newPrompt().trim(),
          enabled: true,
        });
      }
      setCreateOpen(undefined);
      setDirPickerOpen(false);
      setNewName('');
      setNewPrompt('');
      summary.refresh();
      refreshHostViews();
      toast.success(t('desktop.projects.saved'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  const filterOptions = createMemo(() => [
    { value: 'all' as const, label: t('desktop.projects.schedulesFilterAll') },
    {
      value: 'failed' as const,
      label: t('desktop.projects.schedulesFilterFailed'),
      badgeCount: summary.data()?.failedCount ?? 0,
    },
    { value: 'schedule' as const, label: t('desktop.projects.schedulesFilterSchedule') },
    { value: 'watcher' as const, label: t('desktop.projects.schedulesFilterWatcher') },
  ]);

  function dotLabel(dot: string): string {
    if (dot === 'ok') return t('desktop.projects.dotStatusOk');
    if (dot === 'fail') return t('desktop.projects.dotStatusFail');
    if (dot === 'running') return t('desktop.projects.dotStatusRunning');
    return t('desktop.projects.dotStatusQuiet');
  }

  return (
    <div class="project-subview-scroll">
      <div class="project-subview-measure">
        {/* Interactive L2 4-cell metrics strip */}
        <div class="project-metrics-strip">
          <button
            type="button"
            class={['project-metric-cell is-clickable', { 'is-active': filter() === 'all' }]}
            aria-pressed={filter() === 'all' ? 'true' : 'false'}
            onClick={() => setFilter('all')}
          >
            <span class="project-metric-label">{t('desktop.projects.schedulesEnabled')}</span>
            <span class="project-metric-val">{summary.data()?.enabledCount ?? 0}</span>
          </button>
          <button
            type="button"
            class={['project-metric-cell is-clickable', { 'is-active': filter() === 'schedule' }]}
            aria-pressed={filter() === 'schedule' ? 'true' : 'false'}
            onClick={() => setFilter('schedule')}
          >
            <span class="project-metric-label">{t('desktop.projects.schedulesToday')}</span>
            <span class="project-metric-val">{summary.data()?.executedTodayCount ?? 0}</span>
          </button>
          <button
            type="button"
            class={['project-metric-cell is-clickable', { 'is-active': filter() === 'failed' }]}
            aria-pressed={filter() === 'failed' ? 'true' : 'false'}
            onClick={() => setFilter('failed')}
          >
            <span class="project-metric-label">{t('desktop.projects.schedulesFailed')}</span>
            <span class={['project-metric-val', { 'is-danger': (summary.data()?.failedCount ?? 0) > 0 }]}>
              {summary.data()?.failedCount ?? 0}
            </span>
          </button>
          <div class="project-metric-cell" style={{ padding: '8px 10px' }}>
            <span class="project-metric-label">{t('desktop.projects.schedulesNext')}</span>
            <span class="project-metric-val">{formatNextAt(summary.data()?.nextAt)}</span>
          </div>
        </div>

        {/* L3 SHA-256 Automation Consent Decision Card with collapsible rule inspection */}
        <Show
          when={(summary.data()?.pendingConsents ?? []).filter((c) => !dismissedConsentKeys().has(c.key)).length > 0}
        >
          <div class="project-consent-card">
            <div style={{ 'font-weight': 600, 'font-size': '14px' }}>{t('desktop.projects.pendingConsentTitle')}</div>
            <div class="project-conv-meta" style={{ 'white-space': 'normal' }}>
              {t('desktop.projects.pendingConsentDesc')}
            </div>
            <For each={(summary.data()?.pendingConsents ?? []).filter((c) => !dismissedConsentKeys().has(c.key))}>
              {(item) => {
                const isExpanded = () => expandedConsentKey() === item.key;
                const kindLabel = () =>
                  item.kind === 'watcher'
                    ? t('desktop.projects.schedulesFilterWatcher')
                    : t('desktop.projects.schedulesFilterSchedule');
                const specObj = () =>
                  item.spec && typeof item.spec === 'object' ? (item.spec as unknown as Record<string, unknown>) : {};
                return (
                  <div style={{ display: 'flex', 'flex-direction': 'column', gap: '6px' }}>
                    <div
                      style={{
                        display: 'flex',
                        'align-items': 'center',
                        'justify-content': 'space-between',
                        gap: '12px',
                      }}
                    >
                      <div>
                        <strong>{item.name}</strong>
                        <div class="project-conv-meta">
                          {kindLabel()} · {item.sha256.slice(0, 8)}
                        </div>
                      </div>
                      <div style={{ display: 'flex', 'align-items': 'center', gap: '8px' }}>
                        <button
                          type="button"
                          class="project-ghost-btn"
                          onClick={() => setExpandedConsentKey((cur) => (cur === item.key ? undefined : item.key))}
                        >
                          <Icon name={isExpanded() ? 'up' : 'eye'} size="xs" />
                          <span>
                            {t(isExpanded() ? 'desktop.projects.hideRuleSpec' : 'desktop.projects.inspectRuleSpec')}
                          </span>
                        </button>
                        <button
                          type="button"
                          class="project-ghost-btn"
                          onClick={() => setDismissedConsentKeys((prev) => new Set([...prev, item.key]))}
                        >
                          {t('desktop.projects.consentDismiss')}
                        </button>
                        <Show when={props.canManage}>
                          <button
                            type="button"
                            class="project-neutral-cta"
                            onClick={() => void handleApprove(item.key, item.sha256)}
                          >
                            <Icon name="check" size="xs" />
                            <span>{t('desktop.projects.approveAutomation')}</span>
                          </button>
                        </Show>
                      </div>
                    </div>
                    <Collapse open={isExpanded()}>
                      <div class="project-l2-card" style={{ padding: '10px 12px', 'font-size': '12.5px' }}>
                        <Show when={typeof specObj().relativePath === 'string'}>
                          <div>
                            <span class="project-conv-meta">{t('desktop.projects.watcherDirLabel')}: </span>
                            <code>{String(specObj().relativePath)}</code>
                          </div>
                        </Show>
                        <Show when={typeof specObj().glob === 'string'}>
                          <div>
                            <span class="project-conv-meta">{t('desktop.projects.watcherGlobLabel')}: </span>
                            <code>{String(specObj().glob)}</code>
                          </div>
                        </Show>
                        <Show when={typeof specObj().cronExpr === 'string'}>
                          <div>
                            <span class="project-conv-meta">{t('desktop.projects.schedFreqCustom')}: </span>
                            <code>{String(specObj().cronExpr)}</code>
                          </div>
                        </Show>
                        <For
                          each={Object.entries(specObj()).filter(
                            ([k, v]) =>
                              !['relativePath', 'glob', 'cronExpr', 'instruction', 'kind'].includes(k) &&
                              v !== undefined &&
                              v !== null &&
                              v !== '',
                          )}
                        >
                          {([k, v]) => (
                            <div>
                              <span class="project-conv-meta">{k}: </span>
                              <code>{typeof v === 'object' ? JSON.stringify(v) : String(v)}</code>
                            </div>
                          )}
                        </For>
                        <Show when={typeof specObj().instruction === 'string'}>
                          <div style={{ 'margin-top': '4px' }}>
                            <span class="project-conv-meta">{t('desktop.projects.automationPromptLabel')}: </span>
                            <span>{String(specObj().instruction)}</span>
                          </div>
                        </Show>
                      </div>
                    </Collapse>
                  </div>
                );
              }}
            </For>
          </div>
        </Show>

        {/* Filter chips + New Schedule / Watcher Actions */}
        <div
          style={{
            display: 'flex',
            'justify-content': 'space-between',
            'align-items': 'center',
            gap: '10px',
            'flex-wrap': 'wrap',
          }}
        >
          <SlidingSegmentedControl
            options={filterOptions()}
            value={filter()}
            onChange={setFilter}
            ariaLabel={t('desktop.projects.tabSchedules')}
          />
          <Show when={props.canManage}>
            <div style={{ display: 'flex', gap: '6px' }}>
              <Show when={!remote.isRemote()}>
                <button type="button" class="project-ghost-btn" onClick={() => openCreateModal('watcher')}>
                  <Icon name="plus" size="xs" />
                  <span>{t('desktop.projects.newWatcher')}</span>
                </button>
              </Show>
              <button type="button" class="project-neutral-cta" onClick={() => openCreateModal('schedule')}>
                <Icon name="plus" size="xs" />
                <span>{t('desktop.projects.newSchedule')}</span>
              </button>
            </div>
          </Show>
        </div>

        {/* Failure-first Schedule & Watcher Rows */}
        <Show
          when={filteredItems().length > 0}
          fallback={<p class="sidebar-empty">{t('desktop.projects.schedulesEmpty')}</p>}
        >
          <For each={filteredItems()}>
            {(item) => {
              const isSchedule = () => item.kind === 'schedule';
              const canOpenScheduleDetail = () => isSchedule() && props.canManage;
              const openItem = () => {
                if (canOpenScheduleDetail()) go(`schedules/${item.id}`);
                else setInspectItem(item);
              };
              return (
                <div
                  class={['project-schedule-row is-clickable', { 'has-failure': item.hasFailure }]}
                  onClick={(e) => {
                    const target = e.target as HTMLElement | null;
                    if (target?.closest('button, a, .project-health-dots')) return;
                    openItem();
                  }}
                >
                  <Show
                    when={canOpenScheduleDetail()}
                    fallback={
                      <button type="button" class="project-schedule-main" onClick={() => setInspectItem(item)}>
                        <div class="project-schedule-main-top">
                          <strong class="project-schedule-name">{item.name}</strong>
                          <span class="project-conv-meta">
                            {item.targetName} · {item.rhythmLabel}
                          </span>
                        </div>
                        <Show when={item.lastSummary}>
                          <div class="project-conv-meta">{item.lastSummary}</div>
                        </Show>
                      </button>
                    }
                  >
                    <a class="project-schedule-main" href={href(`schedules/${item.id}`)}>
                      <div class="project-schedule-main-top">
                        <strong class="project-schedule-name">{item.name}</strong>
                        <span class="project-conv-meta">
                          {item.targetName} · {item.rhythmLabel}
                        </span>
                      </div>
                      <Show when={item.lastSummary}>
                        <div class="project-conv-meta">{item.lastSummary}</div>
                      </Show>
                    </a>
                  </Show>

                  <div style={{ display: 'flex', 'align-items': 'center', gap: '10px', 'flex-shrink': 0 }}>
                    <div
                      class="project-health-dots"
                      aria-label={t('desktop.projects.schedRecentRunsAria')}
                      onClick={(e) => {
                        e.stopPropagation();
                        setInspectItem(item);
                      }}
                    >
                      <For each={item.recentDots}>
                        {(dot, idx) => {
                          const key = () => `${item.id}:${idx()}`;
                          return (
                            <span
                              class="project-health-dot-wrap"
                              tabindex={0}
                              onMouseEnter={() => setHoveredDotKey(key())}
                              onMouseLeave={() => setHoveredDotKey((cur) => (cur === key() ? undefined : cur))}
                              onFocus={() => setHoveredDotKey(key())}
                              onBlur={() => setHoveredDotKey((cur) => (cur === key() ? undefined : cur))}
                            >
                              <span class={['project-health-dot', `is-${dot}`]} />
                              <Show when={hoveredDotKey() === key()}>
                                <span
                                  class={['project-dot-tooltip', { 'is-end': idx() >= item.recentDots.length - 2 }]}
                                  role="tooltip"
                                >
                                  <div style={{ 'font-weight': 600 }}>{dotLabel(dot)}</div>
                                  <Show when={idx() === item.recentDots.length - 1 && item.lastSummary}>
                                    <div
                                      class="project-conv-meta"
                                      style={{ 'white-space': 'normal', 'margin-top': '2px' }}
                                    >
                                      {item.lastSummary}
                                    </div>
                                  </Show>
                                </span>
                              </Show>
                            </span>
                          );
                        }}
                      </For>
                    </div>
                    <Show
                      when={isSchedule()}
                      fallback={
                        <button
                          type="button"
                          class="project-ghost-btn"
                          onClick={(e) => {
                            e.stopPropagation();
                            setInspectItem(item);
                          }}
                        >
                          <Icon name="eye" size="xs" />
                          <span>{t('desktop.projects.inspectRuleSpec')}</span>
                        </button>
                      }
                    >
                      <button
                        type="button"
                        class="project-ghost-btn"
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleRunNow(item.id, item.version);
                        }}
                      >
                        <Icon name="play" size="xs" />
                        <span>{t('desktop.projects.runNow')}</span>
                      </button>
                    </Show>
                    <Show when={props.canManage && !item.terminalIssue}>
                      <button
                        type="button"
                        class="project-ghost-btn"
                        title={t(item.enabled ? 'desktop.projects.pauseSchedule' : 'desktop.projects.resumeSchedule')}
                        aria-label={t(
                          item.enabled ? 'desktop.projects.pauseSchedule' : 'desktop.projects.resumeSchedule',
                        )}
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleToggle(item);
                        }}
                      >
                        <Icon name={item.enabled ? 'pause' : 'play'} size="xs" />
                      </button>
                    </Show>
                  </div>
                </div>
              );
            }}
          </For>
        </Show>

        <Show when={archivedItems().length > 0}>
          <div style={{ 'margin-top': '8px' }}>
            <button
              type="button"
              class="project-ghost-btn"
              aria-expanded={showArchived() ? 'true' : 'false'}
              onClick={() => setShowArchived((prev) => !prev)}
            >
              <Icon name={showArchived() ? 'down' : 'next'} size="xs" />
              <span>{t('desktop.operations.scheduleArchivedCollapsed', { count: archivedItems().length })}</span>
            </button>
            <Collapse open={showArchived()}>
              <div style={{ display: 'flex', 'flex-direction': 'column', gap: '6px', 'margin-top': '6px' }}>
                <For each={archivedItems()}>
                  {(item) => {
                    const reasonKey =
                      item.archivedReason === 'completed_once'
                        ? 'desktop.operations.scheduleReasonCompletedOnce'
                        : item.archivedReason === 'end_time_reached'
                          ? 'desktop.operations.scheduleReasonEndTimeReached'
                          : item.archivedReason === 'max_runs_reached'
                            ? 'desktop.operations.scheduleReasonMaxRunsReached'
                            : item.archivedReason === 'completed_by_agent'
                              ? 'desktop.operations.scheduleReasonCompletedByAgent'
                              : 'desktop.operations.scheduleReasonManualArchive';
                    return (
                      <div
                        class="project-schedule-row is-clickable"
                        style={{ opacity: 0.78 }}
                        onClick={() => {
                          if (props.canManage) go(`schedules/${item.id}`);
                          else setInspectItem(item);
                        }}
                      >
                        <div class="project-schedule-main">
                          <div class="project-schedule-main-top">
                            <strong class="project-schedule-name">{item.name}</strong>
                            <span class="project-conv-meta">
                              {item.targetName} · {item.rhythmLabel} · {t(reasonKey)}
                            </span>
                          </div>
                        </div>
                      </div>
                    );
                  }}
                </For>
              </div>
            </Collapse>
          </div>
        </Show>
      </div>

      {/* Create Schedule / Watcher Modal */}
      <Show when={createOpen()}>
        {(kind) => (
          <Modal
            title={t(kind() === 'schedule' ? 'desktop.projects.newSchedule' : 'desktop.projects.newWatcher')}
            onClose={() => {
              setCreateOpen(undefined);
              setDirPickerOpen(false);
            }}
          >
            <form class="form" onSubmit={(e) => void submitCreateAutomation(e)}>
              <Field
                label={t('desktop.projects.colName')}
                value={newName()}
                placeholder={t(
                  kind() === 'schedule'
                    ? 'desktop.projects.schedPlaceholderName'
                    : 'desktop.projects.watcherPlaceholderName',
                )}
                onInput={setNewName}
                required
              />

              <Show when={boundBots().length > 1}>
                <div class="field">
                  <span class="field-label">{t('desktop.projects.schedExecutorBotLabel')}</span>
                  <SelectMenu
                    value={activeExecutorBotId()}
                    options={boundBots().map((b) => ({ value: b.id, label: b.name }))}
                    onChange={setExecutorBotId}
                    ariaLabel={t('desktop.projects.schedExecutorBotLabel')}
                  />
                </div>
              </Show>

              <Show
                when={kind() === 'schedule'}
                fallback={
                  <div style={{ display: 'flex', 'flex-direction': 'column', gap: '8px' }}>
                    <div style={{ display: 'grid', 'grid-template-columns': '1fr 1fr', gap: '8px' }}>
                      <div class="field">
                        <span class="field-label">{t('desktop.projects.watcherDirLabel')}</span>
                        <div style={{ display: 'flex', gap: '6px' }}>
                          <input
                            type="text"
                            class="project-create-text-input"
                            value={newRelDir()}
                            placeholder={t('desktop.projects.settingsInboxDirRoot')}
                            onInput={(e) => setNewRelDir(e.currentTarget.value)}
                          />
                          <button type="button" class="project-ghost-btn" onClick={() => setDirPickerOpen((v) => !v)}>
                            <Icon name="folder" size="xs" />
                          </button>
                        </div>
                      </div>
                      <Field
                        label={t('desktop.projects.watcherGlobLabel')}
                        value={newGlob()}
                        placeholder="**/*.pdf"
                        onInput={setNewGlob}
                      />
                    </div>
                    <Show when={dirPickerOpen()}>
                      <ProjectDirectoryPicker
                        projectId={props.project.id}
                        mode="single"
                        selected={newRelDir()}
                        allowRoot={true}
                        onSelectSingle={(dir) => {
                          setNewRelDir(dir ?? '');
                          setDirPickerOpen(false);
                        }}
                        onClose={() => setDirPickerOpen(false)}
                      />
                    </Show>
                  </div>
                }
              >
                <div class="field" style={{ 'margin-top': '10px' }}>
                  <div class="project-filter-pills" style={{ 'margin-bottom': '6px' }}>
                    {(
                      [
                        ['weekdays', 'desktop.projects.schedFreqWeekdays'],
                        ['daily', 'desktop.projects.schedFreqDaily'],
                        ['weekly', 'desktop.projects.schedFreqWeekly'],
                        ['custom', 'desktop.projects.schedFreqCustom'],
                      ] as const
                    ).map(([id, key]) => (
                      <button
                        type="button"
                        class={['project-filter-pill', { 'is-active': freqPreset() === id }]}
                        onClick={() => setFreqPreset(id)}
                      >
                        {t(key)}
                      </button>
                    ))}
                  </div>
                  <Show
                    when={freqPreset() === 'custom'}
                    fallback={
                      <Field
                        type="time"
                        label={t('desktop.projects.schedTimeLabel')}
                        value={runTime()}
                        onInput={setRunTime}
                        required
                      />
                    }
                  >
                    <Field
                      label={t('desktop.projects.schedFreqCustom')}
                      value={newCron()}
                      placeholder="0 9 * * 1-5"
                      onInput={setNewCron}
                      required
                    />
                  </Show>
                </div>
              </Show>
              <label class="field">
                <span class="field-label">{t('desktop.projects.automationPromptLabel')}</span>
                <textarea
                  class="project-editor-textarea"
                  style={{ 'min-height': '100px' }}
                  value={newPrompt()}
                  onInput={(e) => setNewPrompt(e.currentTarget.value)}
                  required
                />
              </label>
              <div class="project-modal-actions">
                <Action onClick={() => setCreateOpen(undefined)}>{t('desktop.projects.cancelEdit')}</Action>
                <button type="submit" class="project-neutral-cta">
                  {t('desktop.projects.saveFile')}
                </button>
              </div>
            </form>
          </Modal>
        )}
      </Show>

      {/* Run Details Drawer / Modal */}
      <Show when={inspectItem()}>
        {(item) => (
          <Modal title={item().name} onClose={() => setInspectItem(undefined)}>
            <div style={{ display: 'flex', 'flex-direction': 'column', gap: '10px' }}>
              <div class="project-l2-card">
                <div class="project-conv-meta">
                  {t(
                    item().kind === 'watcher'
                      ? 'desktop.projects.schedulesFilterWatcher'
                      : 'desktop.projects.schedulesFilterSchedule',
                  )}
                  {' · '}
                  {item().targetName}
                  {' · '}
                  {item().rhythmLabel}
                  <Show when={item().lastStatus}>
                    {' · '}
                    {item().lastStatus === 'ok'
                      ? t('desktop.projects.flowStatusSucceeded')
                      : item().lastStatus === 'fail'
                        ? t('desktop.projects.flowStatusFailed')
                        : item().lastStatus === 'running'
                          ? t('desktop.projects.flowStatusRunning')
                          : item().lastStatus}
                  </Show>
                </div>
                <Show when={item().lastSummary}>
                  <p style={{ margin: '8px 0 0', 'font-size': '13px' }}>{item().lastSummary}</p>
                </Show>
              </div>
              <Show when={inspectEventsList().length > 0}>
                <div class="project-diff-box" style={{ 'max-height': '260px' }}>
                  <For each={inspectEventsList()}>
                    {(ev) => (
                      <div style={{ 'font-size': '12px', padding: '2px 0' }}>
                        <strong>
                          [{ev.seq}] {ev.type}
                        </strong>{' '}
                        <span class="project-conv-meta">{JSON.stringify(ev.payload ?? {}).slice(0, 180)}</span>
                      </div>
                    )}
                  </For>
                </div>
              </Show>
              <div class="project-modal-actions">
                <Action onClick={() => setInspectItem(undefined)}>{t('desktop.base.cancel')}</Action>
                <Show when={item().kind === 'schedule' && props.canManage}>
                  <button
                    type="button"
                    class="project-neutral-cta"
                    onClick={() => {
                      const targetId = item().id;
                      setInspectItem(undefined);
                      go(`schedules/${targetId}`);
                    }}
                  >
                    <Icon name="arrowUpRight" size="xs" />
                    <span>{t('common.action.open')}</span>
                  </button>
                </Show>
              </div>
            </div>
          </Modal>
        )}
      </Show>
    </div>
  );
}
