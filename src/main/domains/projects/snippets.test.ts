import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { PROJECT_SNIPPETS_CAPABILITY, type ProjectSnippet } from '@tidehand/remote-protocol';
import type { HostResponse } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { createRemoteAclStore, OWNER_PRINCIPAL_ID } from '../../remote/acl';
import { createRemoteGateway, type RemoteDeviceContext } from '../../remote/gateway';
import { openWorkspace } from '../../storage/sqlite';
import { createProjectsDomain } from './index';

async function fixture(t: TestContext) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'project-snippet-db-'));
  const folder = mkdtempSync(join(tmpdir(), 'project-snippet-folder-'));
  function start() {
    const store = openWorkspace(dataRoot);
    const aclStore = createRemoteAclStore(store);
    const domain = createProjectsDomain(store, { dataRoot, aclStore });
    const gateway = createRemoteGateway({
      store,
      aclStore,
      hostVersion: '0.2.0',
      isEnabled: () => true,
      getHostIdentity: async () => ({ hostId: 'host', hostName: 'Editor' }),
      invokeHostAction: async (action, input = {}): Promise<HostResponse> => ({
        ok: true,
        value: await domain.handlers[action]!(input),
      }),
    });
    return { store, aclStore, domain, gateway };
  }
  let instance = start();
  function close() {
    instance.domain.closeWatchers();
    instance.store.close();
  }
  t.after(() => {
    close();
    for (const path of [folder, dataRoot]) rmSync(path, { recursive: true, force: true });
  });
  instance.store.put(STORE_TABLES.bots, { id: 'lead', name: 'Editor', archived: false });
  const created = (await instance.domain.handlers['projects.create']!({
    name: 'Book',
    rootPath: folder,
    leadBotId: 'lead',
  })) as { project: { id: string } };
  const projectId = created.project.id;
  const device = (principalId: string): RemoteDeviceContext => ({
    deviceId: 'phone',
    deviceName: 'Phone',
    platform: 'ios',
    clientKind: 'mobile',
    transportMode: 'lan',
    principalId,
    capabilities: new Set(['projects-v1', PROJECT_SNIPPETS_CAPABILITY]),
  });
  const call = async (action: string, input = {}) =>
    instance.domain.handlers['projects.snippets.' + action]!({ projectId, ...input });
  return {
    projectId,
    call,
    device,
    list: async () => ((await call('list')) as { snippets: ProjectSnippet[] }).snippets,
    get current() {
      return instance;
    },
    restart() {
      close();
      instance = start();
    },
  };
}

test('private snippets survive restart and are shared only with the same project principal', async (t) => {
  const f = await fixture(t);
  const { projectId } = f;
  const body = { name: 'Scope', text: '  ## 引用\n\n  a\t b\n' };
  const saved = await f.call('save', body);
  assert.deepEqual(await f.call('save', body), saved);
  await assert.rejects(f.call('save', { ...body, text: 'other' }), { code: 'FILE_ALREADY_EXISTS' });
  f.restart();
  const { gateway, aclStore } = f.current;
  const owner = f.device(OWNER_PRINCIPAL_ID);
  const rows = await f.list();
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.text, body.text);
  const shared = await gateway.dispatchInvoke(owner, 'projects.snippets.list', { projectId });
  assert.equal(shared.ok, true);
  if (shared.ok) assert.deepEqual(shared.value, { snippets: rows });
  const peer = aclStore.savePrincipal({
    displayName: 'Peer',
    preset: 'family',
    projects: { grants: { [projectId]: 'collaborate' } },
  });
  const mobile = f.device(peer.id);
  const other = await gateway.dispatchInvoke(mobile, 'projects.snippets.list', {
    projectId,
    principalId: OWNER_PRINCIPAL_ID,
  });
  assert.equal(other.ok, true);
  if (other.ok) assert.deepEqual(other.value, { snippets: [] });
  const added = await gateway.dispatchInvoke(mobile, 'projects.snippets.save', { projectId, ...body, text: 'private' });
  assert.equal(added.ok, true);
  assert.deepEqual(await f.list(), rows);
  const viewer = aclStore.savePrincipal({
    displayName: 'Reader',
    preset: 'family',
    projects: { grants: { [projectId]: 'view_only' } },
  });
  assert.equal(
    (await gateway.dispatchInvoke(f.device(viewer.id), 'projects.snippets.save', { projectId, ...body })).ok,
    false,
  );
  assert.equal(
    (
      await gateway.dispatchInvoke({ ...owner, capabilities: new Set(['projects-v10']) }, 'projects.snippets.list', {
        projectId,
      })
    ).ok,
    false,
  );
  await f.current.domain.handlers['projects.delete']!({ projectId });
  assert.deepEqual(f.current.store.list(STORE_TABLES.project_snippets), []);
});

test('stale delete does not remove a replacement and capacity never evicts older rows', async (t) => {
  const f = await fixture(t);
  const input = { name: 'Agenda', text: 'notes' };
  await f.call('save', input);
  const { id } = (await f.list())[0]!;
  assert.deepEqual(await f.call('delete', { id }), { deleted: true });
  await f.call('save', input);
  assert.deepEqual(await f.call('delete', { id }), { deleted: false });
  for (let n = 1; n < 64; n++) await f.call('save', { ...input, name: String(n) });
  await f.call('save', input);
  await assert.rejects(f.call('save', { ...input, name: '65' }), { code: 'INVALID_FIELD' });
  assert.equal((await f.list()).at(-1)?.name, input.name);
});

