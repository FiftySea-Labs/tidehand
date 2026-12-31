import { afterEach, expect, it, vi } from 'vitest';
import { createSignal } from 'solid-js';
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
  await mount({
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
  expect(get('.project-chat-minimized-pill')).toBeTruthy();
  expect(calls('conversations.page').some((c) => c?.sessionId === 'new-id')).toBe(false);
});
