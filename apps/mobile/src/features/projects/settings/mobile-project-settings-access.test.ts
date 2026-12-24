import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveMobileProjectSettingsAccess } from './mobile-project-settings-access';

test('resolveMobileProjectSettingsAccess enforces owner, manager, readonly, and offline boundaries', () => {
  const owner = resolveMobileProjectSettingsAccess({ isOnline: true, isOwner: true });
  assert.equal(owner.role, 'owner');
  assert.equal(owner.canEditOwnerSecurity, true);
  assert.equal(owner.canManageSharing, true);
  assert.equal(owner.visibleSections.length, 6);

  const manager = resolveMobileProjectSettingsAccess({ isOnline: true, isOwner: false, grantMode: 'manage' });
  assert.equal(manager.role, 'manager');
  assert.equal(manager.canEditGeneral, true);
  assert.equal(manager.canEditWorkflow, true);
  assert.equal(manager.canApplyScenarioPack, false);
  assert.equal(manager.canExportImport, false);
  assert.equal(manager.canEditOwnerSecurity, false);
  assert.equal(manager.canDelete, false);

  const viewer = resolveMobileProjectSettingsAccess({ isOnline: true, isOwner: false, grantMode: 'view_only' });
  assert.equal(viewer.role, 'member_readonly');
  assert.equal(viewer.canEditGeneral, false);
  assert.deepEqual(viewer.visibleSections, ['general', 'members', 'memory', 'access']);

  const offline = resolveMobileProjectSettingsAccess({ isOnline: false, isOwner: true });
  assert.equal(offline.role, 'offline');
  assert.equal(offline.canEditGeneral, false);
  assert.deepEqual(offline.visibleSections, ['general', 'members', 'access']);
});
