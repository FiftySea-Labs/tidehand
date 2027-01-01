import { createSignal } from 'solid-js';
import {
  createPreviewRemoteClientsState,
  type RemoteHostPublicEntry,
} from '../../src/renderer/features/remote/remote-clients-types';
import {
  deleteProjectDraft,
  loadProjectDraft,
  saveProjectDraft,
  projectDraftScope,
} from '../../src/renderer/features/projects/editor/projectDraftStore';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EmbeddedBotChatPane } from '../../src/renderer/features/bots/EmbeddedBotChatPane';
import type { ProjectEditableDocView } from '../../src/renderer/features/projects/ProjectEditableDocView';
import type { ProjectLeftRail } from '../../src/renderer/features/projects/ProjectLeftRail';
import { ProjectPage } from '../../src/renderer/features/projects/ProjectPage';
import { ProjectTreeSelection } from '../../src/renderer/features/projects/ProjectTreeSelection';
import {
  readDefaultMarkdownDocMode,
  writeDefaultMarkdownDocMode,
} from '../../src/renderer/features/projects/editor/projectDocModePref';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

vi.mock('../../src/renderer/features/projects/ProjectEditableDocView', () => ({
  ProjectEditableDocView: (props: Parameters<typeof ProjectEditableDocView>[0]) => (
    <button
      class="edit"
      data-mode={props.docMode}
      data-path={props.file.relPath}
      onClick={() => props.onDraftChange('unsaved')}
    >
      {props.editDraft}
    </button>
  ),
}));

vi.mock('../../src/renderer/features/bots/EmbeddedBotChatPane', () => ({
  EmbeddedBotChatPane: (props: Parameters<typeof EmbeddedBotChatPane>[0]) => (
    <div>
      {props.rolloverNoticeSlot}
      {props.quickActionsSlot}
      <output>{JSON.stringify(props.extraContextRefs?.())}</output>
    </div>
  ),
}));

vi.mock('../../src/renderer/features/projects/ProjectLeftRail', () => ({
  ProjectLeftRail: (props: Parameters<typeof ProjectLeftRail>[0]) => (
    <div>
      <button class="create" onClick={() => props.onMarkdownCreated?.('New.md')}>
        Create
      </button>
      <button class="open" onClick={() => props.onSelectEntry({ kind: 'file', relPath: 'Old.md' })}>
        Open
      </button>
      <ProjectTreeSelection
        entries={(['file', 'dir'] as const).map((kind) => {
          const name = kind === 'file' ? 'Note.md' : 'Folder';
          return {
            kind,
            name,
            relPath: 'Docs/' + name,
            size: 0,
            mtimeMs: 0,
            ext: '',
            editable: true,
            tier: 'editable',
            aiReadOnly: false,
          };
        })}
        canMove
        onClear={vi.fn()}
        onMove={vi.fn()}
        onScope={vi.fn()}
        onQuote={props.onQuoteFilesToChat}
      />
    </div>
  ),
}));

const project = {
  id: 'docs',
  version: 1,
  name: 'Docs',
  rootPath: '/tmp/docs',
  folderLabel: 'docs',
  extraReadPaths: [],
  immutableDirs: [],
  leadBotId: 'writer',
  memberBotIds: [],
  groupChatIds: [],
  flowIds: [],
  scheduleIds: [],
  archived: false,
  lastActivityAt: 1,
  createdAt: 1,
  updatedAt: 1,
};
const bot = { id: 'writer', version: 1, name: 'Writer', role: 'Assistant', archived: false, updatedAt: 1 };

let view: RenderedView | undefined;
afterEach(() => {
  view?.unmount();
  view = undefined;
  sessionStorage.clear();
  window.history.replaceState(null, '', '#/');
  localStorage.removeItem('tidehand.project.defaultMdDocMode');
  vi.restoreAllMocks();
});

