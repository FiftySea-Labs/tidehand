import { createBotChatController } from '../../../apps/mobile/src/features/bots/botChatStore';
import { STORE_TABLES } from '../../shared/store-tables';
import test from 'node:test';
import assert from 'node:assert/strict';
import { WorkspaceFrameCache, type SessionsOverviewResponseDto } from '@tidehand/remote-protocol';
import { createMobileLoopback } from '../../../tests/helpers/remote-loopback-fixture';

test('paired remote host restores verified conversations across views and a cold restart', async (t) => {
  const { rpc, ready, credential, hostId, botId, project, store } = await createMobileLoopback(t);
  const map = new Map<string, string>();
  const disk = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
  };
  const cache = new WorkspaceFrameCache(disk);
  cache.sessions.connect(credential, ready.effectiveAcl, rpc);
  const dir = cache.sessions.current(hostId);
  assert.ok(dir);
  const ids: string[] = [];
  for (let i = 0; i < 3; i++) {
    const created = await rpc.invoke<{ id: string }>('conversations.create', {
      botId,
      title: 'Sample ' + i,
      ...(i === 1 ? { projectId: project.id } : {}),
    });
    ids.push(created.id);
  }
  store.put(STORE_TABLES.messages, {
    id: 'msg-directory-1',
    botId,
    sessionId: ids[1],
    role: 'assistant',
    text: 'Page from the paired host',
    seq: 1,
    createdAt: Date.now(),
  });
  const data = await rpc.invoke<SessionsOverviewResponseDto>('sessions.overview', {
    status: 'active',
    includeAutomation: false,
  });
  assert.equal(data.items.filter((i) => ids.includes(i.sessionId)).length, 3);
  await rpc.invoke('projects.conversations.list', { projectId: project.id, includeArchived: true, limit: 200 });
  await rpc.invoke('conversations.openBot', { botId, sessionId: ids[1], limit: 30 });
  await dir.flush();
  const restored = new WorkspaceFrameCache(disk).sessions.restore(credential, ready.effectiveAcl);
  const cold = await restored?.overview(false);
  assert.equal(cold?.items.filter((i) => ids.includes(i.sessionId)).length, 3);
  assert.equal(cold?.items.find((i) => i.sessionId === ids[1])?.projectId, project.id);
  const target = cold?.items.find((i) => i.sessionId === ids[1]);
  assert.ok(target);
  assert.equal((await restored?.preview(target, false))?.messages[0]?.text, 'Page from the paired host');
  assert.equal((await restored?.readPages())?.conversationsByBot[botId]?.filter((c) => ids.includes(c.id)).length, 3);
  const controller = createBotChatController(rpc);
  await controller.deleteConversation(botId, target.sessionId);
  const afterDelete = new WorkspaceFrameCache(disk).sessions.restore(credential, ready.effectiveAcl)!;
  assert.equal(await afterDelete.preview(target, false), null);
  assert.equal(
    (await afterDelete.overview(false))?.items.some((r) => r.sessionId === target.sessionId),
    false,
  );
  assert.doesNotMatch([...map.values()].join(''), /Page from the paired host/);
  await assert.rejects(rpc.invoke('conversations.openBot', { botId, sessionId: target.sessionId, limit: 30 }), {
    code: 'CONVERSATION_NOT_FOUND',
  });
});
