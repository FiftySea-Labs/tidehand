import assert from 'node:assert/strict';
import test from 'node:test';
import { SessionDirectory, DIRECTORY_PREFIX, SESSION_TTL, type SessionTarget } from './session-directory';
import { SessionReads } from './session-reads';
import type { EffectiveAclView } from './types';
import { WORKSPACE_PAGES_KEY_PREFIX, WorkspaceFrameCache } from './workspace-cache';

const host = { hostId: 'host', deviceId: 'device', hostPubKey: 'fingerprint', pairedAt: 10 };
const acl = { isOwner: true, principalId: 'self', aclVersion: 1 } as EffectiveAclView;
const target: SessionTarget = { kind: 'bot', entityId: 'assistant', sessionId: 's1', projectId: 'p1' };
const base = {
  ...target,
  title: 'Original title',
  projectName: 'A project',
  entityName: 'A bot',
  version: 2,
  purpose: 'chat',
  pinned: true,
  createdAt: 1,
  updatedAt: 2,
};
const session = {
  id: 's1',
  botId: 'assistant',
  title: base.title,
  projectId: 'p1',
  version: 2,
  updatedAt: 2,
  pinned: true,
};
const page = { items: [{ id: 'm1', seq: 1, role: 'assistant', text: 'Message body', createdAt: 12 }] };
const open = { sessions: [session], activeSessionId: 's1', page };
const lookup = { botId: 'assistant', sessionId: 's1', limit: 30 };
const overview = {
  schemaVersion: 1,
  items: [
    { ...base, lastMessagePreview: 'Sensitive preview', activeRunId: 'run-1', runtimeSummary: { state: 'running' } },
    { ...base, sessionId: 's2', title: 'Second', pinned: false },
    { ...base, sessionId: 's3', title: 'Third', pinned: false },
  ],
};
function fixture() {
  const kv = new Map<string, string>();
  const reads: string[] = [],
    writes: string[] = [];
  let time = 10000;
  const now = () => time;
  const disk = {
    getItem: (k: string) => {
      reads.push(k);
      return kv.get(k) ?? null;
    },
    setItem: (k: string, v: string) => {
      writes.push(k);
      kv.set(k, v);
    },
    removeItem: (k: string) => {
      kv.delete(k);
    },
  };
  const workspace = new WorkspaceFrameCache(disk, now);
  const manager = workspace.sessions;
  const dir = manager.restore(host, acl)!;
  const restart = () => new SessionDirectory(disk, disk, now);
  const capture = (action: string, input: Record<string, unknown>, data: unknown) =>
    dir.capture(action, input, data, dir.epoch);
  async function seed() {
    await capture('sessions.overview', {}, overview);
    await capture('projects.conversations.list', { projectId: 'p1' }, { conversations: [base] });
    await capture('conversations.openBot', lookup, open);
    await dir.flush();
  }
  return {
    dir,
    workspace,
    manager,
    seed,
    kv,
    capture,
    reads,
    writes,
    restart,
    advance: (ms: number) => {
      time += ms;
    },
  };
}

test('three views share one title and page, metadata-only edits never rewrite message bytes', async () => {
  const f = fixture();
  await f.seed();
  const values = [...f.kv.values()].join('');
  assert.equal(values.match(/Original title/g)?.length, 1);
  assert.equal(values.match(/Message body/g)?.length, 1);
  assert.doesNotMatch(values, /Sensitive preview|run-1|runtimeSummary/);
  assert.equal(f.writes.length, 2);
  const restored = f.restart().restore(host, acl)!;
  f.reads.length = 0;
  const cached = await restored.overview(false);
  assert.equal(cached?.items.length, 3);
  assert.equal(cached?.items[0]?.runtimeSummary.state, 'idle');
  assert.deepEqual(f.reads, [DIRECTORY_PREFIX + 'host']);
  const [a, b] = await Promise.all([restored.preview(target, false), restored.preview(target, false)]);
  assert.deepEqual(a, b);
  assert.equal(a?.messages[0]?.text, 'Message body');
  assert.equal(a?.messages[0]?.label, 'A bot');
  assert.equal(f.reads.length, 2);
  f.writes.length = 0;
  await restored.capture(
    'conversations.rename',
    lookup,
    { ...session, version: 3, title: 'Renamed' },
    restored.epoch,
    true,
  );
  assert.deepEqual(f.writes, [DIRECTORY_PREFIX + 'host']);
  assert.equal((await restored.readPages())?.conversationsByBot.assistant?.[0]?.title, 'Renamed');
  assert.equal((await restored.overview(false))?.items[0]?.title, 'Renamed');
});

