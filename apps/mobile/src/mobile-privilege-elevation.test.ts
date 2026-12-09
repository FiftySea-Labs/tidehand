import assert from 'node:assert/strict';
import test from 'node:test';
import {
  REMOTE_PRIVILEGE_ELEVATE_CAPABILITY,
  RemoteProtocolError,
  type EffectiveAclView,
} from '@tidehand/remote-protocol';
import {
  canUpgradeAttentionToTrusted,
  matchesAttentionUpgradeTarget,
} from './features/attention/trustUpgradeEligibility';
import {
  buildFlowPrivilegeSaveInput,
  extractUnattendedBlocked,
  resolveUnattendedBlockedUpgradeTarget,
} from './features/flows/flowPrivilegeHelpers';
import { normalizeMobileFlow } from './features/flows/flowStore';
import { canElevateRemotePrivilege, formatRemoteErrorMessage } from './features/security/aclPermissions';
import { MOBILE_REMOTE_CAPABILITIES } from './transport/connectHost';

function makeAcl(isOwner: boolean): EffectiveAclView {
  return {
    principalId: isOwner ? 'owner' : 'member:family-1',
    displayName: isOwner ? 'Owner' : 'Family',
    preset: isOwner ? 'owner' : 'family',
    aclVersion: 1,
    isOwner,
    botModes: {},
    flowModes: {},
    capabilities: {
      canApproveTools: isOwner ? 'full' : 'delegate_to_owner',
      workspaceBrowseAndDiff: isOwner,
      workspaceApplyUndo: isOwner,
      artifactDownload: true,
      attachmentUpload: true,
      canSelectBotModel: isOwner,
      canToggleSchedules: isOwner,
    },
  };
}

test('MOBILE_REMOTE_CAPABILITIES advertises remote-privilege-elevate-v1', () => {
  const caps = new Set<string>(MOBILE_REMOTE_CAPABILITIES);
  assert.equal(caps.has(REMOTE_PRIVILEGE_ELEVATE_CAPABILITY), true);
});

test('canElevateRemotePrivilege requires both Owner ACL and host capability negotiation', () => {
  const withCap = new Set<string>(['mobile-manage-v1', REMOTE_PRIVILEGE_ELEVATE_CAPABILITY]);
  const legacyCaps = new Set<string>(['mobile-manage-v1']);

  assert.equal(canElevateRemotePrivilege(makeAcl(true), withCap), true);
  assert.equal(canElevateRemotePrivilege(makeAcl(true), legacyCaps), false);
  assert.equal(canElevateRemotePrivilege(makeAcl(false), withCap), false);
  assert.equal(canElevateRemotePrivilege(makeAcl(false), legacyCaps), false);
  assert.equal(canElevateRemotePrivilege(null, withCap), false);
});

test('normalizeMobileFlow preserves Flow permissionPolicy, allowShell, and allowWorkspaceWrite', () => {
  const trustedFlow = normalizeMobileFlow({
    id: 'flow-trusted',
    version: 3,
    name: 'Nightly deploy',
    permissionPolicy: 'trusted',
    allowShell: true,
    allowWorkspaceWrite: true,
  });
  assert.ok(trustedFlow);
  assert.equal(trustedFlow.permissionPolicy, 'trusted');
  assert.equal(trustedFlow.allowShell, true);
  assert.equal(trustedFlow.allowWorkspaceWrite, true);

  const askFlow = normalizeMobileFlow({
    id: 'flow-ask',
    version: 1,
    name: 'Review flow',
    permissionPolicy: 'ask',
    allowShell: false,
    allowWorkspaceWrite: false,
  });
  assert.ok(askFlow);
  assert.equal(askFlow.permissionPolicy, 'ask');
  assert.equal(askFlow.allowShell, false);
  assert.equal(askFlow.allowWorkspaceWrite, undefined);

  const invalidPolicyFlow = normalizeMobileFlow({
    id: 'flow-invalid',
    version: 1,
    name: 'Invalid policy flow',
    permissionPolicy: 'superuser',
  });
  assert.ok(invalidPolicyFlow);
  assert.equal(invalidPolicyFlow.permissionPolicy, undefined);
});

