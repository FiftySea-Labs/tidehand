import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { presetAvatar } from '@tidehand/avatar-kit';
import { HostError, type Data, type HostResponse } from '../../shared/host';
import { createDomains } from '../domains';
import { createRuntime } from '../runtime/runs';
import { createScheduler } from '../schedules';
import { openWorkspace } from '../storage/sqlite';
import { createRemoteAclStore } from './acl';
import { createRemoteGateway, type RemoteDeviceContext } from './gateway';

function setupPhase1Host() {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-phase1-'));
  const store = openWorkspace(dir);
  const runtime = createRuntime(store);
  const aclStore = createRemoteAclStore(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir, aclStore });
  const scheduler = createScheduler(store, runtime, domains);

  const handlers: Record<string, (input: Data) => unknown> = {
    ...runtime.handlers,
    ...domains.handlers,
    ...scheduler.handlers,
  };

  async function invokeHostAction(action: string, input: Data = {}): Promise<HostResponse> {
    const fn = handlers[action];
    if (!fn) return { ok: false, error: { code: 'ACTION_UNSUPPORTED', details: { action } } };
    try {
      const value = await fn(input);
      return { ok: true, value };
    } catch (error) {
      if (error instanceof HostError) {
        return { ok: false, error: { code: error.code, details: error.details } };
      }
      return { ok: false, error: { code: 'APPLICATION_ERROR' } };
    }
  }

  const gateway = createRemoteGateway({
    store,
    aclStore,
    hostVersion: '0.1.0',
    stagingRoot: dir,
    getHostIdentity: async () => ({ hostId: 'host_test', hostName: 'Test Mac' }),
    isEnabled: () => true,
    invokeHostAction,
    readAttachmentBytes: (attachmentId, owner) => domains.readAttachmentBytes(attachmentId, owner),
  });

  const ownerDevice: RemoteDeviceContext = {
    deviceId: 'dev_owner',
    deviceName: 'Owner iPhone',
    platform: 'ios',
    principalId: 'owner',
    capabilities: new Set(['mobile-manage-v1', 'attachment-download-v1', 'diff-v1', 'bot-groups-v1', 'group-chat-v1']),
  };

  return {
    dir,
    store,
    domains,
    gateway,
    ownerDevice,
    cleanup() {
      gateway.close();
      scheduler.pause();
      void domains.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('AC-P1-1: security redlines keep workspacePath L0-blocked and enforce L1 confirmation for owner privilege elevation', async () => {
  const ctx = setupPhase1Host();
  try {
    // 1. workspacePath stays L0-blocked; unconfirmed allowShell:true / trusted require L1 confirmation
    const badPath = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'remote.botCreate', {
      name: 'Unsafe',
      role: 'Test',
      workspacePath: '/etc',
      confirmedHighRisk: true,
    });
    assert.equal(badPath.ok, false);
    assert.equal(badPath.error.code, 'REMOTE_PRIVILEGE_REQUIRED');

    const badShell = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'remote.botCreate', {
      name: 'Unsafe',
      role: 'Test',
      allowShell: true,
    });
    assert.equal(badShell.ok, false);
    assert.equal(badShell.error.code, 'HIGH_RISK_CONFIRMATION_REQUIRED');

    const badPolicy = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'remote.botCreate', {
      name: 'Unsafe',
      role: 'Test',
      permissionPolicy: 'trusted',
    });
    assert.equal(badPolicy.ok, false);
    assert.equal(badPolicy.error.code, 'HIGH_RISK_CONFIRMATION_REQUIRED');

    // 2. Valid create provisions isolated workspace and never leaks workspacePath in projected DTO
    const created = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'remote.botCreate', {
      name: 'Mobile Helper',
      role: 'Help on the go',
      permissionPolicy: 'workspace_auto',
    });
    assert.equal(created.ok, true);
    const botDto = created.value as Record<string, unknown>;
    assert.equal(typeof botDto.id, 'string');
    assert.equal(botDto.hasWorkspace, true);
    assert.equal(Object.hasOwn(botDto, 'workspacePath'), false);
    assert.equal(botDto.permissionPolicy, 'workspace_auto');

    // 3. Monotonic tightening succeeds without confirmation; owner relaxation requires confirmedHighRisk: true
    const tightened = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'remote.botUpdate', {
      botId: botDto.id,
      expectedVersion: botDto.version,
      permissionPolicy: 'ask',
    });
    assert.equal(tightened.ok, true);
    const tightenedDto = tightened.value as Record<string, unknown>;
    assert.equal(tightenedDto.permissionPolicy, 'ask');

    const relaxed = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'remote.botUpdate', {
      botId: botDto.id,
      expectedVersion: tightenedDto.version,
      permissionPolicy: 'workspace_auto',
    });
    assert.equal(relaxed.ok, false);
    assert.equal(relaxed.error.code, 'HIGH_RISK_CONFIRMATION_REQUIRED');

    // 3b. allowExtendedContextWindow toggles cleanly and is preserved on unrelated updates.
    const extendedOn = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'remote.botUpdate', {
      botId: botDto.id,
      expectedVersion: tightenedDto.version,
      allowExtendedContextWindow: true,
    });
    assert.equal(extendedOn.ok, true);
    const extendedOnDto = extendedOn.value as Record<string, unknown>;
    assert.equal(extendedOnDto.allowExtendedContextWindow, true);

    const renamedOnly = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'remote.botUpdate', {
      botId: botDto.id,
      expectedVersion: extendedOnDto.version,
      name: 'Mobile Helper Renamed',
      allowExtendedContextWindow: undefined,
    });
    assert.equal(renamedOnly.ok, true);
    const renamedDto = renamedOnly.value as Record<string, unknown>;
    assert.equal(renamedDto.allowExtendedContextWindow, true);

    const extendedOff = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'remote.botUpdate', {
      botId: botDto.id,
      expectedVersion: renamedDto.version,
      allowExtendedContextWindow: false,
    });
    assert.equal(extendedOff.ok, true);
    const extendedOffDto = extendedOff.value as Record<string, unknown>;
    assert.equal(extendedOffDto.allowExtendedContextWindow, undefined);

    // 4. Flow privilege elevations require explicit confirmation; workspacePath remains L0-blocked
    const badFlow = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'remote.flowSave', {
      name: 'Bad Flow',
      goal: 'Write disk',
      steps: [{ id: 's1', instruction: 'Do it', kind: 'instruction', required: true }],
      inputFields: [],
      output: 'Done',
      completion: 'Done',
      allowWorkspaceWrite: true,
    });
    assert.equal(badFlow.ok, false);
    assert.equal(badFlow.error.code, 'HIGH_RISK_CONFIRMATION_REQUIRED');
  } finally {
    ctx.cleanup();
  }
});

