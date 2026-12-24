import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ATTACHMENT_DOWNLOAD_CAPABILITY,
  buildEffectiveAclSignature,
  canBrowseWorkspaceTreeAcl,
  canChatInGroup,
  canChatWithBotAcl,
  canCollaborateProject,
  canConfigureHostModels,
  canCreateBot,
  canCreateBotSession,
  canCreateGroupSession,
  canDeleteOrArchiveBot,
  canDownloadAttachmentsAcl,
  canEditBotAvatar,
  canEditBotConfig,
  canEditBotDefaultModel,
  canEditFlowConfig,
  canEditProjectConfig,
  canEditScheduleRuleAcl,
  canEditSchedulesAcl,
  canElevateRemotePrivilege,
  canEnableWorkspaceSkillTrust,
  canInspectCapabilitiesAcl,
  canManageCapabilitiesAcl,
  canManageHostSettings,
  canManageHostUpdates,
  canManageSchedulesAcl,
  canManageWorkspaceSkillTrust,
  canPreviewOrDownloadLibraryItemAcl,
  canReadBotWorkspace,
  canRegenerateSessionTitle,
  canRunFlow,
  canSelectFlowRunModel,
  canStageLibraryToBotAcl,
  canSwitchBotModel,
  canToggleScheduleRuleAcl,
  canUndoBotTurnChanges,
  canUploadBotAttachment,
  canWriteBotMemory,
  CAPABILITIES_MANAGE_CAPABILITY,
  isOwnerEffectiveAcl,
  isOwnPersonalScheduleAcl,
  LIBRARY_CAPABILITY,
  MOBILE_MANAGE_CAPABILITY,
  REMOTE_PRIVILEGE_ELEVATE_CAPABILITY,
  resolveBotAclMode,
  resolveFlowAclMode,
  resolveGroupAclMode,
  WORKSPACE_SKILL_TRUST_CAPABILITY,
  type AclEvalContext,
  type EffectiveAclView,
} from './index';

const ALL_CAPS = new Set<string>([
  MOBILE_MANAGE_CAPABILITY,
  ATTACHMENT_DOWNLOAD_CAPABILITY,
  CAPABILITIES_MANAGE_CAPABILITY,
  LIBRARY_CAPABILITY,
  REMOTE_PRIVILEGE_ELEVATE_CAPABILITY,
  WORKSPACE_SKILL_TRUST_CAPABILITY,
]);

function makeOwnerAcl(overrides: Partial<EffectiveAclView> = {}): EffectiveAclView {
  return {
    principalId: 'owner',
    displayName: 'Owner',
    preset: 'owner',
    aclVersion: 1,
    isOwner: true,
    botModes: {},
    groupModes: {},
    flowModes: {},
    projectModes: {},
    capabilities: {
      canApproveTools: 'full',
      workspaceBrowseAndDiff: true,
      workspaceApplyUndo: true,
      artifactDownload: true,
      attachmentUpload: true,
      canSelectBotModel: true,
      canToggleSchedules: true,
      canManageSchedules: true,
      canCreateDedicatedBot: true,
      canManageBots: true,
      canManageFlows: true,
      canManageGroups: true,
      canManageProjects: true,
      memoryAccess: 'full',
      allowHostUpdates: true,
    },
    ...overrides,
  };
}

function makeMemberAcl(overrides: Partial<EffectiveAclView> = {}): EffectiveAclView {
  return {
    principalId: 'member:alice',
    displayName: 'Alice',
    preset: 'family',
    aclVersion: 2,
    isOwner: false,
    botModes: {
      'bot-ro': 'read_only',
      'bot-iso': 'chat_isolated',
      'bot-shared': 'chat_shared',
      'bot-mine': 'dedicated',
    },
    groupModes: {
      'grp-ro': 'read_only',
      'grp-shared': 'chat_shared',
    },
    flowModes: {
      'flow-view': 'view_results',
      'flow-run': 'run',
    },
    projectModes: {
      'proj-view': 'view_only',
      'proj-collab': 'collaborate',
    },
    capabilities: {
      canApproveTools: 'delegate_to_owner',
      workspaceBrowseAndDiff: false,
      workspaceApplyUndo: false,
      artifactDownload: true,
      attachmentUpload: true,
      canSelectBotModel: true,
      canToggleSchedules: false,
      canManagePersonalSchedules: true,
      canCreateDedicatedBot: true,
      remainingDedicatedBotSlots: 1,
      memoryAccess: 'dedicated_only',
    },
    ...overrides,
  };
}

