import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import WebSocket from 'ws';
import {
  createClientHandshake,
  DualLaneScheduler,
  encodeBase64Url,
  RemoteRpcClient,
  type WirePacket,
} from '@tidehand/remote-protocol';
import { nobleCryptoProvider } from '@tidehand/remote-protocol/noble';
import { openWorkspace } from '../storage/sqlite';
import { createAttachments } from '../domains/attachments';
import { createHostIdentityService } from './identity';
import { createRemoteDeviceStore } from './devices';
import { createRemoteGateway } from './gateway';
import { startHostLanServer, wrapWsAsTransportLink } from './lan-server';
import { createAttentionController } from '../../../apps/mobile/src/features/attention/attentionStore';
import { createBotChatController } from '../../../apps/mobile/src/features/bots/botChatStore';
import { uploadAttachmentChunked } from '../../../apps/mobile/src/features/media/transferClient';
import { createFlowController } from '../../../apps/mobile/src/features/flows/flowStore';

function createMemoryVault() {
  const map = new Map<string, string>();
  return {
    get: async (id: string) => map.get(id),
    set: async (id: string, value: string) => {
      map.set(id, value);
    },
  };
}

async function openRpc(params: {
  wsUrl: string;
  hostId: string;
  hostPubKey: Uint8Array;
  deviceId: string;
  deviceSeed: Uint8Array;
  cert: Awaited<
    ReturnType<Awaited<ReturnType<ReturnType<typeof createHostIdentityService>['ensure']>>['signCertificate']>
  >;
}): Promise<RemoteRpcClient> {
  const ws = new WebSocket(params.wsUrl);
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  const link = wrapWsAsTransportLink(ws, 'lan');
  const hs = createClientHandshake({
    crypto: nobleCryptoProvider,
    hostId: params.hostId,
    hostPubKey: params.hostPubKey,
    deviceId: params.deviceId,
    deviceSeed: params.deviceSeed,
    cert: params.cert,
  });

  const session = await new Promise<ReturnType<typeof hs.complete>['session']>((resolve, reject) => {
    const scheduler = new DualLaneScheduler();
    scheduler.attachLink(link);
    const offFrame = link.onFrame((raw) => {
      const packet = JSON.parse(raw) as WirePacket;
      if (packet.kind === 'handshake' && packet.message.kind === 'e2ee.host.accept') {
        try {
          const done = hs.complete(packet.message);
          scheduler.enqueue({
            id: 'hs:confirm',
            lane: 'control',
            data: JSON.stringify({ kind: 'handshake', message: done.confirmMessage } satisfies WirePacket),
          });
          offFrame();
          scheduler.detachLink(false);
          resolve(done.session);
        } catch (err) {
          offFrame();
          reject(err);
        }
      }
    });
    scheduler.enqueue({
      id: 'hs:init',
      lane: 'control',
      data: JSON.stringify({ kind: 'handshake', message: hs.initMessage } satisfies WirePacket),
    });
  });

  await new Promise((r) => setTimeout(r, 20));
  const rpc = new RemoteRpcClient({ session, link });
  await rpc.hello();
  return rpc;
}

