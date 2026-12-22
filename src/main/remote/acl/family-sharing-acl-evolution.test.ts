import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { STORE_TABLES } from '../../../shared/store-tables';
import { isSafeSkillForNonOwner, isNonOwnerSkillPermitted } from '../../domains/skill-safety';
import { isTrustedOwnerBypass } from '../../policy/trusted-policy';
import { resolveExecutorWorkspace } from '../../policy/workspace-scope';
import { openWorkspace } from '../../storage/sqlite';
import { clonePrincipalWithoutHighRisk } from '../../../renderer/features/settings/principal-acl/acl-drawer-helpers';
import {
  buildPresetPrincipalPolicy,
  canApproveAttention,
  canMutateMemoryRecord,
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