test('strict fail-closed: remote host with null/undefined ACL denies every privileged and scoped predicate', () => {
  const nullCtx: AclEvalContext = { isLocal: false, acl: null, capabilities: ALL_CAPS };
  const undefCtx: AclEvalContext = { isLocal: false, acl: undefined, capabilities: ALL_CAPS };

  for (const ctx of [nullCtx, undefCtx]) {
    assert.equal(isOwnerEffectiveAcl(ctx), false);
    assert.equal(canManageHostSettings(ctx), false);
    assert.equal(canConfigureHostModels(ctx), false);
    assert.equal(resolveBotAclMode(ctx, 'bot-1'), 'none');
    assert.equal(canChatWithBotAcl(ctx, 'bot-1'), false);
    assert.equal(canCreateBotSession(ctx, { id: 'bot-1' }), false);
    assert.equal(canCreateBot(ctx), false);
    assert.equal(canCreateBot(ctx, { requireManageCapability: true }), false);
    assert.equal(canEditBotConfig(ctx, { id: 'bot-1' }), false);
    assert.equal(canEditBotAvatar(ctx, { id: 'bot-1' }), false);
    assert.equal(canDeleteOrArchiveBot(ctx, { id: 'bot-1' }), false);
    assert.equal(canSwitchBotModel(ctx, 'bot-1'), false);
    assert.equal(canEditBotDefaultModel(ctx, { id: 'bot-1' }), false);
    assert.equal(canUploadBotAttachment(ctx, 'bot-1'), false);
    assert.equal(canReadBotWorkspace(ctx, 'bot-1'), false);
    assert.equal(canUndoBotTurnChanges(ctx, 'bot-1'), false);
    assert.equal(canWriteBotMemory(ctx, 'bot-1'), false);
    assert.equal(resolveGroupAclMode(ctx, 'grp-1'), 'none');
    assert.equal(canChatInGroup(ctx, 'grp-1'), false);
    assert.equal(canCreateGroupSession(ctx, { id: 'grp-1' }), false);
    assert.equal(resolveFlowAclMode(ctx, 'flow-1'), 'none');
    assert.equal(canRunFlow(ctx, 'flow-1'), false);
    assert.equal(canEditFlowConfig(ctx), false);
    assert.equal(canSelectFlowRunModel(ctx, 'flow-1'), false);
    assert.equal(canManageHostUpdates(ctx), false);
    assert.equal(canElevateRemotePrivilege(ctx), false);
    assert.equal(canElevateRemotePrivilege(ctx, { canManage: true }), false);
    assert.equal(canManageWorkspaceSkillTrust(ctx), false);
    assert.equal(canManageWorkspaceSkillTrust(ctx, { canManage: true }), false);
    assert.equal(canEnableWorkspaceSkillTrust(ctx), false);
    assert.equal(canRegenerateSessionTitle(ctx, { ownerPrincipalId: 'owner' }), false);
    assert.equal(canCollaborateProject(ctx, { id: 'proj-1', remoteGrantMode: 'collaborate' }), false);
    assert.equal(canEditProjectConfig(ctx, { id: 'proj-1', remoteGrantMode: 'manage' }), false);
    assert.equal(canManageSchedulesAcl(ctx), false);
    assert.equal(isOwnPersonalScheduleAcl(ctx, { ownerPrincipalId: 'member:alice' }), false);
    assert.equal(canToggleScheduleRuleAcl(ctx, { ownerPrincipalId: 'member:alice' }), false);
    assert.equal(canEditScheduleRuleAcl(ctx, { ownerPrincipalId: 'member:alice' }), false);
    assert.equal(canEditSchedulesAcl(ctx), false);
    assert.equal(canDownloadAttachmentsAcl(ctx), false);
    assert.equal(canInspectCapabilitiesAcl(ctx), false);
    assert.equal(canManageCapabilitiesAcl(ctx), false);
    assert.equal(canBrowseWorkspaceTreeAcl(ctx), false);
    assert.equal(canPreviewOrDownloadLibraryItemAcl(ctx), false);
    assert.equal(canStageLibraryToBotAcl(ctx, 'bot-1'), false);
  }
});

