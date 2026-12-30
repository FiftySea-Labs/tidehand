import { requestTree } from '../../src/renderer/features/projects/project-directory-shortcuts';
import { createSignal } from 'solid-js';
import { afterEach, expect, it, vi } from 'vitest';
import { ProjectLeftRail } from '../../src/renderer/features/projects/ProjectLeftRail';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

let view: RenderedView | undefined;
afterEach(() => {
  view?.unmount();
  view = undefined;
});

function listing(dir = '', name = 'note.md') {
  const entry = (name: string, kind: string) => ({ kind, name, relPath: dir ? dir + '/' + name : name, ext: '.md' });
  return {
    relDir: dir,
    entries: dir ? [entry(name, 'file')] : [entry('Docs', 'dir'), entry('draft.md', 'file')],
    pinnedEntries: [],
  };
}

async function mount(read: (dir: string) => unknown) {
  const [tick, setTick] = createSignal(0);
  const [project, setProject] = createSignal('first');
  view = renderWithProviders(
    () => (
      <ProjectLeftRail
        project={{
          id: project(),
          version: 1,
          name: 'Notes',
          rootPath: '/tmp/docs',
          folderLabel: 'Docs',
          extraReadPaths: [],
          immutableDirs: [],
          leadBotId: 'bot',
          memberBotIds: [],
          groupChatIds: [],
          flowIds: [],
          archived: false,
          lastActivityAt: 1,
          createdAt: 1,
          updatedAt: 1,
        }}
        bots={[]}
        groupChats={[]}
        activeEntity={{ kind: 'bot', id: 'bot' }}
        railTab="files"
        onRailTabChange={vi.fn()}
        selection={undefined}
        onSelectEntry={vi.fn()}
        onSelectConversation={vi.fn()}
        onNewConversation={vi.fn()}
        onConversationRemoved={vi.fn()}
        onOpenSearch={vi.fn()}
        canWrite
        fileRefreshTick={tick()}
        onFilesMutated={vi.fn()}
      />
    ),
    { handlers: { 'projects.files.listDir': (input) => read(String(input?.relDir ?? '')) } },
  );
  await flushUi();
  const row = (path: string) => view?.container.querySelector<HTMLElement>(`[data-project-entry="${path}"]`);
  const toggle = async () => {
    row('Docs')!.querySelector('button')!.click();
    await flushUi();
  };
  return {
    row,
    toggle,
    setProject,
    refresh: async () => {
      setTick((n) => n + 1);
      await flushUi();
    },
  };
}

it('keeps the tree mounted across a delayed file refresh and identical reply', async () => {
  const pending = Promise.withResolvers<ReturnType<typeof listing>>();
  let slow = false;
  const { row, refresh } = await mount(() => (slow ? pending.promise : listing()));
  const original = row('draft.md');
  expect(original).toBeTruthy();
  slow = true;
  await refresh();
  expect(row('draft.md')).toBe(original);
  pending.resolve(listing());
  await flushUi();
  expect(row('draft.md')).toBe(original);
});

it('keeps expanded rows on transport failure and clears them on permission loss', async () => {
  let failure = '';
  const { row, toggle, refresh } = await mount((dir) => {
    if (dir && failure) throw new Error(failure);
    return listing(dir);
  });
  await toggle();
  const child = row('Docs/note.md');
  expect(child).toBeTruthy();
  failure = 'OFFLINE';
  await refresh();
  expect(row('Docs/note.md')).toBe(child);
  failure = 'ACL_FORBIDDEN';
  await refresh();
  expect(row('Docs/note.md')).toBeNull();
});

it('does not reopen a branch collapsed before its first reply or after changing projects', async () => {
  const pending = Promise.withResolvers<ReturnType<typeof listing>>();
  const { row, toggle, setProject } = await mount((dir) => (dir ? pending.promise : listing()));
  await toggle();
  await toggle();
  pending.resolve(listing('Docs'));
  await flushUi();
  expect(row('Docs/note.md')).toBeNull();
  await toggle();
  expect(row('Docs/note.md')).toBeTruthy();
  setProject('second');
  await flushUi();
  expect(row('Docs/note.md')).toBeNull();
});

it('coalesces changes during an in-flight read and applies the trailing snapshot', async () => {
  const pending = Promise.withResolvers<ReturnType<typeof listing>>();
  let count = 0;
  const { row, refresh, toggle } = await mount((dir) => {
    if (!dir) return listing();
    count += 1;
    return count === 1 ? pending.promise : listing(dir, 'latest.md');
  });
  await toggle();
  await refresh();
  await refresh();
  expect(count).toBe(1);
  pending.resolve(listing('Docs', 'older.md'));
  await flushUi();
  expect(count).toBe(2);
  expect(row('Docs/latest.md')).toBeTruthy();
  expect(row('Docs/older.md')).toBeNull();
});