test('unrelated queries and truncated indexes never delete a session, explicit deletion revokes all references', async () => {
  const f = fixture();
  await f.seed();
  await f.capture('sessions.overview', { query: 'unrelated' }, { schemaVersion: 1, items: [] });
  await f.capture('projects.conversations.list', { projectId: 'p1' }, { conversations: [] });
  await f.capture('sessions.overview', {}, { ...overview, legacyFallback: true });
  assert.equal((await f.dir.overview(false))?.items.length, 3);
  assert.equal(await f.dir.overview(true), null);
  await f.dir.capture('conversations.delete', lookup, {}, f.dir.epoch, true);
  assert.equal((await f.dir.overview(false))?.items.length, 2);
  assert.equal(await f.dir.preview(target, false), null);
  assert.doesNotMatch([...f.kv.values()].join(''), /Message body|Original title/);
  await f.capture('sessions.overview', {}, { schemaVersion: 1, items: [] });
  await f.dir.flush();
  assert.deepEqual((await f.restart().restore(host, acl)?.overview(false))?.items, []);
});

test('re-pair, role change, same version policy changes, wrong project, expiry and clock rollback fail closed', async () => {
  const f = fixture();
  await f.seed();
  assert.equal(f.restart().restore(host, { ...acl, isOwner: false }), undefined);
  assert.equal(
    await f
      .restart()
      .restore({ ...host, pairedAt: 20 }, acl)
      ?.overview(false),
    null,
  );
  assert.equal(
    await f
      .restart()
      .restore(host, { ...acl, principalId: 'another' })
      ?.overview(false),
    null,
  );
  assert.equal(
    await f
      .restart()
      .restore(host, { ...acl, botModes: {} })
      ?.overview(false),
    null,
  );
  assert.equal(await f.dir.preview({ ...target, projectId: 'p2' }, false), null);
  f.advance(-1);
  assert.equal(await f.dir.overview(false), null);
  f.advance(SESSION_TTL);
  assert.ok(await f.dir.overview(false));
  f.advance(1);
  assert.equal(await f.dir.overview(false), null);
  assert.equal(await f.dir.preview(target, false), null);
});

test('legacy and damaged files cannot authorize previews, valid online empty wins over disk', async () => {
  const f = fixture();
  f.kv.set(DIRECTORY_PREFIX + 'host', '{');
  f.kv.set(
    WORKSPACE_PAGES_KEY_PREFIX + 'host',
    JSON.stringify({ v: 2, hostId: 'host', recentSessions: [{ ...target, messages: page.items }] }),
  );
  assert.equal(await f.dir.overview(false), null);
  await f.capture('sessions.overview', {}, overview);
  assert.equal(await f.dir.preview(target, false), null);
  await f.capture('sessions.overview', {}, { schemaVersion: 1, items: [] });
  await f.dir.flush();
  assert.equal((await f.dir.overview(false))?.items.length, 0);
});

test('row and byte budgets apply to UTF-8 and wiped hosts cannot repopulate via pending writes', async () => {
  const f = fixture();
  await f.capture(
    'sessions.overview',
    {},
    {
      schemaVersion: 1,
      items: Array.from({ length: 310 }, (_, i) => ({ ...base, title: '例'.repeat(280), sessionId: 'x' + i })),
    },
  );
  await f.dir.flush();
  assert.equal((await f.dir.overview(false))?.items.length, 150);
  assert.ok(Buffer.byteLength(f.kv.get(DIRECTORY_PREFIX + 'host')!) <= 512 * 1024);
  await f.capture('sessions.overview', {}, overview);
  await f.workspace.wipeHost('host');
  await f.dir.flush();
  assert.equal(f.kv.size, 0);
  assert.equal(await f.dir.overview(false), null);
});

test('equivalent reads share one call, distinct cursors stay separate, writes never coalesce', async () => {
  const rpc = new SessionReads();
  let count = 0;
  const send = async () => {
    count++;
    return page;
  };
  await Promise.all([
    rpc.invoke('conversations.page', lookup, send),
    rpc.invoke('conversations.page', { limit: 30, botId: 'assistant', sessionId: 's1' }, send),
  ]);
  await rpc.invoke('conversations.page', lookup, send);
  assert.equal(count, 1);
  await Promise.all([1, 2].map((beforeSeq) => rpc.invoke('conversations.page', { ...lookup, beforeSeq }, send)));
  assert.equal(count, 3);
  await Promise.all([1, 2].map(() => rpc.invoke('conversations.rename', lookup, send)));
  assert.equal(count, 5);
  rpc.event('sessions.changed');
  await rpc.invoke('conversations.page', lookup, send);
  assert.equal(count, 6);
});