test('local desktop workspace (isLocal: true) grants full local owner privileges while honoring archived guards', () => {
  const localCtx: AclEvalContext = { isLocal: true, acl: null };

  assert.equal(isOwnerEffectiveAcl(localCtx), true);
  assert.equal(canManageHostSettings(localCtx), true);
  assert.equal(canConfigureHostModels(localCtx), true);
  assert.equal(resolveBotAclMode(localCtx, 'bot-1'), 'dedicated');
  assert.equal(canCreateBotSession(localCtx, { id: 'bot-1' }), true);
  assert.equal(canCreateBotSession(localCtx, { id: 'bot-1', archived: true }), false);
  assert.equal(canEditBotConfig(localCtx, { id: 'bot-1' }), true);
  assert.equal(canEditBotConfig(localCtx, { id: 'bot-1', archived: true }), false);
  assert.equal(canSwitchBotModel(localCtx, { id: 'bot-1' }), true);
  assert.equal(canSwitchBotModel(localCtx, { id: 'bot-1', archived: true }), false);
  assert.equal(canSwitchBotModel(localCtx, { id: 'bot-1' }, { archived: true }), false);
  assert.equal(canCreateGroupSession(localCtx, { id: 'grp-1' }), true);
  assert.equal(canCreateGroupSession(localCtx, { id: 'grp-1', archived: true }), false);
  assert.equal(canCreateGroupSession(localCtx, { id: 'grp-1', remoteGrantMode: 'read_only' }), false);
  assert.equal(canEditFlowConfig(localCtx), true);
  assert.equal(canSelectFlowRunModel(localCtx, 'flow-1'), true);
  assert.equal(canManageHostUpdates(localCtx), true);
  assert.equal(canElevateRemotePrivilege(localCtx), true);
  assert.equal(canManageWorkspaceSkillTrust(localCtx), true);
  assert.equal(canEnableWorkspaceSkillTrust(localCtx), true);
  assert.equal(canRegenerateSessionTitle(localCtx, { ownerPrincipalId: 'member:alice' }), true);
  assert.equal(canRegenerateSessionTitle(localCtx, { archived: true }), false);
  assert.equal(canEditProjectConfig(localCtx, { id: 'proj-1' }), true);
  assert.equal(canEditProjectConfig(localCtx, { id: 'proj-1', archived: true }), false);
});