it('discards a pending directory from a previous filter and keeps its expansion', async () => {
  const pending = Promise.withResolvers<ReturnType<typeof listing>>();
  let slow = true;
  const { row, toggle } = await mount((dir) => (dir && slow ? pending.promise : listing(dir, 'guide.pdf')));
  await toggle();
  slow = false;
  view!.container.querySelector<HTMLButtonElement>('.project-type-filter button')!.click();
  await flushUi();
  const pdf = [...document.querySelectorAll<HTMLElement>('[role=option]')].find((el) => el.textContent === 'PDF')!;
  pdf.click();
  await flushUi();
  pending.resolve(listing('Docs'));
  await flushUi();
  expect(row('Docs/guide.pdf')).toBeTruthy();
  expect(row('Docs/note.md')).toBeNull();
});

it('keeps a changed file row and its keyboard focus when a sibling is added', async () => {
  let changed = false;
  const { row, refresh } = await mount(() => {
    const page = listing();
    if (changed) {
      Object.assign(page.entries[1], { mtimeMs: 2, aiReadOnly: true });
      page.entries.unshift({ ...page.entries[1]!, name: 'a.md', relPath: 'a.md' });
    }
    return page;
  });
  const file = row('draft.md')!;
  file.focus();
  changed = true;
  await refresh();
  expect(row('a.md')).toBeTruthy();
  expect(row('draft.md')).toBe(file);
  expect(document.activeElement).toBe(file);
  expect(file.querySelector('.project-tree-tag')).toBeTruthy();
});

it('preserves a descendant when its parent metadata changes and a sibling is inserted', async () => {
  let extra = false;
  const { row, toggle, refresh } = await mount((dir) => {
    const page = listing(dir);
    if (extra && !dir) Object.assign(page.entries[0], { mtimeMs: 3, childCount: 2 });
    if (extra && dir) page.entries.unshift({ ...page.entries[0]!, relPath: dir + '/added.md', name: 'added.md' });
    return page;
  });
  await toggle();
  const original = row('Docs/note.md');
  expect(original).toBeTruthy();
  extra = true;
  await refresh();
  expect(row('Docs/added.md')).toBeTruthy();
  expect(row('Docs/note.md')).toBe(original);
});

it('never publishes a late reply into another project', async () => {
  const pending = Promise.withResolvers<ReturnType<typeof listing>>();
  let wait = true;
  const { setProject, row } = await mount(() => (wait ? pending.promise : listing()));
  wait = false;
  setProject('next');
  await flushUi();
  expect(row('draft.md')).toBeTruthy();
  pending.resolve({ ...listing(), entries: [] });
  await flushUi();
  expect(row('draft.md')).toBeTruthy();
});

it('does not render a transport error as an empty folder and supports retry', async () => {
  let offline = true;
  const { row } = await mount(() => {
    if (offline) throw new Error('HOST_OFFLINE');
    return listing();
  });
  expect(view!.container.querySelector('.project-tree-empty')).toBeNull();
  offline = false;
  view!.container.querySelector<HTMLButtonElement>('.project-tree-retry')!.click();
  await flushUi();
  expect(row('draft.md')).toBeTruthy();
  expect(view!.container.querySelector('.project-tree-retry')).toBeNull();
});

it('keeps root and child rows when the relay transport closes in flight', async () => {
  let cut = false;
  const { row, toggle, refresh } = await mount((dir) => {
    if (cut) throw new Error('TRANSPORT_CLOSED');
    return listing(dir);
  });
  await toggle();
  const root = row('draft.md');
  const child = row('Docs/note.md');
  cut = true;
  await refresh();
  expect(row('draft.md')).toBe(root);
  expect(row('Docs/note.md')).toBe(child);
  cut = false;
  await refresh();
  expect(row('Docs/note.md')).toBe(child);
});

it('focuses a revealed file even when a deeper reply arrives before its parent', async () => {
  const parent = Promise.withResolvers<ReturnType<typeof listing>>();
  const { row } = await mount((dir) => (dir === 'Docs' ? parent.promise : listing(dir)));
  const path = 'Docs/Sub/note.md';
  requestTree({ projectId: 'first', action: 'reveal', path });
  await flushUi();
  await new Promise(requestAnimationFrame);
  parent.resolve({ ...listing('Docs'), entries: [{ kind: 'dir', relPath: 'Docs/Sub', name: 'Sub', ext: '' }] });
  await vi.waitFor(() => expect(row(path)).toBeTruthy());
  await vi.waitFor(() => expect(document.activeElement === row(path)).toBe(true));
});

it('cancels a pending reveal if the user starts another interaction', async () => {
  const pending = Promise.withResolvers<ReturnType<typeof listing>>();
  const { row } = await mount((dir) => (dir ? pending.promise : listing()));
  requestTree({ projectId: 'first', action: 'reveal', path: 'Docs/note.md' });
  await flushUi();
  row('draft.md')!.dispatchEvent(new Event('pointerdown', { bubbles: true }));
  row('draft.md')!.focus();
  pending.resolve(listing('Docs'));
  await flushUi();
  await new Promise(requestAnimationFrame);
  expect(row('Docs/note.md')).toBeTruthy();
  expect(document.activeElement).toBe(row('draft.md'));
});