test('buildFlowPrivilegeSaveInput preserves Flow fields and attaches confirmedHighRisk', () => {
  const flow = normalizeMobileFlow({
    id: 'flow-1',
    version: 4,
    name: 'Daily sync',
    goal: 'Sync metrics',
    steps: [{ id: 's1', instruction: 'Fetch data' }],
    outputMode: 'markdown',
    permissionPolicy: 'workspace_auto',
  });
  assert.ok(flow);
  const input = buildFlowPrivilegeSaveInput(flow, {
    permissionPolicy: 'trusted',
    allowShell: true,
    allowWorkspaceWrite: true,
    confirmedHighRisk: true,
  });
  assert.equal(input.id, 'flow-1');
  assert.equal(input.expectedVersion, 4);
  assert.equal(input.permissionPolicy, 'trusted');
  assert.equal(input.allowShell, true);
  assert.equal(input.allowWorkspaceWrite, true);
  assert.equal(input.confirmedHighRisk, true);
});

test('extractUnattendedBlocked parses toolName, domain, canUpgradeToTrusted, executor, and executorName', () => {
  assert.deepEqual(extractUnattendedBlocked({ unattendedBlocked: { toolName: 'run_shell', domain: 'github.com' } }), {
    toolName: 'run_shell',
    domain: 'github.com',
  });
  assert.deepEqual(extractUnattendedBlocked({ unattendedBlocked: { toolName: 'write_file' } }), {
    toolName: 'write_file',
    domain: undefined,
  });
  assert.deepEqual(
    extractUnattendedBlocked({
      unattendedBlocked: {
        toolName: 'run_shell',
        domain: 'shell',
        canUpgradeToTrusted: false,
        executor: { kind: 'bot', id: 'bot-child' },
        executorName: 'Child Worker',
      },
    }),
    {
      toolName: 'run_shell',
      domain: 'shell',
      canUpgradeToTrusted: false,
      executor: { kind: 'bot', id: 'bot-child' },
      executorName: 'Child Worker',
    },
  );
  assert.equal(extractUnattendedBlocked({}), null);
});

test('resolveUnattendedBlockedUpgradeTarget honors canUpgradeToTrusted=false and targets child BOT instead of parent Flow', () => {
  const parentFlow = normalizeMobileFlow({
    id: 'flow-parent',
    version: 2,
    name: 'Parent Flow',
    permissionPolicy: 'workspace_auto',
  })!;
  const childFlow = normalizeMobileFlow({
    id: 'flow-child',
    version: 3,
    name: 'Child Flow',
    permissionPolicy: 'ask',
  })!;
  const childBot = {
    id: 'bot-child',
    version: 5,
    name: 'Child Worker',
    permissionPolicy: 'workspace_auto' as const,
  };

  // 1. Safety-floor block (canUpgradeToTrusted: false) must NEVER expose Trusted upgrade CTA.
  assert.equal(
    resolveUnattendedBlockedUpgradeTarget({
      info: {
        toolName: 'run_shell',
        canUpgradeToTrusted: false,
        executor: { kind: 'flow', id: 'flow-parent' },
      },
      canElevatePrivilege: true,
      canManageFlows: true,
      parentFlow,
      flows: [parentFlow, childFlow],
      bots: [childBot],
    }),
    null,
  );

  // 2. Delegated child BOT block must target the child BOT rather than elevating the parent Flow.
  const botTarget = resolveUnattendedBlockedUpgradeTarget({
    info: {
      toolName: 'write_file',
      canUpgradeToTrusted: true,
      executor: { kind: 'bot', id: 'bot-child' },
      executorName: 'Child Worker',
    },
    canElevatePrivilege: true,
    canManageFlows: true,
    parentFlow,
    flows: [parentFlow, childFlow],
    bots: [childBot],
  });
  assert.deepEqual(botTarget, { kind: 'bot', bot: childBot });

  // 3. Delegated child Flow block targets the child Flow rather than the parent Flow.
  const subFlowTarget = resolveUnattendedBlockedUpgradeTarget({
    info: {
      toolName: 'write_file',
      canUpgradeToTrusted: true,
      executor: { kind: 'flow', id: 'flow-child' },
    },
    canElevatePrivilege: true,
    canManageFlows: true,
    parentFlow,
    flows: [parentFlow, childFlow],
    bots: [childBot],
  });
  assert.deepEqual(subFlowTarget, { kind: 'flow', flow: childFlow });

  // 4. Direct parent Flow block targets the parent Flow.
  const parentTarget = resolveUnattendedBlockedUpgradeTarget({
    info: {
      toolName: 'write_file',
      canUpgradeToTrusted: true,
      executor: { kind: 'flow', id: 'flow-parent' },
    },
    canElevatePrivilege: true,
    canManageFlows: true,
    parentFlow,
    flows: [parentFlow, childFlow],
    bots: [childBot],
  });
  assert.deepEqual(parentTarget, { kind: 'flow', flow: parentFlow });

  // 5. Already-trusted child BOT returns null (no redundant upgrade CTA).
  assert.equal(
    resolveUnattendedBlockedUpgradeTarget({
      info: {
        toolName: 'write_file',
        canUpgradeToTrusted: true,
        executor: { kind: 'bot', id: 'bot-child' },
      },
      canElevatePrivilege: true,
      canManageFlows: true,
      parentFlow,
      flows: [parentFlow],
      bots: [{ ...childBot, permissionPolicy: 'trusted' }],
    }),
    null,
  );
});

