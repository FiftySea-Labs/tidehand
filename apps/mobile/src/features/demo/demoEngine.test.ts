import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  isTerminalRunStatus,
  RemoteProtocolError,
  type EffectiveAclView,
  type UnifiedInboxSnapshot,
} from '@tidehand/remote-protocol';
import { createBotChatController } from '../bots/botChatStore';
import { resolveMobileProjectPermissions } from '../projects/projectLayoutAndAcl';
import { resolveMobileProjectSettingsAccess } from '../projects/settings/mobile-project-settings-access';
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

      const breakdown = await handle.rpc.invoke<{ model: unknown[]; executor: unknown[] }>('usage.breakdown', {
        range: '7d',
      });
      assert.ok(Array.isArray(breakdown.model) && breakdown.model.length > 0);
      assert.ok(Array.isArray(breakdown.executor) && breakdown.executor.length > 0);

      const skills = await handle.rpc.invoke<unknown[]>('skills.list', {});
      assert.ok(Array.isArray(skills) && skills.length > 0);

      assert.equal(handle.rpc.hasNegotiatedCapability('unified-inbox-v1'), true);
      assert.equal(handle.rpc.hasNegotiatedCapability('usage-v1'), true);
      assert.equal(handle.rpc.hasNegotiatedCapability('capabilities-manage-v1'), true);
      assert.equal(handle.rpc.hasNegotiatedCapability('settings-overview-v1'), true);
      assert.equal(handle.rpc.hasNegotiatedCapability('projects-v1'), true);
      assert.equal(DEMO_HOST_ID, 'demo-local-host');

      // Switch language dynamically to English
      handle.setLanguage('en');
      const enFixtures = handle.getFixtures();
      assert.notEqual(enFixtures.bots[0]?.name, fixtures.bots[0]?.name);
    } finally {
      handle.close();
    }
  });

  it('streams interactive BOT responses through BotChatController with canonical reducer events', async () => {
    const handle = createDemoRpcHandle('en');
    const chatCtrl = createBotChatController(handle.rpc);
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

      const sent = await chatCtrl.sendMessage({
        botId,
        sessionId,
        text: 'Summarize today',
        requestId: 'req-demo-1',
      });
      assert.ok(sent.runId?.startsWith('demo-run-'));

      await settledPromise;
      assert.ok(seenEvents.includes('started'));
      assert.ok(seenEvents.includes('reasoning_delta'));
      assert.ok(seenEvents.includes('tool_start'));
      assert.ok(seenEvents.includes('tool_end'));
      assert.ok(seenEvents.includes('delta'));
      assert.ok(seenEvents.includes('settled'));

      const stream = chatCtrl.getActiveRun(sent.runId!);
      assert.ok(stream);
      assert.equal(stream.status, 'succeeded');
      assert.equal(isTerminalRunStatus(stream.status), true);
      assert.ok(stream.reasoningText.length > 0);
      assert.ok(stream.steps.length === 1 && stream.steps[0]?.status === 'confirmed');
      assert.ok(stream.text.length > 0);

      const afterMessages = handle.getFixtures().messagesBySession[sessionId]!;
      assert.equal(afterMessages.length, beforeCount + 2);
      assert.equal(afterMessages.at(-2)?.role, 'user');
      assert.equal(afterMessages.at(-2)?.requestId, 'req-demo-1');
      assert.equal(afterMessages.at(-1)?.role, 'assistant');
    } finally {
      off();
      chatCtrl.dispose();
      handle.close();
    }
  });

  it('streams Flow dag_steps into BotChatController and settles with canonical succeeded status', async () => {
    const handle = createDemoRpcHandle('en');
    const chatCtrl = createBotChatController(handle.rpc);
    let settledResolve!: () => void;
    const settledPromise = new Promise<void>((resolve) => {
      settledResolve = resolve;
    });
    const off = handle.rpc.onTopicEvent((ev) => {
      if (ev.topic.startsWith('run:') && ev.type === 'settled') settledResolve();
    });
    try {
      const flowId = handle.getFixtures().flows[1]!.id;
      const started = await handle.rpc.invoke<{ runId: string }>('flows.run', { flowId });
      assert.ok(started.runId.startsWith('demo-frun-'));
      await settledPromise;
      const stream = chatCtrl.getActiveRun(started.runId);
      assert.ok(stream);
      assert.equal(stream.status, 'succeeded');
      assert.equal(isTerminalRunStatus(stream.status), true);
      assert.ok(stream.stepResults && Object.keys(stream.stepResults).length >= 3);
      assert.equal(handle.getFixtures().flows.find((f) => f.id === flowId)?.latestRunStatus, 'succeeded');
    } finally {
      off();
      chatCtrl.dispose();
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

      const dismissRes = await handle.rpc.invoke<{ dismissedIds: string[]; undoToken?: string }>('inbox.dismiss', {
        itemIds: [dismissible.id],
      });
      assert.deepEqual(dismissRes.dismissedIds, [dismissible.id]);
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

      // Flow optimization suggestion dismiss & undo path used by Inbox UI.
      const retroDismiss = await handle.rpc.invoke<{ undoToken?: string }>('flows.retrospective.dismiss', {
        suggestionId: dismissible.ref,
      });
      assert.ok(retroDismiss.undoToken);
      assert.equal(
        handle.getInboxSnapshot().items.some((i) => i.id === dismissible.id),
        false,
      );
      await handle.rpc.invoke('flows.retrospective.undo', { undoToken: retroDismiss.undoToken });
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

  it('serves read-only bilingual projects-v1 sample showcase with roadmap.md and notes.md', async () => {
    const handle = createDemoRpcHandle('en');
    try {
      assert.equal(handle.rpc.hasNegotiatedCapability('projects-v1'), true);

      const listRes = await handle.rpc.invoke<{ projects: Array<{ id: string; name: string }> }>('projects.list', {});
      assert.ok(listRes.projects.length >= 2);
      const firstId = listRes.projects[0]!.id;
      const enProjectName = listRes.projects[0]!.name;

      const detail = await handle.rpc.invoke<{ project: { id: string }; remoteGrantMode?: string }>('projects.get', {
        projectId: firstId,
      });
      assert.equal(detail.project.id, firstId);
      assert.equal(detail.remoteGrantMode, 'view_only');

      const dir = await handle.rpc.invoke<{
        entries: Array<{ relPath: string; editable: boolean }>;
        aiReadOnlyDir: boolean;
      }>('projects.files.listDir', { projectId: firstId, relDir: '' });
      assert.equal(dir.aiReadOnlyDir, true);
      assert.ok(dir.entries.some((e) => e.relPath === 'roadmap.md' && e.editable === false));
      assert.ok(dir.entries.some((e) => e.relPath === 'notes.md' && e.editable === false));

      const roadmap = await handle.rpc.invoke<{
        relPath: string;
        content?: string;
        capability: { editable: boolean; tier: string };
      }>('projects.files.read', { projectId: firstId, relPath: 'roadmap.md' });
      assert.equal(roadmap.relPath, 'roadmap.md');
      assert.ok(roadmap.content && roadmap.content.includes('Roadmap'));
      assert.equal(roadmap.capability.editable, false);
      assert.equal(roadmap.capability.tier, 'view_only');

      const notes = await handle.rpc.invoke<{ relPath: string; content?: string }>('projects.files.read', {
        projectId: firstId,
        relPath: 'notes.md',
      });
      assert.equal(notes.relPath, 'notes.md');
      assert.ok(notes.content && notes.content.length > 20);

      // Mutating project writes remain blocked with DEMO_REQUIRES_MAC.
      await assert.rejects(
        () => handle.rpc.invoke('projects.files.write', { projectId: firstId, relPath: 'notes.md', content: 'edit' }),
        (err: unknown) => err instanceof RemoteProtocolError && err.code === 'DEMO_REQUIRES_MAC',
      );

      // Switching language updates sample project titles and doc contents cleanly.
      handle.setLanguage('zh-CN');
      const zhList = await handle.rpc.invoke<{ projects: Array<{ id: string; name: string }> }>('projects.list', {});
      assert.notEqual(zhList.projects[0]?.name, enProjectName);
    } finally {
      handle.close();
    }
  });

  it('enforces read-only project permissions and settings access in Demo Mode even while effectiveAcl.isOwner is true', async () => {
    const handle = createDemoRpcHandle('en');
    try {
      const firstId = handle.getFixtures().projects[0]!.id;
      const detail = await handle.rpc.invoke<{ project: { id: string }; remoteGrantMode?: 'view_only' }>(
        'projects.get',
        { projectId: firstId },
      );
      const demoOwnerAcl = {
        isOwner: true,
        principalId: 'demo-owner',
        aclVersion: 1,
      } as unknown as EffectiveAclView;

      const perms = resolveMobileProjectPermissions({
        projectId: firstId,
        isOnline: true,
        effectiveAcl: demoOwnerAcl,
        detailGrantMode: detail.remoteGrantMode,
        rosterGrantMode: 'view_only',
        demoMode: true,
      });
      assert.equal(perms.canEdit, false);
      assert.equal(perms.isOwner, false);
      assert.equal(perms.effectiveGrantMode, 'view_only');

      const settingsAccess = resolveMobileProjectSettingsAccess({
        isOnline: true,
        isOwner: perms.isOwner,
        grantMode: detail.remoteGrantMode,
      });
      assert.equal(settingsAccess.role, 'member_readonly');
      assert.equal(settingsAccess.isOwner, false);
      assert.equal(settingsAccess.canEditGeneral, false);
      assert.equal(settingsAccess.canEditMembers, false);
      assert.equal(settingsAccess.canEditMemory, false);
      assert.equal(settingsAccess.canEditWorkflow, false);
      assert.equal(settingsAccess.canApplyScenarioPack, false);
      assert.equal(settingsAccess.canEditOwnerSecurity, false);
      assert.equal(settingsAccess.canManageSharing, false);
      assert.equal(settingsAccess.canRebuildIndex, false);
      assert.equal(settingsAccess.canExportImport, false);
      assert.equal(settingsAccess.canArchive, false);
      assert.equal(settingsAccess.canDelete, false);
    } finally {
      handle.close();
    }
  });
});
