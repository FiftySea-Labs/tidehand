import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  REMOTE_PRIVILEGE_ELEVATE_CAPABILITY,
  WORKSPACE_SKILL_TRUST_CAPABILITY,
  type EffectiveAclView,
} from '@tidehand/remote-protocol';
import { mergeHydratedPausedQueuedRuns } from '../../../context/remote-app/helpers';
import { requireOnlineHandle } from '../../groups/groupSendHelper';
import { canElevateRemotePrivilege, canTrustWorkspaceSkillsOnHost } from '../../security/aclPermissions';

function makeOwnerAcl(allowRemotePrivilegeElevation?: boolean): EffectiveAclView {
  return {
    principalId: 'owner',
    displayName: 'Owner',
    preset: 'owner',
    aclVersion: 1,
    isOwner: true,
    ...(allowRemotePrivilegeElevation !== undefined ? { allowRemotePrivilegeElevation } : {}),
    botModes: {},
    flowModes: {},
    capabilities: {
      canApproveTools: 'full',
      workspaceBrowseAndDiff: true,
      workspaceApplyUndo: true,
      artifactDownload: true,
      attachmentUpload: true,
      canSelectBotModel: true,
      canToggleSchedules: true,
      canManageBots: true,
      canManageFlows: true,
      canManageGroups: true,
      canManageSchedules: true,
    },
  };
}

test('R7-18: Mobile privilege elevation and workspace skill trust respect effectiveAcl.allowRemotePrivilegeElevation', () => {
  const caps = new Set<string>([
    'mobile-manage-v1',
    REMOTE_PRIVILEGE_ELEVATE_CAPABILITY,
    WORKSPACE_SKILL_TRUST_CAPABILITY,
  ]);

  // Backward-compatible with older hosts where allowRemotePrivilegeElevation is undefined.
  assert.equal(canElevateRemotePrivilege(makeOwnerAcl(undefined), caps), true);
  assert.equal(canTrustWorkspaceSkillsOnHost(makeOwnerAcl(undefined), caps), true);

  // Explicit true enables remote privilege controls.
  assert.equal(canElevateRemotePrivilege(makeOwnerAcl(true), caps), true);
  assert.equal(canTrustWorkspaceSkillsOnHost(makeOwnerAcl(true), caps), true);

  // Explicit false proactively disables remote privilege controls.
  assert.equal(canElevateRemotePrivilege(makeOwnerAcl(false), caps), false);
  assert.equal(canTrustWorkspaceSkillsOnHost(makeOwnerAcl(false), caps), false);
});

test('R7-19: mergeHydratedPausedQueuedRuns prunes stale restorePaused entries on reconciled sessions even when activeRuns is empty', () => {
  const prev = {
    'sess-1': [
      { runId: 'paused-stale', text: 'Old paused prompt', restorePaused: true },
      { runId: 'live-queued', text: 'Fresh queued prompt' },
    ],
    'sess-other': [{ runId: 'other-paused', text: 'Untouched session', restorePaused: true }],
  };

  // Empty incomingBySession with reconciledSessionIds: ['sess-1'] prunes paused-stale while preserving live-queued and sess-other.
  const afterEmptyReconcile = mergeHydratedPausedQueuedRuns(prev, new Map(), ['sess-1']);
  assert.deepEqual(afterEmptyReconcile['sess-1'], [{ runId: 'live-queued', text: 'Fresh queued prompt' }]);
  assert.deepEqual(afterEmptyReconcile['sess-other'], prev['sess-other']);

  // Partial update keeps active paused run (preserving cached text when incoming text is empty) and prunes removed paused run.
  const prevTwoPaused = {
    'sess-1': [
      { runId: 'paused-1', text: 'Keep me', restorePaused: true },
      { runId: 'paused-2', text: 'Prune me', restorePaused: true },
    ],
  };
  const incoming = new Map([['sess-1', [{ runId: 'paused-1', text: '', restorePaused: true }]]]);
  const afterPartial = mergeHydratedPausedQueuedRuns(prevTwoPaused, incoming, ['sess-1']);
  assert.deepEqual(afterPartial['sess-1'], [{ runId: 'paused-1', text: 'Keep me', restorePaused: true }]);

  // No-op reconciliation returns the exact previous reference to avoid redundant re-renders.
  const unchanged = mergeHydratedPausedQueuedRuns(afterPartial, incoming, ['sess-1']);
  assert.equal(unchanged, afterPartial);
});

test('R7-19: Mobile bot hydration reconciles empty activeRuns and resumePausedQueue surfaces HOST_OFFLINE when offline', () => {
  const remoteAppCtxSrc = readFileSync(join(import.meta.dirname, '../../../context/RemoteAppContext.tsx'), 'utf8');
  assert.match(
    remoteAppCtxSrc,
    /if\s*\(opened\.activeRuns\)\s*hydrateBotActiveRuns\(botId,\s*opened\.activeRuns,\s*targetId\)/,
  );
  assert.doesNotMatch(
    remoteAppCtxSrc,
    /if\s*\(opened\.activeRuns\?\.length\)\s*hydrateBotActiveRuns\(botId,\s*opened\.activeRuns,\s*targetId\)/,
  );

  const actionsSrc = readFileSync(
    join(import.meta.dirname, '../../../context/remote-app/useBotConversationActions.ts'),
    'utf8',
  );
  assert.match(
    actionsSrc,
    /const resumePausedQueue = useCallback\([\s\S]*?requireOnlineHandle\(chatCtrlRef\.current\)/,
  );

  assert.throws(
    () => requireOnlineHandle(null),
    (err: unknown) => err instanceof Error && (err as { code?: string }).code === 'HOST_OFFLINE',
  );
});
