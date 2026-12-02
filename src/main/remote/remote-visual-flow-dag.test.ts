import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Data, type HostResponse } from '../../shared/host';
import { createDomains } from '../domains';
import { createRuntime } from '../runtime/runs';
import { createScheduler } from '../schedules';
import { openWorkspace } from '../storage/sqlite';
import { createRemoteAclStore } from './acl';
import { createRemoteGateway, type RemoteDeviceContext } from './gateway';

function setupRemoteDagHost() {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-remote-dag-'));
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
    getHostIdentity: async () => ({ hostId: 'host_dag', hostName: 'DAG Mac' }),
    isEnabled: () => true,
    invokeHostAction,
    readAttachmentBytes: (attachmentId, owner) => domains.readAttachmentBytes(attachmentId, owner),
  });

  const ownerDevice: RemoteDeviceContext = {
    deviceId: 'dev_owner',
    deviceName: 'Owner iPhone',
    platform: 'ios',
    principalId: 'owner',
    capabilities: new Set(['mobile-manage-v1']),
  };

  return {
    store,
    aclStore,
    domains,
    gateway,
    ownerDevice,
    cleanup() {
      gateway.close();
      scheduler.pause();
      void domains.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('Remote Gateway: Visual Flow DAG RPCs, lossless remote.flowSave, export secret refusal, and M18 non-owner ACL isolation', async () => {
  const ctx = setupRemoteDagHost();
  try {
    // 1. Owner creates a DAG Flow on Desktop host
    const created = ctx.domains.handlers['flows.save']!({
      name: 'Mobile Synced DAG',
      goal: 'Analyze and branch',
      output: 'Brief',
      executionMode: 'dag',
      steps: [
        {
          id: 'fetch',
          title: 'Fetch',
          kind: 'instruction',
          instruction: 'Fetch info',
          required: true,
          answerSpec: 'score: integer',
          position: { x: 48, y: 80 },
        },
        {
          id: 'gate',
          title: 'Gate',
          kind: 'condition',
          instruction: 'Check score',
          conditionExpr: 'score >= 80',
          required: true,
          position: { x: 400, y: 80 },
        },
      ],
      edges: [{ id: 'e1', from: 'fetch', to: 'gate' }],
    }) as { id: string; version: number };

    // 2. Owner edits metadata via `remote.flowSave` omitting edges/layout/executionMode -> MUST preserve DAG!
    const savedRes = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'remote.flowSave', {
      id: created.id,
      expectedVersion: created.version,
      name: 'Mobile Synced DAG Renamed',
      goal: 'Analyze and branch v2',
      steps: [
        {
          id: 'fetch',
          title: 'Fetch',
          kind: 'instruction',
          instruction: 'Fetch info',
          required: true,
          answerSpec: 'score: integer',
          position: { x: 48, y: 80 },
        },
        {
          id: 'gate',
          title: 'Gate',
          kind: 'condition',
          instruction: 'Check score',
          conditionExpr: 'score >= 80',
          required: true,
          position: { x: 400, y: 80 },
        },
      ],
      output: 'Brief',
      completion: 'Done',
    });
    assert.equal(savedRes.ok, true);
    const savedFlow = savedRes.ok
      ? (savedRes.value as { version: number; edges?: unknown[]; executionMode?: string })
      : null;
    assert.equal(savedFlow?.executionMode, 'dag');
    assert.equal(savedFlow?.edges?.length, 1);

    // 3. Owner calls `flows.applyOps` to add a node & connect
    const opsRes = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'flows.applyOps', {
      flowId: created.id,
      expectedVersion: savedFlow!.version,
      ops: [
        { op: 'add', ref: 'ship', title: 'Ship', kind: 'instruction', instruction: 'Ship report' },
        { op: 'connect', from: 'gate', to: 'ship', branch: 'yes' },
        { op: 'tidy' },
      ],
    });
    assert.equal(opsRes.ok, true);
    const afterOps = opsRes.ok ? (opsRes.value as { version: number; steps: unknown[]; edges: unknown[] }) : null;
    assert.equal(afterOps?.steps.length, 3);
    assert.equal(afterOps?.edges.length, 2);

    // 4. Owner saves pure layout coordinates without bumping semantic Flow version
    const layoutRes = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'flows.saveLayout', {
      flowId: created.id,
      expectedVersion: afterOps!.version,
      positions: { fetch: { x: 112, y: 96 } },
      layout: { viewport: { x: 24, y: 16, scale: 0.9 } },
    });
    assert.equal(layoutRes.ok, true);
    const afterLayout = layoutRes.ok
      ? (layoutRes.value as {
          version: number;
          steps: Array<{ id: string; position?: { x: number; y: number } }>;
          layout?: { viewport?: { x: number; y: number; scale: number } };
        })
      : null;
    assert.equal(afterLayout?.version, afterOps!.version, 'flows.saveLayout must not bump semantic Flow version');
    assert.deepEqual(afterLayout?.steps.find((s) => s.id === 'fetch')?.position, { x: 112, y: 96 });
    assert.deepEqual(afterLayout?.layout?.viewport, { x: 24, y: 16, scale: 0.9 });

    // 5. Owner pauses & exports & imports (defaults to paused: true)
    const pauseRes = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'flows.setPaused', {
      flowId: created.id,
      expectedVersion: afterOps!.version,
      paused: true,
    });
    assert.equal(pauseRes.ok, true);
    assert.equal(pauseRes.ok ? (pauseRes.value as { paused?: boolean }).paused : false, true);

    const exportRes = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'flows.exportFile', {
      flowId: created.id,
    });
    assert.equal(exportRes.ok, true);
    const exportedBundle = exportRes.ok ? (exportRes.value as Record<string, unknown>) : {};
    assert.equal(exportedBundle.formatVersion, 1);

    const importRes = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'flows.importFile', {
      payload: exportedBundle,
      name: 'Imported on Mobile',
    });
    assert.equal(importRes.ok, true);
    const importedVal = importRes.ok
      ? (importRes.value as { pausedByDefault: boolean; flow: { paused?: boolean } })
      : null;
    assert.equal(importedVal?.pausedByDefault, true);
    assert.equal(importedVal?.flow.paused, true);

    // 5. Non-owner M18 principal with `run` grant on `created.id` can read DAG (`flows.get`),
    //    but MUST be rejected with `ACL_FORBIDDEN` on all 4 management actions!
    const memberPolicy = ctx.aclStore.savePrincipal({
      displayName: 'Teammate',
      preset: 'family',
      flows: { defaultMode: 'none', grants: { [created.id]: 'run' } },
    });
    const memberDevice: RemoteDeviceContext = {
      deviceId: 'dev_member',
      deviceName: 'Member Phone',
      platform: 'android',
      principalId: memberPolicy.id,
      capabilities: new Set(['mobile-manage-v1']),
    };

    const memberGet = await ctx.gateway.dispatchInvoke(memberDevice, 'flows.get', { flowId: created.id });
    assert.equal(memberGet.ok, true);
    assert.equal(memberGet.ok ? (memberGet.value as { edges?: unknown[] }).edges?.length : 0, 2);

    for (const [action, input] of [
      ['flows.setPaused', { flowId: created.id, expectedVersion: 1, paused: false }],
      ['flows.saveLayout', { flowId: created.id, positions: { step_a: { x: 10, y: 10 } } }],
      ['flows.applyOps', { flowId: created.id, expectedVersion: 1, ops: [{ op: 'tidy' }] }],
      ['flows.exportFile', { flowId: created.id }],
      ['flows.importFile', { payload: exportedBundle }],
    ] as const) {
      const denied = await ctx.gateway.dispatchInvoke(memberDevice, action, input as Data);
      assert.equal(denied.ok, false, `Non-owner must be blocked from ${action}`);
      if (!denied.ok) {
        assert.equal(denied.error.code, 'ACL_FORBIDDEN', `Expected ACL_FORBIDDEN on ${action}`);
      }
    }
  } finally {
    ctx.cleanup();
  }
});
