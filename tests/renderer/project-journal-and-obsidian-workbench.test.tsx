import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ProjectFileContextResult,
  ProjectJournalNeighborsResult,
  ProjectPropertiesSummary,
  ProjectTasksListResult,
} from '../../src/shared/projects';
import {
  readDefaultMarkdownDocMode,
  writeDefaultMarkdownDocMode,
} from '../../src/renderer/features/projects/editor/projectDocModePref';
import { buildExternalConflictPatch } from '../../src/renderer/features/projects/editor/projectReadingActions';
import { ProjectContextRail } from '../../src/renderer/features/projects/ProjectContextRail';
import { ProjectDailyNavBar } from '../../src/renderer/features/projects/ProjectDailyNavBar';
import { ProjectTagTaskRail } from '../../src/renderer/features/projects/ProjectTagTaskRail';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

describe('Desktop Projects v10: Daily Journal & Obsidian Workbench', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
    window.localStorage.clear();
    vi.restoreAllMocks();
  });

  it('displays a readable Unicode path in both conflict diff headers', () => {
    const patch = buildExternalConflictPatch('周报.md', 'Disk text', 'Local text');
    expect(patch).toContain('--- 周报.md (disk)');
    expect(patch).toContain('+++ 周报.md (my draft)');
  });

  it('defaults editable Markdown open mode to live_preview and persists user changes', () => {
    expect(readDefaultMarkdownDocMode()).toBe('live_preview');
    writeDefaultMarkdownDocMode('read');
    expect(readDefaultMarkdownDocMode()).toBe('read');
  });

  it('renders ProjectDailyNavBar with prev/next dates and carries over unfinished tasks on click', async () => {
    const rolloverCalls: Array<Record<string, unknown>> = [];
    const onOpenRelPath = vi.fn();
    const onMutated = vi.fn();

    view = renderWithProviders(
      () => (
        <ProjectDailyNavBar
          projectId="prj_1"
          relPath="01-Daily/2026/2026-12/2026-12-29.md"
          canWrite={true}
          dailyEnabled={true}
          onOpenRelPath={onOpenRelPath}
          onMutated={onMutated}
        />
      ),
      {
        language: 'en',
        handlers: {
          'projects.journal.neighbors': (): ProjectJournalNeighborsResult => ({
            isDailyNote: true,
            date: '2026-12-29',
            prevDate: '2026-12-28',
            prevRelPath: '01-Daily/2026/2026-12/2026-12-28.md',
            unfinishedFromPrev: {
              sourceRelPath: '01-Daily/2026/2026-12/2026-12-28.md',
              sourceDate: '2026-12-28',
              tasks: [{ lineNumber: 5, text: 'Finish Q1 review' }],
            },
          }),
          'projects.journal.rolloverTasks': (input = {}) => {
            rolloverCalls.push(input as Record<string, unknown>);
            return { relPath: '01-Daily/2026/2026-12/2026-12-29.md', addedCount: 1 };
          },
        },
      },
    );

    await flushUi();
    expect(view.container.textContent).toContain('2026-12-29');
    expect(view.container.textContent).toContain('2026-12-28');
    expect(view.container.textContent).toContain('1 unfinished task(s) from 2026-12-28');

    const carryBtn = Array.from(view.container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Carry over'),
    );
    expect(carryBtn).toBeTruthy();
    carryBtn!.click();
    await flushUi();
    expect(rolloverCalls.length).toBe(1);
    expect(rolloverCalls[0]?.tasks).toEqual(['Finish Q1 review']);
    expect(onMutated).toHaveBeenCalledTimes(1);
  });

  it('renders ProjectContextRail with backlinks, outgoing links, 1-click mention linking, and related notes', async () => {
    const linkCalls: Array<Record<string, unknown>> = [];
    const onMutated = vi.fn();

    view = renderWithProviders(
      () => (
        <ProjectContextRail
          projectId="prj_1"
          relPath="Vision.md"
          headings={[{ level: 1, text: 'Overview', slug: 'overview', line: 1 }]}
          canWrite={true}
          onJumpHeading={vi.fn()}
          onOpenFile={vi.fn()}
          onCreateOrOpenLink={vi.fn()}
          onMutated={onMutated}
        />
      ),
      {
        language: 'en',
        handlers: {
          'projects.files.context': (): ProjectFileContextResult => ({
            relPath: 'Vision.md',
            backlinks: [{ relPath: 'Notes.md', name: 'Notes.md', title: 'Notes', mtimeMs: 1 }],
            outgoingLinks: [{ rawTarget: 'Future Note', exists: false }],
            unlinkedMentions: [
              {
                relPath: 'Log.md',
                title: 'Log',
                matchedTerm: 'Vision',
                lineNumber: 3,
                snippet: 'Discussed Vision today.',
              },
            ],
            relatedNotes: [{ relPath: 'Strategy.md', title: 'Strategy', score: 0.85, reason: 'semantic' }],
          }),
          'projects.files.linkMention': (input = {}) => {
            linkCalls.push(input as Record<string, unknown>);
            return { relPath: 'Log.md' };
          },
        },
      },
    );

    await flushUi();
    expect(view.container.textContent).toContain('Overview');
    expect(view.container.textContent).toContain('Notes');
    expect(view.container.textContent).toContain('Future Note');
    expect(view.container.textContent).toContain('Strategy');

    const linkBtn = view.container.querySelector('.project-ctx-link-btn') as HTMLButtonElement | null;
    expect(linkBtn).toBeTruthy();
    linkBtn!.click();
    await flushUi();
    expect(linkCalls.length).toBe(1);
    expect(linkCalls[0]?.sourceRelPath).toBe('Log.md');
    expect(onMutated).toHaveBeenCalledTimes(1);
  });

  it('prevents writes against unsaved documents and unversioned checklist results', async () => {
    const toggle = vi.fn();
    const task = { relPath: 'A.md', fileTitle: 'A', lineNumber: 1, text: 'Check', checked: false, mtimeMs: 1 };
    view = renderWithProviders(
      () => (
        <ProjectTagTaskRail
          projectId="prj"
          canWrite={true}
          refreshTick={0}
          dirtyPath="A.md"
          onOpenSearchWithTag={vi.fn()}
          onOpenFileAtLine={vi.fn()}
          onMutated={vi.fn()}
        />
      ),
      {
        handlers: {
          'projects.files.propertiesSummary': () => ({ tags: [], properties: [] }),
          'projects.tasks.list': () => ({
            totalOpen: 2,
            items: [
              { ...task, sourceSha256: 'version' },
              { ...task, relPath: 'B.md' },
            ],
          }),
          'projects.tasks.toggle': toggle,
        },
      },
    );
    await flushUi();
    const boxes = view.container.querySelectorAll<HTMLInputElement>('input[type=checkbox]');
    expect(boxes[1]?.disabled).toBe(true);
    boxes[0]!.click();
    await flushUi();
    expect(boxes[0]!.checked).toBe(false);
    expect(toggle).not.toHaveBeenCalled();
  });

  it('renders ProjectTagTaskRail with cross-file tasks toggle and nested #tag tree', async () => {
    const toggleCalls: Array<Record<string, unknown>> = [];
    const onOpenSearchWithTag = vi.fn();

    view = renderWithProviders(
      () => (
        <ProjectTagTaskRail
          projectId="prj_1"
          canWrite={true}
          refreshTick={0}
          onOpenSearchWithTag={onOpenSearchWithTag}
          onOpenFileAtLine={vi.fn()}
          onMutated={vi.fn()}
        />
      ),
      {
        language: 'en',
        handlers: {
          'projects.files.propertiesSummary': (): ProjectPropertiesSummary => ({
            properties: [],
            tags: [{ tag: 'work/daily', count: 3 }],
            totalIndexedFiles: 4,
          }),
          'projects.tasks.list': (): ProjectTasksListResult => ({
            totalOpen: 1,
            totalDone: 0,
            overdueCount: 0,
            todayCount: 1,
            truncated: false,
            items: [
              {
                relPath: '01-Daily/2026-12-29.md',
                fileTitle: '2026-12-29',
                lineNumber: 4,
                text: 'Review notes',
                sourceSha256: 'source-version',
                checked: false,
                dueDate: '2026-12-29',
                mtimeMs: 1,
              },
            ],
          }),
          'projects.tasks.toggle': (input = {}) => {
            toggleCalls.push(input as Record<string, unknown>);
            return { relPath: '01-Daily/2026-12-29.md', lineNumber: 4, checked: true };
          },
        },
      },
    );

    await flushUi();
    expect(view.container.textContent).toContain('Review notes');
    const checkbox = view.container.querySelector('input[type="checkbox"]') as HTMLInputElement | null;
    expect(checkbox).toBeTruthy();
    checkbox!.click();
    await flushUi();
    await vi.waitFor(() => expect(toggleCalls.length).toBe(1));
    expect(toggleCalls[0]?.expectedSha256).toBe('source-version');

    const tagsBtn = Array.from(view.container.querySelectorAll('button')).find((b) => b.textContent?.includes('Tags'));
    expect(tagsBtn).toBeTruthy();
    tagsBtn!.click();
    await flushUi();
    expect(view.container.textContent).toContain('#work');
    expect(view.container.textContent).toContain('#daily');
  });
});