test('canUpgradeAttentionToTrusted honors hard safety floors while allowing eligible high-risk tool approvals', () => {
  const base = {
    hasUpgradeHandler: true,
    kind: 'approval',
    isSwitchOffer: false,
    isLocationRequest: false,
    delegatedToOwner: false,
    category: 'tool_approval',
    details: { toolName: 'write_file' } as Record<string, unknown>,
  };
  assert.equal(canUpgradeAttentionToTrusted(base), true);
  // High-risk, destructive, external write, shell, MCP drift, and CUA approvals are eligible after #263 convergence.
  assert.equal(canUpgradeAttentionToTrusted({ ...base, details: { destructive: true, riskLevel: 'high' } }), true);
  assert.equal(canUpgradeAttentionToTrusted({ ...base, details: { type: 'computer_use', riskLevel: 'high' } }), true);
  assert.equal(
    canUpgradeAttentionToTrusted({
      ...base,
      details: { type: 'controlled_shell', reason: 'SHELL_NETWORK_ACCESS_REVIEW', riskLevel: 'high' },
    }),
    true,
  );
  assert.equal(
    canUpgradeAttentionToTrusted({
      ...base,
      details: { externalFile: true, reason: 'EXTERNAL_FILE_WRITE_REVIEW', riskLevel: 'high' },
    }),
    true,
  );
  // Hard security floors, explicit handoffs/approval steps, SEC-03, and untrusted workspace skills stay blocked.
  assert.equal(
    canUpgradeAttentionToTrusted({ ...base, details: { safetyFloorCategory: 'privilege_escalation' } }),
    false,
  );
  assert.equal(canUpgradeAttentionToTrusted({ ...base, details: { nonBypassableOnTrustedUpgrade: true } }), false);
  assert.equal(canUpgradeAttentionToTrusted({ ...base, details: { type: 'flow_approval' } }), false);
  assert.equal(canUpgradeAttentionToTrusted({ ...base, details: { type: 'browser_handoff' } }), false);
  assert.equal(canUpgradeAttentionToTrusted({ ...base, details: { reason: 'UNTRUSTED_WORKSPACE_SKILL_READ' } }), false);
  assert.equal(canUpgradeAttentionToTrusted({ ...base, details: { reason: 'SKILL_LEARNING_CONFIRMATION' } }), false);
  assert.equal(canUpgradeAttentionToTrusted({ ...base, details: { groupChatId: 'grp-1' } }), false);
  assert.equal(canUpgradeAttentionToTrusted({ ...base, details: { approvalRoute: 'owner_dm_only' } }), false);
  assert.equal(canUpgradeAttentionToTrusted({ ...base, delegatedToOwner: true }), false);
});

