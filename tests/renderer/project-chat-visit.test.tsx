import { afterEach, expect, it, vi } from 'vitest';
import { createSignal } from 'solid-js';
import { refreshHostViews } from '../../src/renderer/app/host';
import { EmbeddedGroupChatPane } from '../../src/renderer/features/groups/EmbeddedGroupChatPane';
import { ProjectPage } from '../../src/renderer/features/projects/ProjectPage';
import type { ProjectStageWorkspace } from '../../src/renderer/features/projects/ProjectStageWorkspace';
import { workspaceKey } from '../../src/renderer/features/projects/project-workspace';
import {
  createPreviewRemoteClientsState,
  type RemoteHostPublicEntry,
} from '../../src/renderer/features/remote/remote-clients-types';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

vi.mock('../../src/renderer/features/projects/ProjectStageWorkspace', () => ({
  ProjectStageWorkspace: (p: Parameters<typeof ProjectStageWorkspace>[0]) => (
    <div>
      <button class="ask" onClick={() => p.onAskPdfPrompt({ prompt: 'Inspect PDF', sendImmediately: true })}>
        Ask
      </button>
      <button
        class="quote"
        onClick={() =>
          p.onAskAiSelection({ relPath: p.selection.relPath, selectedText: 'excerpt', promptPrefix: 'Explain' })
        }
      >
        Quote
      </button>
      <button class="dirty" onClick={() => p.onDirtyChange(true, 'Book.notes.md')}>
        Edit notes
      </button>
      <button class="zen" onClick={p.onToggleZenMode}>
        Zen
      </button>
      <button class="switch" onClick={() => p.onSelectEntry({ kind: 'file', relPath: 'Other/doc.md' })}>
        Other
      </button>
    </div>
  ),
}));
vi.mock('../../src/renderer/features/projects/ProjectFlowsView', () => ({
  ProjectFlowsView: () => <span>Flows view</span>,
}));
const project = {
  id: 'p',
  version: 1,
  name: 'Project',
  rootPath: '/tmp/docs',
  folderLabel: 'docs',
  extraReadPaths: [],
  leadBotId: 'lead',
  memberBotIds: [],
  groupChatIds: ['team'],
  flowIds: [],
  archived: false,
  lastActivityAt: 100,
  createdAt: 100,
  updatedAt: 100,
};
const bot = { id: 'lead', version: 1, name: 'Writer', role: 'Assistant', archived: false, updatedAt: 100 };
const group = {
  ...project,
  id: 'team',
  name: 'Team',
  memberBotIds: ['lead'],
  defaultResponder: 'lead' as const,
  allowHandoff: false,
};
const rows = ['a', 'b', 'g'].map((sessionId, i) => ({
  sessionId,
  kind: i === 2 ? 'group' : 'bot',
  entityId: i === 2 ? 'team' : 'lead',
  entityName: 'Desk',
  title: 'Thread ' + sessionId,
  updatedAt: 300 - i,
  createdAt: 100,
  messageCount: 8,
  referencedRelPaths: ['A/1.md', 'A/2.md'],
  purpose: 'chat',
  runtimeSummary: { state: 'idle', unreadDone: false, pendingAttentionCount: 0, queuedCount: 0 },
}));
let view: RenderedView;
const get = (s: string) => view.container.querySelector<HTMLElement>(s)!;
const click = async (s: string) => {
  expect(get(s), s).toBeTruthy();
  get(s).click();
  await flushUi();
};
const tab = async (name: string) => {
  const el = Array.from(view.container.querySelectorAll<HTMLButtonElement>('.project-sliding-tab')).find(
    (btn) => btn.textContent?.trim() === name,
  );
  expect(el, name).toBeTruthy();
  el!.click();
  await flushUi();
};
const calls = (action: string) => view.bridge.calls.filter((c) => c.action === action).map((c) => c.input);
const editor = () => get('.project-chat-pane [role=textbox]');
function paste(text: string, files: File[] = []) {
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', { value: { files, items: [], getData: () => text } });
  editor().dispatchEvent(event);
}
async function select(id: string) {
  if (!get('.project-conv-row')) await tab('Chats');
  await click('[data-session-id="' + id + '"] .project-conv-row-btn');
}
async function mount(overrides: Record<string, () => unknown> = {}, host?: () => RemoteHostPublicEntry) {
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  view = renderWithProviders(
    () => <ProjectPage project={project} bots={[bot]} groupChats={[group]} flows={[]} canManage />,
    {
      get remoteHost() {
        return host?.();
      },
      handlers: {
        'projects.get': () => ({ project, automations: [] }),
        'projects.files.listDir': () => ({
          relDir: '',
          entries: [{ relPath: 'B/Book.pdf', kind: 'file', name: 'Book.pdf', ext: '.pdf' }],
          pinnedEntries: [],
        }),
        'projects.changes.list': () => ({ changes: [] }),
        'projects.files.propertiesSummary': () => ({ tags: [] }),
        'projects.conversations.list': ({ entityId, limit } = {}) => ({
          conversations: rows.filter((r) => !entityId || r.entityId === entityId).slice(0, Number(limit)),
        }),
        'conversations.list': () =>
          rows.slice(0, 2).map((row) => ({ ...row, id: row.sessionId, botId: 'lead', projectId: 'p' })),
        'groupChats.sessions.list': () => [{ ...rows[2], id: 'g', groupChatId: 'team', projectId: 'p' }],
        'groupChats.messages.page': () => ({ items: [] }),
        'conversations.page': () => ({ items: [] }),
        'conversations.send': () => ({ sessionId: 'a', messageId: 'msg' }),
        'models.list': () => ({ connections: [], routes: [], models: [] }),
        'runs.list': () => [],
        'attention.list': () => [],
        'controlActions.list': () => [],
        'turnChanges.list': () => [],
        ...overrides,
      },
    },
  );
  await flushUi(6);
}
afterEach(() => {
  view?.unmount();
  vi.restoreAllMocks();
  sessionStorage.clear();
  localStorage.clear();
  window.history.replaceState(null, '', '#/');
});
it('isolates collapsed pastes across session, group and top tab switches', async () => {
  await mount();
  paste('private line\n'.repeat(31));
  await flushUi();
  expect(get('.staged-chip')).toBeTruthy();
  await click('.project-tree-row');
  await select('b');
  expect(get('.staged-chip')).toBeNull();
  editor().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await flushUi();
  expect(calls('conversations.send')).toHaveLength(0);
  await select('a');
  expect(get('.staged-chip')).toBeTruthy();
  await select('g');
  await select('a');
  await tab('Flows');
  await tab('Home');
  expect(get('.staged-chip')).toBeTruthy();
});
it('delivers a PDF action once, preserves the draft, and appends a selection', async () => {
  await mount();
  await click('.project-tree-row');
  await click('.quote');
  expect(editor().textContent).toContain('excerpt');
  await click('.ask');
  expect(calls('conversations.send')).toMatchObject([
    { botId: 'lead', sessionId: 'a', text: 'Inspect PDF', contextRefs: [{ kind: 'file', id: 'B/Book.pdf' }] },
  ]);
  expect(editor().textContent).toContain('excerpt');
  await click('.quote');
  expect(editor().textContent?.match(/excerpt/g)).toHaveLength(2);
  await click('[title="Minimize chat"]');
  await click('.switch');
  await tab('Flows');
  await tab('Home');
  expect(calls('conversations.send')).toHaveLength(1);
  expect(editor().textContent?.match(/excerpt/g)).toHaveLength(2);
});
it('resolves the lead BOT session after asking from a group', async () => {
  await mount();
  await click('.project-tree-row');
  await select('g');
  await click('.ask');
  expect(calls('conversations.send')).toMatchObject([{ botId: 'lead', sessionId: 'a', text: 'Inspect PDF' }]);
});
it('defers read acknowledgement while restoring a minimized document and in Zen', async () => {
  let done!: (v: unknown) => void;
  const response = new Promise((resolve) => {
    done = resolve;
  });
  localStorage.setItem(
    workspaceKey('p', 'local', 'local', 0),
    JSON.stringify({ tabs: [{ kind: 'file', relPath: 'B/Book.pdf' }], recent: [], active: 'B/Book.pdf' }),
  );
  await mount({
    'projects.files.resolve': () => response,
    'conversations.list': () => [
      {
        id: 'a',
        projectId: 'p',
        botId: 'lead',
        lastAssistantMessageAt: 500,
        lastReadAt: 100,
        runtimeSummary: { state: 'unread_done', hasUnreadMessage: true, unreadDone: true },
      },
    ],
  });
  expect(calls('projects.files.resolve')).toHaveLength(1);
  expect(calls('conversations.markRead')).toHaveLength(0);
  done({ found: true, source: 'project_exact', relPath: 'B/Book.pdf', entryKind: 'file' });
  await flushUi();
  await click('.zen');
  document.dispatchEvent(new KeyboardEvent('keydown', { key: '.', metaKey: true, bubbles: true }));
  await flushUi();
  expect(calls('conversations.markRead')).toHaveLength(0);
  await click('.zen');
  await click('.project-chat-minimized-pill');
  expect(calls('conversations.markRead').length).toBeGreaterThan(0);
});
it('partitions both project queries when access changes during an in-flight read', async () => {
  const host = createPreviewRemoteClientsState('multi').hosts[0]!;
  const [revision, setRevision] = createSignal(1);
  let done!: (v: unknown) => void;
  const pending = new Promise((resolve) => {
    done = resolve;
  });
  let granted = true;
  await mount({ 'projects.conversations.list': () => (granted ? pending : { conversations: [] }) }, () => ({
    ...host,
    effectiveAcl: { ...host.effectiveAcl!, aclVersion: revision() },
  }));
  await tab('Chats');
  const before = calls('projects.conversations.list').length;
  granted = false;
  setRevision(2);
  await flushUi();
  expect(calls('projects.conversations.list').length).toBeGreaterThan(before);
  done({ conversations: rows });
  await flushUi();
  expect(view.container.textContent).not.toContain('Thread a');
  expect(calls('conversations.page')).toHaveLength(0);
});
it('never attaches a late upload to a different conversation', async () => {
  let done!: (result: unknown) => void;
  const response = new Promise((resolve) => {
    done = resolve;
  });
  await mount({ 'attachments.stageFromData': () => response });
  paste('', [new File(['Draft A'], 'a.txt', { type: 'text/plain' })]);
  await vi.waitFor(() => expect(calls('attachments.stageFromData')).toHaveLength(1));
  await select('b');
  done({ id: 'attachment-a', name: 'a.txt', mimeType: 'text/plain' });
  await flushUi();
  expect(get('.staged-chip')).toBeNull();
});
it('keeps an active conversation outside the original first 60 visible when minimized', async () => {
  const many = Array.from({ length: 61 }, (_, i) => ({
    ...rows[0],
    sessionId: 'c' + i,
    updatedAt: 10000 - i,
    runtimeSummary: {
      state: i === 60 ? 'running' : 'idle',
      unreadDone: false,
      pendingAttentionCount: 0,
      queuedCount: 0,
    },
  }));
  await mount({
    'projects.conversations.list': ({ limit }: Record<string, unknown> = {}) => ({
      conversations: many.slice(0, Number(limit)),
    }),
  });
  await click('.project-tree-row');
  await select('c60');
  await click('[title="Minimize chat"]');
  expect(get('.project-chat-minimized-pill .streaming-indicator')).toBeTruthy();
});
it('does not toggle a task while its PDF companion has unsaved edits', async () => {
  await mount({
    'projects.tasks.list': () => ({
      items: [
        {
          relPath: 'Book.notes.md',
          text: 'Review',
          fileTitle: 'Notes',
          sourceSha256: 'sha',
          checked: false,
          lineNumber: 1,
        },
      ],
      totalOpen: 1,
      totalDone: 0,
    }),
  });
  await click('.project-tree-row');
  await click('.dirty');
  await tab('Checklist');
  await click('.project-task-row input');
  expect(calls('projects.tasks.toggle')).toHaveLength(0);
});
it('never lets a delayed new conversation override a later minimize or file change', async () => {
  let done!: (result: unknown) => void;
  const response = new Promise((resolve) => {
    done = resolve;
  });
  let list = rows;
  await mount({
    'projects.conversations.list': () => ({ conversations: list }),
    'conversations.create': () => response,
    'conversations.page': () => ({
      items: [{ id: 'm1', role: 'user', sessionId: 'a', text: 'Hello', botId: 'lead', createdAt: 1 }],
    }),
  });
  await click('.project-tree-row');
  await click('.project-chat-minimized-pill');
  editor().focus();
  await flushUi();
  await click('.project-topic-suggestion button:last-child');
  expect(calls('conversations.create')).toHaveLength(1);
  await click('[title="Minimize chat"]');
  await click('.switch');
  done({ id: 'new-id' });
  await flushUi();
  list = [{ ...rows[0]!, sessionId: 'new-id', title: 'Late chat', updatedAt: 1000 }, ...rows];
  refreshHostViews();
  await flushUi();
  expect(get('.project-chat-minimized-pill')).toBeTruthy();
  expect(calls('conversations.page').some((c) => c?.sessionId === 'new-id')).toBe(false);
});

