import { createTreeSelection } from '../../src/renderer/features/projects/ProjectTreeSelection';
import { createSignal } from 'solid-js';
import {
  ProjectCaptureDialog,
  type ProjectCaptureState,
} from '../../src/renderer/features/projects/ProjectCaptureDialog';
import { createPreviewRemoteClientsState } from '../../src/renderer/features/remote/remote-clients-types';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { ProjectSearchPanel } from '../../src/renderer/features/projects/ProjectSearchPanel';
import { ProjectSearchModal } from '../../src/renderer/features/projects/ProjectSearchModal';
import { ProjectEntryDialog } from '../../src/renderer/features/projects/ProjectEntryDialog';
import {
  collapseSources,
  newEntryDirectory,
  noteTarget,
  plannedMoves,
  remapDirectoryList,
  selectProjectRows,
} from '../../src/renderer/features/projects/project-entry-navigation';
import type { ProjectFileEntry } from '../../src/shared/projects';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

function entry(relPath: string, kind: 'dir' | 'file' = 'file'): ProjectFileEntry {
  return {
    name: relPath.split('/').pop()!,
    kind,
    relPath,
    ext: '.md',
    mtimeMs: 0,
    size: 0,
    tier: 'editable',
    editable: true,
    aiReadOnly: false,
  };
}

describe('Project file operations', () => {
  it('prioritizes explicit, configured and active paths and separates valid Markdown names', () => {
    const doc = entry('One/Two/Review.md');
    expect(newEntryDirectory(doc, 'Inbox', '')).toBe('');
    expect(newEntryDirectory(doc, 'Inbox')).toBe('Inbox');
    expect(newEntryDirectory(doc)).toBe('One/Two');
    expect(newEntryDirectory(entry('One', 'dir'))).toBe('One');
    expect(noteTarget('Weekly.md.md', 'Reports')).toEqual({
      directory: 'Reports',
      name: 'Weekly.md',
      relPath: 'Reports/Weekly.md',
    });
    expect(noteTarget('One/Two/Weekly.markdown', 'Reports')?.relPath).toBe('One/Two/Weekly.markdown');
    expect(noteTarget('One\\Two\\Weekly', 'Reports')?.relPath).toBe('One/Two/Weekly.md');
    for (const name of [
      '/tmp/file',
      '../file',
      'Reports/../Elsewhere',
      'D:\\folder',
      'ext:md',
      '#tag',
      'x/',
      './folder',
      'folder//file',
    ]) {
      expect(noteTarget(name)).toBeUndefined();
    }
  });

  it('previews each generated filename and respects explicit overrides without overwriting', () => {
    const entries = [entry('A/path.md'), entry('C/path.md')];
    const present = [entry('D/path.md'), entry('D/path (2).md')];
    const plan = plannedMoves(entries, 'D', present, { keepBoth: true });
    expect(plan.map((item) => item.name)).toEqual(['path (3).md', 'path (4).md']);
    const names = new Map([['C/path.md', 'path (2).md']]);
    expect(plannedMoves(entries, 'D', present, { keepBoth: true, names })[1]?.conflict).toBe(true);
    names.set('C/path.md', '../escape.md');
    expect(plannedMoves(entries, 'D', present, { names })[1]?.conflict).toBe(true);
  });
  it('deduplicates descendants, preserves adjacent prefixes and skips target collisions', () => {
    const dir = entry('A', 'dir');
    const nested = entry('A/path.md');
    const near = entry('AB/path.md');
    const duplicate = entry('C/path.md');
    const entries = [dir, nested, near, duplicate];
    expect(selectProjectRows(entries, [dir], near, 'A', true)).toEqual([dir, nested, near]);
    expect(collapseSources(entries)).toEqual([dir, near, duplicate]);
    expect(plannedMoves(entries, 'A/further', []).map((result) => result.conflict)).toEqual([true, false, true]);
    expect(plannedMoves(entries, 'D', [entry('D/path.md')]).map((result) => result.conflict)).toEqual([
      false,
      true,
      true,
    ]);
    expect(remapDirectoryList(['A', 'AB', 'A/nested'], 'A', 'B')).toEqual(['B', 'AB', 'B/nested']);
    expect(remapDirectoryList(['A', 'AB', 'A/nested'], 'A')).toEqual(['AB']);
  });
});

