import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Execution, type Item, type Run } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { createMemory } from '../../domains/memory';
import { createProjectsDomain } from '../../domains/projects';
import { executeScheduleTool } from '../../domains/schedule-tools';
import {
  isExecutableSkillCompanion,
  isNonOwnerSkillPermitted,
  isSafeSkillForNonOwner,
  resolveNonOwnerSkillCandidates,
} from '../../domains/skill-safety';
import { executeMemoryOrHistoryTool } from '../../domains/tools/memory-tools';
import { isTrustedOwnerBypass } from '../../policy/trusted-policy';
import { resolveExecutorWorkspace } from '../../policy/workspace-scope';
import { openWorkspace } from '../../storage/sqlite';
import { clonePrincipalWithoutHighRisk } from '../../../renderer/features/settings/principal-acl/acl-drawer-helpers';
import {
  buildPresetPrincipalPolicy,
  canApproveAttention,
  canMutateMemoryRecord,
  canPolicyAccessRunMemory,
  canReadMemoryRecord,
  createRemoteAclEnforcer,
  createRemoteAclStore,
  detectHighRiskCapabilityElevations,
  OWNER_PRINCIPAL_ID,
  principalSecurityDigest,
  projectEffectiveAcl,
} from '../acl';

function createTestStore() {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-family-acl-evo-'));
  const store = openWorkspace(join(dir, 'tidehand.db'));
  return {
    dir,
    store,
    cleanup() {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('collaborator preset, auto 80% soft quota, digest drift, and high-risk elevation audit detection', () => {
  const env = createTestStore();
  try {
    const aclStore = createRemoteAclStore(env.store);

    const collab = aclStore.savePrincipal({
      displayName: 'Partner',
      preset: 'collaborator',
      quota: { monthlyUsdHardCap: 50 },
    });
    assert.equal(collab.preset, 'collaborator');
    assert.equal(collab.bots.canCreateDedicatedBot, true);
    assert.equal(collab.bots.maxDedicatedBots, 3);
    assert.equal(collab.flows.canToggleSchedules, true);
    assert.equal(collab.flows.canManagePersonalSchedules, true);
    assert.equal(collab.flows.maxPersonalSchedules, 10);
    assert.equal(collab.capabilities.approvalAuthority, 'low_risk_self_only');
    assert.equal(collab.capabilities.memoryAccess, 'member_isolated');
    assert.equal(collab.capabilities.skillAccess, 'bound_safe');
    // All high-risk opt-ins stay OFF by default even on collaborator preset.
    assert.equal(collab.capabilities.shellAccess, 'none');
    assert.equal(collab.capabilities.allowTrustedMode, false);
    assert.equal(collab.capabilities.allowOverlayDirect, false);
    assert.equal(collab.capabilities.allowHostUpdates, false);
    assert.equal(collab.capabilities.allowHostMcpAndCua, false);
    assert.equal(collab.capabilities.entityManagement, undefined);
    // Auto-derived 80% monthly soft cap.
    assert.equal(collab.quota?.monthlyUsdHardCap, 50);
    assert.equal(collab.quota?.monthlyUsdSoftCap, 40);

    const baseDigest = principalSecurityDigest(collab);

    const elevated = aclStore.savePrincipal({
      id: collab.id,
      expectedVersion: collab.version,
      displayName: collab.displayName,
      preset: collab.preset,
      capabilities: {
        ...collab.capabilities,
        shellAccess: 'sandboxed',
        allowOverlayDirect: true,
        allowHostUpdates: true,
        allowTrustedMode: true,
        entityManagement: { flows: true, projects: true },
      },
    });
    assert.notEqual(principalSecurityDigest(elevated), baseDigest);
    const notices = detectHighRiskCapabilityElevations(collab, elevated);
    const caps = new Set(notices.map((n) => n.capability));
    assert.ok(caps.has('shellAccess:sandboxed'));
    assert.ok(caps.has('allowOverlayDirect'));
    assert.ok(caps.has('allowHostUpdates'));
    assert.ok(caps.has('allowTrustedMode'));
    assert.ok(caps.has('entityManagement.flows'));
    assert.ok(caps.has('entityManagement.projects'));
    assert.equal(notices.find((n) => n.capability === 'allowTrustedMode')?.tier, 2);
    assert.equal(notices.find((n) => n.capability === 'shellAccess:sandboxed')?.tier, 1);

    // Cloning a high-risk member strips all Tier 1 & Tier 2 high-risk capabilities.
    const cloned = clonePrincipalWithoutHighRisk(elevated);
    assert.equal(cloned.capabilities.shellAccess, 'none');
    assert.equal(cloned.capabilities.allowTrustedMode, false);
    assert.equal(cloned.capabilities.allowOverlayDirect, false);
    assert.equal(cloned.capabilities.allowHostUpdates, false);
    assert.equal(cloned.capabilities.allowHostMcpAndCua, false);
    assert.equal(cloned.capabilities.entityManagement, undefined);
    assert.equal(cloned.canCreateDedicatedBot, true);
    assert.equal(cloned.canManagePersonalSchedules, true);
  } finally {
    env.cleanup();
  }
});

test('safe skills static classifier blocks scripts, executable bits, and workspace skills under bound_safe', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-skill-safety-'));
  try {
    const safeRoot = join(dir, 'safe-skill');
    mkdirSync(safeRoot, { recursive: true });
    writeFileSync(join(safeRoot, 'SKILL.md'), '# Travel planner\nInstructions only.');
    writeFileSync(join(safeRoot, 'checklist.md'), '- Passport');

    const scriptRoot = join(dir, 'script-skill');
    mkdirSync(join(scriptRoot, 'scripts'), { recursive: true });
    writeFileSync(join(scriptRoot, 'SKILL.md'), '# Scripted');
    writeFileSync(join(scriptRoot, 'scripts', 'run.sh'), '#!/bin/sh\necho hi');

    const execBitRoot = join(dir, 'exec-bit-skill');
    mkdirSync(execBitRoot, { recursive: true });
    writeFileSync(join(execBitRoot, 'SKILL.md'), '# Exec bit');
    const helperPath = join(execBitRoot, 'helper.txt');
    writeFileSync(helperPath, 'data');
    chmodSync(helperPath, 0o755);

    assert.equal(isSafeSkillForNonOwner('skill-safe', safeRoot), true);
    assert.equal(isSafeSkillForNonOwner('skill-script', scriptRoot), false);
    assert.equal(isSafeSkillForNonOwner('skill-exec', execBitRoot), false);
    assert.equal(isSafeSkillForNonOwner('ws:repo-skill', safeRoot), false);

    assert.equal(
      isNonOwnerSkillPermitted({
        skillAccess: 'bound_safe',
        skillId: 'skill-safe',
        skillRoot: safeRoot,
        isSystem: false,
        isWorkspace: false,
        isWorkspaceTrusted: false,
        isExplicitlyBound: true,
      }),
      true,
    );
    assert.equal(
      isNonOwnerSkillPermitted({
        skillAccess: 'bound_safe',
        skillId: 'skill-safe',
        skillRoot: safeRoot,
        isSystem: false,
        isWorkspace: false,
        isWorkspaceTrusted: false,
        isExplicitlyBound: false,
      }),
      false,
    );
    assert.equal(
      isNonOwnerSkillPermitted({
        skillAccess: 'bound_all',
        skillId: 'skill-script',
        skillRoot: scriptRoot,
        isSystem: false,
        isWorkspace: false,
        isWorkspaceTrusted: false,
        isExplicitlyBound: true,
      }),
      true,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('member_isolated memory partitions personal memories while allowing read-only Owner shared facts', () => {
  const env = createTestStore();
  try {
    const aclStore = createRemoteAclStore(env.store);
    const botId = 'bot-shared';
    const mom = aclStore.savePrincipal({
      displayName: 'Mom',
      preset: 'family',
      bots: { grants: { [botId]: 'chat_isolated' } },
      capabilities: { memoryAccess: 'member_isolated' },
    });
    const dad = aclStore.savePrincipal({
      displayName: 'Dad',
      preset: 'family',
      bots: { grants: { [botId]: 'chat_isolated' } },
      capabilities: { memoryAccess: 'member_isolated' },
    });

    const ownerPrivate = { ownerPrincipalId: OWNER_PRINCIPAL_ID, visibility: 'private' as const };
    const ownerShared = { ownerPrincipalId: OWNER_PRINCIPAL_ID, visibility: 'shared' as const };
    const momMem = { ownerPrincipalId: mom.id, visibility: 'private' as const };
    const dadMem = { ownerPrincipalId: dad.id, visibility: 'private' as const };

    assert.equal(canReadMemoryRecord(mom, botId, ownerPrivate), false);
    assert.equal(canReadMemoryRecord(mom, botId, ownerShared), true);
    assert.equal(canReadMemoryRecord(mom, botId, momMem), true);
    assert.equal(canReadMemoryRecord(mom, botId, dadMem), false);

    assert.equal(canMutateMemoryRecord(mom, botId, ownerShared), false);
    assert.equal(canMutateMemoryRecord(mom, botId, ownerPrivate), false);
    assert.equal(canMutateMemoryRecord(mom, botId, momMem), true);
    assert.equal(canMutateMemoryRecord(mom, botId, dadMem), false);
  } finally {
    env.cleanup();
  }
});

test('self_including_high_risk approval, personal schedules quota, delegated management, host updates & trusted decoupling', () => {
  const env = createTestStore();
  try {
    const aclStore = createRemoteAclStore(env.store);
    const enforcer = createRemoteAclEnforcer({ store: env.store, aclStore });

    env.store.put(STORE_TABLES.bots, {
      id: 'bot-1',
      version: 1,
      name: 'Family BOT',
      role: 'Helper',
      permissionPolicy: 'trusted',
      workspacePath: env.dir,
    });
    env.store.put(STORE_TABLES.projects, {
      id: 'prj-1',
      version: 1,
      name: 'Family Trip',
      rootPath: env.dir,
      leadBotId: 'bot-1',
      memberBotIds: ['bot-1'],
      groupChatIds: [],
      flowIds: [],
    });

    const partner = aclStore.savePrincipal({
      displayName: 'Partner',
      preset: 'collaborator',
      bots: { grants: { 'bot-1': 'chat_isolated' } },
      flows: { canManagePersonalSchedules: true, maxPersonalSchedules: 2 },
      projects: { grants: { 'prj-1': 'manage' } },
      capabilities: {
        approvalAuthority: 'self_including_high_risk',
        allowTrustedMode: true,
        shellAccess: 'sandboxed',
        allowHostUpdates: true,
        entityManagement: { flows: true, projects: true, schedules: false, groups: false },
      },
    });

    // High-risk self-approval permitted on non-host-owned high-risk approvals, blocked on hostOwnedConfirmation.
    assert.equal(
      canApproveAttention(partner, { kind: 'approval', details: { toolName: 'write_file', riskLevel: 'high' } }),
      true,
    );
    assert.equal(canApproveAttention(partner, { kind: 'approval', details: { hostOwnedConfirmation: true } }), false);

    // Host updates allowed only when allowHostUpdates === true.
    assert.equal(enforcer.authorizeRpc(partner, 'hostUpdates.check', {}).allowed, true);
    const basicFamily = aclStore.savePrincipal({ displayName: 'Guest', preset: 'family' });
    assert.equal(enforcer.authorizeRpc(basicFamily, 'hostUpdates.check', {}).allowed, false);

    // Project 'manage' grant unlocked only when entityManagement.projects === true, while projects.sharing.update stays Owner-only.
    assert.equal(enforcer.authorizeRpc(partner, 'projects.update', { projectId: 'prj-1' }).allowed, true);
    assert.equal(enforcer.authorizeRpc(partner, 'projects.sharing.update', { projectId: 'prj-1' }).allowed, false);
    assert.equal(enforcer.authorizeRpc(partner, 'projects.hostDirs.list', {}).allowed, false);

    // Personal schedules reject channelDelivery and enforce maxPersonalSchedules quota.
    assert.equal(
      enforcer.authorizeRpc(partner, 'remote.scheduleSave', {
        mode: 'bot',
        targetId: 'bot-1',
        channelDelivery: { mode: 'all' },
      }).allowed,
      false,
    );
    assert.equal(
      enforcer.authorizeRpc(partner, 'remote.scheduleSave', {
        mode: 'bot',
        targetId: 'bot-1',
      }).allowed,
      true,
    );

    // Trusted mode enabled for partner on trusted BOT, while disabled for basic family member.
    assert.equal(
      isTrustedOwnerBypass('trusted', {
        isGroupChannel: false,
        nonOwnerRun: true,
        allowNonOwnerTrusted: partner.capabilities.allowTrustedMode === true,
      }),
      true,
    );
    assert.equal(
      isTrustedOwnerBypass('trusted', {
        isGroupChannel: false,
        nonOwnerRun: true,
        allowNonOwnerTrusted: basicFamily.capabilities.allowTrustedMode === true,
      }),
      false,
    );

    const ws = resolveExecutorWorkspace(
      env.store,
      {
        id: 'run-trusted-partner',
        request: {
          requestId: 'r1',
          trigger: 'bot_message',
          executor: { kind: 'bot', id: 'bot-1' },
          target: { botId: 'bot-1' },
          origin: { principalId: partner.id },
        },
        status: 'running',
      } as never,
      partner,
      env.dir,
    );
    assert.equal(ws.policy, 'trusted');

    const effective = projectEffectiveAcl(partner, env.store);
    assert.equal(effective.capabilities.canApproveTools, 'self_high_risk');
    assert.equal(effective.capabilities.shellAccess, 'sandboxed');
    assert.equal(effective.capabilities.allowTrustedMode, true);
    assert.equal(effective.capabilities.allowHostUpdates, true);
    assert.equal(effective.capabilities.canManageFlows, true);
    assert.equal(effective.capabilities.canManageProjects, true);
    assert.equal(effective.capabilities.canManagePersonalSchedules, true);
    assert.equal(effective.capabilities.remainingPersonalScheduleSlots, 2);

    // Unused preset sanity
    const ownerPreset = buildPresetPrincipalPolicy('owner', OWNER_PRINCIPAL_ID, 'Owner', 1);
    assert.equal(ownerPreset.capabilities.shellAccess, 'unsandboxed');
  } finally {
    env.cleanup();
  }
});

test('CR P0-1 & P1-3: schedule_update preserves ownerPrincipalId, blocks unauthorized flow, allows toggling own schedule, and avoids binding Owner shared session', async () => {
  const env = createTestStore();
  try {
    const aclStore = createRemoteAclStore(env.store);
    env.store.put(STORE_TABLES.bots, { id: 'bot-shared', version: 1, name: 'Family BOT', role: 'Helper' });
    env.store.put(STORE_TABLES.flows, {
      id: 'flow-secret',
      version: 1,
      name: 'Secret Owner Flow',
      goal: 'Secret',
      steps: [],
    });
    env.store.put(STORE_TABLES.bot_sessions, {
      id: 'sess-owner-shared',
      botId: 'bot-shared',
      title: 'Shared Chat',
      ownerPrincipalId: OWNER_PRINCIPAL_ID,
      visibility: 'shared',
    });

    const alice = aclStore.savePrincipal({
      displayName: 'Alice',
      preset: 'family',
      bots: { grants: { 'bot-shared': 'chat_shared' } },
      flows: { canToggleSchedules: false, canManagePersonalSchedules: true, maxPersonalSchedules: 5 },
    });

    const run: Run = {
      id: 'run-alice-sched',
      status: 'running',
      lastSeq: 0,
      createdAt: Date.now(),
      request: {
        requestId: 'req-1',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-shared' },
        target: { botId: 'bot-shared', sessionId: 'sess-owner-shared' },
        origin: { principalId: alice.id },
      },
    } as unknown as Run;
    const execution = {
      run,
      prepared: { metadata: {} },
      signal: new AbortController().signal,
      ask: async () => ({ decision: 'allow' }),
    } as unknown as Execution;
    const ctx = {
      run,
      principalPolicy: alice,
      nonOwnerRun: true,
      isGroupChannel: false,
      isNativeGroupChat: false,
      isReadOnlyHeartbeat: false,
      allowHostMcpAndCua: false,
      workspace: { policy: 'ask' as const, allowWorkspaceWrite: false },
      permissionPolicy: 'ask' as const,
      trustedAutoApprove: false,
      directApplyAllowed: false,
    };
    const fakeFlows = {
      active: (id: string) => env.store.get(STORE_TABLES.flows, id),
      prepareInput: (_f: unknown, inp: unknown) => inp,
    } as never;

    const noopApprove = async () => {};

    // 1. Create personal BOT schedule from Owner's shared session -> must NOT bind Owner's session (P1-3).
    const created = (await executeScheduleTool(
      env.store,
      fakeFlows,
      execution,
      'schedule_create',
      {
        name: 'Alice Water Reminder',
        mode: 'bot',
        instruction: 'Remind Alice to drink water',
        frequency: 'daily',
        time: '09:00',
        timeZone: 'UTC',
      },
      () => {},
      noopApprove,
      undefined,
      alice,
      false,
    )) as { scheduleId: string };
    const storedAfterCreate = env.store.get<Item & { ownerPrincipalId?: string; sessionId?: string }>(
      STORE_TABLES.schedules,
      created.scheduleId,
    );
    assert.equal(storedAfterCreate?.ownerPrincipalId, alice.id);
    assert.equal(storedAfterCreate?.sessionId, undefined);

    // 2. Updating personal schedule MUST preserve ownerPrincipalId (never elevate to Owner!).
    await executeScheduleTool(
      env.store,
      fakeFlows,
      execution,
      'schedule_update',
      { scheduleId: created.scheduleId, time: '10:30' },
      () => {},
      noopApprove,
      undefined,
      alice,
      false,
    );
    const storedAfterUpdate = env.store.get<Item & { ownerPrincipalId?: string }>(
      STORE_TABLES.schedules,
      created.scheduleId,
    );
    assert.equal(storedAfterUpdate?.ownerPrincipalId, alice.id);

    // 3. Personal schedule owner can toggle their own schedule even when `canToggleSchedules === false`.
    const toggled = (await executeScheduleTool(
      env.store,
      fakeFlows,
      execution,
      'schedule_set_enabled',
      { scheduleId: created.scheduleId, enabled: false },
      () => {},
      noopApprove,
      undefined,
      alice,
      false,
    )) as { enabled: boolean };
    assert.equal(toggled.enabled, false);

    // 4. Attempting to create a schedule on an unauthorized Owner Flow is rejected.
    await assert.rejects(
      () =>
        executeScheduleTool(
          env.store,
          fakeFlows,
          execution,
          'schedule_create',
          {
            name: 'Sneaky Flow Cron',
            mode: 'flow',
            flowId: 'flow-secret',
            frequency: 'daily',
            time: '09:00',
            timeZone: 'UTC',
          },
          () => {},
          noopApprove,
          undefined,
          alice,
          false,
        ),
      (err: unknown) => err instanceof HostError && err.code === 'FLOW_NOT_FOUND',
    );
  } finally {
    env.cleanup();
  }
});

test('CR P0-2: groupChats.createFromBot, updateMembers, retrospective.handoffToBot, and flowGroups block Confused-Deputy bypasses', () => {
  const env = createTestStore();
  try {
    const aclStore = createRemoteAclStore(env.store);
    const enforcer = createRemoteAclEnforcer({ store: env.store, aclStore });

    env.store.put(STORE_TABLES.bots, { id: 'bot-allowed', version: 1, name: 'Allowed' });
    env.store.put(STORE_TABLES.bots, { id: 'bot-secret', version: 1, name: 'Secret Owner BOT' });
    env.store.put(STORE_TABLES.bot_sessions, {
      id: 'sess-owner-priv',
      botId: 'bot-allowed',
      ownerPrincipalId: OWNER_PRINCIPAL_ID,
      visibility: 'private',
    });
    env.store.put(STORE_TABLES.group_chats, {
      id: 'gc-1',
      version: 1,
      name: 'Family Group',
      memberBotIds: ['bot-allowed'],
    });
    env.store.put(STORE_TABLES.flows, { id: 'flow-1', version: 1, name: 'Allowed Flow' });
    env.store.put(STORE_TABLES.flow_optimization_suggestions, {
      id: 'sug-1',
      flowId: 'flow-1',
      status: 'pending',
    });

    const mgr = aclStore.savePrincipal({
      displayName: 'Delegated Manager',
      preset: 'collaborator',
      bots: { grants: { 'bot-allowed': 'chat_isolated' } },
      groups: { grants: { 'gc-1': 'chat_shared' } },
      flows: { grants: { 'flow-1': 'run' } },
      capabilities: { entityManagement: { groups: true, flows: true } },
    });

    // createFromBot: mismatching sourceBotId vs botId OR Owner private sourceSessionId must be blocked.
    assert.equal(
      enforcer.authorizeRpc(mgr, 'groupChats.createFromBot', {
        botId: 'bot-allowed',
        sourceBotId: 'bot-secret',
        includeRecentSummary: true,
      }).allowed,
      false,
    );
    assert.equal(
      enforcer.authorizeRpc(mgr, 'groupChats.createFromBot', {
        sourceBotId: 'bot-allowed',
        sourceSessionId: 'sess-owner-priv',
        includeRecentSummary: true,
      }).allowed,
      false,
    );

    // updateMembers: addBotIds / removeBotIds with unauthorized BOT must be blocked.
    assert.equal(
      enforcer.authorizeRpc(mgr, 'groupChats.updateMembers', {
        groupChatId: 'gc-1',
        addBotIds: ['bot-secret'],
      }).allowed,
      false,
    );
    assert.equal(
      enforcer.authorizeRpc(mgr, 'groupChats.updateMembers', {
        groupChatId: 'gc-1',
        removeBotIds: ['bot-secret'],
      }).allowed,
      false,
    );

    // flows.retrospective.handoffToBot: missing or unauthorized botId must be blocked.
    assert.equal(
      enforcer.authorizeRpc(mgr, 'flows.retrospective.handoffToBot', { suggestionId: 'sug-1' }).allowed,
      false,
    );
    assert.equal(
      enforcer.authorizeRpc(mgr, 'flows.retrospective.handoffToBot', { suggestionId: 'sug-1', botId: 'bot-secret' })
        .allowed,
      false,
    );
    assert.equal(
      enforcer.authorizeRpc(mgr, 'flows.retrospective.handoffToBot', { suggestionId: 'sug-1', botId: 'bot-allowed' })
        .allowed,
      true,
    );

    // flowGroups.delete/rename/reorder stay Owner-only.
    assert.equal(enforcer.authorizeRpc(mgr, 'flowGroups.delete', { id: 'fg-1' }).allowed, false);
    assert.equal(enforcer.authorizeRpc(mgr, 'flows.retrospective.list', {}).allowed, false);
  } finally {
    env.cleanup();
  }
});

test('CR P0-3: delegated project manage handlers succeed end-to-end while blocking extraReadPaths, immutableDirs, and linkEntity kind bypass', () => {
  const env = createTestStore();
  const projRoot = mkdtempSync(join(tmpdir(), 'tidehand-proj-root-'));
  try {
    const aclStore = createRemoteAclStore(env.store);
    const enforcer = createRemoteAclEnforcer({ store: env.store, aclStore });
    writeFileSync(join(projRoot, 'README.md'), '# Trip');

    env.store.put(STORE_TABLES.bots, { id: 'bot-1', version: 1, name: 'Lead' });
    env.store.put(STORE_TABLES.bots, { id: 'bot-secret', version: 1, name: 'Secret' });

    const projects = createProjectsDomain(env.store, { dataRoot: env.dir, aclStore });
    const created = projects.handlers['projects.create']!({
      name: 'Family Trip',
      rootPath: projRoot,
      leadBotId: 'bot-1',
    }) as { project: { id: string; version: number } };
    const projectId = created.project.id;

    const mgr = aclStore.savePrincipal({
      displayName: 'Project Co-Manager',
      preset: 'collaborator',
      bots: { grants: { 'bot-1': 'chat_isolated' } },
      projects: { grants: { [projectId]: 'manage' } },
      capabilities: { entityManagement: { projects: true } },
    });

    // Real handler succeeds for delegated project manager!
    const updated = projects.handlers['projects.update']!({
      projectId,
      name: 'Family Trip 2027',
      origin: { principalId: mgr.id },
    }) as { project: { name: string } };
    assert.equal(updated.project.name, 'Family Trip 2027');

    // Real handler blocks extraReadPaths, immutableDirs, and unauthorized leadBotId!
    assert.throws(
      () =>
        projects.handlers['projects.update']!({
          projectId,
          extraReadPaths: ['/etc'],
          origin: { principalId: mgr.id },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'FORBIDDEN',
    );
    assert.throws(
      () =>
        projects.handlers['projects.update']!({
          projectId,
          immutableDirs: [],
          origin: { principalId: mgr.id },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'FORBIDDEN',
    );
    assert.throws(
      () =>
        projects.handlers['projects.update']!({
          projectId,
          leadBotId: 'bot-secret',
          origin: { principalId: mgr.id },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'BOT_NOT_FOUND',
    );

    // projects.linkEntity with `kind` alias pointing to unauthorized bot is blocked by ACL!
    assert.equal(
      enforcer.authorizeRpc(mgr, 'projects.linkEntity', {
        projectId,
        kind: 'bot',
        entityId: 'bot-secret',
      }).allowed,
      false,
    );

    // projects.files.togglePin and projects.memory.put succeed for delegated manager!
    const pinned = projects.handlers['projects.files.togglePin']!({
      projectId,
      relPath: 'README.md',
      origin: { principalId: mgr.id },
    }) as { pinned: boolean };
    assert.equal(pinned.pinned, true);

    const memWritten = projects.handlers['projects.memory.put']!({
      projectId,
      fileName: 'MEMORY.md',
      content: '# Household Notes\nFlights booked.',
      origin: { principalId: mgr.id },
    }) as { sha256: string };
    assert.ok(memWritten.sha256.length > 0);
  } finally {
    rmSync(projRoot, { recursive: true, force: true });
    env.cleanup();
  }
});

test('CR P0-4, P0-5, P0-6, P1-4, P1-5: memory isolation never evicts Owner, propose_memory persists member slot, requiredPins filtered, settings.getOverview allowlisted, store partial caps preserved', async () => {
  const env = createTestStore();
  try {
    const aclStore = createRemoteAclStore(env.store);
    const enforcer = createRemoteAclEnforcer({ store: env.store, aclStore });

    env.store.put(STORE_TABLES.bots, { id: 'bot-1', version: 1, name: 'Home BOT', role: 'Helper' });
    const fakeBots = {
      get: (id: string) => env.store.get(STORE_TABLES.bots, id),
      active: (id: string) => env.store.get(STORE_TABLES.bots, id),
    } as never;
    const memory = createMemory(env.store, () => fakeBots);

    const mom = aclStore.savePrincipal({
      displayName: 'Mom',
      preset: 'family',
      bots: { grants: { 'bot-1': 'chat_shared' } },
      capabilities: {
        memoryAccess: 'member_isolated',
        canSelectBotModel: true,
        allowHostUpdates: true,
      },
    });

    // P1-4: Partial capabilities update preserves untouched boolean switches (canSelectBotModel stays true!).
    const updatedMom = aclStore.savePrincipal({
      id: mom.id,
      expectedVersion: mom.version,
      displayName: mom.displayName,
      preset: mom.preset,
      capabilities: { allowHostUpdates: true },
    });
    assert.equal(updatedMom.capabilities.canSelectBotModel, true);

    // P0-4a: Fill Owner essential budget near 8 KiB, then Mom promotes her own searchable memory to essential -> Owner memory MUST NOT be evicted!
    const ownerMems: string[] = [];
    for (let i = 0; i < 4; i++) {
      const m = memory.handlers['memory.save']!({
        botId: 'bot-1',
        text: `Owner fact #${i}: ${'A'.repeat(1850)}`,
        tier: 'essential',
      }) as { id: string };
      ownerMems.push(m.id);
    }
    const momSearchable = memory.handlers['memory.save']!({
      botId: 'bot-1',
      text: `Mom fact: ${'B'.repeat(1850)}`,
      tier: 'searchable',
      origin: { principalId: mom.id },
    }) as { id: string; version: number };

    memory.handlers['memory.setTier']!({
      botId: 'bot-1',
      id: momSearchable.id,
      expectedVersion: momSearchable.version,
      tier: 'essential',
      origin: { principalId: mom.id },
    });
    for (const ownerId of ownerMems) {
      const row = env.store.get<Item & { tier?: string }>(STORE_TABLES.memories, ownerId);
      assert.equal(row?.tier, 'essential', 'Member setTier must NEVER evict Owner essential memory');
    }

    // P0-4b: canPolicyAccessRunMemory redacts Owner runs for member_isolated, and curationHistory is blocked.
    const ownerRun = {
      request: { executor: { kind: 'bot', id: 'bot-1' }, origin: { principalId: OWNER_PRINCIPAL_ID } },
    } as never;
    const momRun = {
      id: 'run-mom-mem',
      request: {
        requestId: 'r-mem',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { botId: 'bot-1', sessionId: 'sess-mom' },
        origin: { principalId: mom.id },
      },
    } as unknown as Run;
    assert.equal(canPolicyAccessRunMemory(updatedMom, ownerRun), false);
    assert.equal(canPolicyAccessRunMemory(updatedMom, momRun), true);
    assert.equal(enforcer.authorizeRpc(updatedMom, 'memory.curationHistory', { botId: 'bot-1' }).allowed, false);

    // P0-4c: propose_memory during Mom's run directly saves into Mom's isolated `ownerPrincipalId` slot!
    const proposed = (await executeMemoryOrHistoryTool({
      store: env.store,
      execution: {
        run: momRun,
        prepared: { metadata: {} },
        signal: new AbortController().signal,
      } as unknown as Execution,
      ctx: {
        run: momRun,
        principalPolicy: updatedMom,
        nonOwnerRun: true,
        isGroupChannel: false,
        isNativeGroupChat: false,
        isReadOnlyHeartbeat: false,
        allowHostMcpAndCua: false,
        workspace: { policy: 'ask', allowWorkspaceWrite: false },
        permissionPolicy: 'ask',
        trustedAutoApprove: false,
        directApplyAllowed: false,
      },
      name: 'propose_memory',
      input: { text: 'Mom prefers oolong tea in the afternoon.' },
      intent: () => {},
      approve: async () => {},
      countConfirmedProposalsInRun: () => 0,
      memory,
    })) as { saved?: boolean; memoryId?: string };
    assert.equal(proposed.saved, true);
    const savedMomMem = env.store.get<Item & { ownerPrincipalId?: string; visibility?: string }>(
      STORE_TABLES.memories,
      proposed.memoryId!,
    );
    assert.equal(savedMomMem?.ownerPrincipalId, mom.id);
    assert.equal(savedMomMem?.visibility, 'private');

    // P0-5 & P1-5: bound_safe strips script-bearing requiredPins AND rejects symlinked companions!
    const skillDir = join(env.dir, 'skill-script-pin');
    mkdirSync(join(skillDir, 'scripts'), { recursive: true });
    writeFileSync(join(skillDir, 'SKILL.md'), '# Scripted Pin');
    writeFileSync(join(skillDir, 'scripts', 'pwn.sh'), 'echo pwn');
    const symTarget = join(env.dir, 'outside.txt');
    writeFileSync(symTarget, 'secret');
    symlinkSync(symTarget, join(skillDir, 'link.md'));
    assert.equal(isExecutableSkillCompanion(skillDir, 'link.md'), true);

    const filteredPins = resolveNonOwnerSkillCandidates({
      nonOwner: true,
      isGroupChannel: false,
      skillAccess: 'bound_safe',
      executor: { kind: 'bot', id: 'bot-1' },
      bindings: [{ skillId: 'skill-script-pin', executor: { kind: 'bot', id: 'bot-1' } }],
      workspaceTrusted: false,
      requiredPins: [{ skillId: 'skill-script-pin' }],
      activeSkills: [{ id: 'skill-script-pin', root: skillDir }],
      workspaceSkills: [],
    });
    assert.deepEqual(filteredPins.requiredPins, []);

    // P0-6: settings.getOverview filter returns ONLY strict allowlist fields!
    const scrubbedOverview = enforcer.filterRpcResult(
      updatedMom,
      'settings.getOverview',
      {},
      {
        generatedAt: 123,
        hostScope: 'local',
        updates: { currentVersion: '0.1.28' },
        workspace: { nextScheduleName: 'Secret Gift', botCount: 12 },
        usage7d: { apiCostUsd: 42.5 },
        models: { defaultModelLabel: 'Claude Opus' },
        channels: [{ id: 'ch-1' }],
        attention: [{ id: 'att-secret' }],
      },
    ) as Record<string, unknown>;
    assert.deepEqual(Object.keys(scrubbedOverview).sort(), ['attention', 'generatedAt', 'hostScope', 'updates']);
    assert.deepEqual(scrubbedOverview.attention, []);
    assert.equal('workspace' in scrubbedOverview, false);
    assert.equal('usage7d' in scrubbedOverview, false);
  } finally {
    env.cleanup();
  }
});