async function typeMessage(text: string) {
  const input = editor();
  input.textContent = text;
  input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
  await flushUi();
}
async function submit() {
  const form = get('form.composer');
  if (form) form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  else editor().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  await flushUi();
}

it('keeps every part of the provisional draft when a PDF creates the first conversation', async () => {
  await mount({ 'projects.conversations.list': () => ({ conversations: [] }), 'conversations.list': () => [] });
  await click('.project-tree-row');
  await click('.quote');
  paste('draft line\n'.repeat(31));
  await flushUi();
  expect(get('.project-collar-chip')).toBeTruthy();
  await click('.ask');
  expect(calls('conversations.send')).toMatchObject([
    { botId: 'lead', projectId: 'p', text: 'Inspect PDF', contextRefs: [{ kind: 'file', id: 'B/Book.pdf' }] },
  ]);
  expect(editor().textContent).toContain('excerpt');
  expect(get('.staged-chip')).toBeTruthy();
  expect(get('.project-collar-chip')).toBeTruthy();
  await tab('Flows');
  await tab('Home');
  expect(editor().textContent).toContain('excerpt');
  expect(get('.staged-chip')).toBeTruthy();
  expect(get('.project-collar-chip')).toBeTruthy();
  expect(calls('conversations.send')).toHaveLength(1);
});

