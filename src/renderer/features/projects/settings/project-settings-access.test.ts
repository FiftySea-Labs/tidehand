import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveProjectSettingsAccess } from './project-settings-access';

test('resolveProjectSettingsAccess distinguishes local owner, remote owner, delegated manager, and readonly member', () => {
  const localOwner = resolveProjectSettingsAccess({
    isRemote: false,
    canManageProp: true,
  });
  assert.equal(localOwner.role, 'owner');
  assert.equal(localOwner.canEditOwnerSecurity, true);
  assert.equal(localOwner.canManageSharing, true);
  assert.equal(localOwner.canEditExtraReadPaths, true);
  assert.equal(localOwner.visibleSections.length, 6);

  const remoteOwner = resolveProjectSettingsAccess({
    isRemote: true,
    activeHostIsOwner: true,
    canManageProp: true,
  });
  assert.equal(remoteOwner.role, 'owner');
  assert.equal(remoteOwner.canEditOwnerSecurity, true);
  assert.equal(remoteOwner.canEditExtraReadPaths, false);

  const delegatedManager = resolveProjectSettingsAccess({
    isRemote: true,
    activeHostIsOwner: false,
    canManageProp: true,
    grantMode: 'manage',
  });
  assert.equal(delegatedManager.role, 'manager');
  assert.equal(delegatedManager.canEditGeneral, true);
  assert.equal(delegatedManager.canEditWorkflow, true);
  assert.equal(delegatedManager.canApplyScenarioPack, false);
  assert.equal(delegatedManager.canExportImport, false);
  assert.equal(delegatedManager.canEditOwnerSecurity, false);
  assert.equal(delegatedManager.canManageSharing, false);
  assert.equal(delegatedManager.canDelete, false);

  const collaborator = resolveProjectSettingsAccess({
    isRemote: true,
    activeHostIsOwner: false,
    canManageProp: false,
    grantMode: 'collaborate',
  });
  assert.equal(collaborator.role, 'member_readonly');
  assert.equal(collaborator.canEditGeneral, false);
  assert.deepEqual(collaborator.visibleSections, ['general', 'members', 'memory', 'access']);
});