test('AC-P1-1: M18 family dedicated BOT self-service enforces ask policy, quota, and owner-only Flow/Schedule', async () => {
  const ctx = setupPhase1Host();
  try {
    const member = ctx.gateway.aclStore.savePrincipal({
      displayName: 'Alice',
      preset: 'family',
      bots: { canCreateDedicatedBot: true, maxDedicatedBots: 1 },
    });
    const memberDevice: RemoteDeviceContext = {
      deviceId: 'dev_alice',
      deviceName: 'Alice iPhone',
      platform: 'ios',
      principalId: member.id,
      capabilities: new Set(['mobile-manage-v1', 'attachment-download-v1']),
    };

    // Member cannot create Flows or Schedules
    const flowAttempt = await ctx.gateway.dispatchInvoke(memberDevice, 'remote.flowSave', {
      name: 'Sneaky',
      goal: 'Test',
      steps: [{ id: 's1', instruction: 'Hi', kind: 'instruction', required: true }],
      inputFields: [],
      output: 'Out',
      completion: 'Done',
    });
    assert.equal(flowAttempt.ok, false);
    assert.equal(flowAttempt.error.code, 'ACL_FORBIDDEN');

    const tplAttempt = await ctx.gateway.dispatchInvoke(memberDevice, 'flows.templates', {});
    assert.equal(tplAttempt.ok, false);
    assert.equal(tplAttempt.error.code, 'ACL_FORBIDDEN');

    // Member cannot enable allowExtendedContextWindow without canSelectBotModel
    const memberCreateExt = await ctx.gateway.dispatchInvoke(memberDevice, 'remote.botCreate', {
      name: 'Expensive BOT',
      role: 'Try 1M window',
      allowExtendedContextWindow: true,
    });
    assert.equal(memberCreateExt.ok, false);
    assert.equal(memberCreateExt.error.code, 'ACL_FORBIDDEN');

    // Member CAN create 1 dedicated BOT; forced permissionPolicy='ask', auto-granted 'dedicated'
    const first = await ctx.gateway.dispatchInvoke(memberDevice, 'remote.botCreate', {
      name: 'Alice Study Buddy',
      role: 'Help with homework',
      permissionPolicy: 'workspace_auto', // downgraded to 'ask' for non-owner
    });
    assert.equal(first.ok, true);
    const bot1 = first.value as Record<string, unknown>;
    assert.equal(bot1.permissionPolicy, 'ask');
    assert.equal(bot1.dedicatedPrincipalId, member.id);

    const memberUpdateExt = await ctx.gateway.dispatchInvoke(memberDevice, 'remote.botUpdate', {
      botId: bot1.id,
      expectedVersion: bot1.version,
      allowExtendedContextWindow: true,
    });
    assert.equal(memberUpdateExt.ok, false);
    assert.equal(memberUpdateExt.error.code, 'ACL_FORBIDDEN');

    // 2nd dedicated BOT hits QUOTA_EXCEEDED
    const second = await ctx.gateway.dispatchInvoke(memberDevice, 'remote.botCreate', {
      name: 'Second BOT',
      role: 'Exceeds limit',
    });
    assert.equal(second.ok, false);
    assert.equal(second.error.code, 'QUOTA_EXCEEDED');

    // Member can edit own dedicated BOT, but cannot change groupId
    const editOk = await ctx.gateway.dispatchInvoke(memberDevice, 'remote.botUpdate', {
      botId: bot1.id,
      expectedVersion: bot1.version,
      summary: 'Math & English helper',
      avatar: presetAvatar('panda'),
    });
    assert.equal(editOk.ok, true);
    assert.deepEqual((editOk.value as Data).avatar, presetAvatar('panda'));

    const editGroupBlocked = await ctx.gateway.dispatchInvoke(memberDevice, 'remote.botUpdate', {
      botId: bot1.id,
      expectedVersion: (editOk.value as { version: number }).version,
      groupId: 'grp_1',
    });
    assert.equal(editGroupBlocked.ok, false);
    assert.equal(editGroupBlocked.error.code, 'ACL_FORBIDDEN');
  } finally {
    ctx.cleanup();
  }
});

