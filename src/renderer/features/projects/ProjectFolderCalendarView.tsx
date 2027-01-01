import {
  normalizeProjectFolderRelDir,
  resolveEffectiveProjectCalendarMode,
  type ProjectCalendarSubModePref,
} from '@tidehand/composer-kit';
import { createMemo, createSignal, For, Match, Show, Switch } from 'solid-js';
import {
  isProjectDailyNoteEnabled,
  type ProjectManifestV1,
  type ProjectTimelineItem,
  type ProjectTimelineListResult,
} from '../../../shared/projects';
import { createHostQuery, invoke } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { SelectMenu } from '../../ui/SelectMenu';
import { toast } from '../../ui/toast';
import {
  getDesktopProjectFolderViewPrefsEpoch,
  readDesktopProjectFolderViewPref,
  saveDesktopProjectFolderViewPref,
} from './editor/projectFolderViewPrefs';
import type { ProjectActiveSelection } from './live-types';

const CLOSED_STATUSES = new Set(['submitted', 'graded', 'published', 'final', 'done', 'archived', 'completed']);

function todayIso(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function buildMonthGrid(year: number, monthIndex: number): Array<{ iso: string; day: number; inMonth: boolean }> {
  const first = new Date(year, monthIndex, 1);
  const startDow = first.getDay();
  const daysInMonth = new Date(year, monthIndex + 1, 0).getDate();
  const prevDays = new Date(year, monthIndex, 0).getDate();
  const cells: Array<{ iso: string; day: number; inMonth: boolean }> = [];

  for (let i = startDow - 1; i >= 0; i -= 1) {
    const d = new Date(year, monthIndex - 1, prevDays - i);
    const iso = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    cells.push({ iso, day: d.getDate(), inMonth: false });
  }
  for (let day = 1; day <= daysInMonth; day += 1) {
    const iso = `${year}-${String(monthIndex + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    cells.push({ iso, day, inMonth: true });
  }
  let nextDay = 1;
  while (cells.length % 7 !== 0) {
    const d = new Date(year, monthIndex + 1, nextDay);
    const iso = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    cells.push({ iso, day: nextDay, inMonth: false });
    nextDay += 1;
  }
  return cells;
}

function resolveDailyNoteRelPathForDate(template: string, isoDate: string): string {
  const [yyyy = '', mm = '', dd = ''] = isoDate.split('-');
  return template
    .replaceAll('{{YYYY}}', yyyy)
    .replaceAll('{{YYYY-MM}}', `${yyyy}-${mm}`)
    .replaceAll('{{YYYY-MM-DD}}', isoDate)
    .replaceAll('{{date}}', isoDate)
    .replaceAll('{{MM}}', mm)
    .replaceAll('{{DD}}', dd)
    .replace(/^\/+/, '');
}

function isItemOverdue(item: ProjectTimelineItem, today: string): boolean {
  if (!item.resolvedDate || !/^\d{4}-\d{2}-\d{2}$/.test(item.resolvedDate)) return false;
  if (item.dateFieldUsed !== 'due' && item.dateFieldUsed !== 'next_review') return false;
  if (item.resolvedDate >= today) return false;
  const status = typeof item.frontmatter?.status === 'string' ? item.frontmatter.status.toLowerCase() : '';
  return !CLOSED_STATUSES.has(status);
}

function dotToneClass(item: ProjectTimelineItem, today: string): string {
  if (isItemOverdue(item, today)) return 'is-warning';
  const status = typeof item.frontmatter?.status === 'string' ? item.frontmatter.status.toLowerCase() : '';
  const mood = typeof item.frontmatter?.mood === 'string' ? item.frontmatter.mood.toLowerCase() : '';
  if (status === 'final' || status === 'submitted' || status === 'graded' || status === 'published')
    return 'is-success';
  if (mood === 'happy' || mood === 'energized') return 'is-success';
  if (mood === 'anxious' || mood === 'tired') return 'is-warning';
  return 'is-accent';
}

export function ProjectFolderCalendarView(props: {
  hostId?: string;
  projectId: string;
  relDir: string;
  manifest?: ProjectManifestV1;
  canWrite: boolean;
  onSelectEntry: (sel: ProjectActiveSelection) => void;
  onMutated: () => void;
}) {
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const supportsV10 = () => !remote.isRemote() || Boolean(remote.activeHost()?.capabilities?.includes('projects-v10'));
  const now = new Date();
  const [year, setYear] = createSignal(now.getFullYear());
  const [month, setMonth] = createSignal(now.getMonth());
  const [creatingDate, setCreatingDate] = createSignal<string | undefined>();
  const [localOverride, setLocalOverride] = createSignal<{
    scopeKey: string;
    epoch: number;
    subMode?: ProjectCalendarSubModePref;
    selectedField?: string;
  }>();

  const hostId = () => props.hostId ?? 'local';
  const scopeKey = createMemo(() => `${hostId()}::${props.projectId}::${normalizeProjectFolderRelDir(props.relDir)}`);
  const savedPref = createMemo(() => {
    void scopeKey();
    void getDesktopProjectFolderViewPrefsEpoch();
    return readDesktopProjectFolderViewPref(hostId(), props.projectId, props.relDir);
  });
  const selectedField = createMemo<string | undefined>(() => {
    const ov = localOverride();
    const epoch = getDesktopProjectFolderViewPrefsEpoch();
    if (ov && ov.scopeKey === scopeKey() && ov.epoch === epoch && ov.selectedField !== undefined) {
      return ov.selectedField;
    }
    return savedPref()?.calendarDateField;
  });
  const subMode = createMemo<'auto' | ProjectCalendarSubModePref>(() => {
    const ov = localOverride();
    const epoch = getDesktopProjectFolderViewPrefsEpoch();
    if (ov && ov.scopeKey === scopeKey() && ov.epoch === epoch && ov.subMode) return ov.subMode;
    return savedPref()?.calendarSubMode ?? 'auto';
  });

  function selectDateField(field: string) {
    const key = scopeKey();
    const epoch = getDesktopProjectFolderViewPrefsEpoch();
    setLocalOverride((prev) => ({
      ...(prev?.scopeKey === key && prev.epoch === epoch ? prev : {}),
      scopeKey: key,
      epoch,
      selectedField: field,
    }));
    saveDesktopProjectFolderViewPref(hostId(), props.projectId, props.relDir, { calendarDateField: field });
  }

  function selectSubMode(next: ProjectCalendarSubModePref) {
    const key = scopeKey();
    const epoch = getDesktopProjectFolderViewPrefsEpoch();
    setLocalOverride((prev) => ({
      ...(prev?.scopeKey === key && prev.epoch === epoch ? prev : {}),
      scopeKey: key,
      epoch,
      subMode: next,
    }));
    saveDesktopProjectFolderViewPref(hostId(), props.projectId, props.relDir, { calendarSubMode: next });
  }

  const monthCells = createMemo(() => buildMonthGrid(year(), month()));
  const monthLabel = createMemo(() => `${year()}-${String(month() + 1).padStart(2, '0')}`);

  const timelineQuery = createHostQuery<ProjectTimelineListResult>(
    'projects.files.listTimeline',
    () => {
      const cells = monthCells();
      const useMonthBounds = subMode() !== 'timeline';
      return {
        projectId: props.projectId,
        relDir: props.relDir,
        ...(selectedField() ? { dateField: selectedField() } : {}),
        ...(useMonthBounds && cells.length > 0
          ? { dateFrom: cells[0]!.iso, dateTo: cells[cells.length - 1]!.iso }
          : {}),
      };
    },
    true,
  );

  const today = todayIso();
  const data = () => timelineQuery.data();
  const activeField = () => selectedField() ?? data()?.inferredDateField ?? 'date';
  const effectiveMode = createMemo<'month' | 'timeline'>(() =>
    resolveEffectiveProjectCalendarMode(subMode(), data()?.axisKind),
  );

  function formatDateFieldLabel(field: string): string {
    const lower = field.toLowerCase();
    if (lower === 'due') return t('desktop.projects.calFieldDue');
    if (lower === 'date') return t('desktop.projects.calFieldDate');
    if (lower === 'created') return t('desktop.projects.calFieldCreated');
    if (lower === 'mtime') return t('desktop.projects.calFieldMtime');
    if (lower === 'next_review') return t('desktop.projects.calFieldNextReview');
    return field;
  }

  const fieldOptions = createMemo(() => {
    const fields = data()?.availableDateFields ?? ['date'];
    return fields.map((f) => ({ value: f, label: formatDateFieldLabel(f) }));
  });

  const isDailyNoteDir = createMemo(() => {
    if (!isProjectDailyNoteEnabled(props.manifest?.dailyNote)) return false;
    const tpl = props.manifest?.dailyNote?.pathTemplate;
    if (!tpl) return false;
    const cleanDir = props.relDir.replace(/^\/+|\/+$/g, '');
    if (!cleanDir) return true;
    const tplRoot = tpl.replace(/^\/+/, '').split('/')[0] ?? '';
    return cleanDir === tplRoot || cleanDir.startsWith(`${tplRoot}/`);
  });

  const itemsByIso = createMemo(() => {
    const map = new Map<string, ProjectTimelineItem[]>();
    for (const item of data()?.items ?? []) {
      if (!item.resolvedDate || !/^\d{4}-\d{2}-\d{2}$/.test(item.resolvedDate)) continue;
      const bucket = map.get(item.resolvedDate) ?? [];
      bucket.push(item);
      map.set(item.resolvedDate, bucket);
    }
    return map;
  });

  const undatedItems = createMemo(() =>
    (data()?.items ?? []).filter((item) => !item.resolvedDate || !/^\d{4}-\d{2}-\d{2}$/.test(item.resolvedDate)),
  );

  function shiftMonth(delta: number) {
    const d = new Date(year(), month() + delta, 1);
    setYear(d.getFullYear());
    setMonth(d.getMonth());
  }

  async function handleCreateDailyForDate(isoDate: string) {
    if (!props.canWrite || !props.manifest?.dailyNote?.pathTemplate || creatingDate()) return;
    setCreatingDate(isoDate);
    try {
      if (supportsV10()) {
        const res = await invoke<{ relPath: string }>('projects.journal.openOrCreate', {
          projectId: props.projectId,
          date: isoDate,
        });
        props.onMutated();
        timelineQuery.refresh();
        props.onSelectEntry({ kind: 'file', relPath: res.relPath });
        return;
      }
      const targetRel = resolveDailyNoteRelPathForDate(props.manifest.dailyNote.pathTemplate, isoDate);
      const slash = targetRel.lastIndexOf('/');
      const parentRelDir = slash > 0 ? targetRel.slice(0, slash) : '';
      const name = slash >= 0 ? targetRel.slice(slash + 1) : targetRel;
      const initialContent = `---\ndate: ${isoDate}\n---\n\n# ${isoDate}\n\n`;
      const res = await invoke<{ relPath: string }>('projects.files.createEntry', {
        projectId: props.projectId,
        parentRelDir,
        name,
        kind: 'md',
        initialContent,
        onExists: 'open_or_append',
      });
      props.onMutated();
      timelineQuery.refresh();
      props.onSelectEntry({ kind: 'file', relPath: res.relPath });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setCreatingDate(undefined);
    }
  }

  const weekdays = [
    'desktop.projects.calendarWeekdaySun',
    'desktop.projects.calendarWeekdayMon',
    'desktop.projects.calendarWeekdayTue',
    'desktop.projects.calendarWeekdayWed',
    'desktop.projects.calendarWeekdayThu',
    'desktop.projects.calendarWeekdayFri',
    'desktop.projects.calendarWeekdaySat',
  ] as const;

  return (
    <div class="project-calendar-stage">
      <div class="project-calendar-toolbar">
        <div class="project-calendar-toolbar-left">
          <Show when={effectiveMode() === 'month'}>
            <button
              type="button"
              class="icon-button"
              title={t('desktop.projects.calendarPrevMonth')}
              aria-label={t('desktop.projects.calendarPrevMonth')}
              onClick={() => shiftMonth(-1)}
            >
              <Icon name="prev" size="xs" />
            </button>
            <span class="project-calendar-month-label">{monthLabel()}</span>
            <button
              type="button"
              class="icon-button"
              title={t('desktop.projects.calendarNextMonth')}
              aria-label={t('desktop.projects.calendarNextMonth')}
              onClick={() => shiftMonth(1)}
            >
              <Icon name="next" size="xs" />
            </button>
            <button
              type="button"
              class="project-ghost-btn"
              onClick={() => {
                const cur = new Date();
                setYear(cur.getFullYear());
                setMonth(cur.getMonth());
              }}
            >
              {t('desktop.projects.calendarToday')}
            </button>
          </Show>
        </div>

        <div class="project-calendar-toolbar-right">
          <Show when={fieldOptions().length > 0}>
            <SelectMenu
              variant="compact"
              value={activeField()}
              options={fieldOptions()}
              onChange={selectDateField}
              ariaLabel={t('desktop.projects.calendarFieldLabel')}
            />
          </Show>
          <Show when={data()?.axisKind !== 'narrative'}>
            <div class="project-tabs">
              <button
                type="button"
                class={['project-tab-btn', { 'is-active': effectiveMode() === 'month' }]}
                onClick={() => selectSubMode('month')}
              >
                {t('desktop.projects.calendarModeMonth')}
              </button>
              <button
                type="button"
                class={['project-tab-btn', { 'is-active': effectiveMode() === 'timeline' }]}
                onClick={() => selectSubMode('timeline')}
              >
                {t('desktop.projects.calendarModeTimeline')}
              </button>
            </div>
          </Show>
        </div>
      </div>

      <Switch>
        <Match when={effectiveMode() === 'month'}>
          <div class="project-calendar-grid">
            <For each={weekdays}>{(wk) => <div class="project-calendar-weekday">{t(wk)}</div>}</For>
            <For each={monthCells()}>
              {(cell) => {
                const dayItems = () => itemsByIso().get(cell.iso) ?? [];
                const canCreateDaily = () => props.canWrite && isDailyNoteDir() && dayItems().length === 0;
                return (
                  <div
                    class={[
                      'project-calendar-cell',
                      {
                        'is-outside': !cell.inMonth,
                        'is-today': cell.iso === today,
                        'is-creatable': canCreateDaily(),
                      },
                    ]}
                    onClick={() => {
                      if (canCreateDaily()) void handleCreateDailyForDate(cell.iso);
                    }}
                  >
                    <div class="project-calendar-cell-head">
                      <span class="project-calendar-day-num">{cell.day}</span>
                      <Show when={props.canWrite && isDailyNoteDir() && dayItems().length === 0}>
                        <span
                          class="project-calendar-create-hint"
                          title={t('desktop.projects.calendarCreateDailyHint', { date: cell.iso })}
                        >
                          +
                        </span>
                      </Show>
                    </div>
                    <div class="project-calendar-cell-items">
                      <For each={dayItems().slice(0, 3)}>
                        {(item) => {
                          const overdue = isItemOverdue(item, today);
                          return (
                            <button
                              type="button"
                              class={['project-calendar-chip', { 'is-overdue': overdue }]}
                              title={`${item.title}${item.resolvedDate ? ` · ${item.resolvedDate}` : ''} (${item.relPath})`}
                              onClick={(e) => {
                                e.stopPropagation();
                                props.onSelectEntry({ kind: 'file', relPath: item.relPath });
                              }}
                            >
                              <span class={['project-status-dot', dotToneClass(item, today)]} />
                              <span class="project-calendar-chip-title">{item.title}</span>
                            </button>
                          );
                        }}
                      </For>
                      <Show when={dayItems().length > 3}>
                        <span class="project-calendar-more">+{dayItems().length - 3}</span>
                      </Show>
                    </div>
                  </div>
                );
              }}
            </For>
          </div>

          <Show when={undatedItems().length > 0}>
            <div class="project-calendar-undated">
              <div class="project-calendar-undated-title">
                {t('desktop.projects.calendarUndated', { count: undatedItems().length })}
              </div>
              <For each={undatedItems().slice(0, 20)}>
                {(item) => (
                  <button
                    type="button"
                    class="project-timeline-row"
                    onClick={() => props.onSelectEntry({ kind: 'file', relPath: item.relPath })}
                  >
                    <span class="project-timeline-title">{item.title}</span>
                    <Show when={typeof item.wordCount === 'number'}>
                      <span class="project-word-num">
                        {t('desktop.projects.wordCountCompact', { words: item.wordCount!.toLocaleString() })}
                      </span>
                    </Show>
                  </button>
                )}
              </For>
            </div>
          </Show>
        </Match>

        <Match when={true}>
          <Show
            when={(data()?.items?.length ?? 0) > 0}
            fallback={<p class="sidebar-empty">{t('desktop.projects.calendarEmpty')}</p>}
          >
            <div class="project-timeline-rail">
              <For each={data()?.items ?? []}>
                {(item) => {
                  const overdue = isItemOverdue(item, today);
                  const metaParts = () => {
                    const out: string[] = [];
                    if (item.frontmatter?.volume !== undefined) out.push(`V${item.frontmatter.volume}`);
                    if (item.frontmatter?.chapter !== undefined) out.push(`Ch.${item.frontmatter.chapter}`);
                    if (item.resolvedDate) out.push(item.resolvedDate);
                    if (typeof item.frontmatter?.pov === 'string' && item.frontmatter.pov.trim()) {
                      out.push(item.frontmatter.pov.trim());
                    }
                    if (typeof item.frontmatter?.status === 'string' && item.frontmatter.status.trim()) {
                      out.push(item.frontmatter.status.trim());
                    }
                    if (typeof item.frontmatter?.mood === 'string' && item.frontmatter.mood.trim()) {
                      out.push(item.frontmatter.mood.trim());
                    }
                    if (overdue) out.push(t('desktop.projects.calendarOverdue'));
                    return out;
                  };
                  return (
                    <button
                      type="button"
                      class={['project-timeline-row', { 'is-overdue': overdue }]}
                      onClick={() => props.onSelectEntry({ kind: 'file', relPath: item.relPath })}
                    >
                      <span class={['project-status-dot', dotToneClass(item, today)]} />
                      <div class="project-timeline-main">
                        <span class="project-timeline-title">{item.title}</span>
                        <Show when={metaParts().length > 0}>
                          <span class="project-timeline-meta">{metaParts().join(' · ')}</span>
                        </Show>
                      </div>
                      <Show when={typeof item.wordCount === 'number'}>
                        <span class="project-word-num">
                          {t('desktop.projects.wordCountCompact', { words: item.wordCount!.toLocaleString() })}
                        </span>
                      </Show>
                    </button>
                  );
                }}
              </For>
            </div>
          </Show>
        </Match>
      </Switch>
      <Show when={data()?.truncated}>
        <p class="project-calendar-truncated-note">
          {t('desktop.projects.calendarTruncated', { count: (data()?.items?.length ?? 500).toLocaleString() })}
        </p>
      </Show>
    </div>
  );
}