test('an open in flight satisfies the requested page only for the exact target', async () => {
  const rpc = new SessionReads();
  let count = 0;
  const read = () =>
    rpc.invoke('conversations.page', lookup, async () => {
      count++;
      return page;
    });
  const call = (activeSessionId: string) =>
    rpc.invoke('conversations.openBot', lookup, async () => ({ ...open, activeSessionId }));
  const [, p] = await Promise.all([call('s1'), read()]);
  assert.equal(p, page);
  assert.equal(count, 0);
  rpc.clear();
  await Promise.all([call('s2'), read()]);
  assert.equal(count, 1);
});

test('conditional reopens reuse a full page but a missing body never reuses a not-modified response', async () => {
  const rpc = new SessionReads();
  let count = 0;
  const full = async () => {
    count++;
    return open;
  };
  await rpc.invoke('conversations.openBot', lookup, full);
  await rpc.invoke('conversations.openBot', { ...lookup, ifNoneMatch: 'v1', ifNoneMatchSessionId: 's1' }, full);
  assert.equal(count, 1);
  rpc.clear();
  await rpc.invoke('conversations.page', { ...lookup, ifNoneMatch: 'v1' }, async () => ({ unchanged: true }));
  assert.deepEqual(await rpc.invoke('conversations.page', lookup, async () => page), page);
});

test('an earlier overview cannot resurrect a deleted row, even after restart', async () => {
  const f = fixture();
  await f.seed();
  const rpc = new SessionReads(f.dir);
  let finish!: (data: unknown) => void;
  const late = rpc.invoke(
    'sessions.overview',
    {},
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  await rpc.invoke('conversations.delete', lookup, async () => ({ sessionId: 's1' }));
  finish(overview);
  await assert.rejects(late, { code: 'RPC_CANCELLED' });
  assert.equal((await f.restart().restore(host, acl)?.overview(false))?.items.length, 2);
});
test('a late response cannot leak across an ACL change, a project-only listing cannot grant offline access', async () => {
  const f = fixture();
  await f.capture('projects.conversations.list', { projectId: 'p1', includeArchived: true }, { conversations: [base] });
  await f.dir.flush();
  assert.doesNotMatch([...f.kv.values()].join(''), /Original title/);
  await f.seed();
  const rpc = new SessionReads(f.dir);
  let finish!: (data: unknown) => void;
  const pending = rpc.invoke(
    'sessions.overview',
    {},
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  rpc.event('acl.updated');
  finish(overview);
  await assert.rejects(pending, { code: 'RPC_CANCELLED' });
  assert.equal(await f.dir.overview(false), null);
  assert.equal(await f.restart().restore(host, acl)?.overview(false), null);
});
test('group and bot with the same id have separate bindings, stale pages expire independently of the list', async () => {
  const f = fixture();
  await f.seed();
  const group = { ...base, kind: 'group' as const, title: 'Team' };
  const both = { schemaVersion: 1, items: [base, group] };
  await f.capture('sessions.overview', {}, both);
  await f.capture(
    'groupChats.messages.page',
    { groupChatId: 'assistant', groupSessionId: 's1' },
    { items: [{ id: 'gm1', seq: 1, sender: { displayName: 'Alex', kind: 'user' }, text: 'Team message' }] },
  );
  await f.dir.flush();
  assert.equal((await f.dir.preview(group, false))?.messages[0]?.text, 'Team message');
  assert.equal((await f.dir.preview(base, false))?.messages[0]?.text, 'Message body');
  f.advance(SESSION_TTL - 1);
  await f.capture('sessions.overview', {}, both);
  f.advance(2);
  assert.equal(await f.dir.preview(group, false), null);
  assert.equal((await f.dir.overview(false))?.items.length, 2);
});

test('opening a project conversation before the hub waits for proof of the same project', async () => {
  const f = fixture();
  await f.capture('conversations.openBot', lookup, open);
  await f.dir.flush();
  assert.doesNotMatch([...f.kv.values()].join(''), /Original title|Message body/);
  await f.capture('sessions.overview', {}, overview);
  assert.equal((await f.dir.preview(target, false))?.messages[0]?.text, 'Message body');
  const other = fixture();
  await other.capture('conversations.openBot', lookup, open);
  await other.capture('sessions.overview', {}, { schemaVersion: 1, items: [{ ...base, projectId: 'other' }] });
  assert.equal(await other.dir.preview({ ...target, projectId: 'other' }, false), null);
});
test('active overview is warm per connection, manual refresh and change events force revalidation', async () => {
  const f = fixture();
  const rpc = new SessionReads(f.dir);
  let calls = 0;
  const read = () =>
    rpc.invoke('sessions.overview', { status: 'active' }, async () => {
      calls++;
      return overview;
    });
  await read();
  await read();
  assert.equal(calls, 1);
  rpc.refreshOverview();
  await read();
  assert.equal(calls, 2);
  rpc.event('sidebar.changed');
  await read();
  assert.equal(calls, 3);
  await f.dir.flush();
});
