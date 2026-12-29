import { createSignal, Show } from 'solid-js';
import type { ProjectJournalNeighborsResult } from '../../../shared/projects';
import { createHostQuery, invoke } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { toast } from '../../ui/toast';

function shiftIsoDate(isoDate: string, deltaDays: number): string {
  const [y, m, d] = isoDate.split('-').map((n) => Number.parseInt(n, 10));
  const next = new Date(y!, (m ?? 1) - 1, (d ?? 1) + deltaDays, 12, 0, 0, 0);
  return `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, '0')}-${String(next.getDate()).padStart(2, '0')}`;
}

export function ProjectDailyNavBar(props: {
  projectId: string;
  relPath: string;
  canWrite: boolean;
  dailyEnabled: boolean;
  onOpenRelPath: (relPath: string) => void;
  onMutated: () => void;
}) {
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const [busy, setBusy] = createSignal(false);
  const [dismissedCarryoverFor, setDismissedCarryoverFor] = createSignal<string>();

  const supportsV10 = () => !remote.isRemote() || Boolean(remote.activeHost()?.capabilities?.includes('projects-v10'));

  const neighborsQuery = createHostQuery<ProjectJournalNeighborsResult>(
    'projects.journal.neighbors',
    () => (props.dailyEnabled && supportsV10() ? { projectId: props.projectId, relPath: props.relPath } : undefined),
    true,
  );

  const info = () => neighborsQuery.data();

  async function jumpToDate(isoDate: string, existingRelPath?: string) {
    if (existingRelPath) {
      props.onOpenRelPath(existingRelPath);
      return;
    }
    if (!props.canWrite || busy()) return;
    setBusy(true);
    try {
      const res = await invoke<{ relPath: string }>('projects.journal.openOrCreate', {
        projectId: props.projectId,
        date: isoDate,
      });
      props.onMutated();
      props.onOpenRelPath(res.relPath);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleCarryover() {
    const carryover = info()?.unfinishedFromPrev;
    if (!carryover || !props.canWrite || busy()) return;
    setBusy(true);
    try {
      await invoke('projects.journal.rolloverTasks', {
        projectId: props.projectId,
        targetRelPath: props.relPath,
        sourceDate: carryover.sourceDate,
        tasks: carryover.tasks.map((item) => item.text),
      });
      setDismissedCarryoverFor(props.relPath);
      neighborsQuery.refresh();
      props.onMutated();
      toast.success(t('desktop.projects.journalCarryoverDone', { count: carryover.tasks.length }));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Show when={info()?.isDailyNote && info()?.date}>
      {(date) => {
        const prevDate = () => info()?.prevDate ?? shiftIsoDate(date(), -1);
        const nextDate = () => info()?.nextDate ?? shiftIsoDate(date(), 1);
        const carryover = () => (dismissedCarryoverFor() === props.relPath ? undefined : info()?.unfinishedFromPrev);
        return (
          <div class="project-daily-nav-wrap">
            <div class="project-daily-nav-bar">
              <button
                type="button"
                class="project-ghost-btn"
                disabled={busy() || (!info()?.prevRelPath && !props.canWrite)}
                onClick={() => void jumpToDate(prevDate(), info()?.prevRelPath)}
              >
                <Icon name="back" size="xs" />
                <span>{prevDate()}</span>
              </button>
              <span class="project-daily-nav-current">
                <Icon name="calendar" size="xs" />
                <span>{date()}</span>
              </span>
              <button
                type="button"
                class="project-ghost-btn"
                disabled={busy() || (!info()?.nextRelPath && !props.canWrite)}
                onClick={() => void jumpToDate(nextDate(), info()?.nextRelPath)}
              >
                <span>{nextDate()}</span>
                <Icon name="next" size="xs" />
              </button>
            </div>

            <Show when={props.canWrite && carryover()}>
              {(pending) => (
                <div class="project-daily-carryover-rail" role="status">
                  <span class="project-daily-carryover-text">
                    {t('desktop.projects.journalCarryoverPrompt', {
                      count: pending().tasks.length,
                      date: pending().sourceDate,
                    })}
                  </span>
                  <div class="project-daily-carryover-actions">
                    <button
                      type="button"
                      class="project-ghost-btn"
                      disabled={busy()}
                      onClick={() => void handleCarryover()}
                    >
                      {t('desktop.projects.journalCarryoverAction')}
                    </button>
                    <button
                      type="button"
                      class="icon-button"
                      aria-label={t('desktop.base.close')}
                      onClick={() => setDismissedCarryoverFor(props.relPath)}
                    >
                      <Icon name="close" size="xs" />
                    </button>
                  </div>
                </div>
              )}
            </Show>
          </div>
        );
      }}
    </Show>
  );
}
