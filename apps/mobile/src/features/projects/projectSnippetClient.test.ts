import assert from 'node:assert/strict';
import test from 'node:test';
import { PROJECT_SNIPPETS_CAPABILITY, type RemoteRpcClient } from '@tidehand/remote-protocol';
import { projectSnippet } from '@tidehand/composer-kit';
import { captureSnippetSelection, insertSavedSnippet } from './editor/snippetSelection';
import {
  createProjectSnippetActions,
  isCurrentSnippetScope,
  projectSnippetAccess,
  validSnippetName,
  validSnippetText,
} from './projectSnippetClient';
import { MOBILE_REMOTE_CAPABILITIES } from '../../transport/connectHost';

const target = { hostId: 'host-a', projectId: 'proj-a' };
type State = Parameters<typeof projectSnippetAccess>[1];

function connected(): State {
  return {
    activeHost: { hostId: target.hostId } as State['activeHost'],
    connectionState: { kind: 'online' } as State['connectionState'],
    hostOnlineEpoch: 4,
    hostCapabilities: new Set([PROJECT_SNIPPETS_CAPABILITY]),
    effectiveAcl: {
      principalId: 'user-a',
      aclVersion: 2,
      projectModes: { 'proj-a': 'collaborate' },
      displayName: 'Member',
      preset: 'custom',
      isOwner: false,
      botModes: {},
      flowModes: {},
      capabilities: {
        canApproveTools: 'none',
        workspaceBrowseAndDiff: true,
        workspaceApplyUndo: false,
        artifactDownload: true,
        attachmentUpload: true,
        canSelectBotModel: false,
        canToggleSchedules: false,
      },
    },
    demoMode: false,
  };
}

function open(state: State) {
  const scope = projectSnippetAccess(target, state);
  if (typeof scope === 'string') throw new Error(scope);
  return scope;
}

test('Saved snippets preserve Markdown, replace a reversed selection and refuse a changed editor', () => {
  const doc = '开头\n  ✨原文😀\n尾';
  const selection = captureSnippetSelection(doc, { start: doc.length - 1, end: 3 });
  assert.equal(selection.text, '  ✨原文😀\n');
  const text = '\n  - [ ] 资料\n';
  const edit = insertSavedSnippet(doc, selection, text);
  assert.equal(edit?.text, '开头\n' + text + '尾');
  assert.equal(edit?.selectionStart, 3 + text.length);
  assert.equal(edit?.selectionEnd, edit?.selectionStart);
  assert.equal(insertSavedSnippet('changed', selection, text), null);
  const point = captureSnippetSelection(doc, { start: 999, end: 999 });
  assert.equal(point.text, '');
  assert.equal(insertSavedSnippet(doc, point, text)?.text, doc + text);
  assert.equal(
    insertSavedSnippet('AB', captureSnippetSelection('AB', { start: 1, end: 1 }), text)?.text,
    'A' + text + 'B',
  );
});

test('Project snippet inputs reject blank or multiline names and over-limit UTF-16 text without truncation', () => {
  assert.equal(validSnippetName('😀'.repeat(40) + '  '), true);
  for (const name of [' ', 'a\nb', 'a\rb', 'a\u2028b', 'a\u2029b', 'a'.repeat(81)])
    assert.equal(validSnippetName(name), false);
  assert.equal(validSnippetText(' \n '), false);
  assert.equal(validSnippetText('😀'.repeat(6000)), true);
  assert.equal(validSnippetText('😀'.repeat(6000) + 'x'), false);
});

