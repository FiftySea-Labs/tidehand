import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Data, type Models, type Run } from '../../shared/host';
import {
  buildPresetPrincipalPolicy,
  createRemoteAclStore,
  OWNER_PRINCIPAL_ID,
  principalSecurityDigest,
  resolveEffectiveRunPolicy,
  type PrincipalAclPolicy,
} from '../remote/acl';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { captureApprovalSecuritySnapshot, hasPolicyTightenedSince } from '../tools/approval-service';
import { createDomains } from './index';

function createHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-principal-stamp-'));
  const dataDir = join(dir, 'data');
  const wsDir = join(dir, 'workspace');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(wsDir, { recursive: true });
  const store = openWorkspace(dataDir);
  const aclStore = createRemoteAclStore(store);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dataDir, aclStore });

  let modelImpl: Models['execute'] = async () => ({ text: 'OK' });
  const models: Models = {
    handlers: {},
    execute: (execution) => modelImpl(execution),
  };
  runtime.configure(domains, models);
  runtime.resume();

  async function waitTerminal(runId: string, timeoutMs = 5_000): Promise<Run> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const current = runtime.runs.get(runId);
      if (current && ['succeeded', 'failed', 'cancelled', 'interrupted', 'partial'].includes(current.status)) {
        return current;
      }
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    throw new Error(`Timed out waiting for run ${runId}`);
  }

  return {
    dir,
    wsDir,
    store,
    aclStore,
    runtime,
    domains,
    setModel(next: Models['execute']) {
      modelImpl = next;
    },
    waitTerminal,
    async cleanup() {
      await runtime.shutdown();
      await domains.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('AC-1: principalSecurityDigest ignores cosmetic metadata and detects every authorization-effective field change', () => {
  assert.equal(principalSecurityDigest(undefined), undefined);

  const ownerV1 = buildPresetPrincipalPolicy('owner', OWNER_PRINCIPAL_ID, 'Owner', 1000, 1);
  const ownerV2: PrincipalAclPolicy = {
    ...ownerV1,
    version: 5,
    displayName: 'Alex',
    notifications: {
      receiveOwnRunResults: false,
      receiveAuthorizedFlowResults: false,
      receiveApprovals: false,
    },
    groups: { defaultMode: 'chat_shared', grants: {} },
    quota: {},
    createdAt: 2000,
    updatedAt: 9999,
  };
  assert.equal(
    principalSecurityDigest(ownerV1),
    principalSecurityDigest(ownerV2),
    'Cosmetic owner edits (version, displayName, notifications, timestamps, equivalent default groups/empty quota) must produce identical digests',
  );

  const memberBase: PrincipalAclPolicy = {
    ...buildPresetPrincipalPolicy('family', 'member:alice', 'Alice', 1000, 1),
    bots: {
      defaultMode: 'none',
      grants: { 'bot-b': 'chat_shared', 'bot-a': 'read_only', 'bot-c': 'none' },
      canCreateDedicatedBot: true,
      maxDedicatedBots: 2,
    },
  };
  const memberCosmetic: PrincipalAclPolicy = {
    ...memberBase,
    version: 9,
    displayName: 'Alice Renamed',
    bots: {
      ...memberBase.bots,
      // Reordered keys and omitted explicit 'none' entry must hash identically.
      grants: { 'bot-a': 'read_only', 'bot-b': 'chat_shared' },
    },
    notifications: {
      receiveOwnRunResults: false,
      receiveAuthorizedFlowResults: true,
      receiveApprovals: false,
    },
    updatedAt: 5000,
  };
  const baseDigest = principalSecurityDigest(memberBase);
  assert.equal(principalSecurityDigest(memberCosmetic), baseDigest);

  // Every security-effective mutation must change the digest.
  const mutations: Array<[string, PrincipalAclPolicy]> = [
    ['id', { ...memberBase, id: 'member:bob' }],
    ['preset', { ...memberBase, preset: 'viewer' }],
    ['bots.defaultMode', { ...memberBase, bots: { ...memberBase.bots, defaultMode: 'read_only' } }],
    ['bots.grants', { ...memberBase, bots: { ...memberBase.bots, grants: { 'bot-a': 'read_only' } } }],
    ['bots.canCreateDedicatedBot', { ...memberBase, bots: { ...memberBase.bots, canCreateDedicatedBot: false } }],
    ['bots.maxDedicatedBots', { ...memberBase, bots: { ...memberBase.bots, maxDedicatedBots: 1 } }],
    ['groups.defaultMode', { ...memberBase, groups: { defaultMode: 'read_only', grants: {} } }],
    ['groups.grants', { ...memberBase, groups: { defaultMode: 'none', grants: { 'grp-1': 'chat_shared' } } }],
    ['flows.defaultMode', { ...memberBase, flows: { ...memberBase.flows, defaultMode: 'run' } }],
    ['flows.grants', { ...memberBase, flows: { ...memberBase.flows, grants: { 'flow-1': 'run' } } }],
    ['flows.canToggleSchedules', { ...memberBase, flows: { ...memberBase.flows, canToggleSchedules: true } }],
    [
      'capabilities.approvalAuthority',
      { ...memberBase, capabilities: { ...memberBase.capabilities, approvalAuthority: 'none' } },
    ],
    [
      'capabilities.workspaceBrowseAndDiff',
      {
        ...memberBase,
        capabilities: {
          ...memberBase.capabilities,
          workspaceBrowseAndDiff: !memberBase.capabilities.workspaceBrowseAndDiff,
        },
      },
    ],
    [
      'capabilities.workspaceApplyUndo',
      {
        ...memberBase,
        capabilities: {
          ...memberBase.capabilities,
          workspaceApplyUndo: !memberBase.capabilities.workspaceApplyUndo,
        },
      },
    ],
    [
      'capabilities.artifactDownload',
      {
        ...memberBase,
        capabilities: {
          ...memberBase.capabilities,
          artifactDownload: !memberBase.capabilities.artifactDownload,
        },
      },
    ],
    [
      'capabilities.attachmentUpload',
      {
        ...memberBase,
        capabilities: {
          ...memberBase.capabilities,
          attachmentUpload: !memberBase.capabilities.attachmentUpload,
        },
      },
    ],
    [
      'capabilities.canSelectBotModel',
      {
        ...memberBase,
        capabilities: {
          ...memberBase.capabilities,
          canSelectBotModel: !memberBase.capabilities.canSelectBotModel,
        },
      },
    ],
    [
      'capabilities.memoryAccess',
      { ...memberBase, capabilities: { ...memberBase.capabilities, memoryAccess: 'none' } },
    ],
    [
      'capabilities.allowHostMcpAndCua',
      { ...memberBase, capabilities: { ...memberBase.capabilities, allowHostMcpAndCua: true } },
    ],
    ['quota.dailyTokenLimit', { ...memberBase, quota: { dailyTokenLimit: 100_000 } }],
    ['quota.monthlyUsdSoftCap', { ...memberBase, quota: { monthlyUsdSoftCap: 10 } }],
    ['quota.monthlyUsdHardCap', { ...memberBase, quota: { monthlyUsdHardCap: 20 } }],
  ];
  for (const [label, mutated] of mutations) {
    assert.notEqual(
      principalSecurityDigest(mutated),
      baseDigest,
      `Mutating security-effective field "${label}" must change principalSecurityDigest`,
    );
  }

  // Explicit 'none' deny overrides MUST change the digest when defaultMode !== 'none',
  // while redundant entries matching defaultMode must normalize to the same digest.
  const openDefaultsBase: PrincipalAclPolicy = {
    ...memberBase,
    bots: { ...memberBase.bots, defaultMode: 'chat_shared', grants: {} },
    groups: { defaultMode: 'chat_shared', grants: {} },
    flows: { ...memberBase.flows, defaultMode: 'view_results', grants: {} },
  };
  const openDefaultsDigest = principalSecurityDigest(openDefaultsBase);
  assert.equal(
    principalSecurityDigest({
      ...openDefaultsBase,
      bots: { ...openDefaultsBase.bots, grants: { 'bot-redundant': 'chat_shared' } },
      groups: { defaultMode: 'chat_shared', grants: { 'grp-redundant': 'chat_shared' } },
      flows: { ...openDefaultsBase.flows, grants: { 'flow-redundant': 'view_results' } },
    }),
    openDefaultsDigest,
    'Redundant grants matching defaultMode must hash identically to empty grants',
  );
  assert.notEqual(
    principalSecurityDigest({
      ...openDefaultsBase,
      bots: { ...openDefaultsBase.bots, grants: { 'bot-secret': 'none' } },
    }),
    openDefaultsDigest,
    'Explicit bot none deny override under non-none defaultMode must change digest',
  );
  assert.notEqual(
    principalSecurityDigest({
      ...openDefaultsBase,
      groups: { defaultMode: 'chat_shared', grants: { 'grp-secret': 'none' } },
    }),
    openDefaultsDigest,
    'Explicit group none deny override under non-none defaultMode must change digest',
  );
  assert.notEqual(
    principalSecurityDigest({
      ...openDefaultsBase,
      flows: { ...openDefaultsBase.flows, grants: { 'flow-secret': 'none' } },
    }),
    openDefaultsDigest,
    'Explicit flow none deny override under non-none defaultMode must change digest',
  );

  // Project grant scopes (`excludedSubdirs` + `conversationMode`) must be canonically hashed.
  const projectMemberBase: PrincipalAclPolicy = {
    ...memberBase,
    projects: {
      defaultMode: 'none',
      grants: { 'prj-1': 'collaborate' },
      scopes: {
        'prj-1': {
          excludedSubdirs: ['05-Journal', '04-Research/private'],
          conversationMode: 'isolated',
        },
      },
    },
  };
  const projectMemberDigest = principalSecurityDigest(projectMemberBase);

  // Equivalent canonical forms (reordered excludedSubdirs, explicit default scope on another granted project,
  // or stale scope on an ungranted project) must produce the exact same digest.
  const projectMemberEquivalent: PrincipalAclPolicy = {
    ...projectMemberBase,
    projects: {
      defaultMode: 'none',
      grants: { 'prj-1': 'collaborate' },
      scopes: {
        'prj-1': {
          excludedSubdirs: ['04-Research/private/', '05-Journal'],
          conversationMode: 'isolated',
        },
        'prj-ungranted': {
          excludedSubdirs: ['secret'],
          conversationMode: 'shared',
        },
      },
    },
  };
  assert.equal(
    principalSecurityDigest(projectMemberEquivalent),
    projectMemberDigest,
    'Reordered excludedSubdirs and stale ungranted project scopes must normalize to identical digest',
  );

  // Default scope `{ conversationMode: 'isolated', excludedSubdirs: [] }` equals omitted scope.
  const prjNoScope: PrincipalAclPolicy = {
    ...memberBase,
    projects: { defaultMode: 'none', grants: { 'prj-1': 'view_only' } },
  };
  const prjDefaultScope: PrincipalAclPolicy = {
    ...memberBase,
    projects: {
      defaultMode: 'none',
      grants: { 'prj-1': 'view_only' },
      scopes: { 'prj-1': { conversationMode: 'isolated', excludedSubdirs: [] } },
    },
  };
  assert.equal(
    principalSecurityDigest(prjDefaultScope),
    principalSecurityDigest(prjNoScope),
    'Explicit default project scope must hash identically to omitted scope',
  );

  // Mutating `excludedSubdirs` or `conversationMode` MUST change the digest.
  assert.notEqual(
    principalSecurityDigest({
      ...projectMemberBase,
      projects: {
        ...projectMemberBase.projects!,
        scopes: {
          'prj-1': { excludedSubdirs: ['05-Journal'], conversationMode: 'isolated' },
        },
      },
    }),
    projectMemberDigest,
    'Removing an excludedSubdir entry must change principalSecurityDigest',
  );
  assert.notEqual(
    principalSecurityDigest({
      ...projectMemberBase,
      projects: {
        ...projectMemberBase.projects!,
        scopes: {
          'prj-1': {
            excludedSubdirs: ['05-Journal', '04-Research/private', 'Tax-2026'],
            conversationMode: 'isolated',
          },
        },
      },
    }),
    projectMemberDigest,
    'Adding an excludedSubdir entry must change principalSecurityDigest',
  );
  assert.notEqual(
    principalSecurityDigest({
      ...projectMemberBase,
      projects: {
        ...projectMemberBase.projects!,
        scopes: {
          'prj-1': {
            excludedSubdirs: ['05-Journal', '04-Research/private'],
            conversationMode: 'shared',
          },
        },
      },
    }),
    projectMemberDigest,
    'Toggling project conversationMode isolated -> shared must change principalSecurityDigest',
  );
});

test('AC-2 & AC-3: mid-run profile.save, remote.savePrincipal rename, and app_settings_update(user_profile) do not trigger TOOL_GRANT_CHANGED', async () => {
  const h = createHarness();
  try {
    // Ensure owner principal exists before the run starts (v1).
    const initialOwner = h.aclStore.ensureOwnerPrincipal();
    assert.equal(initialOwner.version, 1);

    const bot = (await h.domains.handlers['bots.save']!({
      name: 'Work Partner',
      role: 'Assistant',
      workspacePath: h.wsDir,
      permissionPolicy: 'trusted',
    })) as { id: string };
    const targetBot = (await h.domains.handlers['bots.save']!({
      name: 'Coordinator Bot',
      role: 'Coordinator',
      workspacePath: h.wsDir,
      permissionPolicy: 'workspace_auto',
    })) as { id: string };

    let createdScheduleId = '';
    let listedAfterSettingsUpdate = 0;

    h.setModel(async (execution) => {
      // 1. User saves displayName in Settings -> General -> About Me mid-run (bumps owner principal v1 -> v2).
      const savedProfile1 = (await h.domains.handlers['profile.save']!({ displayName: 'Alex' })) as {
        version: number;
      };
      const ownerAfterProfileSave = h.aclStore.resolvePolicy(OWNER_PRINCIPAL_ID);
      assert.equal(ownerAfterProfileSave.version, 2);
      assert.equal(ownerAfterProfileSave.displayName, 'Alex');

      // 2. Subsequent cross-BOT schedule_create (with another displayName save while awaiting approval)
      // must pass both precheck validatePrepared and post-approval TOCTOU check.
      const origAsk = execution.ask;
      let approvalPrompted = false;
      execution.ask = async () => {
        approvalPrompted = true;
        await h.domains.handlers['profile.save']!({
          displayName: 'Alex-mid-approval',
          expectedVersion: savedProfile1.version,
        });
        return { decision: 'allow' };
      };
      const created = (await execution.callTool('att-1', 'call-sched-1', 'schedule_create', {
        name: 'Daily Notion Digest',
        mode: 'bot',
        targetBotId: targetBot.id,
        bindToCurrentSession: false,
        frequency: 'daily',
        time: '22:00',
        timeZone: 'Asia/Shanghai',
        instruction: 'Organize daily memory and workspace notes in Notion',
        silentByDefault: true,
      })) as { scheduleId?: string; id?: string };
      execution.ask = origAsk;
      assert.equal(approvalPrompted, true, 'Cross-BOT schedule_create should prompt owner approval');
      createdScheduleId = String(created.scheduleId ?? created.id ?? '');
      assert.ok(createdScheduleId, 'cross-BOT schedule_create should succeed after mid-run profile.save');

      // 3. Owner renames principal via remote.savePrincipal (bumps owner principal v3 -> v4).
      h.aclStore.savePrincipal({
        id: OWNER_PRINCIPAL_ID,
        preset: 'owner',
        displayName: 'Alex Chen',
      });
      assert.equal(h.aclStore.resolvePolicy(OWNER_PRINCIPAL_ID).version, 4);

      // 4. BOT itself updates user_profile displayName via app_settings_update (bumps owner principal v4 -> v5).
      await execution.callTool('att-1', 'call-profile-tool', 'tool_call', {
        name: 'app_settings_update',
        arguments: {
          section: 'user_profile',
          patch: { displayName: 'Alex C' },
        },
      });
      assert.equal(h.aclStore.resolvePolicy(OWNER_PRINCIPAL_ID).version, 5);

      // 5. Subsequent tool calls in the same turn must NOT self-brick.
      const botsRes = (await execution.callTool('att-1', 'call-list-bots', 'tool_call', {
        name: 'list_bots',
        arguments: { limit: 10 },
      })) as { bots?: Array<{ id: string }> };
      listedAfterSettingsUpdate = botsRes.bots?.length ?? 0;

      return { text: 'All steps completed cleanly.' };
    });

    const sent = (await h.domains.handlers['conversations.send']!({
      botId: bot.id,
      requestId: 'req-owner-rename-mid-run',
      text: 'Create schedule and verify tools',
    })) as { runId: string };

    const settled = await h.waitTerminal(sent.runId);
    assert.equal(settled.status, 'succeeded', `Run failed: ${settled.error} (${JSON.stringify(settled.steps)})`);
    assert.ok(createdScheduleId);
    assert.equal(listedAfterSettingsUpdate, 2);
    assert.equal(
      (settled.steps ?? []).some((s) => s.error === 'TOOL_GRANT_CHANGED'),
      false,
      'No tool step should fail with TOOL_GRANT_CHANGED on cosmetic owner rename',
    );
  } finally {
    await h.cleanup();
  }
});

test('AC-2 (cold start): first-time owner profile.save when remote_principals[owner] did not exist yet does not trigger TOOL_GRANT_CHANGED', async () => {
  const h = createHarness();
  try {
    // Do NOT call ensureOwnerPrincipal() beforehand: the run starts with ephemeral default owner policy.
    assert.equal(h.aclStore.getPrincipal(OWNER_PRINCIPAL_ID), undefined);

    const bot = (await h.domains.handlers['bots.save']!({
      name: 'Cold Start Bot',
      role: 'Assistant',
      workspacePath: h.wsDir,
      permissionPolicy: 'workspace_auto',
    })) as { id: string };

    let listedCount = 0;
    h.setModel(async (execution) => {
      // First-time profile.save persists remote_principals['owner'] for the first time mid-run.
      await h.domains.handlers['profile.save']!({ displayName: 'Alex' });
      const persistedOwner = h.aclStore.getPrincipal(OWNER_PRINCIPAL_ID);
      assert.ok(persistedOwner, 'profile.save should persist owner principal on cold start');
      assert.equal(persistedOwner.displayName, 'Alex');

      const res = (await execution.callTool('att-cold', 'call-list-cold', 'tool_call', {
        name: 'list_bots',
        arguments: { limit: 10 },
      })) as { bots?: Array<{ id: string }> };
      listedCount = res.bots?.length ?? 0;
      return { text: 'Cold start ok' };
    });

    const sent = (await h.domains.handlers['conversations.send']!({
      botId: bot.id,
      requestId: 'req-owner-cold-start',
      text: 'Verify cold start profile save',
    })) as { runId: string };

    const settled = await h.waitTerminal(sent.runId);
    assert.equal(settled.status, 'succeeded', `Run failed: ${settled.error} (${JSON.stringify(settled.steps)})`);
    assert.equal(listedCount, 1);
    assert.equal(
      (settled.steps ?? []).some((s) => s.error === 'TOOL_GRANT_CHANGED'),
      false,
    );
  } finally {
    await h.cleanup();
  }
});

test('AC-4: non-owner cosmetic edit allows mid-run tools, while real ACL grant tightening fails closed with principal_acl_changed reason & errorDetail', async () => {
  const h = createHarness();
  try {
    const bot = (await h.domains.handlers['bots.save']!({
      name: 'Shared Helper',
      role: 'Helper',
      workspacePath: h.wsDir,
      permissionPolicy: 'workspace_auto',
    })) as { id: string };

    const member = h.aclStore.savePrincipal({
      displayName: 'Family Member',
      preset: 'family',
      bots: { defaultMode: 'none', grants: { [bot.id]: 'chat_shared' } },
    });

    let caughtError: unknown;

    h.setModel(async (execution) => {
      // 1. Cosmetic rename + notification toggle on member principal (bumps version v1 -> v2).
      h.aclStore.savePrincipal({
        id: member.id,
        preset: member.preset,
        displayName: 'Family Member Renamed',
        notifications: {
          receiveOwnRunResults: false,
          receiveAuthorizedFlowResults: false,
          receiveApprovals: false,
        },
      });
      assert.equal(h.aclStore.resolvePolicy(member.id).version, 2);

      // Tool call must still succeed because no ACL permission changed.
      const listed = (await execution.callTool('att-m', 'call-list-ok', 'list_files', {
        directory: '.',
      })) as { entries?: unknown[] };
      assert.ok(Array.isArray(listed.entries));

      // 2. Real ACL tightening: revoke bot grant mid-run (bumps version v2 -> v3 AND changes security digest).
      h.aclStore.savePrincipal({
        id: member.id,
        preset: member.preset,
        displayName: 'Family Member Renamed',
        bots: { defaultMode: 'none', grants: {} },
      });

      // Next tool call MUST immediately fail closed with TOOL_GRANT_CHANGED + reason: 'principal_acl_changed'.
      try {
        await execution.callTool('att-m', 'call-list-blocked', 'list_files', {
          directory: '.',
        });
      } catch (err) {
        caughtError = err;
      }

      return { text: 'Handled ACL drift.' };
    });

    const sent = (await h.domains.handlers['conversations.send']!({
      botId: bot.id,
      requestId: 'req-member-acl-drift',
      text: 'Check workspace files',
      origin: { principalId: member.id } as Data,
    })) as { runId: string };

    const settled = await h.waitTerminal(sent.runId);
    assert.equal(settled.status, 'succeeded', `Run failed: ${settled.error} (${JSON.stringify(settled.steps)})`);
    assert.ok(caughtError instanceof HostError, 'Expected HostError on real ACL grant revocation');
    assert.equal(caughtError.code, 'TOOL_GRANT_CHANGED');
    assert.equal(caughtError.details?.reason, 'principal_acl_changed');

    const failedPrecheck = (settled.steps ?? []).find(
      (s) => s.id === 'precheck:att-m:call-list-blocked' && s.status === 'failed',
    );
    assert.ok(failedPrecheck, 'Precheck failure should record a failed RunStep');
    assert.equal(failedPrecheck.error, 'TOOL_GRANT_CHANGED');
    assert.equal(failedPrecheck.errorDetail, 'principal_acl_changed');
  } finally {
    await h.cleanup();
  }
});

test('AC-5: approval TOCTOU guard ignores cosmetic displayName/notification edits and catches real ACL changes', async () => {
  const h = createHarness();
  try {
    const bot = (await h.domains.handlers['bots.save']!({
      name: 'Approval Bot',
      role: 'Bot',
      workspacePath: h.wsDir,
      permissionPolicy: 'ask',
    })) as { id: string };

    const ownerRun: Run = {
      id: 'run-owner-toctou',
      version: 1,
      status: 'running',
      lastSeq: 0,
      createdAt: Date.now(),
      text: '',
      request: {
        requestId: 'req-owner-toctou',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: bot.id },
        target: {},
        input: { text: 'test' },
      },
    };
    const resolvePolicy = (run: Run) => resolveEffectiveRunPolicy(h.aclStore, run);

    const ownerSnap = captureApprovalSecuritySnapshot(h.store, ownerRun, resolvePolicy);
    assert.ok(ownerSnap?.aclSecurityDigest);

    // Owner saves displayName while approval is waiting -> must NOT report tightened.
    await h.domains.handlers['profile.save']!({ displayName: 'Alex' });
    assert.equal(hasPolicyTightenedSince(h.store, ownerRun, ownerSnap, resolvePolicy), false);

    // Non-owner member approval TOCTOU check.
    const member = h.aclStore.savePrincipal({
      displayName: 'Bob',
      preset: 'family',
      bots: { defaultMode: 'none', grants: { [bot.id]: 'chat_shared' } },
    });
    const memberRun: Run = {
      ...ownerRun,
      id: 'run-member-toctou',
      request: {
        ...ownerRun.request,
        requestId: 'req-member-toctou',
        origin: { principalId: member.id },
      },
    };
    const memberSnap = captureApprovalSecuritySnapshot(h.store, memberRun, resolvePolicy);

    // Cosmetic rename + notifications edit -> must NOT report tightened.
    h.aclStore.savePrincipal({
      id: member.id,
      preset: member.preset,
      displayName: 'Bob Jr',
      notifications: { receiveOwnRunResults: false },
    });
    assert.equal(hasPolicyTightenedSince(h.store, memberRun, memberSnap, resolvePolicy), false);

    // Real capability tightening -> MUST report tightened.
    h.aclStore.savePrincipal({
      id: member.id,
      preset: member.preset,
      displayName: 'Bob Jr',
      capabilities: { attachmentUpload: false },
    });
    assert.equal(hasPolicyTightenedSince(h.store, memberRun, memberSnap, resolvePolicy), true);
  } finally {
    await h.cleanup();
  }
});