it.each(['untouched', 'edited', 'erased'])(
  'restores only an untouched draft after failure on a different page (%s)',
  async (mode) => {
    let fail!: (reason: Error) => void;
    const result = new Promise((_, reject) => {
      fail = reject;
    });
    await mount({ 'conversations.send': () => result });
    await typeMessage('A original');
    paste('draft line\n'.repeat(31));
    await flushUi();
    await submit();
    expect(calls('conversations.send')).toHaveLength(1);
    if (mode !== 'untouched') await typeMessage('A replacement');
    if (mode === 'erased') await typeMessage('');
    await select('b');
    await typeMessage('B original');
    fail(new Error('HOST_OFFLINE'));
    await flushUi();
    expect(editor().textContent).toBe('B original');
    expect(get('.staged-chip')).toBeNull();
    await select('a');
    expect(editor().textContent).toBe(mode === 'untouched' ? 'A original' : mode === 'edited' ? 'A replacement' : '');
    expect(Boolean(get('.staged-chip'))).toBe(mode === 'untouched');
  },
);

it.each(['bot', 'group'])('ignores a late %s slash creation after selecting another chat', async (kind) => {
  let finish!: (v: unknown) => void;
  const result = new Promise((resolve) => {
    finish = resolve;
  });
  const action = kind === 'bot' ? 'conversations.create' : 'groupChats.sessions.create';
  await mount({
    [action]: () => result,
    'conversations.page': () => ({
      items: [{ id: 'm1', role: 'user', sessionId: 'a', text: 'Message', botId: 'lead', createdAt: 1 }],
    }),
    'groupChats.messages.page': () => ({
      items: [
        {
          id: 'gm1',
          groupChatId: 'team',
          groupSessionId: 'g',
          text: 'Group message',
          sender: { kind: 'user' },
          createdAt: 1,
        },
      ],
    }),
  });
  if (kind === 'group') await select('g');
  await typeMessage('/new');
  await submit();
  expect(calls(action)).toHaveLength(1);
  await select(kind === 'bot' ? 'g' : 'b');
  await typeMessage('Keep this draft');
  finish({ id: 'late-created' });
  await flushUi(6);
  expect(editor().textContent).toBe('Keep this draft');
  expect(
    [...calls('conversations.page'), ...calls('groupChats.messages.page')].some(
      (c) => c?.groupSessionId === 'late-created' || c?.sessionId === 'late-created',
    ),
  ).toBe(false);
});

