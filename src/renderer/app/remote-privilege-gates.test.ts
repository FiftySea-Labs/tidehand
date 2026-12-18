import assert from 'node:assert/strict';
import test from 'node:test';
import type { RemoteHostPublicEntry } from '../features/remote/remote-clients-types';
import {
  canConfigureHostModelsForHost,
  canEditBotConfigForHost,
  canEditBotDefaultModelForHost,
  canEditFlowConfigForHost,
  canSelectFlowRunModelForHost,
  canSwitchBotModelForHost,
} from './remote-privilege-gates';

function makeHost(overrides: Partial<RemoteHostPublicEntry>): RemoteHostPublicEntry {
  return {
    hostId: 'host-1',
    alias: 'Study Mac',
    hostName: 'Study Mac',
    fingerprint: 'fp-1',
    relayUrl: 'https://relay.tidehand.app',
    pairedAt: 1,
    connectionState: { kind: 'online', route: 'relay', connectedAt: 1 },
    subscriptionMode: 'full',
    pendingAttentionCount: 0,
    ...overrides,
  };
}

test('Desktop remote privilege gates fail closed for scoped members on shared BOTs and allow authorized actions', () => {
  const sharedBot = { id: 'bot-shared', archived: false };
  const dedicatedBot = { id: 'bot-dedicated', archived: false, dedicatedPrincipalId: 'member-1' };
  const readOnlyBot = { id: 'bot-ro', archived: false };

  // Local workspace (host === undefined): all actions allowed unless archived.
  assert.equal(canSwitchBotModelForHost(undefined, sharedBot), true);
  assert.equal(canEditBotConfigForHost(undefined, sharedBot), true);
  assert.equal(canEditBotDefaultModelForHost(undefined, sharedBot), true);
  assert.equal(canConfigureHostModelsForHost(undefined), true);
  assert.equal(canSwitchBotModelForHost(undefined, { id: 'bot-a', archived: true }), false);

  // Remote host without effectiveAcl fails closed.
  const noAclHost = makeHost({ effectiveAcl: undefined });
  assert.equal(canSwitchBotModelForHost(noAclHost, sharedBot), false);
  assert.equal(canEditBotConfigForHost(noAclHost, sharedBot), false);
  assert.equal(canEditBotDefaultModelForHost(noAclHost, sharedBot), false);
  assert.equal(canConfigureHostModelsForHost(noAclHost), false);

  // Remote Owner has full BOT config/model/host access.
  const ownerHost = makeHost({
    effectiveAcl: {
      principalId: 'owner',
      displayName: 'Owner',
      preset: 'owner',
      isOwner: true,
      aclVersion: 1,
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
      },
    },
  });
  assert.equal(canSwitchBotModelForHost(ownerHost, sharedBot), true);
  assert.equal(canEditBotConfigForHost(ownerHost, sharedBot), true);
  assert.equal(canEditBotDefaultModelForHost(ownerHost, sharedBot), true);
  assert.equal(canConfigureHostModelsForHost(ownerHost), true);

  // Scoped Member without canSelectBotModel on a shared BOT: all model/policy edits blocked.
  const memberNoModelHost = makeHost({
    effectiveAcl: {
      principalId: 'member-1',
      displayName: 'Guest',
      preset: 'family',
      isOwner: false,
      aclVersion: 2,
      botModes: {
        'bot-shared': 'chat_isolated',
        'bot-dedicated': 'dedicated',
        'bot-ro': 'read_only',
      },
      flowModes: {},
      capabilities: {
        canApproveTools: 'delegate_to_owner',
        workspaceBrowseAndDiff: false,
        workspaceApplyUndo: false,
        artifactDownload: true,
        attachmentUpload: true,
        canSelectBotModel: false,
        canToggleSchedules: false,
      },
    },
  });
  assert.equal(canSwitchBotModelForHost(memberNoModelHost, sharedBot), false);
  assert.equal(canEditBotConfigForHost(memberNoModelHost, sharedBot), false);
  assert.equal(canEditBotDefaultModelForHost(memberNoModelHost, sharedBot), false);
  assert.equal(canConfigureHostModelsForHost(memberNoModelHost), false);
  // Own dedicated BOT allows config edits (e.g., tightening policy), but still blocks model selection.
  assert.equal(canEditBotConfigForHost(memberNoModelHost, dedicatedBot), true);
  assert.equal(canEditBotDefaultModelForHost(memberNoModelHost, dedicatedBot), false);

  // Scoped Member WITH canSelectBotModel: may switch session model on writable shared BOT,
  // cannot edit shared BOT config/default, cannot switch on read_only BOT, and may edit own dedicated BOT default.
  const memberWithModelHost = makeHost({
    effectiveAcl: {
      ...memberNoModelHost.effectiveAcl!,
      capabilities: {
        ...memberNoModelHost.effectiveAcl!.capabilities,
        canSelectBotModel: true,
      },
    },
  });
  assert.equal(canSwitchBotModelForHost(memberWithModelHost, sharedBot), true);
  assert.equal(canSwitchBotModelForHost(memberWithModelHost, readOnlyBot), false);
  assert.equal(canEditBotConfigForHost(memberWithModelHost, sharedBot), false);
  assert.equal(canEditBotDefaultModelForHost(memberWithModelHost, sharedBot), false);
  assert.equal(canEditBotConfigForHost(memberWithModelHost, dedicatedBot), true);
  assert.equal(canEditBotDefaultModelForHost(memberWithModelHost, dedicatedBot), true);
  assert.equal(canConfigureHostModelsForHost(memberWithModelHost), false);

  // CR P1-1: chat_shared session ownership enforcement (matches SESSION_OWNER_REQUIRED).
  const sharedModeMemberHost = makeHost({
    effectiveAcl: {
      ...memberWithModelHost.effectiveAcl!,
      botModes: { 'bot-shared': 'chat_shared' },
      flowModes: { 'flow-run': 'run', 'flow-view': 'view_results' },
    },
  });
  assert.equal(canSwitchBotModelForHost(sharedModeMemberHost, sharedBot, { ownerPrincipalId: 'member-1' }), true);
  assert.equal(canSwitchBotModelForHost(sharedModeMemberHost, sharedBot, { ownerPrincipalId: 'owner' }), false);
  assert.equal(canSwitchBotModelForHost(sharedModeMemberHost, sharedBot, {}), false);
  assert.equal(canSwitchBotModelForHost(ownerHost, sharedBot, { ownerPrincipalId: 'member-1' }), true);

  // Flow config & per-run model override gates.
  assert.equal(canEditFlowConfigForHost(undefined), true);
  assert.equal(canEditFlowConfigForHost(noAclHost), false);
  assert.equal(canEditFlowConfigForHost(ownerHost), true);
  assert.equal(canEditFlowConfigForHost(sharedModeMemberHost), false);
  assert.equal(canSelectFlowRunModelForHost(undefined, 'flow-run'), true);
  assert.equal(canSelectFlowRunModelForHost(noAclHost, 'flow-run'), false);
  assert.equal(canSelectFlowRunModelForHost(ownerHost, 'flow-run'), true);
  assert.equal(canSelectFlowRunModelForHost(sharedModeMemberHost, 'flow-run'), true);
  assert.equal(canSelectFlowRunModelForHost(sharedModeMemberHost, 'flow-view'), false);
  assert.equal(canSelectFlowRunModelForHost(memberNoModelHost, 'flow-run'), false);
});