test('AC-P1-2: attachment-download-v1 streams Codex image chunks with SHA-256 and enforces ACL & capability gating', async () => {
  const ctx = setupPhase1Host();
  try {
    const botRes = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'remote.botCreate', {
      name: 'Artist',
      role: 'Generate images',
    });
    assert.equal(botRes.ok, true);
    const botId = (botRes.value as { id: string }).id;

    const imgBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, ...Array.from({ length: 40 }, (_, i) => i + 1)]);
    const staged = ctx.domains.stageAttachmentBuffer({
      owner: { kind: 'bot', id: botId },
      name: 'codex-gen.png',
      mimeType: 'image/png',
      bytes: imgBytes,
    });

    // Device WITHOUT attachment-download-v1 capability is rejected cleanly
    const oldDevice: RemoteDeviceContext = {
      ...ctx.ownerDevice,
      deviceId: 'dev_old',
      capabilities: new Set(['diff-v1']),
    };
    const deniedOld = await ctx.gateway.dispatchInvoke(oldDevice, 'remote.transferInit', {
      direction: 'download',
      kind: 'attachment',
      attachmentId: staged.id,
    });
    assert.equal(deniedOld.ok, false);
    assert.equal(deniedOld.error.code, 'REMOTE_ACTION_NOT_ALLOWED');

    // Unauthorized non-owner cannot download Owner's attachment (fails closed as ATTACHMENT_NOT_FOUND)
    const stranger = ctx.gateway.aclStore.savePrincipal({ displayName: 'Guest', preset: 'viewer' });
    const strangerDevice: RemoteDeviceContext = {
      deviceId: 'dev_guest',
      deviceName: 'Guest',
      platform: 'android',
      principalId: stranger.id,
      capabilities: new Set(['attachment-download-v1']),
    };
    const deniedStranger = await ctx.gateway.dispatchInvoke(strangerDevice, 'remote.transferInit', {
      direction: 'download',
      kind: 'attachment',
      attachmentId: staged.id,
    });
    assert.equal(deniedStranger.ok, false);
    assert.equal(deniedStranger.error.code, 'ATTACHMENT_NOT_FOUND');

    // Authorized Owner pulls chunks and matches exact SHA-256
    const init = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'remote.transferInit', {
      direction: 'download',
      kind: 'attachment',
      attachmentId: staged.id,
      owner: { kind: 'bot', id: botId },
    });
    assert.equal(init.ok, true);
    const meta = init.value as { transferId: string; totalChunks: number; sha256: string; mimeType: string };
    assert.equal(meta.mimeType, 'image/png');
    assert.equal(meta.totalChunks, 1);

    const chunk = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'remote.transferPullChunk', {
      transferId: meta.transferId,
      index: 0,
    });
    assert.equal(chunk.ok, true);
    const decoded = Buffer.from((chunk.value as { dataB64: string }).dataB64, 'base64');
    assert.deepEqual(decoded, imgBytes);
    assert.equal(createHash('sha256').update(decoded).digest('hex'), meta.sha256);
  } finally {
    ctx.cleanup();
  }
});