it.each(['unchanged', 'identity', 'grant'])(
  'checks group send access again after first-session creation (%s)',
  async (change) => {
    const [owner, setOwner] = createSignal('Alice');
    const [version, setVersion] = createSignal(1);
    const host = createPreviewRemoteClientsState('multi').hosts[0]!;
    let finish!: (v: unknown) => void;
    const first = new Promise((resolve) => {
      finish = resolve;
    });
    const payloads: string[] = [];
    view = renderWithProviders(
      () => (
        <div class="project-chat-pane">
          <EmbeddedGroupChatPane projectId="p" groupChat={group} allBots={[bot]} />
        </div>
      ),
      {
        get remoteHost() {
          return {
            ...host,
            effectiveAcl: { ...host.effectiveAcl!, isOwner: true, principalId: owner(), aclVersion: version() },
          };
        },
        handlers: {
          'groupChats.sessions.list': () => [],
          'groupChats.messages.page': () => ({ items: [] }),
          'groupChats.send': () => {
            payloads.push(owner());
            return payloads.length === 1 ? first : { groupSessionId: 'accepted' };
          },
          'runs.list': () => [],
          'attention.list': () => [],
        },
      },
    );
    await flushUi();
    await typeMessage('first');
    await submit();
    await typeMessage('second');
    await submit();
    expect(payloads).toEqual(['Alice']);
    if (change === 'identity') setOwner('Bob');
    if (change === 'grant') setVersion(2);
    await flushUi();
    finish({ groupSessionId: 'accepted' });
    await flushUi(6);
    expect(payloads).toEqual(change === 'unchanged' ? ['Alice', 'Alice'] : ['Alice']);
    if (change === 'unchanged') expect(calls('groupChats.send')[1]?.groupSessionId).toBe('accepted');
  },
);
it('preserves a first PDF draft when a host list refresh precedes the send receipt', async () => {
  let finish!: (v: unknown) => void;
  const result = new Promise((resolve) => {
    finish = resolve;
  });
  let visible = false;
  await mount({
    'projects.conversations.list': () => ({ conversations: visible ? [rows[0]] : [] }),
    'conversations.send': () => result,
  });
  await click('.project-tree-row');
  await click('.quote');
  await click('.ask');
  visible = true;
  refreshHostViews();
  await flushUi();
  finish({ sessionId: 'a' });
  await flushUi();
  expect(editor().textContent).toContain('excerpt');
  expect(get('.project-collar-chip')).toBeTruthy();
  expect(calls('conversations.send')).toHaveLength(1);
});

