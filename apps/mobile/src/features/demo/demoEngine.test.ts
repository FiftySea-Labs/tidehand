import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { RemoteProtocolError, type UnifiedInboxSnapshot } from '@tidehand/remote-protocol';
import { createDemoRpcHandle } from './demoEngine';
import { DEMO_HOST_ID } from './demoFixtures';

describe('Mobile Demo Mode offline RPC simulator', () => {
  it('hydrates rich bilingual fixtures across Bots, Flows, Unified Inbox, Usage, and Capabilities', async () => {
    const handle = createDemoRpcHandle('zh-CN');
    try {
      const fixtures = handle.getFixtures();
      assert.ok(fixtures.bots.length >= 3);
      assert.ok(fixtures.groupChats.length >= 1);
      assert.ok(fixtures.flows.length >= 2);
      assert.ok(fixtures.schedules.length >= 1);
      assert.ok(fixtures.attentions.some((a) => a.status === 'pending'));

      const snap = await handle.rpc.invoke<UnifiedInboxSnapshot>('inbox.snapshot', { includeResolved: true });
      assert.ok(snap.items.length >= 2);
      assert.ok(snap.counts.actionable >= 1);

      const summary = await handle.rpc.invoke<{ totals?: { totalTokens?: number } }>('usage.summary', { range: '7d' });
      assert.ok(typeof summary.totals?.totalTokens === 'number' && summary.totals.totalTokens > 0);

      const skills = await handle.rpc.invoke<unknown[]>('skills.list', {});
      assert.ok(Array.isArray(skills) && skills.length > 0);

      assert.equal(handle.rpc.hasNegotiatedCapability('unified-inbox-v1'), true);
      assert.equal(handle.rpc.hasNegotiatedCapability('usage-v1'), true);
      assert.equal(handle.rpc.hasNegotiatedCapability('capabilities-manage-v1'), true);
      assert.equal(handle.rpc.hasNegotiatedCapability('settings-overview-v1'), true);
      assert.equal(DEMO_HOST_ID, 'demo-local-host');

      // Switch language dynamically to English
      handle.setLanguage('en');
      const enFixtures = handle.getFixtures();
      assert.notEqual(enFixtures.bots[0]?.name, fixtures.bots[0]?.name);
    } finally {
      handle.close();
    }
  });

  it('streams interactive BOT responses and appends user/assistant messages in memory', async () => {
    const handle = createDemoRpcHandle('en');
    const seenEvents: string[] = [];
    let settledResolve!: () => void;
    const settledPromise = new Promise<void>((resolve) => {
      settledResolve = resolve;
    });

    const off = handle.rpc.onTopicEvent((ev) => {
      if (ev.topic.startsWith('run:')) {
        seenEvents.push(ev.type);
        if (ev.type === 'settled') settledResolve();
      }
    });

    try {
      const botId = handle.getFixtures().bots[0]!.id;
      const sessionId = handle.getFixtures().conversationsByBot[botId]![0]!.id;
      const beforeCount = handle.getFixtures().messagesBySession[sessionId]!.length;

      const sent = await handle.rpc.invoke<{ runId: string }>('conversations.send', {
        botId,
        sessionId,
        text: 'Summarize today',
      });
      assert.ok(sent.runId.startsWith('demo-run-'));

      await settledPromise;
      assert.ok(seenEvents.includes('run.started'));
      assert.ok(seenEvents.includes('reasoning.delta'));
      assert.ok(seenEvents.includes('tool.start'));
      assert.ok(seenEvents.includes('tool.end'));
      assert.ok(seenEvents.includes('text.delta'));
      assert.ok(seenEvents.includes('settled'));

      const afterMessages = handle.getFixtures().messagesBySession[sessionId]!;
      assert.equal(afterMessages.length, beforeCount + 2);
      assert.equal(afterMessages.at(-2)?.role, 'user');
      assert.equal(afterMessages.at(-1)?.role, 'assistant');
    } finally {
      off();
      handle.close();
    }
  });

  it('synchronizes approval resolution across Bot attentions and Unified Inbox', async () => {
    const handle = createDemoRpcHandle('en');
    try {
      const pending = handle.getFixtures().attentions.find((a) => a.status === 'pending');
      assert.ok(pending);

      await handle.rpc.invoke('attention.respond', {
        attentionId: pending.id,
        decision: 'allow',
      });

      const afterAttentions = handle.getFixtures().attentions;
      const updated = afterAttentions.find((a) => a.id === pending.id);
      assert.equal(updated?.status, 'approved');

      const snap = handle.getInboxSnapshot();
      assert.equal(
        snap.items.some((i) => i.ref === pending.id),
        false,
      );
      assert.ok(snap.resolved.some((r) => r.ref === pending.id));
    } finally {
      handle.close();
    }
  });

  it('supports inbox dismiss + undo and blocks host-only writes with DEMO_REQUIRES_MAC', async () => {
    const handle = createDemoRpcHandle('zh-CN');
    try {
      const dismissible = handle.getInboxSnapshot().items.find((i) => i.group === 'suggest');
      assert.ok(dismissible);

      const dismissRes = await handle.rpc.invoke<{ undoToken?: string }>('inbox.dismiss', {
        itemIds: [dismissible.id],
      });
      assert.ok(dismissRes.undoToken);
      assert.equal(
        handle.getInboxSnapshot().items.some((i) => i.id === dismissible.id),
        false,
      );

      await handle.rpc.invoke('inbox.undo', { undoToken: dismissRes.undoToken });
      assert.equal(
        handle.getInboxSnapshot().items.some((i) => i.id === dismissible.id),
        true,
      );

      await assert.rejects(
        () => handle.rpc.invoke('bots.create', { name: 'Real Bot' }),
        (err: unknown) => err instanceof RemoteProtocolError && err.code === 'DEMO_REQUIRES_MAC',
      );
    } finally {
      handle.close();
    }
  });
});