test('blank, multiline names, oversized entries and byte limit failures keep the library intact', async (t) => {
  const f = await fixture(t);
  for (const item of [
    { name: 'a\nb', text: '1' },
    { name: 'a', text: ' ' },
    { name: 'b', text: 'x'.repeat(12001) },
  ]) {
    await assert.rejects(f.call('save', item), { code: 'INVALID_FIELD' });
  }
  for (let i = 0; i < 7; i++) await f.call('save', { name: String(i), text: '文'.repeat(12000) });
  await assert.rejects(f.call('save', { name: 'limit', text: '文'.repeat(12000) }), { code: 'INVALID_FIELD' });
  assert.equal((await f.list()).length, 7);
});

test('paired phone can reuse and remove desktop snippets via the negotiated host route', async (t) => {
  const { createMobileLoopback } = await import('../../../../tests/helpers/remote-loopback-fixture');
  const { rpc, project, actions } = await createMobileLoopback(t);
  const target = { projectId: project.id };
  const local = (await actions['projects.snippets.save']!({
    ...target,
    name: 'Checklist',
    text: '  - [ ] Review\n',
  })) as { snippet: ProjectSnippet };
  const { snippets } = await rpc.invoke<{ snippets: ProjectSnippet[] }>('projects.snippets.list', target);
  assert.deepEqual(snippets, [local.snippet]);
  await rpc.invoke('projects.snippets.delete', { ...target, id: local.snippet.id });
  const { snippet } = await rpc.invoke<{ snippet: ProjectSnippet }>('projects.snippets.save', {
    ...target,
    name: 'Memo',
    text: '## Summary',
  });
  assert.deepEqual(await actions['projects.snippets.list']!(target), { snippets: [snippet] });
});

test('v2 updates compare revisions, retry one mutation, and hide metadata from legacy clients', async (t) => {
  const f = await fixture(t);
  const body = {
    name: 'Report',
    text: 'Title {{literal}}',
    fields: [{ type: 'title', from: 0, to: 5, name: 'Title' }],
    sourceRelPath: 'folder/a.md',
  };
  await f.call('save', body);
  const [old] = await f.list();
  const update = {
    id: old!.id,
    expectedRevision: 1,
    mutationId: 'first',
    patch: { category: 'Templates', starred: true },
  };
  const result = await f.call('update', update);
  assert.deepEqual(await f.call('update', update), result);
  assert.equal((await f.list())[0]!.revision, 2);
  await assert.rejects(f.call('update', { ...update, mutationId: 'second' }), { code: 'FILE_CONFLICT' });
  await assert.rejects(f.call('delete', { id: old!.id, expectedRevision: 1 }), { code: 'FILE_CONFLICT' });
  await assert.rejects(
    f.call('update', { ...update, expectedRevision: 2, mutationId: 'second', patch: { text: 'Other' } }),
    { code: 'INVALID_FIELD' },
  );
  const { gateway } = f.current;
  const device = f.device(OWNER_PRINCIPAL_ID);
  const legacy = await gateway.dispatchInvoke(device, 'projects.snippets.list', { projectId: f.projectId });
  assert.equal(legacy.ok, true);
  if (legacy.ok)
    assert.deepEqual(Object.keys((legacy.value as { snippets: ProjectSnippet[] }).snippets[0]!).sort(), [
      'id',
      'name',
      'text',
      'updatedAt',
    ]);
  const v2 = { ...device, capabilities: new Set([...device.capabilities!, 'project-snippets-v2']) };
  const changed = await gateway.dispatchInvoke(v2, 'projects.snippets.update', {
    ...update,
    projectId: f.projectId,
    expectedRevision: 2,
    mutationId: 'new',
    patch: { name: 'Renamed' },
  });
  assert.equal(changed.ok, true);
  assert.equal((await f.list())[0]!.name, 'Renamed');
});

test('rejects fields inside code, overlapping markers and split surrogate pairs', async (t) => {
  const f = await fixture(t);
  const field = { type: 'text', from: 1, to: 2, name: 'Field' };
  for (const body of [
    { text: '📝', fields: [field] },
    { text: '`a`', fields: [field] },
    { text: 'one', fields: [field, field] },
    { text: 'abc', fields: [{ ...field, type: 'script' }] },
  ])
    await assert.rejects(f.call('save', { name: 'Test', ...body }), { code: 'INVALID_FIELD' });
  assert.equal((await f.list()).length, 0);
});

test('a stale plain snippet row cannot remove a later revision from a second device', async (t) => {
  const f = await fixture(t);
  await f.call('save', { name: 'Example', text: 'v0' });
  const { id } = (await f.list())[0]!;
  await f.call('update', { id, expectedRevision: 0, mutationId: 'another-device', patch: { text: 'v1' } });
  for (const params of [{ id }, { id, expectedRevision: 0 }]) {
    await assert.rejects(f.call('delete', params), { code: 'FILE_CONFLICT' });
  }
  assert.equal((await f.list())[0]?.text, 'v1');
});