it('also restores a group draft when the reply fails while a different chat is open', async () => {
  let fail!: (reason: Error) => void;
  const result = new Promise((_, reject) => {
    fail = reject;
  });
  await mount({ 'groupChats.send': () => result });
  await select('g');
  await typeMessage('Original group text');
  await submit();
  expect(calls('groupChats.send')).toHaveLength(1);
  await select('a');
  await typeMessage('Keep the BOT draft');
  fail(new Error('HOST_OFFLINE'));
  await flushUi();
  expect(editor().textContent).toBe('Keep the BOT draft');
  await select('g');
  expect(editor().textContent).toBe('Original group text');
});

it.each(['untouched', 'edited'])(
  'keeps the first PDF draft when the announced session is opened early (%s)',
  async (mode) => {
    let finish!: (v: unknown) => void;
    const result = new Promise((resolve) => {
      finish = resolve;
    });
    let visible = false;
    await mount({
      'projects.conversations.list': () => ({ conversations: visible ? [rows[0]] : [] }),
      'conversations.list': () => (visible ? [{ ...rows[0], id: 'a', botId: 'lead', projectId: 'p' }] : []),
      'conversations.send': () => result,
    });
    await click('.project-tree-row');
    await click('.quote');
    paste('private draft\n'.repeat(31));
    await flushUi();
    await click('.ask');
    visible = true;
    refreshHostViews();
    await flushUi();
    await select('a');
    if (mode === 'edited') await typeMessage('Another draft');
    finish({ sessionId: 'a' });
    await flushUi(6);
    if (mode === 'edited') {
      expect(editor().textContent).toBe('Another draft');
      expect(get('.staged-chip')).toBeNull();
      await click('.project-switch-draft');
    } else expect(get('.project-switch-draft')).toBeNull();
    expect(editor().textContent).toContain('excerpt');
    expect(get('.staged-chip')).toBeTruthy();
    expect(get('.project-collar-chip')).toBeTruthy();
    await tab('Flows');
    await tab('Home');
    expect(editor().textContent).toContain('excerpt');
    expect(get('.staged-chip')).toBeTruthy();
    expect(get('.project-collar-chip')).toBeTruthy();
    if (mode === 'edited') {
      await typeMessage('Revised original');
      await click('.project-switch-draft');
      expect(editor().textContent).toBe('Another draft');
      expect(get('.staged-chip')).toBeNull();
      await click('.project-switch-draft');
      expect(editor().textContent).toBe('Revised original');
      expect(get('.staged-chip')).toBeTruthy();
    }
    expect(calls('conversations.send')).toHaveLength(1);
  },
);

