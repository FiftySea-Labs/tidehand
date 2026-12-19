import { createMemo, createSignal, For, Show } from 'solid-js';
import { createHostQuery, invoke, refreshHostViews, requestId } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { toast } from '../../ui/toast';
import type { ProjectRecord, ProjectSchedulesSummary } from './live-types';

function formatNextAt(ts?: number): string {
  if (!ts) return '—';
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function ProjectSchedulesView(props: { project: ProjectRecord; canManage: boolean }) {
  const { t } = usePreferences();
  const [filter, setFilter] = createSignal<'all' | 'failed' | 'schedule' | 'watcher'>('all');

  const summary = createHostQuery<ProjectSchedulesSummary>(
    'projects.schedules.list',
    () => ({ projectId: props.project.id }),
    true,
  );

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

  async function handleToggle(scheduleId: string, enabled: boolean, expectedVersion?: number) {
    try {
      await invoke('schedules.setEnabled', {
        id: scheduleId,
        enabled: !enabled,
        ...(typeof expectedVersion === 'number' ? { expectedVersion } : {}),
      });
      summary.refresh();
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

        {/* Filter chips */}
        <div class="project-tabs" style={{ 'align-self': 'flex-start' }}>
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

        {/* Failure-first Schedule & Watcher Rows */}
        <Show
          when={filteredItems().length > 0}
          fallback={<p class="sidebar-empty">{t('desktop.projects.schedulesEmpty')}</p>}
        >
          <For each={filteredItems()}>
            {(item) => (
              <div class={['project-schedule-row', { 'has-failure': item.hasFailure }]}>
                <div style={{ 'min-width': 0, display: 'flex', 'flex-direction': 'column', gap: '4px' }}>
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

                <div style={{ display: 'flex', 'align-items': 'center', gap: '12px', 'flex-shrink': 0 }}>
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
                    <Show when={props.canManage}>
                      <button
                        type="button"
                        class="project-ghost-btn"
                        title={t(item.enabled ? 'desktop.projects.pauseSchedule' : 'desktop.projects.resumeSchedule')}
                        aria-label={t(
                          item.enabled ? 'desktop.projects.pauseSchedule' : 'desktop.projects.resumeSchedule',
                        )}
                        onClick={() => void handleToggle(item.id, item.enabled, item.version)}
                      >
                        <Icon name={item.enabled ? 'pause' : 'play'} size="xs" />
                      </button>
                    </Show>
                  </Show>
                </div>
              </div>
            )}
          </For>
        </Show>
      </div>
    </div>
  );
}
