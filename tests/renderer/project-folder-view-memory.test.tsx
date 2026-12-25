import { createRoot, createSignal } from 'solid-js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectManifestV1, ProjectTimelineListResult } from '../../src/shared/projects';
import {
  clearDesktopProjectFolderViewPrefsForHost,
  readDesktopProjectFolderViewPref,
  saveDesktopProjectFolderViewPref,
  useDesktopProjectFolderViewMode,
} from '../../src/renderer/features/projects/editor/projectFolderViewPrefs';
import type { ProjectActiveSelection, ProjectListDirResponse } from '../../src/renderer/features/projects/live-types';
import { ProjectFolderCalendarView } from '../../src/renderer/features/projects/ProjectFolderCalendarView';
import { flushUi, renderWithProviders } from './render-helper';

function makeTimelineResult(overrides: Partial<ProjectTimelineListResult> = {}): ProjectTimelineListResult {
  return {
    relDir: '01-Daily',
    inferredDateField: 'date',
    availableDateFields: ['date', 'due'],
    axisKind: 'iso_date',
    items: [
      {
        relPath: '01-Daily/2026-12-25.md',
        name: '2026-12-25.md',
        title: 'Dec 25 Entry',
        ext: '.md',
        mtimeMs: 1000,
        size: 120,
        resolvedDate: '2026-12-25',
        dateFieldUsed: 'date',
      },
    ],
    truncated: false,
    ...overrides,
  };
}