describe('Project quick search and new note', () => {
  let view: RenderedView | undefined;
  afterEach(() => {
    view?.unmount();
    view = undefined;
    vi.restoreAllMocks();
  });

  function renderDialog() {
    const onOpenFile = vi.fn();
    const onCreateNote = vi.fn(async () => true);
    const onOpenDirectory = vi.fn();
    const onClose = vi.fn();
    view = renderWithProviders(
      () => (
        <ProjectSearchModal
          projectId="project"
          canWrite
          selection={{ kind: 'file', relPath: 'A/Notes.md' }}
          onOpenFile={onOpenFile}
          onCreateNote={onCreateNote}
          onOpenDirectory={onOpenDirectory}
          onOpenConversation={vi.fn()}
          onClose={onClose}
        />
      ),
      {
        handlers: {
          'projects.files.listDir': ({ relDir } = {}) => {
            if (relDir === 'Drafts/New') throw new Error('FILE_NOT_FOUND');
            return { relDir, entries: relDir === 'A' ? [entry('A/Weekly', 'dir')] : [] };
          },
          'projects.search': ({ query } = {}) => {
            const files =
              query === 'plan'
                ? [
                    { ...entry('A/plan.md'), title: 'plan', lineNumber: 25 },
                    { ...entry('B/plan.md'), title: 'plan', lineNumber: 36 },
                  ]
                : [];
            return { query, files, hits: files, conversations: [] };
          },
        },
      },
    );
    const input = view.container.querySelector<HTMLInputElement>('input[type=search]')!;
    const type = (value: string) => {
      input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    };
    const key = (key: string, isComposing = false) =>
      input.dispatchEvent(new KeyboardEvent('keydown', { key, isComposing, bubbles: true, cancelable: true }));
    return { type, key, onOpenFile, onCreateNote, onOpenDirectory, onClose };
  }

  it('opens the second matching document using the actual highlight and ignores IME confirmation', async () => {
    const { type, key, onOpenFile } = renderDialog();
    type('plan');
    await vi.waitFor(() => expect(view?.container.querySelectorAll('.project-search-hit')).toHaveLength(2));
    key('ArrowDown');
    key('Enter', true);
    expect(onOpenFile).not.toHaveBeenCalled();
    key('Enter');
    expect(onOpenFile).toHaveBeenCalledWith('B/plan.md', 36);
  });

  it('never accepts results for the previous query and requires an explicit new note selection', async () => {
    const { type, key, onOpenFile, onCreateNote } = renderDialog();
    type('plan');
    await vi.waitFor(() => expect(view?.container.querySelectorAll('.project-search-hit')).toHaveLength(2));
    type('B/Tasks.md');
    key('Enter');
    await vi.waitFor(() => expect(view?.container.querySelector('.project-search-create-row')).toBeTruthy());
    key('Enter');
    expect(onOpenFile).not.toHaveBeenCalled();
    expect(onCreateNote).not.toHaveBeenCalled();
    key('ArrowDown');
    key('Enter');
    await vi.waitFor(() => expect(onCreateNote).toHaveBeenCalledWith('Tasks.md', 'B'));
  });

  it('identifies invalid path segments and waits for separate confirmation before creating a missing directory', async () => {
    const { type, key, onCreateNote } = renderDialog();
    type('Drafts/Bad?/Plan');
    await vi.waitFor(() => expect(view?.container.querySelector('.sidebar-empty')?.textContent).toContain('Bad?'));
    expect(view?.container.querySelector('.project-search-create-row')).toBeNull();
    type('Drafts/New/Plan');
    await vi.waitFor(() => expect(view?.container.querySelector('.project-search-create-row')).toBeTruthy());
    key('ArrowDown');
    key('Enter');
    await vi.waitFor(() => expect(view?.container.querySelector('input[type=checkbox]')).toBeTruthy());
    expect(onCreateNote).not.toHaveBeenCalled();
    view?.container.querySelector<HTMLInputElement>('input[type=checkbox]')?.click();
    await flushUi();
    key('Enter');
    await vi.waitFor(() => expect(onCreateNote).toHaveBeenCalledWith('Plan.md', 'Drafts/New'));
  });

  it('opens an exact folder without presenting a misleading creation action', async () => {
    const { type, key, onOpenDirectory } = renderDialog();
    type('A/Weekly');
    await vi.waitFor(() => expect(view?.container.querySelector('.project-search-hit')).toBeTruthy());
    expect(view?.container.querySelector('.project-search-create-row')).toBeNull();
    key('Enter');
    expect(onOpenDirectory).toHaveBeenCalledWith('A/Weekly');
  });

  it.each([false, true])('preserves template paste boundaries with a remote host set to %s', async (remote) => {
    const [dialog, setDialog] = createSignal<ProjectCaptureState | undefined>({
      title: 'Template',
      templateId: 'novel-chapter',
      targetDir: 'Book',
      text: 'Chapter',
      body: remote ? undefined : 'Prior draft',
      fieldValues: {},
    });
    view = renderWithProviders(
      () => <ProjectCaptureDialog value={dialog()!} saving={false} onChange={setDialog} onSubmit={vi.fn()} />,
      { remoteHost: remote ? createPreviewRemoteClientsState('multi').hosts[0] : undefined },
    );
    await flushUi();
    const input = view.container.querySelector<HTMLInputElement>('input')!;
    input.setSelectionRange(0, input.value.length);
    const paste = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(paste, 'clipboardData', { value: { getData: () => 'First chapter\r\nDraft one' } });
    input.dispatchEvent(paste);
    await flushUi();
    expect(paste.defaultPrevented).toBe(true);
    expect(dialog()?.text).toBe(remote ? 'Chapter' : 'First chapter');
    expect(view.container.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe(
      remote ? undefined : 'Prior draft\n\nDraft one',
    );
  });

  it('keeps the title and destination on a duplicate and offers to open the existing note', async () => {
    const onClose = vi.fn();
    const onSelect = vi.fn();
    const onCreate = vi.fn(async () => {
      throw new Error('FILE_ALREADY_EXISTS');
    });
    view = renderWithProviders(() => (
      <ProjectEntryDialog
        projectId="project"
        request={{ mode: 'create', kind: 'md', directory: 'A', value: 'Plan.md' }}
        onClose={onClose}
        canWrite
        onSelect={onSelect}
        onCreate={onCreate}
        onMoved={vi.fn()}
        onPathChanged={vi.fn()}
        shortcuts={{ pinned: () => [], recent: () => [], remember: vi.fn() }}
        onBeforePathChange={(fn) => fn()}
      />
    ));
    await flushUi();
    view.container.querySelector<HTMLButtonElement>('button[type=submit]')?.click();
    await vi.waitFor(() => expect(view?.container.querySelector('[role=alert]')?.textContent).toMatch(/already/));
    expect(onClose).not.toHaveBeenCalled();
    expect(view.container.querySelector<HTMLInputElement>('input')?.value).toBe('Plan.md');
    [...view.container.querySelectorAll('button')].find((button) => button.textContent === 'Open existing')?.click();
    expect(onSelect).toHaveBeenCalledWith({ kind: 'file', relPath: 'A/Plan.md' });
  });

  it('keeps the row selected with a plain click when a second folder is added with Cmd or Ctrl', async () => {
    const east = entry('East', 'dir');
    const south = entry('South', 'dir');
    let selection!: ReturnType<typeof createTreeSelection>;
    view = renderWithProviders(() => {
      selection = createTreeSelection(
        () => [east, south],
        () => ({}),
        () => east.relPath,
      );
      return <div />;
    });
    selection.onClick(east, new MouseEvent('click'));
    selection.onClick(south, new MouseEvent('click', { metaKey: true }));
    await flushUi();
    expect(selection.items()).toEqual([east, south]);
    selection.onClick(east, new MouseEvent('click', { ctrlKey: true }));
    await flushUi();
    expect(selection.items()).toEqual([south]);
  });

  it('filters two independent project directories and preserves a selected line from the rail', async () => {
    const onSelectFile = vi.fn();
    let keyboard: ((event: KeyboardEvent) => void) | undefined;
    view = renderWithProviders(
      () => (
        <ProjectSearchPanel
          projectId="docs"
          query="Report"
          scopes={['East/Week', 'South/Week']}
          onKeyboard={(handler) => {
            keyboard = handler;
          }}
          onSelectDirectory={vi.fn()}
          onSelectFile={onSelectFile}
        />
      ),
      {
        remoteHost: createPreviewRemoteClientsState('multi').hosts[0],
        handlers: {
          'projects.files.listDir': () => ({ entries: [] }),
          'projects.search': ({ dirPrefix } = {}) => {
            const hits = [
              { ...entry(dirPrefix + '/Report.md'), title: 'Report', lineNumber: 51 },
              { ...entry('East/Archive/Report.md'), title: 'Archived', lineNumber: 1 },
            ];
            return { files: hits, hits, conversations: [] };
          },
        },
      },
    );
    await vi.waitFor(() => expect(view?.container.querySelectorAll('.project-search-hit')).toHaveLength(2));
    expect(view.container.textContent).not.toContain('Archived');
    keyboard?.(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
    keyboard?.(new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(onSelectFile).toHaveBeenCalledWith('South/Week/Report.md', 51);
  });

  it('narrows old host searches to intersecting paths and never broadens an empty intersection', async () => {
    const [query, setQuery] = createSignal('in:Area/Keep needle beta');
    const search = vi.fn(({ dirPrefix }: Record<string, unknown> = {}) => {
      const hits = ['Area/Keep', 'Area/Keep2', 'Other'].map((dir) => ({ ...entry(dir + '/Report.md'), title: dir }));
      return { files: hits, hits, conversations: [], dirPrefix };
    });
    view = renderWithProviders(
      () => (
        <ProjectSearchPanel
          projectId="docs"
          query={query()}
          scopes={['Area', 'Other']}
          onKeyboard={vi.fn()}
          onSelectDirectory={vi.fn()}
          onSelectFile={vi.fn()}
        />
      ),
      { remoteHost: createPreviewRemoteClientsState('multi').hosts[0], handlers: { 'projects.search': search } },
    );
    await vi.waitFor(() => expect(view?.container.querySelectorAll('.project-search-hit')).toHaveLength(1));
    expect(search).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ dirPrefix: 'Area/Keep' }));
    setQuery('path:Area2 needle beta');
    await vi.waitFor(() => expect(view?.container.querySelector('.sidebar-empty')).toBeTruthy());
    expect(search).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    'guards a delayed batch move against dismissal and stale projects (switch=%s)',
    async (switchProject) => {
      const [projectId, setProjectId] = createSignal('project');
      const close = vi.fn();
      const moved = vi.fn();
      const changed = vi.fn();
      const sources = [entry('East/First.md'), entry('East/Second.md')];
      let complete!: () => void;
      const move = vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              complete = () => resolve({ newRelPath: 'Dest/First.md' });
            }),
        )
        .mockRejectedValueOnce(new Error('FILE_NOT_FOUND'));
      view = renderWithProviders(
        () => (
          <ProjectEntryDialog
            projectId={projectId()}
            request={{ mode: 'move', sources, directory: 'East', value: '' }}
            onClose={close}
            canWrite
            onSelect={vi.fn()}
            onCreate={vi.fn()}
            onMoved={moved}
            onPathChanged={changed}
            shortcuts={{ pinned: () => [], recent: () => ['Dest'], remember: vi.fn() }}
            onBeforePathChange={(fn) => fn()}
          />
        ),
        {
          handlers: {
            'projects.files.listDir': ({ relDir } = {}) => ({ relDir, entries: [] }),
            'projects.files.move': move,
          },
        },
      );
      await flushUi();
      const dialog = view.container.querySelector('dialog')!;
      dialog.querySelector<HTMLButtonElement>('button[title="Dest"]')!.click();
      const save = dialog.querySelector<HTMLButtonElement>('button[type=submit]')!;
      await vi.waitFor(() => expect(save.disabled).toBe(false));
      save.click();
      await vi.waitFor(() => expect(move).toHaveBeenCalledOnce());
      const cancel = new Event('cancel', { cancelable: true });
      dialog.dispatchEvent(cancel);
      dialog.querySelector<HTMLButtonElement>('header button')!.click();
      dialog.click();
      expect(cancel.defaultPrevented).toBe(true);
      expect(dialog.open).toBe(true);
      expect(close).not.toHaveBeenCalled();
      if (switchProject) {
        setProjectId('next');
        await flushUi();
      }
      complete();
      await flushUi();
      if (switchProject) {
        expect(move).toHaveBeenCalledOnce();
        expect(changed).not.toHaveBeenCalled();
        expect(moved).not.toHaveBeenCalled();
        return;
      }
      await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
      expect(changed).toHaveBeenCalledExactlyOnceWith('East/First.md', 'Dest/First.md', 'file');
      expect(moved).toHaveBeenCalledWith(sources.slice(1));
    },
  );

  it('previews a single destination and retains conflicting and failed moves for retry', async () => {
    const onClose = vi.fn();
    const onMoved = vi.fn();
    const onPathChanged = vi.fn();
    const sources = [entry('East/Report.md'), entry('South/Report.md'), entry('Other/Notes.md')];
    const move = vi.fn(async (input?: Record<string, unknown>) => {
      if (input?.relPath === 'Other/Notes.md') throw new Error('FILE_NOT_FOUND');
      return { newRelPath: 'Destination/Report.md' };
    });
    view = renderWithProviders(
      () => (
        <ProjectEntryDialog
          projectId="project"
          request={{ mode: 'move', sources, directory: 'East', value: '' }}
          onClose={onClose}
          canWrite
          onSelect={vi.fn()}
          onCreate={vi.fn()}
          onMoved={onMoved}
          onPathChanged={onPathChanged}
          shortcuts={{ pinned: () => [], recent: () => ['Destination'], remember: vi.fn() }}
          onBeforePathChange={(fn) => fn()}
        />
      ),
      {
        handlers: {
          'projects.files.listDir': ({ relDir } = {}) => ({ relDir, entries: [] }),
          'projects.files.move': move,
        },
      },
    );
    await flushUi();
    view.container.querySelector<HTMLButtonElement>('button[title="Destination"]')!.click();
    await vi.waitFor(() =>
      expect(view?.container.querySelector<HTMLButtonElement>('button[type=submit]')?.disabled).toBe(false),
    );
    expect(view.container.textContent).toContain('Skip conflict');
    view.container.querySelector<HTMLButtonElement>('button[type=submit]')!.click();
    await vi.waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(move).toHaveBeenCalledTimes(2);
    expect(onPathChanged).toHaveBeenCalledWith('East/Report.md', 'Destination/Report.md', 'file');
    expect(onMoved).toHaveBeenCalledWith(sources.slice(1));
  });
});