test('Snippet RPC includes only project-scoped data and never forwards the session identity', async () => {
  const state = connected();
  const scope = open(state);
  const calls: unknown[] = [];
  const item = { id: 'one', name: 'Checklist', text: '\n- [ ] 整理\n', updatedAt: 1 };
  const rpc = {
    invoke: async (method: string, input: unknown) => {
      calls.push([method, input]);
      if (method.endsWith('.save')) return { snippet: item };
      if (method.endsWith('.list')) return { snippets: [item] };
      return { deleted: true };
    },
  } as unknown as RemoteRpcClient;
  const actions = createProjectSnippetActions(
    () => rpc,
    () => state,
  );
  assert.equal(await actions.save(scope, ' Checklist ', item.text), item);
  assert.deepEqual(await actions.list(scope), [item]);
  assert.equal(await actions.remove(scope, item.id), true);
  await assert.rejects(actions.save(scope, ' ', 'valid'), { code: 'INVALID_FIELD' });
  assert.deepEqual(calls, [
    ['projects.snippets.save', { projectId: target.projectId, name: item.name, text: item.text }],
    ['projects.snippets.list', { projectId: target.projectId }],
    ['projects.snippets.delete', { projectId: target.projectId, id: item.id, expectedRevision: 0 }],
  ]);
});

test('Offline and legacy hosts keep built-ins independent of the snippet RPC capability', () => {
  assert.ok(MOBILE_REMOTE_CAPABILITIES.includes(PROJECT_SNIPPETS_CAPABILITY));
  const state = connected();
  state.hostCapabilities = new Set(['projects-v10']);
  assert.equal(projectSnippetAccess(target, state), 'unsupported');
  state.connectionState = { kind: 'unpaired' };
  assert.equal(projectSnippetAccess(target, state), 'offline');
  assert.equal(projectSnippet('## 会议\n\n决议').text, '## 会议\n\n决议\n');
});

test('Private snippets require current project access. Only collaborators and administrators can mutate', async () => {
  const state = connected();
  assert.equal(projectSnippetAccess({ ...target, projectId: 'other' }, state), 'denied');
  assert.equal(projectSnippetAccess({ ...target, hostId: 'other' }, state), 'offline');
  state.effectiveAcl!.projectModes = { 'proj-a': 'view_only' };
  const scope = open(state);
  assert.equal(scope.writable, false);
  let calls = 0;
  const rpc = {
    invoke: async () => {
      calls++;
      return { snippets: [] };
    },
  } as unknown as RemoteRpcClient;
  const actions = createProjectSnippetActions(
    () => rpc,
    () => state,
  );
  assert.deepEqual(await actions.list(scope), []);
  await assert.rejects(actions.save(scope, 'Name', 'text'), { code: 'ACL_FORBIDDEN' });
  await assert.rejects(actions.remove(scope, 'one'), { code: 'ACL_FORBIDDEN' });
  assert.equal(calls, 1);
  state.effectiveAcl!.isOwner = true;
  assert.equal(open(state).writable, true);
});

test('Switching hosts, reconnecting, replacing an identity or downgrading permissions invalidates delayed results', async () => {
  const changes: Array<(s: State) => void> = [
    (s) => {
      s.activeHost = null;
    },
    (s) => {
      s.hostOnlineEpoch++;
    },
    (s) => {
      s.effectiveAcl!.principalId = 'user-b';
    },
    (s) => {
      s.effectiveAcl!.aclVersion++;
    },
    (s) => {
      s.effectiveAcl!.projectModes = {};
    },
    (s) => {
      s.effectiveAcl!.projectModes = { 'proj-a': 'view_only' };
    },
    (s) => {
      s.hostCapabilities = new Set();
    },
  ];
  for (const change of changes) {
    const state = connected();
    const scope = open(state);
    let calls = 0;
    const rpc = {
      invoke: async () => {
        calls++;
        change(state);
        return { snippets: [] };
      },
    } as unknown as RemoteRpcClient;
    const actions = createProjectSnippetActions(
      () => rpc,
      () => state,
    );
    await assert.rejects(actions.list(scope), { code: 'ACL_FORBIDDEN' });
    assert.equal(isCurrentSnippetScope(scope, state), false);
    await assert.rejects(actions.save(scope, 'Name', 'text'), { code: 'ACL_FORBIDDEN' });
    assert.equal(calls, 1);
  }
});
