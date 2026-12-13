import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { REMOTE_PRIVILEGE_ELEVATE_CAPABILITY } from '@tidehand/remote-protocol';
import { HostError, type Data, type HostResponse, type Item } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { createDomains } from '../domains';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { OWNER_PRINCIPAL_ID, buildPresetPrincipalPolicy } from './acl';
import { createRemoteAuditStore } from './audit';
import { createRemoteGateway, type RemoteDeviceContext, type RemotePrivilegeElevationEvent } from './gateway';
import { evaluateRemoteGuardrail } from './guardrails';

function setupHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-batch1-shell-guardrail-'));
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
    getHostIdentity: async () => ({ hostId: 'host-shell-guard', hostName: 'Studio Mac' }),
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

  return {
    dir,
    store,
    domains,
    audit,
    gateway,
    hostNotices,
    ownerMobile,
    cleanup() {
      gateway.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('A6: remote.botCreate omitting allowShell never persists allowShell:true or bypasses host elevation settings', async () => {
  const ctx = setupHarness();
  try {
    // 1. Disable remote privilege elevation on host.
    ctx.store.put(STORE_TABLES.remote_settings, {
      id: 'remote-mobile',
      version: 1,
      enabled: true,
      allowRemotePrivilegeElevation: false,
    });

    // Omitting allowShell on remote.botCreate must persist allowShell:false (never silently true).
    const botWhenDisabled = await ctx.gateway.dispatchInvoke(ctx.ownerMobile, 'remote.botCreate', {
      name: 'No Shell Bot',
      role: 'Assist safely',
    });
    assert.equal(botWhenDisabled.ok, true);
    const created1 = botWhenDisabled.value as { id: string; allowShell?: boolean };
    assert.equal(created1.allowShell, false, 'omitted allowShell on remote.botCreate must persist false');
    assert.equal(
      ctx.store.get<Item & { allowShell?: boolean }>(STORE_TABLES.bots, created1.id)?.allowShell,
      false,
      'persisted BOT record must have allowShell:false',
    );
    assert.equal(ctx.hostNotices.length, 0);

    // Explicit allowShell:true is still blocked when host remote elevation is disabled.
    const blockedExplicit = await ctx.gateway.dispatchInvoke(ctx.ownerMobile, 'remote.botCreate', {
      name: 'Blocked Shell Bot',
      role: 'Run shell',
      allowShell: true,
      confirmedHighRisk: true,
    });
    assert.equal(blockedExplicit.ok, false);
    assert.equal(blockedExplicit.error.code, 'REMOTE_PRIVILEGE_REQUIRED');
    assert.equal(blockedExplicit.error.details?.reason, 'HOST_REMOTE_ELEVATION_DISABLED');

    // 2. Re-enable remote privilege elevation on host.
    ctx.store.put(STORE_TABLES.remote_settings, {
      id: 'remote-mobile',
      version: 2,
      enabled: true,
      allowRemotePrivilegeElevation: true,
    });

    // Omitting allowShell without confirmedHighRisk must still persist allowShell:false.
    const botDefault = await ctx.gateway.dispatchInvoke(ctx.ownerMobile, 'remote.botCreate', {
      name: 'Default Remote Bot',
      role: 'General helper',
      permissionPolicy: 'workspace_auto',
    });
    assert.equal(botDefault.ok, true);
    const created2 = botDefault.value as { id: string; version: number; allowShell?: boolean };
    assert.equal(created2.allowShell, false, 'omitted allowShell must not silently default to true');
    assert.equal(ctx.hostNotices.length, 0);

    // Elevating only permissionPolicy:trusted on create while omitting allowShell must NOT enable shell.
    const trustedNoShell = await ctx.gateway.dispatchInvoke(ctx.ownerMobile, 'remote.botCreate', {
      name: 'Trusted No Shell Bot',
      role: 'Trusted helper',
      permissionPolicy: 'trusted',
      confirmedHighRisk: true,
    });
    assert.equal(trustedNoShell.ok, true);
    const created3 = trustedNoShell.value as { id: string; allowShell?: boolean; permissionPolicy?: string };
    assert.equal(created3.permissionPolicy, 'trusted');
    assert.equal(created3.allowShell, false, 'omitted allowShell on trusted create must stay false');
    assert.equal(ctx.hostNotices.length, 1);
    assert.deepEqual(ctx.hostNotices[0]!.fields, ['permissionPolicy']);

    // Explicit allowShell:true requires confirmedHighRisk and fires host notice.
    const unconfirmedShell = await ctx.gateway.dispatchInvoke(ctx.ownerMobile, 'remote.botCreate', {
      name: 'Explicit Shell Bot',
      role: 'Shell helper',
      allowShell: true,
    });
    assert.equal(unconfirmedShell.ok, false);
    assert.equal(unconfirmedShell.error.code, 'HIGH_RISK_CONFIRMATION_REQUIRED');

    const confirmedShell = await ctx.gateway.dispatchInvoke(ctx.ownerMobile, 'remote.botCreate', {
      name: 'Explicit Shell Bot',
      role: 'Shell helper',
      allowShell: true,
      confirmedHighRisk: true,
    });
    assert.equal(confirmedShell.ok, true);
    const created4 = confirmedShell.value as { id: string; version: number; allowShell?: boolean };
    assert.equal(created4.allowShell, true);
    assert.equal(ctx.hostNotices.length, 2);
    assert.deepEqual(ctx.hostNotices[1]!.fields, ['allowShell']);

    // Updating an existing BOT while omitting allowShell preserves its persisted allowShell value.
    const preserveTrue = await ctx.gateway.dispatchInvoke(ctx.ownerMobile, 'remote.botUpdate', {
      botId: created4.id,
      expectedVersion: created4.version,
      name: 'Explicit Shell Bot Renamed',
    });
    assert.equal(preserveTrue.ok, true);
    assert.equal((preserveTrue.value as { allowShell?: boolean }).allowShell, true);

    const preserveFalse = await ctx.gateway.dispatchInvoke(ctx.ownerMobile, 'remote.botUpdate', {
      botId: created2.id,
      expectedVersion: created2.version,
      name: 'Default Remote Bot Renamed',
    });
    assert.equal(preserveFalse.ok, true);
    assert.equal((preserveFalse.value as { allowShell?: boolean }).allowShell, false);
  } finally {
    ctx.cleanup();
  }
});

test('A6: remote.flowSave create omitting allowShell never persists allowShell:true or bypasses host elevation settings', async () => {
  const ctx = setupHarness();
  try {
    const baseFlowInput = {
      name: 'Remote Created Flow',
      goal: 'Summarize repo',
      steps: [{ id: 's1', instruction: 'Inspect status', kind: 'instruction', required: true }],
      inputFields: [],
      output: 'Summary',
      completion: 'Done',
    };

    // 1. Disable remote privilege elevation on host.
    ctx.store.put(STORE_TABLES.remote_settings, {
      id: 'remote-mobile',
      version: 1,
      enabled: true,
      allowRemotePrivilegeElevation: false,
    });

    // Omitting allowShell on remote.flowSave create must persist allowShell:false.
    const flowWhenDisabled = await ctx.gateway.dispatchInvoke(ctx.ownerMobile, 'remote.flowSave', baseFlowInput);
    assert.equal(flowWhenDisabled.ok, true);
    const created1 = flowWhenDisabled.value as { id: string; version: number; allowShell?: boolean };
    assert.equal(created1.allowShell, false, 'omitted allowShell on remote.flowSave create must persist false');
    assert.equal(
      ctx.store.get<Item & { allowShell?: boolean }>(STORE_TABLES.flows, created1.id)?.allowShell,
      false,
      'persisted Flow record must have allowShell:false',
    );
    assert.equal(ctx.hostNotices.length, 0);

    // Explicit allowShell:true is blocked when host elevation is disabled.
    const blockedExplicit = await ctx.gateway.dispatchInvoke(ctx.ownerMobile, 'remote.flowSave', {
      ...baseFlowInput,
      name: 'Blocked Shell Flow',
      allowShell: true,
      confirmedHighRisk: true,
    });
    assert.equal(blockedExplicit.ok, false);
    assert.equal(blockedExplicit.error.code, 'REMOTE_PRIVILEGE_REQUIRED');
    assert.equal(blockedExplicit.error.details?.reason, 'HOST_REMOTE_ELEVATION_DISABLED');

    // 2. Re-enable remote privilege elevation on host.
    ctx.store.put(STORE_TABLES.remote_settings, {
      id: 'remote-mobile',
      version: 2,
      enabled: true,
      allowRemotePrivilegeElevation: true,
    });

    // Omitting allowShell without confirmedHighRisk must persist allowShell:false.
    const flowDefault = await ctx.gateway.dispatchInvoke(ctx.ownerMobile, 'remote.flowSave', {
      ...baseFlowInput,
      name: 'Default Remote Flow',
    });
    assert.equal(flowDefault.ok, true);
    const created2 = flowDefault.value as { id: string; version: number; allowShell?: boolean };
    assert.equal(created2.allowShell, false);
    assert.equal(ctx.hostNotices.length, 0);

    // Explicit allowShell:true requires confirmedHighRisk and triggers host notice.
    const unconfirmedFlow = await ctx.gateway.dispatchInvoke(ctx.ownerMobile, 'remote.flowSave', {
      ...baseFlowInput,
      name: 'Shell Flow',
      allowShell: true,
    });
    assert.equal(unconfirmedFlow.ok, false);
    assert.equal(unconfirmedFlow.error.code, 'HIGH_RISK_CONFIRMATION_REQUIRED');

    const confirmedFlow = await ctx.gateway.dispatchInvoke(ctx.ownerMobile, 'remote.flowSave', {
      ...baseFlowInput,
      name: 'Shell Flow',
      allowShell: true,
      confirmedHighRisk: true,
    });
    assert.equal(confirmedFlow.ok, true);
    const created3 = confirmedFlow.value as { id: string; version: number; allowShell?: boolean };
    assert.equal(created3.allowShell, true);
    assert.equal(ctx.hostNotices.length, 1);
    assert.deepEqual(ctx.hostNotices[0]!.fields, ['allowShell']);

    // Updating an existing Flow while omitting allowShell preserves its persisted allowShell state.
    const preserveTrue = await ctx.gateway.dispatchInvoke(ctx.ownerMobile, 'remote.flowSave', {
      ...baseFlowInput,
      id: created3.id,
      expectedVersion: created3.version,
      name: 'Shell Flow Renamed',
    });
    assert.equal(preserveTrue.ok, true);
    assert.equal((preserveTrue.value as { allowShell?: boolean }).allowShell, true);

    const preserveFalse = await ctx.gateway.dispatchInvoke(ctx.ownerMobile, 'remote.flowSave', {
      ...baseFlowInput,
      id: created2.id,
      expectedVersion: created2.version,
      name: 'Default Remote Flow Renamed',
    });
    assert.equal(preserveFalse.ok, true);
    assert.equal((preserveFalse.value as { allowShell?: boolean }).allowShell, false);
  } finally {
    ctx.cleanup();
  }
});

test('A6: evaluateRemoteGuardrail normalizes omitted allowShell to false on create without mutating updates', () => {
  const ctx = setupHarness();
  try {
    const ownerPolicy = buildPresetPrincipalPolicy('owner', OWNER_PRINCIPAL_ID, 'Owner', 1, 1);
    const botCreateCheck = evaluateRemoteGuardrail(
      ctx.store,
      'remote.botCreate',
      { name: 'Helper', role: 'Assist' },
      ctx.ownerMobile,
      ownerPolicy,
    );
    assert.equal(botCreateCheck.allowed, true);
    if (botCreateCheck.allowed) {
      assert.equal(botCreateCheck.normalizedInput.allowShell, false);
    }

    const flowCreateCheck = evaluateRemoteGuardrail(
      ctx.store,
      'remote.flowSave',
      { name: 'Flow', goal: 'Run', steps: [] },
      ctx.ownerMobile,
      ownerPolicy,
    );
    assert.equal(flowCreateCheck.allowed, true);
    if (flowCreateCheck.allowed) {
      assert.equal(flowCreateCheck.normalizedInput.allowShell, false);
    }

    // Existing Flow update omitting allowShell must NOT inject allowShell:false.
    ctx.store.put(STORE_TABLES.flows, {
      id: 'flow-existing-shell',
      version: 1,
      name: 'Existing',
      allowShell: true,
    });
    const flowUpdateCheck = evaluateRemoteGuardrail(
      ctx.store,
      'remote.flowSave',
      { id: 'flow-existing-shell', name: 'Existing Renamed', goal: 'Run', steps: [] },
      ctx.ownerMobile,
      ownerPolicy,
    );
    assert.equal(flowUpdateCheck.allowed, true);
    if (flowUpdateCheck.allowed) {
      assert.equal(Object.hasOwn(flowUpdateCheck.normalizedInput, 'allowShell'), false);
    }
  } finally {
    ctx.cleanup();
  }
});