async function mount(create = vi.fn(), disk = () => 'saved', host?: () => RemoteHostPublicEntry) {
  const template = {
    id: 'note',
    label: 'Note',
    defaultDir: 'Notes',
    fileNameTemplate: '{{title}}.md',
    bodyTemplate: '# {{title}}',
    onExists: 'open_or_append',
  };
  view = renderWithProviders(
    () => <ProjectPage project={project} bots={[bot]} groupChats={[]} flows={[]} canManage />,
    {
      get remoteHost() {
        return host?.();
      },
      handlers: {
        'projects.get': () => ({
          project,
          manifest: {
            documentTemplates: [template],
            actions: [{ id: 'take', label: 'Take note', kind: 'capture_modal', templateId: 'note' }],
          },
        }),
        'projects.files.createEntry': create,
        'projects.files.read': ({ relPath } = {}) => ({
          relPath,
          name: relPath,
          ext: '.md',
          size: 5,
          mtimeMs: 1,
          sha256: disk() === 'saved' ? 'abc' : disk(),
          content: disk(),
          capability: { tier: 'editable', editable: true },
        }),
        'projects.conversations.list': () => ({ conversations: [] }),
        'projects.files.backlinks': () => ({ backlinks: [] }),
        'projects.files.propertiesSummary': () => ({ properties: [], tags: [] }),
        'projects.conversations.forFile': () => ({ conversations: [] }),
      },
    },
  );
  await flushUi();
  const root = view.container;
  const button = (selector: string) => root.querySelector<HTMLButtonElement>(selector)!;
  const click = async (selector: string) => {
    button(selector).click();
    await flushUi();
  };
  const label = async (text: string) => {
    [...root.querySelectorAll('button')].find((el) => el.textContent?.trim() === text)!.click();
    await flushUi();
  };
  const type = async (selector: string, value: string) => {
    const el = root.querySelector<HTMLInputElement>(selector)!;
    el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();
  };
  return { root, button, click, label, type };
}