test('canSwitchBotModel enforces chat_shared session ownership (SESSION_OWNER_REQUIRED)', () => {
  const ownerCtx: AclEvalContext = { isLocal: false, acl: makeOwnerAcl(), capabilities: ALL_CAPS };
  const memberCtx: AclEvalContext = { isLocal: false, acl: makeMemberAcl(), capabilities: ALL_CAPS };
  const memberNoModelCtx: AclEvalContext = {
    isLocal: false,
    acl: makeMemberAcl({
      capabilities: { ...makeMemberAcl().capabilities, canSelectBotModel: false },
    }),
    capabilities: ALL_CAPS,
  };

  // Owner can switch model even on a member-owned chat_shared session.
  assert.equal(canSwitchBotModel(ownerCtx, 'bot-shared', { ownerPrincipalId: 'member:alice' }), true);
  assert.equal(canSwitchBotModel(ownerCtx, { id: 'bot-shared', archived: true }, { ownerPrincipalId: 'owner' }), false);
  assert.equal(canSwitchBotModel(ownerCtx, 'bot-shared', { ownerPrincipalId: 'owner', archived: true }), false);
  assert.equal(canSwitchBotModel(memberCtx, 'bot-shared', { ownerPrincipalId: 'member:alice', archived: true }), false);

  // Member with canSelectBotModel on chat_shared:
  // - allowed on own session (`ownerPrincipalId === acl.principalId`)
  // - denied on owner-created session (`ownerPrincipalId: 'owner'` or omitted `{}`)
  // - denied on another member's session
  // - allowed on draft/new session (`session === undefined`)
  assert.equal(canSwitchBotModel(memberCtx, 'bot-shared', { ownerPrincipalId: 'member:alice' }), true);
  assert.equal(canSwitchBotModel(memberCtx, 'bot-shared', { ownerPrincipalId: 'owner' }), false);
  assert.equal(canSwitchBotModel(memberCtx, 'bot-shared', {}), false);
  assert.equal(canSwitchBotModel(memberCtx, 'bot-shared', { ownerPrincipalId: 'member:bob' }), false);
  assert.equal(canSwitchBotModel(memberCtx, 'bot-shared'), true);

  // Member denied on read_only BOT or when canSelectBotModel is false.
  assert.equal(canSwitchBotModel(memberCtx, 'bot-ro', { ownerPrincipalId: 'member:alice' }), false);
  assert.equal(canSwitchBotModel(memberNoModelCtx, 'bot-shared', { ownerPrincipalId: 'member:alice' }), false);
  assert.equal(canSwitchBotModel(memberCtx, ''), false);
});

