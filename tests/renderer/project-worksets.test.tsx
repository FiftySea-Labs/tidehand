import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSignal } from 'solid-js';
import {
  createDirectoryShortcuts,
  DirectoryContext,
} from '../../src/renderer/features/projects/project-directory-shortcuts';
import { ProjectWorksets } from '../../src/renderer/features/projects/ProjectWorksets';
import { ProjectSearchModal } from '../../src/renderer/features/projects/ProjectSearchModal';
import { ProjectSearchPanel } from '../../src/renderer/features/projects/ProjectSearchPanel';
import { createPreviewRemoteClientsState } from '../../src/renderer/features/remote/remote-clients-types';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';
import { findShortcutConflict, resolveShortcutChord } from '../../src/renderer/app/shortcuts';

describe('Desktop worksets and scoped search', () => {
  let view: RenderedView | undefined;
  afterEach(() => {
    view?.unmount();
    view = undefined;
    localStorage.clear();
  });

  it('opens the scope menu on the first multi-selection and clears it without losing the saved folders', async () => {
    const [folders, choose] = createSignal<string[]>([]);
    let state!: ReturnType<typeof createDirectoryShortcuts>;
    function Stage() {
      state = createDirectoryShortcuts(() => 'docs');
      return (
        <DirectoryContext value={state}>
          <ProjectWorksets selected={folders()} />
        </DirectoryContext>
      );
    }
    view = renderWithProviders(() => <Stage />, {
      language: 'en',
      handlers: { 'projects.files.listDir': ({ relDir } = {}) => ({ relDir, entries: [] }) },
    });
    await flushUi();
    const trigger = view.container.querySelector<HTMLButtonElement>('.project-search-scope')!;
    expect(trigger.hidden).toBe(true);
    choose(['East', 'South']);
    await flushUi();
    expect(trigger.hidden).toBe(false);
    trigger.click();
    await vi.waitFor(() =>
      expect(document.querySelector('.project-worksets')?.textContent).toContain('Save search scope'),
    );
    const save = Array.from(document.querySelectorAll<HTMLButtonElement>('.project-worksets button')).find((button) =>
      button.textContent?.includes('Save search scope'),
    )!;
    save.click();
    await flushUi();
    const input = document.querySelector<HTMLInputElement>('.project-worksets input')!;
    input.value = 'Weekly';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();
    input.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(state.scopes()).toEqual(['East', 'South']));
    view.container.querySelector<HTMLButtonElement>('.project-scope-clear')!.click();
    await flushUi();
    expect(state.scoped()).toBe(false);
    expect(state.sets()).toEqual(['Weekly']);
  });

  it('normalizes members, migrates path segments and refuses to search after the last folder becomes inaccessible', async () => {
    const [rev, setRev] = createSignal(0);
    const denied = new Set(['Other']);
    let state!: ReturnType<typeof createDirectoryShortcuts>;
    const search = vi.fn(() => ({ hits: [], files: [], conversations: [] }));
    function Stage() {
      state = createDirectoryShortcuts(() => 'docs', rev);
      return (
        <DirectoryContext value={state}>
          <ProjectSearchPanel
            projectId="docs"
            query="report"
            onSelectFile={vi.fn()}
            onSelectDirectory={vi.fn()}
            onKeyboard={vi.fn()}
          />
        </DirectoryContext>
      );
    }
    view = renderWithProviders(() => <Stage />, {
      handlers: {
        'projects.search': search,
        'projects.files.listDir': ({ relDir } = {}) => {
          if (denied.has(String(relDir))) throw new Error('ACCESS_DENIED');
          return { entries: [], relDir };
        },
      },
    });
    await flushUi();
    expect(state.update('Drafts', ['Area/Keep', 'Other', 'Area/Keep/Child', 'Area/Keep'])).toBe(true);
    await vi.waitFor(() =>
      expect(search).toHaveBeenCalledWith(expect.objectContaining({ dirPrefixes: ['Area/Keep'] })),
    );
    expect(state.unavailable()).toBe(1);
    expect(view.container.textContent).not.toContain('Other');
    state.change('Area', 'Moved');
    await vi.waitFor(() => expect(state.scopes()).toEqual(['Moved/Keep']));
    expect(state.update('Reports', [], 'Drafts')).toBe(true);
    await flushUi();
    expect(state.active()).toBe('Reports');
    denied.add('Moved/Keep');
    setRev(1);
    await vi.waitFor(() => expect(state.unavailable()).toBe(2));
    search.mockClear();
    // real-wait: observe the full debounce interval to exclude a late, unscoped request.
    await new Promise((done) => setTimeout(done, 180));
    expect(search).not.toHaveBeenCalled();
    expect(state.scoped()).toBe(true);
    state.clear();
    await vi.waitFor(() => expect(search).toHaveBeenCalledOnce());
    state.remove('Reports');
    await flushUi();
    expect(state.sets()).toEqual([]);
  });
  it('returns to a different recent file and defers IME queries until composition ends', async () => {
    const open = vi.fn();
    const search = vi.fn(() => ({ hits: [], files: [], conversations: [] }));
    const a = { kind: 'file' as const, relPath: 'A/draft.md' };
    const b = { kind: 'file' as const, relPath: 'B/draft.md' };
    view = renderWithProviders(
      () => (
        <ProjectSearchModal
          projectId="docs"
          initialMode="quick"
          selection={a}
          recentEntries={[a, b, b]}
          onClose={vi.fn()}
          onOpenFile={open}
          onOpenConversation={vi.fn()}
        />
      ),
      { handlers: { 'projects.search': search, 'projects.files.listDir': () => ({ entries: [] }) } },
    );
    const input = view.container.querySelector<HTMLInputElement>('input[type=search]')!;
    const key = () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(view.container.querySelectorAll('.project-search-hit')).toHaveLength(2);
    key();
    expect(open).toHaveBeenCalledWith(b.relPath, undefined);
    input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    input.value = '周报';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    // real-wait: observe the full debounce interval to exclude a late, unscoped request.
    await new Promise((done) => setTimeout(done, 180));
    expect(search).not.toHaveBeenCalled();
    input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    await vi.waitFor(() =>
      expect(search).toHaveBeenCalledWith(expect.objectContaining({ mode: 'quick', query: '周报' })),
    );
  });
  it('relocates an edited body hit and excludes creation actions', async () => {
    const open = vi.fn();
    const files = [
      { relPath: 'note.md', name: 'note.md', title: 'Note', snippet: 'find me', lineNumber: 1, mtimeMs: 1, ext: '.md' },
    ];
    view = renderWithProviders(
      () => (
        <ProjectSearchModal
          projectId="docs"
          initialMode="body"
          initialQuery="find me"
          canWrite
          onCreateNote={vi.fn()}
          onOpenConversation={vi.fn()}
          onOpenFile={open}
          onClose={vi.fn()}
        />
      ),
      {
        handlers: {
          'projects.search': () => ({ files, hits: files, conversations: [], parsedFilters: { text: 'find me' } }),
          'projects.files.read': () => ({ content: 'before\n\nfind me', mtimeMs: 2 }),
        },
      },
    );
    await vi.waitFor(() => expect(view!.container.querySelector('.project-search-hit')).toBeTruthy());
    expect(view.container.querySelector('.project-search-create-row')).toBeNull();
    view.container.querySelector<HTMLButtonElement>('.project-search-hit')!.click();
    await vi.waitFor(() => expect(open).toHaveBeenCalledWith('note.md', 3));
  });
  it('routes a PDF result by its page instead of its source line', async () => {
    const open = vi.fn();
    const files = [
      {
        relPath: 'guide.pdf',
        name: 'guide.pdf',
        title: 'Guide',
        snippet: 'match',
        lineNumber: 125,
        page: 7,
        mtimeMs: 1,
        ext: '.pdf',
      },
    ];
    view = renderWithProviders(
      () => (
        <ProjectSearchModal
          projectId="docs"
          initialMode="body"
          initialQuery="match"
          onClose={vi.fn()}
          onOpenConversation={vi.fn()}
          onOpenFile={open}
        />
      ),
      {
        handlers: {
          'projects.search': () => ({ files, hits: files, conversations: [], parsedFilters: { text: 'match' } }),
        },
      },
    );
    await vi.waitFor(() => expect(view?.container.querySelector('.project-search-hit')).toBeTruthy());
    view.container.querySelector<HTMLButtonElement>('.project-search-hit')!.click();
    await vi.waitFor(() => expect(open).toHaveBeenCalledWith('guide.pdf', undefined, 7));
  });
  it('labels partial results when one old-host request fails', async () => {
    const host = createPreviewRemoteClientsState('multi').hosts[0]!;
    view = renderWithProviders(
      () => (
        <ProjectSearchPanel
          projectId="docs"
          query="report"
          scopes={['A', 'B']}
          onKeyboard={vi.fn()}
          onSelectFile={vi.fn()}
          onSelectDirectory={vi.fn()}
        />
      ),
      {
        remoteHost: host,
        handlers: {
          'projects.search': ({ dirPrefix } = {}) => {
            if (dirPrefix === 'A') throw new Error('TIMEOUT');
            const files = [{ relPath: 'B/report.md', title: 'report', ext: '.md' }];
            return { files, hits: files, conversations: [] };
          },
          'projects.files.listDir': () => ({ entries: [] }),
        },
      },
    );
    await vi.waitFor(() => expect(view!.container.textContent).toContain('Showing partial matches'));
    expect(view.container.textContent).toContain('B/report.md');
  });
  it('detects conflicting application chords and allows disabling project commands', () => {
    expect(resolveShortcutChord('projectSearchBody', {})).toBe('Mod+Shift+F');
    expect(resolveShortcutChord('projectQuickOpen', { projectQuickOpen: null })).toBeNull();
    expect(findShortcutConflict('projectChoose', 'Mod+Shift+O', {})?.id).toBe('newConversation');
    expect(findShortcutConflict('projectChoose', 'Mod+P', {})?.id).toBe('projectQuickOpen');
    expect(findShortcutConflict('projectClipboard', 'Mod+K', {})?.id).toBe('search');
    expect(findShortcutConflict('projectDuplicate', 'Mod+P', {})?.id).toBe('projectQuickOpen');
  });
});