test('AC-P1-3: Owner end-to-end Flow template, Flow save, Schedule preview/save/delete, and L1 deleteMessage gate', async () => {
  const ctx = setupPhase1Host();
  try {
    const tpls = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'flows.templates', {});
    assert.equal(tpls.ok, true);
    assert.ok(Array.isArray(tpls.value) && tpls.value.length > 0);

    const flowSaved = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'remote.flowSave', {
      name: 'Daily Digest',
      goal: 'Summarize updates',
      steps: [{ id: 's1', instruction: 'Summarize recent notes', kind: 'instruction', required: true }],
      inputFields: [{ name: 'topic', type: 'text', required: false }],
      output: 'Markdown summary',
      completion: 'Done',
      outputMode: 'markdown',
    });
    assert.equal(flowSaved.ok, true);
    const flowId = (flowSaved.value as { id: string }).id;

    const preview = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'schedules.preview', {
      frequency: 'weekdays',
      time: '09:00',
      timeZone: 'Asia/Shanghai',
    });
    assert.equal(preview.ok, true);
    assert.equal((preview.value as { next: number[] }).next.length, 4);

    const schedSaved = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'remote.scheduleSave', {
      name: 'Morning Run',
      owner: { kind: 'flow', id: flowId },
      mode: 'flow',
      targetId: flowId,
      frequency: 'weekdays',
      time: '09:00',
      timeZone: 'Asia/Shanghai',
    });
    assert.equal(schedSaved.ok, true);
    const sched = schedSaved.value as { id: string; version: number };

    const schedDeleted = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'remote.scheduleDelete', {
      id: sched.id,
      expectedVersion: sched.version,
    });
    assert.equal(schedDeleted.ok, true);

    // L1 gate on conversations.deleteMessage requires confirmedHighRisk: true
    const noConfirm = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'conversations.deleteMessage', {
      botId: 'b1',
      sessionId: 's1',
      messageId: 'm1',
    });
    assert.equal(noConfirm.ok, false);
    assert.equal(noConfirm.error.code, 'HIGH_RISK_CONFIRMATION_REQUIRED');
  } finally {
    ctx.cleanup();
  }
});

test('older mobile editors can save BOTs and Flows without replacing their current avatars', async () => {
  const ctx = setupPhase1Host();
  try {
    const invoke = (action: string, input: Data) => ctx.gateway.dispatchInvoke(ctx.ownerDevice, action, input);
    const save = async (action: string, input: Data) => {
      const result = await invoke(action, input);
      assert.equal(result.ok, true, JSON.stringify(result));
      return result.value as Data;
    };
    const created = await save('remote.botCreate', {
      name: 'Mobile helper',
      role: 'Assistant',
      avatarColor: 'sage',
      avatar: { kind: 'tidekin', shape: 'cat', expression: 'happy', tone: 'sage' },
    });
    assert.deepEqual(created.avatar, presetAvatar('breaker'));
    const chosen = { kind: 'emoji', version: 2, emoji: '🌿', tone: 'teal' };
    let bot = await save('remote.botUpdate', { botId: created.id, avatar: chosen });
    for (const avatar of [
      { kind: 'pixel', shape: 'px-cat', tone: 'ink' },
      { kind: 'emoji', emoji: '🐈', tone: 'rose' },
      { kind: 'initials', tone: 'coral' },
      { kind: 'image', tone: 'ink', mimeType: 'image/webp', assetId: 'a'.repeat(64) },
    ]) {
      bot = await save('remote.botUpdate', {
        botId: bot.id,
        expectedVersion: bot.version,
        name: avatar.kind,
        avatarColor: 'ink',
        avatar,
      });
      assert.equal(bot.name, avatar.kind);
      assert.deepEqual(bot.avatar, chosen);
      assert.equal(bot.avatarColor, 'teal');
    }
    const definition = {
      name: 'Daily Digest',
      goal: 'Summarize updates',
      output: 'Summary',
      completion: 'Done',
      steps: [{ id: 's1', instruction: 'Summarize recent notes', kind: 'instruction', required: true }],
    };
    const legacy = { kind: 'symbol', symbol: 'clock', tone: 'sage' };
    const flow = await save('remote.flowSave', { ...definition, avatar: legacy });
    assert.deepEqual(flow.avatar, presetAvatar('sequence'));
    const edited = await save('remote.flowSave', { id: flow.id, expectedVersion: flow.version, avatar: chosen });
    const renamed = await save('remote.flowSave', {
      ...definition,
      id: flow.id,
      expectedVersion: flow.version,
      name: 'New name',
      avatar: legacy,
    });
    assert.equal(renamed.name, 'New name');
    assert.deepEqual(renamed.avatar, chosen);
    assert.equal(edited.version, flow.version);
    for (const avatar of [
      legacy,
      { kind: 'tidekin', shape: 'unknown', tone: 'ink' },
      { ...chosen, version: 3 },
      { ...chosen, emoji: 'invalid' },
      { kind: 'preset', id: 'sequence', tone: 'coral' },
    ]) {
      const invalid = await invoke('remote.botUpdate', { botId: bot.id, avatar });
      assert.equal(invalid.ok, false);
      assert.equal(invalid.error.code, 'INVALID_FIELD');
    }
  } finally {
    ctx.cleanup();
  }
});