it.each(['bot', 'group'])('waits for the first %s session across a round-trip to Flows', async (kind) => {
  let finish!: (v: unknown) => void;
  const pending = new Promise((resolve) => {
    finish = resolve;
  });
  const action = kind === 'bot' ? 'conversations.send' : 'groupChats.send';
  const idKey = kind === 'bot' ? 'sessionId' : 'groupSessionId';
  let n = 0;
  await mount({
    'projects.conversations.list': () => ({ conversations: [] }),
    'conversations.list': () => [],
    'groupChats.sessions.list': () => [],
    [action]: () => (++n === 1 ? pending : { [idKey]: 'first-id' }),
  });
  if (kind === 'group') {
    await click('.project-entity-switcher-btn');
    const team = [...document.querySelectorAll<HTMLButtonElement>('.project-portal-menu button')].find((btn) =>
      btn.textContent?.includes('Team'),
    );
    expect(team).toBeTruthy();
    team!.click();
    await flushUi();
  }
  await typeMessage('first');
  await submit();
  expect(calls(action)).toHaveLength(1);
  expect(calls(action)[0]?.[idKey]).toBeUndefined();
  await tab('Flows');
  await tab('Home');
  await typeMessage('second');
  await submit();
  expect(calls(action)).toHaveLength(1);
  finish({ [idKey]: 'first-id' });
  await flushUi(8);
  expect(calls(action)).toHaveLength(2);
  expect(calls(action)[1]).toMatchObject({ [idKey]: 'first-id', text: 'second' });
});

it('allows only one waiter to retry first-session creation after failure', async () => {
  let fail!: (e: Error) => void;
  let finish!: (v: unknown) => void;
  const first = new Promise((_, reject) => {
    fail = reject;
  });
  const retry = new Promise((resolve) => {
    finish = resolve;
  });
  let count = 0;
  await mount({
    'projects.conversations.list': () => ({ conversations: [] }),
    'conversations.list': () => [],
    'conversations.send': () => (++count === 1 ? first : retry),
  });
  for (const text of ['first', 'second', 'third']) {
    await typeMessage(text);
    await submit();
    await tab('Flows');
    await tab('Home');
  }
  expect(calls('conversations.send')).toHaveLength(1);
  fail(new Error('HOST_OFFLINE'));
  await flushUi();
  expect(calls('conversations.send')).toHaveLength(2);
  finish({ sessionId: 'retry-created' });
  await flushUi(8);
  expect(calls('conversations.send')).toHaveLength(3);
  expect(calls('conversations.send')[2]).toMatchObject({ sessionId: 'retry-created', text: 'third' });
});

it.each(['failed', 'succeeded'])('keeps the inactive draft until its send has %s', async (status) => {
  let finish!: (v: unknown) => void;
  let decide!: (v: unknown) => void;
  let reject!: (err: Error) => void;
  const initial = new Promise((resolve) => {
    finish = resolve;
  });
  const second = new Promise((resolve, fail) => {
    decide = resolve;
    reject = fail;
  });
  let announced = false;
  let issued = 0;
  await mount({
    'projects.conversations.list': () => ({ conversations: announced ? [rows[0]] : [] }),
    'conversations.send': () => (++issued === 1 ? initial : second),
  });
  await click('.project-tree-row');
  await click('.quote');
  await click('.ask');
  announced = true;
  refreshHostViews();
  await flushUi();
  await select('a');
  await typeMessage('New notes');
  finish({ sessionId: 'a' });
  await flushUi(6);
  await submit();
  expect(issued).toBe(2);
  await click('.project-switch-draft');
  expect(editor().textContent).toContain('excerpt');
  if (status === 'failed') reject(new Error('HOST_OFFLINE'));
  else decide({ sessionId: 'a', messageId: 'msg' });
  await flushUi(6);
  expect(editor().textContent).toContain('excerpt');
  if (status === 'failed') {
    await click('.project-switch-draft');
    expect(editor().textContent).toBe('New notes');
  } else expect(get('.project-switch-draft')).toBeNull();
  expect(issued).toBe(2);
});