test('scoped member permissions enforce dedicated BOTs, privilege elevation toggles, schedules, and projects', () => {
  const ownerDisabledElev: AclEvalContext = {
    isLocal: false,
    acl: makeOwnerAcl({ allowRemotePrivilegeElevation: false }),
    capabilities: ALL_CAPS,
  };
  const ownerNoCap: AclEvalContext = {
    isLocal: false,
    acl: makeOwnerAcl(),
    capabilities: new Set<string>(),
  };
  const memberCtx: AclEvalContext = { isLocal: false, acl: makeMemberAcl(), capabilities: ALL_CAPS };

  // Monotonic tightening: disabling remote privilege elevation blocks elevation & enabling trust,
  // while keeping canManageWorkspaceSkillTrust true so revoking trust stays allowed.
  assert.equal(canElevateRemotePrivilege(ownerDisabledElev), false);
  assert.equal(canManageWorkspaceSkillTrust(ownerDisabledElev), true);
  assert.equal(canEnableWorkspaceSkillTrust(ownerDisabledElev), false);
  assert.equal(canManageWorkspaceSkillTrust(ownerNoCap), false);

  // Dedicated BOT management & slot quota.
  assert.equal(canCreateBot(memberCtx, { requireManageCapability: true }), true);
  assert.equal(
    canEditBotConfig(
      memberCtx,
      { id: 'bot-mine', dedicatedPrincipalId: 'member:alice' },
      { requireManageCapability: true },
    ),
    true,
  );
  assert.equal(canEditBotConfig(memberCtx, { id: 'bot-shared' }, { requireManageCapability: true }), false);
  assert.equal(
    canDeleteOrArchiveBot(memberCtx, { id: 'bot-mine', dedicatedPrincipalId: 'member:alice', archived: true }),
    true,
  );
  assert.equal(canWriteBotMemory(memberCtx, 'bot-mine', { requireManageCapability: true }), true);
  assert.equal(canWriteBotMemory(memberCtx, 'bot-shared', { requireManageCapability: true }), false);

  // Personal schedules & project edit checks.
  assert.equal(canToggleScheduleRuleAcl(memberCtx, { ownerPrincipalId: 'member:alice' }), true);
  assert.equal(canToggleScheduleRuleAcl(memberCtx, { ownerPrincipalId: 'owner' }), false);
  assert.equal(
    canEditScheduleRuleAcl(memberCtx, { ownerPrincipalId: 'member:alice' }, { requireManageCapability: true }),
    true,
  );
  assert.equal(
    canEditScheduleRuleAcl(memberCtx, { ownerPrincipalId: 'owner' }, { requireManageCapability: true }),
    false,
  );
  // Collaborator can edit project files (`canCollaborateProject`), but cannot edit Project Settings
  // (`canEditProjectConfig`), which strictly requires owner OR (canManageProjects && mode === 'manage').
  assert.equal(canCollaborateProject(memberCtx, { id: 'proj-collab' }), true);
  assert.equal(canCollaborateProject(memberCtx, { id: 'proj-view' }), false);
  assert.equal(canEditProjectConfig(memberCtx, { id: 'proj-collab' }), false);
  assert.equal(canEditProjectConfig(memberCtx, { id: 'proj-view' }), false);

  const projectManagerCtx: AclEvalContext = {
    isLocal: false,
    acl: makeMemberAcl({
      projectModes: { 'proj-manage': 'manage', 'proj-collab': 'collaborate' },
      capabilities: { ...makeMemberAcl().capabilities, canManageProjects: true },
    }),
    capabilities: ALL_CAPS,
  };
  const projectManageNoCapCtx: AclEvalContext = {
    isLocal: false,
    acl: makeMemberAcl({
      projectModes: { 'proj-manage': 'manage' },
      capabilities: { ...makeMemberAcl().capabilities, canManageProjects: false },
    }),
    capabilities: ALL_CAPS,
  };
  assert.equal(canCollaborateProject(projectManagerCtx, { id: 'proj-manage' }), true);
  assert.equal(canEditProjectConfig(projectManagerCtx, { id: 'proj-manage' }), true);
  assert.equal(canEditProjectConfig(projectManagerCtx, { id: 'proj-collab' }), false);
  assert.equal(canEditProjectConfig(projectManageNoCapCtx, { id: 'proj-manage' }), false);

  // PoC 1: Live ACL revocation bypass prevention — when projectModes / groupModes maps are present
  // and empty (revoked), NEVER fall back to stale cached DTO `remoteGrantMode`.
  const revokedProjectCtx: AclEvalContext = {
    isLocal: false,
    acl: makeMemberAcl({
      projectModes: {},
      capabilities: { ...makeMemberAcl().capabilities, canManageProjects: true },
    }),
    capabilities: ALL_CAPS,
  };
  assert.equal(canCollaborateProject(revokedProjectCtx, { id: 'proj-collab', remoteGrantMode: 'collaborate' }), false);
  assert.equal(canCollaborateProject(revokedProjectCtx, { id: 'proj-manage', remoteGrantMode: 'manage' }), false);
  assert.equal(canEditProjectConfig(revokedProjectCtx, { id: 'proj-manage', remoteGrantMode: 'manage' }), false);

  const revokedGroupCtx: AclEvalContext = {
    isLocal: false,
    acl: makeMemberAcl({ groupModes: {} }),
    capabilities: ALL_CAPS,
  };
  assert.equal(canChatInGroup(revokedGroupCtx, { id: 'grp-shared', remoteGrantMode: 'chat_shared' }), false);
  assert.equal(canCreateGroupSession(revokedGroupCtx, { id: 'grp-shared', remoteGrantMode: 'chat_shared' }), false);

  // Signature changes when principalId or elevation changes.
  assert.notEqual(
    buildEffectiveAclSignature(makeOwnerAcl({ allowRemotePrivilegeElevation: true })),
    buildEffectiveAclSignature(makeOwnerAcl({ allowRemotePrivilegeElevation: false })),
  );
});
