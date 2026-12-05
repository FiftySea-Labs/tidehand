import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { UnifiedInboxSnapshot } from '@tidehand/remote-protocol';
import { HostError, type Data, type HostResponse } from '../../shared/host';
import { createDomains } from '../domains';
import { createUnifiedInbox } from '../domains/inbox';
import { createRuntime } from '../runtime/runs';
import { createScheduler } from '../schedules';
import { openWorkspace } from '../storage/sqlite';
import { createRemoteAclStore } from './acl';
import { createRemoteGateway, type RemoteDeviceContext } from './gateway';

function setupRemoteRetroHost() {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-remote-retro-'));
  const store = openWorkspace(dir);
  const runtime = createRuntime(store);
  const aclStore = createRemoteAclStore(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir, aclStore });
  const scheduler = createScheduler(store, runtime, domains);
  const unifiedInbox = createUnifiedInbox({ store });

  const handlers: Record<string, (input: Data) => unknown> = {
    ...runtime.handlers,
    ...domains.handlers,
    ...scheduler.handlers,
    ...unifiedInbox.handlers,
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
    getHostIdentity: async () => ({ hostId: 'host_retro', hostName: 'Retro Mac' }),
    isEnabled: () => true,
    invokeHostAction,
    readAttachmentBytes: (attachmentId, owner) => domains.readAttachmentBytes(attachmentId, owner),
  });

  const ownerDevice: RemoteDeviceContext = {
    deviceId: 'dev_owner',
    deviceName: 'Owner iPhone',
    platform: 'ios',
    principalId: 'owner',
    capabilities: new Set(['mobile-manage-v1', 'unified-inbox-v1']),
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

test('Remote Gateway Phase 3: Owner end-to-end retrospective apply/undo/rollback/handoff + non-owner ACL isolation', async () => {
  const ctx = setupRemoteRetroHost();
  try {
    const flow = ctx.domains.handlers['flows.save']!({
      name: 'Daily Market Digest',
      goal: 'Fetch and publish items in batches',
      output: 'Markdown summary',
      steps: [
        {
          id: 's1',
          title: 'Write batch',
          kind: 'instruction',
          instruction: 'Write items including invalid field.',
          required: true,
        },
      ],
    }) as { id: string; version: number };

    const bot = ctx.domains.handlers['bots.save']!({
      name: 'Research Assistant',
      instructions: 'Help improve workflows.',
    }) as { id: string };

    // Create a non-owner family principal with `run` grant on the Flow to prove flow_optimization stays strictly owner-only.
    const guestPolicy = ctx.aclStore.savePrincipal({
      displayName: 'Family Member',
      preset: 'family',
      flows: { defaultMode: 'none', grants: { [flow.id]: 'run' } },
    });
    const guestDevice: RemoteDeviceContext = {
      deviceId: 'dev_guest',
      deviceName: 'Guest iPad',
      platform: 'ios',
      principalId: guestPolicy.id,
      capabilities: new Set(['mobile-manage-v1', 'unified-inbox-v1']),
    };

    const now = Date.now();
    ctx.store.put('flow_optimization_suggestions', {
      id: 'fsug_remote_1',
      version: 1,
      flowId: flow.id,
      flowName: 'Daily Market Digest',
      baseFlowVersion: flow.version,
      status: 'pending',
      triggerReason: 'consecutive_failures',
      failureSignature: 'sig-remote-1',
      analyzedRunIds: ['run-r1', 'run-r2'],
      failureCount: 2,
      windowSize: 2,
      rootCauseCategory: 'definition_design',
      confidence: 'high',
      title: 'Enable repeatable on step s1',
      summary: 'Step s1 hit single-execution guard twice.',
      recommendations: [{ title: 'Enable repeatable', detail: 'Allow batch writes', actionHint: 'apply_patch' }],
      proposedPatch: {
        summary: 'Enable repeatable on s1',
        ops: [
          { op: 'update', stepId: 's1', patch: { repeatable: true, instruction: 'Write items in clean batches.' } },
        ],
        diffItems: [
          {
            scope: 'step',
            targetId: 's1',
            targetLabel: 's1 (Write batch)',
            field: 'repeatable',
            kind: 'added',
            afterSummary: 'true',
          },
        ],
        changedCount: 1,
      },
      createdAt: now - 10_000,
      updatedAt: now - 10_000,
      expiresAt: now + 86_400_000,
    });

    // Seed a failed run on v1 so we can also assert `failed_flow_run.payload` strips owner optimizationTitle for non-owners.
    ctx.store.put('runs', {
      id: 'run-r1',
      status: 'failed',
      lastSeq: 1,
      createdAt: now - 30_000,
      startedAt: now - 30_000,
      endedAt: now - 25_000,
      text: '',
      error: 'FLOW_STEP_ALREADY_STARTED',
      request: {
        requestId: 'req-r1',
        trigger: 'schedule',
        executor: { kind: 'flow', id: flow.id },
        target: { flowId: flow.id },
      },
      result: { definitionVersion: flow.version },
    });

    // 1. Owner sees flow_optimization in suggest group without inflating actionable count
    const ownerSnapRes = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'inbox.snapshot', {});
    assert.equal(ownerSnapRes.ok, true);
    const ownerSnap = ownerSnapRes.ok ? (ownerSnapRes.value as UnifiedInboxSnapshot) : null;
    const ownerOpt = ownerSnap?.items.find((item) => item.kind === 'flow_optimization');
    assert.ok(ownerOpt, 'Owner should see pending flow_optimization over remote RPC');
    assert.equal(ownerOpt.group, 'suggest');
    assert.deepEqual(ownerOpt.batchActions, ['dismiss']);
    assert.equal(
      ownerSnap?.counts.actionable,
      1,
      'Only failed_flow_run counts as actionable; suggest does not inflate',
    );
    const ownerFailed = ownerSnap?.items.find((item) => item.kind === 'failed_flow_run' && item.entity.id === flow.id);
    assert.equal(ownerFailed?.payload.optimizationSuggestionId, 'fsug_remote_1');

    // 2. Non-owner is completely isolated from flow_optimization in inbox.snapshot & failed_flow_run cross-link fields
    const guestSnapRes = await ctx.gateway.dispatchInvoke(guestDevice, 'inbox.snapshot', {});
    assert.equal(guestSnapRes.ok, true);
    const guestSnap = guestSnapRes.ok ? (guestSnapRes.value as UnifiedInboxSnapshot) : null;
    assert.equal(
      guestSnap?.items.some((item) => item.kind === 'flow_optimization'),
      false,
      'Non-owner must never see flow_optimization items',
    );
    const guestFailed = guestSnap?.items.find((item) => item.kind === 'failed_flow_run' && item.entity.id === flow.id);
    assert.ok(guestFailed, 'Non-owner with run grant can still see failed_flow_run');
    assert.equal(guestFailed.payload.optimizationSuggestionId, undefined);
    assert.equal(guestFailed.payload.optimizationTitle, undefined);

    for (const [action, input] of [
      ['flows.retrospective.list', { flowId: flow.id }],
      ['flows.retrospective.apply', { suggestionId: 'fsug_remote_1', expectedFlowVersion: flow.version }],
      ['flows.retrospective.dismiss', { suggestionId: 'fsug_remote_1' }],
      ['flows.rollbackVersion', { flowId: flow.id, targetVersion: 1, expectedVersion: flow.version }],
    ] as const) {
      const denied = await ctx.gateway.dispatchInvoke(guestDevice, action, input as Data);
      assert.equal(denied.ok, false, `Non-owner must be blocked from ${action}`);
      if (!denied.ok) {
        assert.equal(denied.error.code, 'ACL_FORBIDDEN', `Expected ACL_FORBIDDEN on ${action}`);
      }
    }

    // 3. Owner lists & applies over remote gateway -> upgrades flow to v2
    const listedRes = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'flows.retrospective.list', {
      flowId: flow.id,
    });
    assert.equal(listedRes.ok, true);
    const listed = listedRes.ok
      ? (listedRes.value as { items: Array<{ id: string; status: string }>; inFlight: boolean })
      : null;
    assert.equal(listed?.items.length, 1);
    assert.equal(listed?.items[0]?.id, 'fsug_remote_1');
    assert.equal(listed?.inFlight, false);

    const appliedRes = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'flows.retrospective.apply', {
      suggestionId: 'fsug_remote_1',
      expectedFlowVersion: 1,
    });
    assert.equal(appliedRes.ok, true);
    const applied = appliedRes.ok
      ? (appliedRes.value as {
          flow: { version: number; steps: Array<{ id: string; repeatable?: boolean }> };
          undoToken?: string;
        })
      : null;
    assert.equal(applied?.flow.version, 2);
    assert.equal(applied?.flow.steps[0]?.repeatable, true);
    assert.ok(applied?.undoToken);

    // 4. Owner rolls back via flows.retrospective.rollback -> monotonic v3 restoring v1 definition
    const rolledBackRes = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'flows.retrospective.rollback', {
      suggestionId: 'fsug_remote_1',
    });
    assert.equal(rolledBackRes.ok, true);
    const rolledBack = rolledBackRes.ok
      ? (rolledBackRes.value as { flow: { version: number; steps: Array<{ id: string; repeatable?: boolean }> } })
      : null;
    assert.equal(rolledBack?.flow.version, 3);
    assert.equal(rolledBack?.flow.steps[0]?.repeatable, undefined);

    // 5. Owner restores v2 via generic flows.rollbackVersion -> monotonic v4
    const restoredV2Res = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'flows.rollbackVersion', {
      flowId: flow.id,
      targetVersion: 2,
      expectedVersion: 3,
    });
    assert.equal(restoredV2Res.ok, true);
    const restoredV2 = restoredV2Res.ok
      ? (restoredV2Res.value as { version: number; steps: Array<{ id: string; repeatable?: boolean }> })
      : null;
    assert.equal(restoredV2?.version, 4);
    assert.equal(restoredV2?.steps[0]?.repeatable, true);

    // 6. Seed a second suggestion on v4 and verify remote dismiss + undo + handoffToBot
    ctx.store.put('flow_optimization_suggestions', {
      id: 'fsug_remote_2',
      version: 1,
      flowId: flow.id,
      flowName: 'Daily Market Digest',
      baseFlowVersion: 4,
      status: 'pending',
      triggerReason: 'consecutive_failures',
      failureSignature: 'sig-remote-2',
      analyzedRunIds: ['run-r3', 'run-r4'],
      failureCount: 2,
      windowSize: 2,
      rootCauseCategory: 'external_dependency',
      confidence: 'high',
      title: 'Browser sign-in expired',
      summary: 'Please sign in on Desktop.',
      recommendations: [{ title: 'Sign in', detail: 'Re-auth', actionHint: 'open_browser_profile' }],
      repairContext: { browserProfileKey: 'work', browserDomain: 'example.com' },
      createdAt: now,
      updatedAt: now,
      expiresAt: now + 86_400_000,
    });

    const dismissedRes = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'flows.retrospective.dismiss', {
      suggestionId: 'fsug_remote_2',
    });
    assert.equal(dismissedRes.ok, true);
    const dismissed = dismissedRes.ok ? (dismissedRes.value as { undoToken?: string }) : null;
    assert.ok(dismissed?.undoToken);

    const undoneRes = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'flows.retrospective.undo', {
      undoToken: dismissed.undoToken,
    });
    assert.equal(undoneRes.ok, true);
    const undone = undoneRes.ok ? (undoneRes.value as { kind: string }) : null;
    assert.equal(undone?.kind, 'dismiss');

    const handedOffRes = await ctx.gateway.dispatchInvoke(ctx.ownerDevice, 'flows.retrospective.handoffToBot', {
      suggestionId: 'fsug_remote_2',
      botId: bot.id,
      sessionMode: 'new',
    });
    assert.equal(handedOffRes.ok, true);
    const handedOff = handedOffRes.ok ? (handedOffRes.value as { botId: string; sessionId: string }) : null;
    assert.equal(handedOff?.botId, bot.id);
    assert.ok(handedOff?.sessionId);

    // 7. After apply/rollback/handoff, non-owner MUST NOT see any flow_optimization record in inbox.snapshot.resolved!
    const guestResolvedSnapRes = await ctx.gateway.dispatchInvoke(guestDevice, 'inbox.snapshot', {
      includeResolved: true,
    });
    assert.equal(guestResolvedSnapRes.ok, true);
    const guestResolvedSnap = guestResolvedSnapRes.ok ? (guestResolvedSnapRes.value as UnifiedInboxSnapshot) : null;
    assert.equal(
      guestResolvedSnap?.resolved.some((entry) => entry.kind === 'flow_optimization'),
      false,
      'Non-owner must never see owner flow_optimization history or private BOT sessionIds in resolved',
    );
  } finally {
    ctx.cleanup();
  }
});