test('matchesAttentionUpgradeTarget blocks cross-entity delegations from elevating outer BOT or Flow', () => {
  // Direct BOT match succeeds; delegated Flow or sub-BOT mismatch fails
  assert.equal(
    matchesAttentionUpgradeTarget(
      { executor: { kind: 'bot', id: 'bot-a' }, botId: 'bot-a' },
      { kind: 'bot', id: 'bot-a' },
    ),
    true,
  );
  assert.equal(
    matchesAttentionUpgradeTarget(
      { executor: { kind: 'flow', id: 'flow-b' }, botId: 'bot-a' },
      { kind: 'bot', id: 'bot-a' },
    ),
    false,
  );
  assert.equal(
    matchesAttentionUpgradeTarget(
      { executor: { kind: 'bot', id: 'bot-child' }, botId: 'bot-a' },
      { kind: 'bot', id: 'bot-a' },
    ),
    false,
  );
  assert.equal(
    matchesAttentionUpgradeTarget({ flowId: 'flow-b', botId: 'bot-a' }, { kind: 'bot', id: 'bot-a' }),
    false,
  );

  // Direct Flow match succeeds; object_call child BOT or flow_call child Flow mismatch fails
  assert.equal(
    matchesAttentionUpgradeTarget(
      { executor: { kind: 'flow', id: 'flow-x' }, flowId: 'flow-x' },
      { kind: 'flow', id: 'flow-x' },
    ),
    true,
  );
  assert.equal(
    matchesAttentionUpgradeTarget(
      { executor: { kind: 'bot', id: 'bot-sub' }, flowId: 'flow-x' },
      { kind: 'flow', id: 'flow-x' },
    ),
    false,
  );
  assert.equal(
    matchesAttentionUpgradeTarget(
      { executor: { kind: 'flow', id: 'flow-child' }, flowId: 'flow-x' },
      { kind: 'flow', id: 'flow-x' },
    ),
    false,
  );
  assert.equal(
    matchesAttentionUpgradeTarget({ botId: 'bot-sub', flowId: 'flow-x' }, { kind: 'flow', id: 'flow-x' }),
    false,
  );
});

test('formatRemoteErrorMessage maps HOST_REMOTE_ELEVATION_DISABLED to dedicated localized copy', () => {
  const err = new RemoteProtocolError('REMOTE_PRIVILEGE_REQUIRED', {
    reason: 'HOST_REMOTE_ELEVATION_DISABLED',
  });
  const genericEn = formatRemoteErrorMessage({ code: 'REMOTE_PRIVILEGE_REQUIRED' }, 'en');
  const disabledEn = formatRemoteErrorMessage(err, 'en');
  const genericZh = formatRemoteErrorMessage({ code: 'REMOTE_PRIVILEGE_REQUIRED' }, 'zh-CN');
  const disabledZh = formatRemoteErrorMessage(err, 'zh-CN');

  assert.notEqual(disabledEn, genericEn);
  assert.ok(disabledEn.includes('Remote Access'));
  assert.notEqual(disabledZh, genericZh);
  assert.ok(disabledZh.includes('远程访问'));
});

test('P0-2: legacy Flow without permissionPolicy normalizes fail-closed to ask while BOT defaults to workspace_auto', async () => {
  const { normalizeMobileExecutorPolicy } = await import('./features/flows/flowPrivilegeHelpers');
  assert.equal(normalizeMobileExecutorPolicy('flow', undefined), 'ask');
  assert.equal(normalizeMobileExecutorPolicy('flow', 'ask'), 'ask');
  assert.equal(normalizeMobileExecutorPolicy('flow', 'workspace_auto'), 'workspace_auto');
  assert.equal(normalizeMobileExecutorPolicy('flow', 'trusted'), 'trusted');
  assert.equal(normalizeMobileExecutorPolicy('bot', undefined), 'workspace_auto');
  assert.equal(normalizeMobileExecutorPolicy('bot', 'ask'), 'ask');
  assert.equal(normalizeMobileExecutorPolicy('bot', 'trusted'), 'trusted');
});
