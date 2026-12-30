import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { KeyValueStorage, SessionsOverviewResponseDto } from '@tidehand/remote-protocol';
import type { Run } from '../../shared/host';
import { createAttentionController } from '../../../apps/mobile/src/features/attention/attentionStore';
import { appendRemoteProjectFile } from '../../../apps/mobile/src/features/projects/projectClient';
import {
  createProjectOfflineQueueStore,
  type ProjectOfflineQueueEntry,
} from '../../../apps/mobile/src/features/projects/projectOfflineQueue';
import {
  failedSessionResponse,
  scopedSessionsView,
} from '../../../apps/mobile/src/features/sessions/sessionQueryState';
import { cancelSessionTask } from '../../../apps/mobile/src/features/sessions/cancelSessionTask';
import type { MobileRunSummary } from '../../../apps/mobile/src/features/runs/runHistoryTypes';
import { STORE_TABLES } from '../../shared/store-tables';
import { createMobileLoopback } from '../../../tests/helpers/remote-loopback-fixture';
function createMemoryKv(): KeyValueStorage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

test('Mobile loopback: retry host-rejected project writes and stop the exact session task', async (t) => {
  const { rpc, ready, fence, hostId, botId, folder, project, store, runtime } = await createMobileLoopback(t);
  await t.test('failed appends survive restart, require explicit retry and replay once', async () => {
    const storage = createMemoryKv();
    const queue = createProjectOfflineQueueStore({ storage });
    const target = join(folder, 'Notes.md');
    mkdirSync(target);
    const entry = await queue.enqueue({
      ...fence,
      projectId: project.id,
      kind: 'append_note',
      relPath: 'Notes.md',
      content: 'Retry exactly once',
    });
    const send = async (item: ProjectOfflineQueueEntry) => {
      await appendRemoteProjectFile(rpc, ready.capabilities ?? [], {
        projectId: item.projectId,
        relPath: item.relPath!,
        content: item.content!,
        createIfMissing: true,
        clientMutationId: item.clientMutationId,
      });
      return { ok: true as const };
    };
    await queue.flushHost(hostId, send, fence);
    const restored = createProjectOfflineQueueStore({ storage });
    const [saved] = await restored.loadHost(hostId);
    assert.equal(saved?.status, 'failed', saved?.lastErrorCode);
    assert.equal(saved.content, entry.content);
    assert.equal(saved.clientMutationId, entry.clientMutationId);
    renameSync(target, join(folder, 'Archive'));
    await restored.flushHost(hostId, send, fence);
    assert.equal(restored.listForHost(hostId)[0]?.attempts, 1);
    assert.equal(await restored.retryEntry(hostId, entry.id), true);
    await restored.flushHost(hostId, send, fence);
    assert.deepEqual(restored.listForHost(hostId), []);
    await send(saved);
    assert.equal(readFileSync(target, 'utf8').trim(), '# Notes\n\nRetry exactly once');
  });

  await t.test('a rejected overview hides cached results and a retry returns a real list', async () => {
    const scope = JSON.stringify(fence);
    const previous = {
      scope,
      query: '',
      result: await rpc.invoke<SessionsOverviewResponseDto>('sessions.overview', {}),
    };
    const invalid = await rpc.invoke('sessions.overview', { limit: 0 }).catch((error: unknown) => error);
    assert.equal((invalid as { code: string }).code, 'INVALID_FIELD');
    const failure = failedSessionResponse(previous, scope, '', true, invalid);
    assert.deepEqual(scopedSessionsView(failure, scope, true, ''), { overview: null, overviewNotice: 'failed' });
    const retry = { ...previous, result: await rpc.invoke<SessionsOverviewResponseDto>('sessions.overview', {}) };
    assert.equal(scopedSessionsView(retry, scope, true, '').overviewNotice, undefined);
    assert.equal(scopedSessionsView(retry, scope, false, '').overviewNotice, 'offline');
  });

  await t.test('a legacy approval missing the path stays pending until the user declines', async () => {
    const { id: sessionId } = await rpc.invoke<{ id: string }>('conversations.create', { botId, title: 'Review' });
    const run: Run = {
      id: 'review',
      status: 'waiting_approval',
      lastSeq: 0,
      text: '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      request: {
        requestId: 'review-request',
        executor: { kind: 'bot', id: botId },
        target: { sessionId },
        origin: { kind: 'desktop' },
        trigger: 'bot_message',
      },
    };
    store.put(STORE_TABLES.runs, run);
    const stop = new AbortController();
    const answer = runtime.attentionControls.ask(
      run,
      'approval',
      { toolName: 'write_file', path: 'Notes.md', riskLevel: 'low' },
      stop.signal,
    );
    const ctrl = createAttentionController(rpc);
    try {
      const item = (await ctrl.sync()).find((row) => row.runId === run.id);
      assert.ok(item);
      // Simulate a pre-presentation host by dropping the structured action and path.
      ctrl.hydrate([{ ...item, details: { toolName: 'write_file', riskLevel: 'low' } }]);
      await assert.rejects(ctrl.respond({ attentionId: item.id, decision: 'allow' }), {
        code: 'APPROVAL_DETAILS_REQUIRED',
      });
      assert.equal(runtime.getAttention(item.id)?.status, 'pending');
      await ctrl.respond({ attentionId: item.id, decision: 'deny' });
      assert.equal((await answer).decision, 'deny');
      assert.equal(runtime.getAttention(item.id)?.status, 'denied');
    } finally {
      ctrl.dispose();
      stop.abort();
      await answer.catch(() => undefined);
    }
  });

  await t.test('current and legacy cards ignore queued and unrelated runs', async () => {
    const { id: sessionId } = await rpc.invoke<{ id: string }>('conversations.create', {
      botId,
      title: 'Running session',
    });
    const now = Date.now();
    const save = (id: string, status: string, session: string, offset: number) => {
      store.put(STORE_TABLES.runs, {
        id,
        status,
        version: 1,
        lastSeq: 0,
        text: '',
        createdAt: now + offset,
        updatedAt: now + offset,
        request: {
          executor: { kind: 'bot', id: botId },
          target: { sessionId: session },
          origin: { kind: 'desktop', principalId: fence.principalId },
          trigger: 'bot_message',
        },
      });
    };
    save('current', 'running', sessionId, 0);
    save('queued', 'queued', sessionId, 1);
    save('other', 'running', 'other', 2);
    for (let i = 0; i < 35; i++) save('recent-' + i, 'succeeded', 'other', 3 + i);
    const overview = await rpc.invoke<SessionsOverviewResponseDto>('sessions.overview', {});
    const card = overview.items.find((item) => item.sessionId === sessionId);
    assert.ok(card);
    assert.equal(card.activeRunId, 'current');
    const stop = async (legacy: boolean) =>
      cancelSessionTask(
        legacy ? { ...card, activeRunId: undefined } : card,
        (params) => rpc.invoke<MobileRunSummary[]>('runs.list', { ...params }),
        async (runId) => {
          await rpc.invoke('runs.cancel', { runId });
        },
        () => hostId,
      );
    assert.equal(await stop(false), 'requested');
    const status = (id: string) => store.get<{ id: string; status: string }>(STORE_TABLES.runs, id)?.status;
    assert.equal(status('current'), 'cancelled');
    save('legacy', 'running', sessionId, 0);
    assert.equal(await stop(true), 'requested');
    assert.equal(status('legacy'), 'cancelled');
    assert.equal(await stop(true), 'missing');
    assert.equal(status('other'), 'running');
    assert.equal(status('queued'), 'queued');
  });
});
