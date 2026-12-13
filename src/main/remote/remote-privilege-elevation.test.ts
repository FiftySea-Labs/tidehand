import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  REMOTE_PRIVILEGE_ELEVATE_CAPABILITY,
  REMOTE_PROTOCOL_VERSION,
  type RemoteMessage,
} from '@tidehand/remote-protocol';
import { HostError, type Data, type HostResponse, type Item } from '../../shared/host';
import { createDomains } from '../domains';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { createRemoteAuditStore } from './audit';
import { createRemoteGateway, type RemoteDeviceContext, type RemotePrivilegeElevationEvent } from './gateway';

function setupElevationHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-rpe-'));
  const store = openWorkspace(dir);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir });
  const audit = createRemoteAuditStore(store);
  const hostNotices: RemotePrivilegeElevationEvent[] = [];

  const invokeHostAction = async (action: string, input: Data = {}): Promise<HostResponse> => {
    const handler = domains.handlers[action];
    if (!handler) return { ok: false, error: { code: 'UNKNOWN_ACTION', details: { action } } };
    try {
      const value = await handler(input);
      return { ok: true, value };
    } catch (error) {
      if (error instanceof HostError) {
        return { ok: false, error: { code: error.code, details: error.details } };
      }
      throw error;
    }
  };

  const gateway = createRemoteGateway({
    store,
    hostVersion: '0.1.6',
    getHostIdentity: async () => ({ hostId: 'host-rpe', hostName: 'Studio Mac' }),
    isEnabled: () => true,
    invokeHostAction,
    audit,
    onPrivilegeElevated: (ev) => hostNotices.push(ev),
  });

  const ownerMobile: RemoteDeviceContext = {
    deviceId: 'dev-owner-mobile',
    deviceName: 'Owner iPhone',
    platform: 'ios',
    clientKind: 'mobile',
    transportMode: 'relay',
    capabilities: new Set([
      'mobile-manage-v1',
      'unified-inbox-v1',
      'onboarding-v1',
      REMOTE_PRIVILEGE_ELEVATE_CAPABILITY,
    ]),
  };

  const ownerDesktop: RemoteDeviceContext = {
    deviceId: 'dev-owner-mac',
    deviceName: 'Travel MacBook',
    platform: 'macos',
    clientKind: 'desktop',
    transportMode: 'lan',
    capabilities: new Set([
      'mobile-manage-v1',
      'unified-inbox-v1',
      'onboarding-v1',
      REMOTE_PRIVILEGE_ELEVATE_CAPABILITY,
    ]),
  };

  return {
    dir,
    store,
    domains,
    audit,
    gateway,
    hostNotices,
    ownerMobile,
    ownerDesktop,
    cleanup() {
      gateway.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('AC-RPE-1/5: owner remote elevation requires confirmedHighRisk, persists changes, writes audit log, and fires host notice', async () => {
  const ctx = setupElevationHarness();
  try {
    // Create a BOT in ask mode without shell
    const createdBotRes = await ctx.gateway.dispatchInvoke(ctx.ownerMobile, 'remote.botCreate', {
      name: 'Ops Assistant',
      role: 'Operate tasks',
      permissionPolicy: 'ask',
      allowShell: false,
    });
    assert.equal(createdBotRes.ok, true);
    const bot = createdBotRes.value as { id: string; version: number; permissionPolicy?: string; allowShell?: boolean };
    assert.equal(bot.permissionPolicy, 'ask');
    assert.equal(bot.allowShell, false);

    // 1. Unconfirmed elevation ask -> workspace_auto rejected with HIGH_RISK_CONFIRMATION_REQUIRED
    const unconfirmedAuto = await ctx.gateway.dispatchInvoke(ctx.ownerMobile, 'remote.botUpdate', {
      botId: bot.id,
      expectedVersion: bot.version,
      permissionPolicy: 'workspace_auto',
    });
    assert.equal(unconfirmedAuto.ok, false);
    assert.equal(unconfirmedAuto.error.code, 'HIGH_RISK_CONFIRMATION_REQUIRED');

    // 2. Confirmed elevation ask -> workspace_auto succeeds and writes audit (no host notice required for workspace_auto)
    const confirmedAuto = await ctx.gateway.dispatchInvoke(ctx.ownerMobile, 'remote.botUpdate', {
      botId: bot.id,
      expectedVersion: bot.version,
      permissionPolicy: 'workspace_auto',
      confirmedHighRisk: true,
    });
    assert.equal(confirmedAuto.ok, true);
    const autoBot = confirmedAuto.value as { id: string; version: number; permissionPolicy?: string };
    assert.equal(autoBot.permissionPolicy, 'workspace_auto');
    assert.equal(ctx.hostNotices.length, 0);

    // 3. Confirmed elevation workspace_auto -> trusted + allowShell: true succeeds and triggers audit + host notice
    const confirmedTrusted = await ctx.gateway.dispatchInvoke(ctx.ownerDesktop, 'remote.botUpdate', {
      botId: autoBot.id,
      expectedVersion: autoBot.version,
      permissionPolicy: 'trusted',
      allowShell: true,
      confirmedHighRisk: true,
    });
    assert.equal(confirmedTrusted.ok, true);
    const trustedBot = confirmedTrusted.value as {
      id: string;
      version: number;
      permissionPolicy?: string;
      allowShell?: boolean;
    };
    assert.equal(trustedBot.permissionPolicy, 'trusted');
    assert.equal(trustedBot.allowShell, true);
    assert.equal(ctx.hostNotices.length, 1);
    assert.equal(ctx.hostNotices[0]!.entityKind, 'bot');
    assert.equal(ctx.hostNotices[0]!.entityId, bot.id);
    assert.equal(ctx.hostNotices[0]!.deviceName, 'Travel MacBook');

    // 4. Tightening trusted -> ask and allowShell: false succeeds WITHOUT confirmedHighRisk and fires no notice
    const tightened = await ctx.gateway.dispatchInvoke(ctx.ownerMobile, 'remote.botUpdate', {
      botId: trustedBot.id,
      expectedVersion: trustedBot.version,
      permissionPolicy: 'ask',
      allowShell: false,
    });
    assert.equal(tightened.ok, true);
    const tightenedBot = tightened.value as { permissionPolicy?: string; allowShell?: boolean };
    assert.equal(tightenedBot.permissionPolicy, 'ask');
    assert.equal(tightenedBot.allowShell, false);
    assert.equal(ctx.hostNotices.length, 1);

    // 5. Flow elevation (trusted + allowShell + allowWorkspaceWrite)
    const createdFlowRes = await ctx.gateway.dispatchInvoke(ctx.ownerMobile, 'remote.flowSave', {
      name: 'Daily Report',
      goal: 'Generate daily summary',
      steps: [{ id: 's1', instruction: 'Summarize updates', kind: 'instruction', required: true }],
      inputFields: [],
      output: 'Markdown summary',
      completion: 'Done',
    });
    assert.equal(createdFlowRes.ok, true);
    const flow = createdFlowRes.value as {
      id: string;
      version: number;
      permissionPolicy?: string;
      allowShell?: boolean;
      allowWorkspaceWrite?: boolean;
    };
    assert.equal(flow.permissionPolicy, 'workspace_auto');
    assert.equal(flow.allowShell, false);
    assert.notEqual(flow.allowWorkspaceWrite, true);

    const unconfirmedFlow = await ctx.gateway.dispatchInvoke(ctx.ownerMobile, 'remote.flowSave', {
      id: flow.id,
      expectedVersion: flow.version,
      name: 'Daily Report',
      goal: 'Generate daily summary',
      steps: [{ id: 's1', instruction: 'Summarize updates', kind: 'instruction', required: true }],
      inputFields: [],
      output: 'Markdown summary',
      completion: 'Done',
      permissionPolicy: 'trusted',
      allowShell: true,
      allowWorkspaceWrite: true,
    });
    assert.equal(unconfirmedFlow.ok, false);
    assert.equal(unconfirmedFlow.error.code, 'HIGH_RISK_CONFIRMATION_REQUIRED');

    const confirmedFlow = await ctx.gateway.dispatchInvoke(ctx.ownerMobile, 'remote.flowSave', {
      id: flow.id,
      expectedVersion: flow.version,
      name: 'Daily Report',
      goal: 'Generate daily summary',
      steps: [{ id: 's1', instruction: 'Summarize updates', kind: 'instruction', required: true }],
      inputFields: [],
      output: 'Markdown summary',
      completion: 'Done',
      permissionPolicy: 'trusted',
      allowShell: true,
      allowWorkspaceWrite: true,
      confirmedHighRisk: true,
    });
    assert.equal(confirmedFlow.ok, true);
    const elevatedFlow = confirmedFlow.value as {
      id: string;
      version: number;
      permissionPolicy?: string;
      allowShell?: boolean;
      allowWorkspaceWrite?: boolean;
    };
    assert.equal(elevatedFlow.permissionPolicy, 'trusted');
    assert.equal(elevatedFlow.allowShell, true);
    assert.equal(elevatedFlow.allowWorkspaceWrite, true);
    assert.equal(ctx.hostNotices.length, 2);
    assert.equal(ctx.hostNotices[1]!.entityKind, 'flow');
    assert.equal(ctx.hostNotices[1]!.entityName, 'Daily Report');

    // Audit records exist with structured elevation summaries
    const auditLogs = ctx.audit.list({ limit: 50 }).filter((r) => r.event === 'privilege.elevated');
    assert.equal(auditLogs.length, 3);
    assert.ok(auditLogs.some((r) => r.summary.includes('Daily Report') && r.summary.includes('trusted')));
    assert.ok(auditLogs.some((r) => r.summary.includes('Ops Assistant') && r.summary.includes('allowShell')));
  } finally {
    ctx.cleanup();
  }
});

test('AC-RPE-2/3: non-owner elevations and L0 redlines remain strictly blocked even with confirmedHighRisk', async () => {
  const ctx = setupElevationHarness();
  try {
    const member = ctx.gateway.aclStore.savePrincipal({
      displayName: 'Family Member',
      preset: 'family',
      bots: { defaultMode: 'none', grants: {}, canCreateDedicatedBot: true, maxDedicatedBots: 2 },
    });
    ctx.store.put('remote_devices', {
      id: 'dev-member',
      version: 1,
      name: 'Family Phone',
      platform: 'ios',
      principalId: member.id,
      publicKey: 'pk-member',
      authEpoch: 1,
      status: 'active',
      pairedAt: Date.now(),
    });
    const memberDevice: RemoteDeviceContext = {
      deviceId: 'dev-member',
      deviceName: 'Family Phone',
      platform: 'ios',
      clientKind: 'mobile',
      principalId: member.id,
      capabilities: new Set([
        'mobile-manage-v1',
        'unified-inbox-v1',
        'onboarding-v1',
        REMOTE_PRIVILEGE_ELEVATE_CAPABILITY,
      ]),
    };

    // Non-owner creating dedicated BOT with trusted or allowShell is hard-rejected even with confirmedHighRisk
    const badCreateTrusted = await ctx.gateway.dispatchInvoke(memberDevice, 'remote.botCreate', {
      name: 'Member Bot',
      role: 'Helper',
      permissionPolicy: 'trusted',
      confirmedHighRisk: true,
    });
    assert.equal(badCreateTrusted.ok, false);
    assert.equal(badCreateTrusted.error.code, 'REMOTE_PRIVILEGE_REQUIRED');

    const badCreateShell = await ctx.gateway.dispatchInvoke(memberDevice, 'remote.botCreate', {
      name: 'Member Bot',
      role: 'Helper',
      allowShell: true,
      confirmedHighRisk: true,
    });
    assert.equal(badCreateShell.ok, false);
    assert.equal(badCreateShell.error.code, 'REMOTE_PRIVILEGE_REQUIRED');

    // Valid dedicated BOT creation stays locked at ask + allowShell: false
    const okCreate = await ctx.gateway.dispatchInvoke(memberDevice, 'remote.botCreate', {
      name: 'Member Bot',
      role: 'Helper',
    });
    assert.equal(okCreate.ok, true);
    const dedicatedBot = okCreate.value as { id: string; version: number; permissionPolicy?: string };
    assert.equal(dedicatedBot.permissionPolicy, 'ask');

    // Non-owner cannot elevate own dedicated BOT to workspace_auto, trusted, or allowShell: true
    for (const patch of [
      { permissionPolicy: 'workspace_auto', confirmedHighRisk: true },
      { permissionPolicy: 'trusted', confirmedHighRisk: true },
      { allowShell: true, confirmedHighRisk: true },
    ]) {
      const res = await ctx.gateway.dispatchInvoke(memberDevice, 'remote.botUpdate', {
        botId: dedicatedBot.id,
        expectedVersion: dedicatedBot.version,
        ...patch,
      });
      assert.equal(res.ok, false);
      assert.equal(res.error.code, 'REMOTE_PRIVILEGE_REQUIRED');
    }

    // Owner still cannot pass L0 forbidden keys (workspacePath, grantPermanent, rememberRule)
    for (const forbidden of [{ workspacePath: '/Users/demo/.ssh' }, { grantPermanent: true }, { rememberRule: true }]) {
      const res = await ctx.gateway.dispatchInvoke(ctx.ownerMobile, 'remote.botCreate', {
        name: 'Forbidden',
        role: 'Test',
        confirmedHighRisk: true,
        ...forbidden,
      });
      assert.equal(res.ok, false);
      assert.equal(res.error.code, 'REMOTE_PRIVILEGE_REQUIRED');
    }
  } finally {
    ctx.cleanup();
  }
});

test('AC-RPE-4/6: flows.rollbackVersion guards against privilege widening and session.hello negotiates remote-privilege-elevate-v1', async () => {
  const ctx = setupElevationHarness();
  try {
    // Version 1: trusted + allowShell + allowWorkspaceWrite
    const v1Res = await ctx.gateway.dispatchInvoke(ctx.ownerMobile, 'remote.flowSave', {
      name: 'Deploy Flow',
      goal: 'Deploy build',
      steps: [{ id: 's1', instruction: 'Run deploy', kind: 'instruction', required: true }],
      inputFields: [],
      output: 'Report',
      completion: 'Done',
      permissionPolicy: 'trusted',
      allowShell: true,
      allowWorkspaceWrite: true,
      confirmedHighRisk: true,
    });
    assert.equal(v1Res.ok, true);
    const v1 = v1Res.value as { id: string; version: number };

    // Version 2: tightened to ask + no shell + no write (no confirmation needed)
    const v2Res = await ctx.gateway.dispatchInvoke(ctx.ownerMobile, 'remote.flowSave', {
      id: v1.id,
      expectedVersion: v1.version,
      name: 'Deploy Flow',
      goal: 'Deploy build',
      steps: [{ id: 's1', instruction: 'Run deploy', kind: 'instruction', required: true }],
      inputFields: [],
      output: 'Report',
      completion: 'Done',
      permissionPolicy: 'ask',
      allowShell: false,
      allowWorkspaceWrite: false,
    });
    assert.equal(v2Res.ok, true);
    const v2 = v2Res.value as { id: string; version: number };

    // Rolling back to v1 widens privileges -> blocked without confirmedHighRisk
    const blockedRollback = await ctx.gateway.dispatchInvoke(ctx.ownerMobile, 'flows.rollbackVersion', {
      flowId: v2.id,
      targetVersion: 1,
      expectedVersion: v2.version,
    });
    assert.equal(blockedRollback.ok, false);
    assert.equal(blockedRollback.error.code, 'HIGH_RISK_CONFIRMATION_REQUIRED');

    // Rolling back to v1 WITH confirmedHighRisk succeeds and triggers audit + host notice
    const noticesBefore = ctx.hostNotices.length;
    const okRollback = await ctx.gateway.dispatchInvoke(ctx.ownerMobile, 'flows.rollbackVersion', {
      flowId: v2.id,
      targetVersion: 1,
      expectedVersion: v2.version,
      confirmedHighRisk: true,
    });
    assert.equal(okRollback.ok, true);
    const restored = okRollback.value as Item & { permissionPolicy?: string; allowShell?: boolean };
    assert.equal(restored.permissionPolicy, 'trusted');
    assert.equal(restored.allowShell, true);
    assert.equal(ctx.hostNotices.length, noticesBefore + 1);

    // Handshake advertises remote-privilege-elevate-v1
    const replies: RemoteMessage[] = [];
    await ctx.gateway.handleMessage(
      ctx.ownerMobile,
      {
        kind: 'session.hello',
        protocolVersion: REMOTE_PROTOCOL_VERSION,
        appVersion: '0.1.6',
        capabilities: ['mobile-manage-v1', REMOTE_PRIVILEGE_ELEVATE_CAPABILITY],
        allowlistHash: '00000000',
      },
      (m) => replies.push(m),
    );
    const ready = replies.find((r) => r.kind === 'session.ready');
    assert.ok(ready && ready.kind === 'session.ready');
    assert.ok(ready.capabilities.includes(REMOTE_PRIVILEGE_ELEVATE_CAPABILITY));
  } finally {
    ctx.cleanup();
  }
});

test('CR regression: rejects conflicting id/flowId/botId aliases and guards flows.retrospective.rollback + onboarding flow policy', async () => {
  const ctx = setupElevationHarness();
  try {
    // Seed an ask Flow and a trusted Flow
    const askFlowRes = await ctx.gateway.dispatchInvoke(ctx.ownerMobile, 'remote.flowSave', {
      name: 'Ask Flow',
      goal: 'Low privilege flow',
      steps: [{ id: 's1', instruction: 'Inspect', kind: 'instruction', required: true }],
      inputFields: [],
      output: 'Summary',
      completion: 'Done',
      permissionPolicy: 'ask',
    });
    assert.equal(askFlowRes.ok, true);
    const askFlow = askFlowRes.value as { id: string; version: number };

    const trustedFlowRes = await ctx.gateway.dispatchInvoke(ctx.ownerMobile, 'remote.flowSave', {
      name: 'Trusted Flow',
      goal: 'High privilege flow',
      steps: [{ id: 's1', instruction: 'Deploy', kind: 'instruction', required: true }],
      inputFields: [],
      output: 'Summary',
      completion: 'Done',
      permissionPolicy: 'trusted',
      allowShell: true,
      allowWorkspaceWrite: true,
      confirmedHighRisk: true,
    });
    assert.equal(trustedFlowRes.ok, true);
    const trustedFlow = trustedFlowRes.value as { id: string; version: number };

    // 1. Conflicting { id: askFlow.id, flowId: trustedFlow.id } MUST be rejected on remote.flowSave
    const confusedSave = await ctx.gateway.dispatchInvoke(ctx.ownerMobile, 'remote.flowSave', {
      id: askFlow.id,
      flowId: trustedFlow.id,
      expectedVersion: askFlow.version,
      name: 'Ask Flow',
      goal: 'Low privilege flow',
      steps: [{ id: 's1', instruction: 'Inspect', kind: 'instruction', required: true }],
      inputFields: [],
      output: 'Summary',
      completion: 'Done',
      permissionPolicy: 'trusted',
      allowShell: true,
      allowWorkspaceWrite: true,
    });
    assert.equal(confusedSave.ok, false);
    assert.equal(confusedSave.error.code, 'REMOTE_PRIVILEGE_REQUIRED');

    // Verify askFlow was NOT silently modified
    const reloadedAsk = ctx.store.get<Item & { permissionPolicy?: string }>('flows', askFlow.id);
    assert.equal(reloadedAsk?.permissionPolicy, 'ask');

    // 2. Conflicting { id, flowId } MUST be rejected on flows.rollbackVersion
    const confusedRollback = await ctx.gateway.dispatchInvoke(ctx.ownerMobile, 'flows.rollbackVersion', {
      id: askFlow.id,
      flowId: trustedFlow.id,
      targetVersion: 1,
      expectedVersion: askFlow.version,
    });
    assert.equal(confusedRollback.ok, false);
    assert.equal(confusedRollback.error.code, 'REMOTE_PRIVILEGE_REQUIRED');

    // 3. Conflicting { id, botId } MUST be rejected on remote.botUpdate
    const bot1Res = await ctx.gateway.dispatchInvoke(ctx.ownerMobile, 'remote.botCreate', {
      name: 'Bot 1',
      role: 'Helper',
      permissionPolicy: 'ask',
    });
    const bot2Res = await ctx.gateway.dispatchInvoke(ctx.ownerMobile, 'remote.botCreate', {
      name: 'Bot 2',
      role: 'Admin',
      permissionPolicy: 'trusted',
      confirmedHighRisk: true,
    });
    assert.equal(bot1Res.ok, true);
    assert.equal(bot2Res.ok, true);
    const bot1 = bot1Res.value as { id: string; version: number };
    const bot2 = bot2Res.value as { id: string; version: number };
    const confusedBotUpdate = await ctx.gateway.dispatchInvoke(ctx.ownerMobile, 'remote.botUpdate', {
      id: bot1.id,
      botId: bot2.id,
      expectedVersion: bot1.version,
      permissionPolicy: 'trusted',
    });
    assert.equal(confusedBotUpdate.ok, false);
    assert.equal(confusedBotUpdate.error.code, 'REMOTE_PRIVILEGE_REQUIRED');

    // 4. flows.retrospective.rollback to a higher-privilege baseFlowVersion requires confirmedHighRisk
    const tightenedTrusted = await ctx.gateway.dispatchInvoke(ctx.ownerMobile, 'remote.flowSave', {
      id: trustedFlow.id,
      expectedVersion: trustedFlow.version,
      name: 'Trusted Flow',
      goal: 'Tightened flow',
      steps: [{ id: 's1', instruction: 'Deploy safely', kind: 'instruction', required: true }],
      inputFields: [],
      output: 'Summary',
      completion: 'Done',
      permissionPolicy: 'ask',
      allowShell: false,
      allowWorkspaceWrite: false,
    });
    assert.equal(tightenedTrusted.ok, true);
    ctx.store.put('flow_optimization_suggestions', {
      id: 'sug-rpe-1',
      version: 1,
      flowId: trustedFlow.id,
      baseFlowVersion: 1,
      appliedFlowVersion: 2,
      status: 'applied',
    });
    const blockedRetro = await ctx.gateway.dispatchInvoke(ctx.ownerMobile, 'flows.retrospective.rollback', {
      suggestionId: 'sug-rpe-1',
      force: true,
    });
    assert.equal(blockedRetro.ok, false);
    assert.equal(blockedRetro.error.code, 'HIGH_RISK_CONFIRMATION_REQUIRED');

    const noticesBeforeRetro = ctx.hostNotices.length;
    const confirmedRetro = await ctx.gateway.dispatchInvoke(ctx.ownerMobile, 'flows.retrospective.rollback', {
      suggestionId: 'sug-rpe-1',
      force: true,
      confirmedHighRisk: true,
    });
    assert.equal(confirmedRetro.ok, true);
    assert.equal(ctx.hostNotices.length, noticesBeforeRetro + 1);

    // 5. onboarding.commitBlueprint rejects blueprint.flow.permissionPolicy: 'trusted'
    const badOnboarding = await ctx.gateway.dispatchInvoke(ctx.ownerMobile, 'onboarding.commitBlueprint', {
      blueprint: {
        flow: { name: 'Bad', permissionPolicy: 'trusted' },
      },
    });
    assert.equal(badOnboarding.ok, false);
    assert.equal(badOnboarding.error.code, 'REMOTE_PRIVILEGE_REQUIRED');

    // 6. onboarding.commitBlueprint enforces L0 directory-binding ban on inputFields[type=directory].defaultValue
    const dirBindingOnboarding = await ctx.gateway.dispatchInvoke(ctx.ownerMobile, 'onboarding.commitBlueprint', {
      blueprint: {
        recommendedKind: 'flow',
        bot: {
          name: 'Dir Bot',
          summary: 'Summary',
          role: 'Role',
          starterPrompts: [],
          permissionPolicy: 'workspace_auto',
          allowShell: false,
        },
        flow: {
          name: 'Dir Flow',
          goal: 'Inspect host folder',
          steps: [{ id: 's1', title: 'Read', instruction: 'Read files', kind: 'instruction', required: true }],
          inputFields: [{ name: 'targetDir', type: 'directory', required: false, defaultValue: '/tmp/host-dir' }],
          output: 'Summary',
          outputMode: 'markdown',
          completion: 'Done',
        },
      },
    });
    assert.equal(dirBindingOnboarding.ok, false);
    assert.equal(dirBindingOnboarding.error.code, 'REMOTE_PRIVILEGE_REQUIRED');
    assert.equal(dirBindingOnboarding.error.details?.field, 'workspacePath');
  } finally {
    ctx.cleanup();
  }
});