test('P0-B E2E (M09/M10/M11/M13): conversations pagination/create, A2UI canonical fields, Task detail/rerun/handoff, schedule trial, and chunked attachment send', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-p0b-e2e-'));
  const store = openWorkspace(dir, () => {});
  const vault = createMemoryVault();
  const identitySvc = createHostIdentityService(store, vault);
  const identity = await identitySvc.ensure();
  const devices = createRemoteDeviceStore(store);
  devices.updateSettings({ enabled: true });
  store.put('bots', { id: 'bot-1', version: 1, name: 'Harbor', role: 'Planner' });

  const attachments = createAttachments(store, join(dir, 'attachments'));
  const recordedCalls: Array<{ action: string; input: Record<string, unknown> }> = [];

  const gw = createRemoteGateway({
    store,
    hostVersion: '0.1.0',
    stagingRoot: dir,
    getHostIdentity: async () => ({ hostId: identity.hostId, hostName: 'Studio Mac' }),
    isEnabled: () => true,
    invokeHostAction: async (action, input = {}) => {
      recordedCalls.push({ action, input });
      if (action === 'attachments.stageFromData') {
        return { ok: true, value: attachments.handlers['attachments.stageFromData'](input) };
      }
      if (action === 'conversations.create') {
        return {
          ok: true,
          value: { id: 'sess-new', botId: input.botId, title: input.title ?? 'New chat', updatedAt: Date.now() },
        };
      }
      if (action === 'conversations.page') {
        if (input.beforeSeq === 20) {
          return {
            ok: true,
            value: {
              items: [{ id: 'm-1', seq: 10, role: 'user', text: 'Earlier message', createdAt: 100 }],
              nextBeforeSeq: undefined,
            },
          };
        }
        return {
          ok: true,
          value: {
            items: [
              { id: 'm-2', seq: 20, role: 'user', text: 'Latest question', createdAt: 200 },
              { id: 'm-3', seq: 21, role: 'assistant', text: 'Latest answer', createdAt: 210 },
            ],
            nextBeforeSeq: 20,
          },
        };
      }
      if (action === 'models.list') {
        return {
          ok: true,
          value: {
            connections: [{ id: 'conn-1', name: 'OpenAI' }],
            models: [{ id: 'gpt-5', connectionId: 'conn-1', label: 'GPT-5' }],
            routes: [{ id: 'route-auto', name: 'Auto Smart', kind: 'model' }],
          },
        };
      }
      if (action === 'conversations.send') {
        return { ok: true, value: { runId: 'run-att-1', messageId: 'msg-att-1' } };
      }
      if (action === 'mcpApps.recordA2uiAction') {
        return { ok: true, value: { ok: true } };
      }
      if (action === 'flows.get') {
        return {
          ok: true,
          value: {
            id: 'task-daily',
            version: 2,
            name: 'Daily Digest',
            goal: 'Summarize updates',
            inputFields: [{ key: 'topic', label: 'Topic', type: 'text', required: true }],
          },
        };
      }
      if (action === 'flows.history') {
        return {
          ok: true,
          value: [{ id: 'run-prev-1', status: 'succeeded', createdAt: 1_700_000_000_000, text: 'Digest ready' }],
        };
      }
      if (action === 'flows.rerun') {
        return { ok: true, value: { runId: 'run-rerun-2' } };
      }
      if (action === 'flows.handoffToBot') {
        return { ok: true, value: { sessionId: 'sess-handoff-9', runId: 'run-handoff-9' } };
      }
      if (action === 'schedules.runNow') {
        return { ok: true, value: { runId: 'run-sched-trial-1' } };
      }
      return { ok: true, value: { ok: true } };
    },
  });

  const lan = await startHostLanServer({
    host: '127.0.0.1',
    port: 0,
    advertiseMdns: false,
    getIdentity: () => identitySvc.ensure(),
    devices,
    gateway: gw,
    onLanPairSubmitted: async () => {},
  });

  const deviceSeed = nobleCryptoProvider.randomBytes(32);
  const devicePubB64 = encodeBase64Url(nobleCryptoProvider.ed25519PublicKey(deviceSeed));
  const deviceId = 'dev-p0b-1';
  const rec = devices.admitDevice({
    deviceId,
    name: 'iPhone P0-B',
    platform: 'ios',
    publicKey: devicePubB64,
  });
  const cert = await identity.signCertificate(rec.id, rec.publicKey, rec.authEpoch);

  const rpc = await openRpc({
    wsUrl: lan.wsUrl,
    hostId: identity.hostId,
    hostPubKey: identity.hostPubKey,
    deviceId,
    deviceSeed,
    cert,
  });

  try {
    const chatCtrl = createBotChatController(rpc);
    const attCtrl = createAttentionController(rpc);
    const taskCtrl = createFlowController(rpc);

    // 1. M09: createConversation + real host `{ items, nextBeforeSeq }` pagination + listModels.
    const created = await chatCtrl.createConversation('bot-1', 'Sprint Planning');
    assert.equal(created.id, 'sess-new');

    const page1 = await chatCtrl.loadPage('bot-1', 'sess-new');
    assert.equal(page1.messages.length, 2);
    assert.equal(page1.hasMore, true);
    assert.equal(page1.nextBeforeSeq, 20);

    const page2 = await chatCtrl.loadPage('bot-1', 'sess-new', page1.nextBeforeSeq);
    assert.equal(page2.messages.length, 1);
    assert.equal(page2.messages[0]!.text, 'Earlier message');
    assert.equal(page2.hasMore, false);

    const catalog = await chatCtrl.listModels();
    assert.equal(catalog.models.length, 1);
    assert.equal(catalog.routes.length, 1);

    // 2. M10: A2UI action passes host's canonical `blockId` + `actionName` + `values` + `runId`.
    await attCtrl.submitA2uiAction({
      blockId: 'blk-42',
      actionName: 'approve_release',
      values: { choice: 'Canary' },
      summary: 'Canary selected',
      runId: 'run-42',
    });
    const a2uiCall = recordedCalls.find((c) => c.action === 'mcpApps.recordA2uiAction');
    assert.ok(a2uiCall, 'mcpApps.recordA2uiAction must be invoked');
    assert.equal(a2uiCall.input.blockId, 'blk-42');
    assert.equal(a2uiCall.input.actionName, 'approve_release');
    assert.deepEqual(a2uiCall.input.values, { choice: 'Canary' });
    assert.equal(a2uiCall.input.runId, 'run-42');

    // 2b. A2UI action authorized via `{ botId, sessionId, messageId }` without `runId` also passes ACL.
    await attCtrl.submitA2uiAction({
      blockId: 'blk-43',
      actionName: 'confirm',
      values: { mode: ['renew'] },
      summary: 'confirm (mode=renew)',
      botId: 'bot-1',
      sessionId: 'sess-new',
      messageId: 'msg-43',
    });
    const a2uiBotCall = recordedCalls.find(
      (c) => c.action === 'mcpApps.recordA2uiAction' && c.input.blockId === 'blk-43',
    );
    assert.ok(a2uiBotCall, 'mcpApps.recordA2uiAction with botId/sessionId/messageId must pass ACL');
    assert.equal(a2uiBotCall.input.botId, 'bot-1');
    assert.equal(a2uiBotCall.input.sessionId, 'sess-new');
    assert.equal(a2uiBotCall.input.messageId, 'msg-43');

    // 3. M11: Task detail, history, rerun with reuseInput: true, handoffToBot, schedule runNow.
    const detail = await taskCtrl.getFlowDetail('task-daily');
    assert.equal(detail.flow.name, 'Daily Digest');
    assert.equal(detail.history.length, 1);

    const rerunRes = await taskCtrl.rerun('run-prev-1');
    assert.equal(rerunRes.runId, 'run-rerun-2');
    const rerunCall = recordedCalls.find((c) => c.action === 'flows.rerun');
    assert.equal(rerunCall?.input.reuseInput, true);

    const handoffRes = await taskCtrl.handoffToBot('run-prev-1', 'bot-1');
    assert.equal(handoffRes.sessionId, 'sess-handoff-9');

    const schedTrial = await taskCtrl.runScheduleNow('sched-1');
    assert.equal(schedTrial.runId, 'run-sched-trial-1');

    // 4. M13: Chunked E2EE attachment upload -> conversations.send with attachmentIds.
    const bytes = new TextEncoder().encode('TideHand mobile P0-B attachment payload');
    const uploaded = await uploadAttachmentChunked(rpc, {
      owner: { kind: 'bot', id: 'bot-1' },
      name: 'notes.txt',
      mimeType: 'text/plain',
      bytes,
    });
    assert.ok(uploaded.id, 'uploaded attachment must return host attachment id');

    const sendRes = await chatCtrl.sendMessage({
      botId: 'bot-1',
      sessionId: 'sess-new',
      text: 'Summarize notes.txt',
      attachmentIds: [uploaded.id],
    });
    assert.equal(sendRes.runId, 'run-att-1');
    const sendCall = recordedCalls.find((c) => c.action === 'conversations.send');
    assert.deepEqual(sendCall?.input.attachmentIds, [uploaded.id]);

    chatCtrl.dispose();
    attCtrl.dispose();
  } finally {
    rpc.close();
    await lan.close();
    gw.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
