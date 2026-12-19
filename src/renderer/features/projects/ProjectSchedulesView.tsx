import { createMemo, createSignal, For, Show } from 'solid-js';
import { createHostQuery, invoke, refreshHostViews, requestId } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Action, Field, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { toast } from '../../ui/toast';
import type { ProjectRecord, ProjectScheduleItem, ProjectSchedulesSummary } from './live-types';

function formatNextAt(ts?: number): string {
  if (!ts) return '—';
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function ProjectSchedulesView(props: { project: ProjectRecord; canManage: boolean }) {
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const [filter, setFilter] = createSignal<'all' | 'failed' | 'schedule' | 'watcher'>('all');
  const [createOpen, setCreateOpen] = createSignal<'schedule' | 'watcher' | undefined>();
  const [newName, setNewName] = createSignal('');
  const [newCron, setNewCron] = createSignal('0 9 * * 1-5');
  const [newRelDir, setNewRelDir] = createSignal('04-Research');
  const [newGlob, setNewGlob] = createSignal('**/*.pdf');
  const [newPrompt, setNewPrompt] = createSignal('');
  const [inspectItem, setInspectItem] = createSignal<ProjectScheduleItem>();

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

  const filteredItems = createMemo(() => {
    const items = summary.data()?.items ?? [];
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
    try {
      if (kind === 'schedule') {
        const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
        await invoke('schedules.save', {
          name: newName().trim(),
          mode: 'bot',
          targetId: props.project.leadBotId,
          owner: { kind: 'bot', id: props.project.leadBotId },
          frequency: 'cron',
          cronExpr: newCron().trim(),
          timeZone,
          instruction: newPrompt().trim(),
          enabled: true,
        });
      } else {
        await invoke('watchers.save', {
          name: newName().trim(),
          botId: props.project.leadBotId,
          projectId: props.project.id,
          kind: 'file_added',
          relativePath: newRelDir().trim(),
          glob: newGlob().trim() || undefined,
          instruction: newPrompt().trim(),
          enabled: true,
        });
      }
      setCreateOpen(undefined);
      setNewName('');
      setNewPrompt('');
      summary.refresh();
      refreshHostViews();
      toast.success(t('desktop.projects.saved'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <div class="project-subview-scroll">
      <div class="project-subview-measure">
        {/* L2 4-cell metrics strip */}
        <div class="project-metrics-strip">
          <div class="project-metric-cell">
            <span class="project-metric-label">{t('desktop.projects.schedulesEnabled')}</span>
            <span class="project-metric-val">{summary.data()?.enabledCount ?? 0}</span>
          </div>
          <div class="project-metric-cell">
            <span class="project-metric-label">{t('desktop.projects.schedulesToday')}</span>
            <span class="project-metric-val">{summary.data()?.executedTodayCount ?? 0}</span>
          </div>
          <div class="project-metric-cell">
            <span class="project-metric-label">{t('desktop.projects.schedulesFailed')}</span>
            <span class={['project-metric-val', { 'is-danger': (summary.data()?.failedCount ?? 0) > 0 }]}>
              {summary.data()?.failedCount ?? 0}
            </span>
          </div>
          <div class="project-metric-cell">
            <span class="project-metric-label">{t('desktop.projects.schedulesNext')}</span>
            <span class="project-metric-val">{formatNextAt(summary.data()?.nextAt)}</span>
          </div>
        </div>

        {/* L3 SHA-256 Automation Consent Decision Card */}
        <Show when={(summary.data()?.pendingConsents?.length ?? 0) > 0}>
          <div class="project-consent-card">
            <div style={{ 'font-weight': 600, 'font-size': '14px' }}>{t('desktop.projects.pendingConsentTitle')}</div>
            <div class="project-conv-meta" style={{ 'white-space': 'normal' }}>
              {t('desktop.projects.pendingConsentDesc')}
            </div>
            <For each={summary.data()?.pendingConsents ?? []}>
              {(item) => (
                <div
                  style={{ display: 'flex', 'align-items': 'center', 'justify-content': 'space-between', gap: '12px' }}
                >
                  <div>
                    <strong>{item.name}</strong>
                    <div class="project-conv-meta">
                      {item.kind} · {item.sha256.slice(0, 12)}
                    </div>
                  </div>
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
              )}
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
          <div class="project-tabs">
            {(
              [
                ['all', 'desktop.projects.schedulesFilterAll'],
                ['failed', 'desktop.projects.schedulesFilterFailed'],
                ['schedule', 'desktop.projects.schedulesFilterSchedule'],
                ['watcher', 'desktop.projects.schedulesFilterWatcher'],
              ] as const
            ).map(([val, labelKey]) => (
              <button
                type="button"
                class={['project-tab-btn', { 'is-active': filter() === val }]}
                onClick={() => setFilter(val)}
              >
                {t(labelKey)}
              </button>
            ))}
          </div>
          <Show when={props.canManage}>
            <div style={{ display: 'flex', gap: '6px' }}>
              <Show when={!remote.isRemote()}>
                <button type="button" class="project-ghost-btn" onClick={() => setCreateOpen('watcher')}>
                  <Icon name="plus" size="xs" />
                  <span>{t('desktop.projects.newWatcher')}</span>
                </button>
              </Show>
              <button type="button" class="project-neutral-cta" onClick={() => setCreateOpen('schedule')}>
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
            {(item) => (
              <div class={['project-schedule-row', { 'has-failure': item.hasFailure }]}>
                <div
                  style={{
                    'min-width': 0,
                    display: 'flex',
                    'flex-direction': 'column',
                    gap: '4px',
                    cursor: 'pointer',
                    flex: 1,
                  }}
                  onClick={() => setInspectItem(item)}
                >
                  <div style={{ display: 'flex', 'align-items': 'center', gap: '8px' }}>
                    <strong style={{ 'font-size': '14px' }}>{item.name}</strong>
                    <span class="project-conv-meta">
                      {item.targetName} · {item.rhythmLabel}
                    </span>
                  </div>
                  <Show when={item.lastSummary}>
                    <div class="project-conv-meta">{item.lastSummary}</div>
                  </Show>
                </div>

                <div style={{ display: 'flex', 'align-items': 'center', gap: '10px', 'flex-shrink': 0 }}>
                  <div class="project-health-dots" aria-label="Recent 7 runs">
                    <For each={item.recentDots}>{(dot) => <span class={['project-health-dot', `is-${dot}`]} />}</For>
                  </div>
                  <Show when={item.kind === 'schedule'}>
                    <button
                      type="button"
                      class="project-ghost-btn"
                      onClick={() => void handleRunNow(item.id, item.version)}
                    >
                      <Icon name="play" size="xs" />
                      <span>{t('desktop.projects.runNow')}</span>
                    </button>
                  </Show>
                  <Show when={props.canManage}>
                    <button
                      type="button"
                      class="project-ghost-btn"
                      title={t(item.enabled ? 'desktop.projects.pauseSchedule' : 'desktop.projects.resumeSchedule')}
                      aria-label={t(
                        item.enabled ? 'desktop.projects.pauseSchedule' : 'desktop.projects.resumeSchedule',
                      )}
                      onClick={() => void handleToggle(item)}
                    >
                      <Icon name={item.enabled ? 'pause' : 'play'} size="xs" />
                    </button>
                  </Show>
                </div>
              </div>
            )}
          </For>
        </Show>
      </div>

      {/* Create Schedule / Watcher Modal */}
      <Show when={createOpen()}>
        {(kind) => (
          <Modal
            title={t(kind() === 'schedule' ? 'desktop.projects.newSchedule' : 'desktop.projects.newWatcher')}
            onClose={() => setCreateOpen(undefined)}
          >
            <form class="form" onSubmit={(e) => void submitCreateAutomation(e)}>
              <Field
                label={t('desktop.projects.colName')}
                value={newName()}
                placeholder={kind() === 'schedule' ? 'Daily Pre-market Brief' : 'Digest New Research PDFs'}
                onInput={setNewName}
                required
              />
              <Show
                when={kind() === 'schedule'}
                fallback={
                  <div style={{ display: 'grid', 'grid-template-columns': '1fr 1fr', gap: '8px' }}>
                    <Field
                      label={t('desktop.projects.watcherDirLabel')}
                      value={newRelDir()}
                      placeholder="04-Research"
                      onInput={setNewRelDir}
                      required
                    />
                    <Field
                      label={t('desktop.projects.watcherGlobLabel')}
                      value={newGlob()}
                      placeholder="**/*.pdf"
                      onInput={setNewGlob}
                    />
                  </div>
                }
              >
                <Field label="Cron" value={newCron()} placeholder="0 9 * * 1-5" onInput={setNewCron} required />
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
                  {item().kind} · {item().targetName} · {item().rhythmLabel} · {item().lastStatus}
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
                <Action onClick={() => setInspectItem(undefined)}>{t('desktop.projects.cancelEdit')}</Action>
              </div>
            </div>
          </Modal>
        )}
      </Show>
    </div>
  );
}
