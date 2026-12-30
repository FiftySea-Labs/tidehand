import test from 'node:test';
import assert from 'node:assert/strict';
import { cancelSessionTask } from './cancelSessionTask';

test('cancel uses only the targeted session, ignores queued and unrelated work, and guards host changes', async () => {
  const calls: string[] = [];
  const cancel = async (id: string) => {
    calls.push(id);
  };
  const item = { entityId: 'bot', kind: 'bot' as const, sessionId: 'session' };
  const current = () => 'host';
  for (const index of [20, 21, 30, 31]) {
    const request = { executor: { kind: 'bot', id: 'bot' }, target: { sessionId: 'session' } };
    const run = { id: String(index), status: 'running', request, createdAt: 100 };
    assert.equal(
      await cancelSessionTask(
        item,
        async (params) => {
          assert.deepEqual(params, { botId: 'bot', sessionId: 'session' });
          return [
            { ...run, status: 'queued', id: 'queued' },
            { ...run, request: { ...request, target: { ...request.target, groupChatId: 'group' } }, id: 'other' },
            ...Array.from({ length: index - 3 }, () => ({ ...run, status: 'succeeded', id: 'past' })),
            run,
          ];
        },
        cancel,
        current,
      ),
      'requested',
    );
  }
  const group = { kind: 'group' as const, entityId: 'chat', sessionId: 's' };
  const run = {
    id: 'group',
    status: 'running',
    createdAt: 123,
    request: { target: { groupChatId: 'chat', groupSessionId: 's' } },
  };
  await cancelSessionTask(
    group,
    async (params) => {
      assert.deepEqual(params, run.request.target);
      return [run];
    },
    cancel,
    current,
  );
  let host = 'a';
  assert.equal(
    await cancelSessionTask(
      group,
      async () => {
        host = 'b';
        return [run];
      },
      cancel,
      () => host,
    ),
    'missing',
  );
  const direct = () =>
    cancelSessionTask(
      { ...item, activeRunId: 'direct' },
      async () => {
        throw new Error();
      },
      cancel,
      current,
    );
  assert.deepEqual(await Promise.all([direct(), direct()]), ['requested', 'pending']);
  assert.deepEqual(calls, ['20', '21', '30', '31', 'group', 'direct']);
});

test('session results distinguish unavailable lists, legacy summaries and genuine empty lists across scopes', async () => {
  const { scopedSessionsView, failedSessionResponse } = await import('./sessionQueryState');
  const empty = {
    scope: 'host-a:acl-1',
    result: {
      schemaVersion: 1 as const,
      generatedAt: 1,
      items: [],
      workspaces: [],
      counts: { needsAttention: 0, pinned: 0, activeTotal: 0, archivedTotal: 0 },
    },
    query: 'old',
  };
  const view = (result: typeof empty.result | null, online = true) =>
    scopedSessionsView({ ...empty, result }, empty.scope, online, 'old');
  const timeout = { code: 'RPC_TIMEOUT' };
  const cached = failedSessionResponse(empty, empty.scope, 'old', true, timeout);
  assert.equal(scopedSessionsView(cached, empty.scope, true, 'old').overviewNotice, 'stale');
  assert.equal(failedSessionResponse(cached, empty.scope, 'old', false, timeout).result, null);
  assert.equal(failedSessionResponse(cached, empty.scope, 'other', true, timeout).result, null);
  assert.equal(failedSessionResponse(cached, 'host-b', 'old', true, timeout).result, null);
  assert.equal(failedSessionResponse(cached, empty.scope, 'old', true, { code: 'ACL_FORBIDDEN' }).result, null);
  assert.equal(view(empty.result).overviewNotice, undefined);
  assert.equal(view(null).overviewNotice, 'failed');
  assert.equal(view(empty.result, false).overviewNotice, 'offline');
  assert.equal(view(empty.result, false).overview, null);
  assert.equal(scopedSessionsView(empty, 'host-a:acl-2', true, 'old').overview, null);
  assert.equal(scopedSessionsView(empty, empty.scope, true, 'next').overviewNotice, 'searching');
  assert.equal(
    scopedSessionsView({ ...empty, result: { ...empty.result, legacyFallback: true } }, empty.scope, true, 'old')
      .overviewNotice,
    'legacy',
  );
});