describe('Project editor safeguards', () => {
  it.each(['read', 'source', 'live_preview'] as const)(
    'opens new Markdown without changing %s for older files',
    async (mode) => {
      writeDefaultMarkdownDocMode(mode);
      const { button, click } = await mount();
      await click('.create');
      await vi.waitFor(() => expect(button('.edit')?.dataset.mode).toBe('live_preview'));
      expect(readDefaultMarkdownDocMode()).toBe(mode);
      await click('.open');
      await vi.waitFor(() => expect(button('.edit')?.dataset.path).toBe('Old.md'));
      expect(button('.edit').dataset.mode).toBe(mode);
      await click('.project-mode-pill');
      [...document.querySelectorAll<HTMLButtonElement>('.project-mode-menu button')]
        .find((el) => el.textContent?.trim() === 'Source')!
        .click();
      await flushUi();
      expect(readDefaultMarkdownDocMode()).toBe('source');
    },
  );

  it('opens saved content in a separate draft scope and discards only that window draft', async () => {
    const source = { hostId: 'local', projectId: 'docs', relPath: 'Old.md', draft: 'first window', baseSha256: 'abc' };
    await saveProjectDraft(source);
    window.history.replaceState(null, '', '#/projects/docs?file=Old.md&host=local');
    const { button, click, label } = await mount();
    await vi.waitFor(() => expect(button('.edit')?.dataset.path).toBe('Old.md'));
    expect(button('.edit').textContent).toBe('saved');
    await click('.edit');
    const original = () => loadProjectDraft('local', 'docs', 'Old.md');
    expect((await original())?.draft).toBe('first window');
    expect((await loadProjectDraft(projectDraftScope(), 'docs', 'Old.md'))?.draft).toBe('unsaved');
    await click('.project-doc-tab-close');
    await label('Discard');
    expect((await original())?.draft).toBe('first window');
    expect(await loadProjectDraft(projectDraftScope(), 'docs', 'Old.md')).toBeNull();
    await deleteProjectDraft('local', 'docs', 'Old.md');
  });

  it('isolates a manually reopened file after rejecting a different host at startup', async () => {
    const original = { hostId: 'local', projectId: 'docs', relPath: 'Old.md', draft: 'source only', baseSha256: 'abc' };
    await saveProjectDraft(original);
    try {
      window.history.replaceState(null, '', '#/projects/docs?file=Old.md&host=another');
      const { root, button, click, label } = await mount();
      expect(root.querySelector('.project-doc-tab')).toBeNull();
      await click('.open');
      await vi.waitFor(() => expect(button('.edit')?.dataset.path).toBe('Old.md'));
      expect(button('.edit').textContent).toBe('saved');
      await click('.edit');
      await click('.project-doc-tab-close');
      await label('Discard');
      expect((await loadProjectDraft('local', 'docs', 'Old.md'))?.draft).toBe('source only');
    } finally {
      await deleteProjectDraft('local', 'docs', 'Old.md');
    }
  });

  it('resubscribes once per relay connection even while the same project stays open', async () => {
    const remote = createPreviewRemoteClientsState('multi').hosts[0]!;
    const [epoch, setEpoch] = createSignal(1);
    await mount(
      vi.fn(),
      () => 'saved',
      () => ({
        ...remote,
        connectionState: epoch()
          ? { kind: 'online', route: 'relay', connectedAt: epoch() }
          : { kind: 'reconnecting', attempt: 1, nextRetryAt: 20 },
      }),
    );
    const starts = () => view!.bridge.calls.filter((call) => call.action === 'projects.watchStart').length;
    expect(starts()).toBe(1);
    setEpoch(0);
    await flushUi();
    expect(starts()).toBe(1);
    setEpoch(2);
    await flushUi();
    expect(starts()).toBe(2);
    setEpoch(3);
    await flushUi();
    expect(starts()).toBe(3);
  });

  it('refreshes clean main and split files on remote changes without replacing a later edit', async () => {
    let disk = 'saved';
    const { root, button, click } = await mount(vi.fn(), () => disk);
    await click('.create');
    await click('.open');
    await vi.waitFor(() => expect(button('.edit')?.textContent).toBe('saved'));
    button('.project-doc-tab[title="New.md"]').dispatchEvent(new MouseEvent('click', { altKey: true, bubbles: true }));
    await vi.waitFor(() => expect(root.querySelector('.project-secondary-doc-pane')?.textContent).toContain('saved'));
    const notify = () =>
      view!.bridge.emit({
        runtime: {
          kind: 'project_fs_changed',
          projectId: 'docs',
          relPaths: ['Old.md', 'New.md'],
          fullRefresh: false,
          manifestChanged: false,
          automationsChanged: false,
          memoryChanged: false,
        },
      });
    disk = 'changed from phone';
    notify();
    await flushUi();
    expect(button('.edit').textContent).toBe(disk);
    expect(root.querySelector('.project-secondary-doc-pane')?.textContent).toContain(disk);
    await click('.edit');
    disk = 'changed from tablet';
    notify();
    await flushUi();
    expect(button('.edit').textContent).toBe('unsaved');
    expect(root.querySelector('.project-secondary-doc-pane')?.textContent).toContain(disk);
    expect(root.querySelector('.project-external-conflict-banner')).toBeTruthy();
    await deleteProjectDraft('local', 'docs', 'Old.md');
  });

  it('targets a background tab and cancels a bulk close without losing edits or the split', async () => {
    const { root, button, click, label } = await mount();
    await click('.create');
    await click('.open');
    await click('.edit');
    const menu = async (text: string) => {
      button('.project-doc-tab[title="New.md"]').dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true }),
      );
      await vi.waitFor(() => expect(document.querySelector('.project-tab-menu button')).toBeTruthy());
      const item = [...document.querySelectorAll<HTMLButtonElement>('.project-tab-menu button')].find(
        (el) => el.textContent?.trim() === text,
      );
      expect(item).toBeTruthy();
      item!.click();
      await flushUi();
    };
    await menu('Open in Split View');
    expect(button('.edit').dataset.path).toBe('Old.md');
    await menu('Close Other Tabs');
    await label('Keep editing');
    expect(root.querySelectorAll('.project-doc-tab')).toHaveLength(2);
    expect(root.querySelector('.project-secondary-doc-pane')).toBeTruthy();
    expect(button('.edit').textContent).toBe('unsaved');
    await menu('Close Other Tabs');
    await label('Discard');
    expect(root.querySelectorAll('.project-doc-tab')).toHaveLength(1);
    expect(root.querySelector('.project-secondary-doc-pane')).toBeNull();
    expect(button('.edit').dataset.path).toBe('New.md');
  });

  it('lets a keyboard user close only the target and keep the active draft', async () => {
    const { root, button, click } = await mount();
    await click('.create');
    await click('.open');
    await click('.edit');
    button('.project-doc-tab[title="New.md"]').dispatchEvent(
      new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true }),
    );
    await flushUi();
    const buttons = [...document.querySelectorAll<HTMLButtonElement>('.project-tab-menu button')];
    buttons.find((el) => el.textContent?.trim() === 'Close Tab')!.click();
    await flushUi();
    expect(root.querySelectorAll('.project-doc-tab')).toHaveLength(1);
    expect(root.querySelector('dialog')).toBeNull();
    expect(button('.edit').textContent).toBe('unsaved');
  });

  it('does nothing at a history boundary and guards real back and forward requests', async () => {
    const { root, button, click, label } = await mount();
    const navigate = async (key: string) => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key, ctrlKey: true }));
      await flushUi();
    };
    await click('.create');
    await click('.edit');
    for (const key of ['[', ']']) {
      await navigate(key);
      expect(root.querySelector('dialog')).toBeNull();
      expect(button('.edit').textContent).toBe('unsaved');
    }
    await click('.open');
    await label('Discard');
    await click('.edit');
    await navigate('[');
    await label('Keep editing');
    expect(button('.edit').textContent).toBe('unsaved');
    await navigate('[');
    await label('Discard');
    expect(button('.edit').dataset.path).toBe('New.md');
    await click('.edit');
    await navigate(']');
    await label('Discard');
    expect(button('.edit').dataset.path).toBe('Old.md');
  });

  it('carries mixed tree entries into structured context', async () => {
    const { root, click } = await mount();
    await click('[title="Mention in chat"]');
    expect(JSON.parse(root.querySelector('output')!.textContent!)).toEqual([
      { kind: 'file', id: 'Docs/Note.md', label: 'Note.md' },
      { kind: 'dir', id: 'Docs/Folder', label: 'Folder' },
    ]);
  });

  it.each(['existing', 'error'])(
    'retains the template body on a collision (%s) and accepts one rename',
    async (reply) => {
      const create = vi.fn().mockRejectedValueOnce(new Error('OFFLINE'));
      const relPath = 'Notes/Report.md';
      if (reply === 'existing') create.mockResolvedValueOnce({ relPath, existed: true });
      else create.mockRejectedValueOnce(Object.assign(new Error('FILE_ALREADY_EXISTS'), { details: { relPath } }));
      create.mockResolvedValueOnce({ relPath: 'Notes/Revised.md' });
      const { root, button, click, label, type } = await mount(create);
      await label('Take note');
      await type('dialog input', 'Report');
      await type('dialog textarea', 'Second draft');
      await click('dialog button[type=submit]');
      expect(root.querySelector('dialog[open]')).toBeTruthy();
      await click('dialog button[type=submit]');
      expect(root.querySelector('dialog [role=alert]')?.textContent).toContain('already');
      expect(root.querySelector<HTMLTextAreaElement>('dialog textarea')?.value).toBe('Second draft');
      expect(root.querySelector('.edit')).toBeNull();
      await type('dialog input', 'Revised');
      const submit = button('dialog button[type=submit]');
      submit.click();
      submit.click();
      await flushUi();
      expect(create).toHaveBeenCalledTimes(3);
      expect(create).toHaveBeenLastCalledWith(
        expect.objectContaining({ name: 'Revised', parentRelDir: 'Notes', templateBody: 'Second draft' }),
      );
      expect(button('.edit').dataset.path).toBe('Notes/Revised.md');
      expect(root.querySelector('dialog')).toBeNull();
    },
  );

  it('allows cancellation without a second write and opens a title-only duplicate', async () => {
    const create = vi.fn().mockResolvedValue({ relPath: 'Notes/Report.md', existed: true });
    const { root, button, click, label, type } = await mount(create);
    await label('Take note');
    await type('dialog input', 'Report');
    await type('dialog textarea', 'Second draft');
    await click('dialog button[type=submit]');
    await click('dialog .project-modal-actions button[type=button]');
    expect(root.querySelector('dialog')).toBeNull();
    expect(create).toHaveBeenCalledOnce();
    await label('Take note');
    await type('dialog input', 'Report');
    await click('dialog button[type=submit]');
    expect(button('.edit').dataset.path).toBe('Notes/Report.md');
    expect(create).toHaveBeenCalledTimes(2);
  });
});