describe('Desktop project folder view memory', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('persists folderMode per (hostId, projectId, relDir) with precedence saved > manifest > smart default', async () => {
    const imageExts = new Set(['.png', '.jpg']);
    const manifest: ProjectManifestV1 = {
      schemaVersion: 1,
      propertySchemas: {
        '01-Daily': { fields: [{ key: 'date', type: 'date' }], defaultView: 'calendar' },
      },
    };

    let disposeRoot: (() => void) | undefined;
    let folderMode!: () => string;
    let setFolderMode!: (m: 'list' | 'table' | 'gallery' | 'calendar') => void;
    let setHostId!: (id: string) => void;
    let setSelection!: (sel: ProjectActiveSelection) => void;
    let setDirData!: (d: ProjectListDirResponse | undefined) => void;

    createRoot((dispose) => {
      disposeRoot = dispose;
      const [hostId, _setHostId] = createSignal('local');
      const [projectId] = createSignal('proj-1');
      const [selection, _setSelection] = createSignal<ProjectActiveSelection>({ kind: 'dir', relPath: '01-Daily' });
      const [dirData, _setDirData] = createSignal<ProjectListDirResponse | undefined>({
        relDir: '01-Daily',
        entries: [],
        pinnedEntries: [],
        aiReadOnlyDir: false,
        truncated: false,
      });
      setHostId = _setHostId;
      setSelection = _setSelection;
      setDirData = _setDirData;

      const controller = useDesktopProjectFolderViewMode({
        hostId,
        projectId,
        selection,
        manifest: () => manifest,
        dirData,
        imageExts,
      });
      folderMode = controller.folderMode;
      setFolderMode = controller.setFolderMode;
    });

    await flushUi(1);
    // Manifest default applies synchronously without polluting localStorage.
    expect(folderMode()).toBe('calendar');
    expect(readDesktopProjectFolderViewPref('local', 'proj-1', '01-Daily')).toBeNull();

    // Explicit user toggle saves to localStorage.
    setFolderMode('table');
    await flushUi(1);
    expect(folderMode()).toBe('table');
    expect(readDesktopProjectFolderViewPref('local', 'proj-1', '01-Daily')?.viewMode).toBe('table');

    // Switch to a file, then back to 01-Daily: still remembers 'table'.
    setSelection({ kind: 'file', relPath: '01-Daily/2026-12-25.md' });
    setSelection({ kind: 'dir', relPath: '01-Daily' });
    await flushUi(1);
    expect(folderMode()).toBe('table');

    // Switch to 02-Photos while dirData is still stale ('01-Daily'): ignores stale entries, then picks smart 'gallery'.
    setSelection({ kind: 'dir', relPath: '02-Photos' });
    await flushUi(1);
    expect(folderMode()).toBe('list');
    setDirData({
      relDir: '02-Photos',
      entries: [
        {
          relPath: '02-Photos/a.png',
          name: 'a.png',
          kind: 'file',
          ext: '.png',
          size: 10,
          mtimeMs: 1,
          tier: 'view_only',
          editable: false,
          aiReadOnly: false,
        },
      ],
      pinnedEntries: [],
      aiReadOnlyDir: false,
      truncated: false,
    });
    await flushUi(1);
    expect(folderMode()).toBe('gallery');
    // Smart heuristic never writes to localStorage.
    expect(readDesktopProjectFolderViewPref('local', 'proj-1', '02-Photos')).toBeNull();

    // Switch host to remote-host-1 and open 01-Daily: isolated from local preference.
    setHostId('remote-host-1');
    setSelection({ kind: 'dir', relPath: '01-Daily' });
    await flushUi(1);
    expect(folderMode()).toBe('calendar');
    disposeRoot?.();

    // Clear host removes only that host's persisted prefs.
    saveDesktopProjectFolderViewPref('remote-host-1', 'proj-1', '01-Daily', { viewMode: 'list' });
    clearDesktopProjectFolderViewPrefsForHost('remote-host-1');
    expect(readDesktopProjectFolderViewPref('remote-host-1', 'proj-1', '01-Daily')).toBeNull();
    expect(readDesktopProjectFolderViewPref('local', 'proj-1', '01-Daily')?.viewMode).toBe('table');
  });

  it('remembers Calendar month vs timeline subMode across remount and skips month bounds for timeline', async () => {
    const view1 = renderWithProviders(
      () => (
        <ProjectFolderCalendarView
          hostId="local"
          projectId="proj-1"
          relDir="01-Daily"
          canWrite={true}
          onSelectEntry={vi.fn()}
          onMutated={vi.fn()}
        />
      ),
      {
        language: 'zh-CN',
        handlers: {
          'projects.files.listTimeline': () => makeTimelineResult(),
        },
      },
    );
    await flushUi(3);

    // Defaults to Month grid and sends dateFrom/dateTo bounds.
    expect(view1.container.querySelector('.project-calendar-grid')).not.toBeNull();
    const firstCalls = view1.bridge.calls.filter((c) => c.action === 'projects.files.listTimeline');
    expect(firstCalls.some((c) => typeof (c.input as { dateFrom?: unknown })?.dateFrom === 'string')).toBe(true);

    // Click Timeline tab (时间轴) -> persists calendarSubMode = 'timeline' and switches UI to timeline rail.
    const timelineBtn = Array.from(view1.container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('时间轴'),
    );
    expect(timelineBtn).toBeDefined();
    timelineBtn!.click();
    await flushUi(3);

    expect(readDesktopProjectFolderViewPref('local', 'proj-1', '01-Daily')?.calendarSubMode).toBe('timeline');
    expect(view1.container.querySelector('.project-timeline-rail')).not.toBeNull();
    view1.unmount();

    // Remount (revisiting folder or app restart): immediately restores Timeline with zero dateFrom/dateTo bounds.
    const view2 = renderWithProviders(
      () => (
        <ProjectFolderCalendarView
          hostId="local"
          projectId="proj-1"
          relDir="01-Daily"
          canWrite={true}
          onSelectEntry={vi.fn()}
          onMutated={vi.fn()}
        />
      ),
      {
        language: 'zh-CN',
        handlers: {
          'projects.files.listTimeline': () => makeTimelineResult(),
        },
      },
    );
    await flushUi(3);

    expect(view2.container.querySelector('.project-timeline-rail')).not.toBeNull();
    expect(view2.container.querySelector('.project-calendar-grid')).toBeNull();
    const secondCalls = view2.bridge.calls.filter((c) => c.action === 'projects.files.listTimeline');
    expect(secondCalls.length).toBeGreaterThan(0);
    expect(
      secondCalls.every((c) => {
        const inp = c.input as { dateFrom?: unknown; dateTo?: unknown } | undefined;
        return inp?.dateFrom === undefined && inp?.dateTo === undefined;
      }),
    ).toBe(true);
    view2.unmount();
  });

  it('forces narrative axis folders to timeline without overwriting saved month preference', async () => {
    saveDesktopProjectFolderViewPref('local', 'proj-1', '04-Chapters', {
      viewMode: 'calendar',
      calendarSubMode: 'month',
    });

    const view = renderWithProviders(
      () => (
        <ProjectFolderCalendarView
          hostId="local"
          projectId="proj-1"
          relDir="04-Chapters"
          canWrite={true}
          onSelectEntry={vi.fn()}
          onMutated={vi.fn()}
        />
      ),
      {
        language: 'zh-CN',
        handlers: {
          'projects.files.listTimeline': () =>
            makeTimelineResult({
              relDir: '04-Chapters',
              inferredDateField: 'timeline_day',
              availableDateFields: ['timeline_day'],
              axisKind: 'narrative',
              items: [
                {
                  relPath: '04-Chapters/ch1.md',
                  name: 'ch1.md',
                  title: 'Chapter 1',
                  ext: '.md',
                  mtimeMs: 1000,
                  size: 50,
                  resolvedDate: 'Day 1',
                  dateFieldUsed: 'timeline_day',
                },
              ],
            }),
        },
      },
    );
    await flushUi(3);

    expect(view.container.querySelector('.project-timeline-rail')).not.toBeNull();
    expect(view.container.querySelector('.project-calendar-grid')).toBeNull();
    expect(readDesktopProjectFolderViewPref('local', 'proj-1', '04-Chapters')?.calendarSubMode).toBe('month');
    view.unmount();
  });

  it('honors manifest.defaultView over smartPick even when dirData arrives before manifest, and invalidates mounted overrides on host clear', async () => {
    const imageExts = new Set(['.png', '.jpg']);
    let disposeRoot: (() => void) | undefined;
    let folderMode!: () => string;
    let setFolderMode!: (m: 'list' | 'table' | 'gallery' | 'calendar') => void;
    let setManifest!: (m: ProjectManifestV1 | undefined) => void;

    createRoot((dispose) => {
      disposeRoot = dispose;
      const [hostId] = createSignal('remote-1');
      const [projectId] = createSignal('proj-1');
      const [selection] = createSignal<ProjectActiveSelection>({ kind: 'dir', relPath: '01-Daily' });
      const [manifest, _setManifest] = createSignal<ProjectManifestV1 | undefined>(undefined);
      const [dirData] = createSignal<ProjectListDirResponse | undefined>({
        relDir: '01-Daily',
        entries: [
          {
            relPath: '01-Daily/a.md',
            name: 'a.md',
            kind: 'file',
            ext: '.md',
            size: 10,
            mtimeMs: 1,
            tier: 'editable',
            editable: true,
            aiReadOnly: false,
            frontmatter: { status: 'draft' },
          },
          {
            relPath: '01-Daily/b.md',
            name: 'b.md',
            kind: 'file',
            ext: '.md',
            size: 10,
            mtimeMs: 2,
            tier: 'editable',
            editable: true,
            aiReadOnly: false,
            frontmatter: { status: 'done' },
          },
        ],
        pinnedEntries: [],
        aiReadOnlyDir: false,
        truncated: false,
      });
      setManifest = _setManifest;

      const controller = useDesktopProjectFolderViewMode({
        hostId,
        projectId,
        selection,
        manifest,
        dirData,
        imageExts,
      });
      folderMode = controller.folderMode;
      setFolderMode = controller.setFolderMode;
    });

    await flushUi(1);
    // Before manifest arrives, smart heuristic picks 'table' (>=2 frontmatter files).
    expect(folderMode()).toBe('table');

    // Once manifest arrives declaring defaultView: 'calendar', manifest MUST beat smartPick.
    setManifest({
      schemaVersion: 1,
      propertySchemas: {
        '01-Daily': { fields: [{ key: 'date', type: 'date' }], defaultView: 'calendar' },
      },
    });
    await flushUi(1);
    expect(folderMode()).toBe('calendar');

    // Explicit user override beats manifest, and clearing host immediately drops the mounted override.
    setFolderMode('list');
    await flushUi(1);
    expect(folderMode()).toBe('list');
    clearDesktopProjectFolderViewPrefsForHost('remote-1');
    await flushUi(1);
    expect(folderMode()).toBe('calendar');
    disposeRoot?.();
  });

  it('persists selected calendarDateField across remount and resets mounted override on host clear', async () => {
    saveDesktopProjectFolderViewPref('remote-1', 'proj-1', '01-Daily', {
      viewMode: 'calendar',
      calendarSubMode: 'timeline',
      calendarDateField: 'due',
    });

    const view = renderWithProviders(
      () => (
        <ProjectFolderCalendarView
          hostId="remote-1"
          projectId="proj-1"
          relDir="01-Daily"
          canWrite={true}
          onSelectEntry={vi.fn()}
          onMutated={vi.fn()}
        />
      ),
      {
        language: 'zh-CN',
        handlers: {
          'projects.files.listTimeline': (input) => {
            const field = (input as { dateField?: string } | undefined)?.dateField ?? 'date';
            return makeTimelineResult({ inferredDateField: field });
          },
        },
      },
    );
    await flushUi(3);

    const callsBeforeClear = view.bridge.calls.filter((c) => c.action === 'projects.files.listTimeline');
    expect(callsBeforeClear.some((c) => (c.input as { dateField?: string })?.dateField === 'due')).toBe(true);
    expect(view.container.querySelector('.project-timeline-rail')).not.toBeNull();

    // Clearing the host invalidates saved prefs & mounted overrides immediately -> returns to default Month grid.
    clearDesktopProjectFolderViewPrefsForHost('remote-1');
    await flushUi(3);
    expect(view.container.querySelector('.project-calendar-grid')).not.toBeNull();
    view.unmount();
  });
});
