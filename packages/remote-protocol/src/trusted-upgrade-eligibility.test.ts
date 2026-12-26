import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isTrustedUpgradeEligibleApprovalDetails,
  NON_TRUSTED_UPGRADEABLE_APPROVAL_REASONS,
  NON_TRUSTED_UPGRADEABLE_APPROVAL_TYPES,
} from './trusted-upgrade-eligibility';

test('isTrustedUpgradeEligibleApprovalDetails allows eligible routine and high-risk approvals', () => {
  const eligibleCases: Array<[string, Record<string, unknown>]> = [
    ['routine workspace write', { toolName: 'write_file', riskLevel: 'low' }],
    [
      'high-risk networked shell',
      {
        type: 'controlled_shell',
        toolName: 'run_shell',
        riskLevel: 'high',
        destructive: true,
        reason: 'SHELL_NETWORK_ACCESS_REVIEW',
      },
    ],
    [
      'dangerous shell command',
      {
        type: 'controlled_shell',
        toolName: 'run_shell',
        riskLevel: 'high',
        destructive: true,
        shellCatastrophic: true,
        reason: 'SHELL_DANGEROUS_COMMAND_REVIEW',
      },
    ],
    [
      'external file write',
      {
        type: 'object_action',
        toolName: 'write_file',
        riskLevel: 'high',
        external: true,
        externalFile: true,
        outsideWorkspace: true,
        reason: 'EXTERNAL_FILE_WRITE_REVIEW',
      },
    ],
    [
      'drifted or destructive MCP tool',
      {
        type: 'local_mcp_tool',
        toolName: 'mcp_notion_delete',
        riskLevel: 'high',
        destructive: true,
        reason: 'MCP_DEFINITION_DRIFT',
      },
    ],
    [
      'computer use action including unverified frontmost app',
      {
        type: 'computer_use',
        toolName: 'cua_type',
        riskLevel: 'high',
        destructive: true,
        reason: 'FRONTMOST_APP_UNVERIFIED',
      },
    ],
    [
      'mutating vault HTTP request',
      {
        type: 'controlled_http',
        toolName: 'http_request',
        riskLevel: 'high',
        destructive: true,
        reason: 'VAULT_HTTP_INJECTION_REVIEW',
      },
    ],
    [
      'non-escalation BOT lifecycle or settings action',
      {
        type: 'bot_lifecycle',
        toolName: 'update_bot',
        riskLevel: 'medium',
        reason: 'BOT_UPDATE_CONFIRMATION',
      },
    ],
    [
      'non-escalation settings action',
      {
        type: 'settings_action',
        toolName: 'app_settings_update',
        riskLevel: 'medium',
      },
    ],
    [
      'unclassified native CLI tool review (auto-allowed under Full access)',
      {
        type: 'native_tool',
        toolName: 'FutureNativeTool',
        riskLevel: 'high',
        reason: 'UNKNOWN_NATIVE_TOOL_REVIEW',
      },
    ],
  ];

  for (const [label, details] of eligibleCases) {
    assert.equal(isTrustedUpgradeEligibleApprovalDetails(details), true, `expected eligible: ${label}`);
  }
});

test('isTrustedUpgradeEligibleApprovalDetails blocks hard security floors, handoffs, SEC-03, and untrusted workspace skills', () => {
  assert.equal(isTrustedUpgradeEligibleApprovalDetails(undefined), false);

  const blockedCases: Array<[string, Record<string, unknown>]> = [
    ['privilege escalation safety floor', { safetyFloorCategory: 'privilege_escalation', riskLevel: 'high' }],
    ['explicit nonBypassableOnTrustedUpgrade flag', { nonBypassableOnTrustedUpgrade: true }],
    [
      'OS TCC permission preflight context',
      { osPermission: { permissionId: 'automation', settingsArea: 'automation', status: 'not-determined' } },
    ],
    ['secretHandoff defense-in-depth flag', { secretHandoff: true }],
    ['ephemeralPrivacy defense-in-depth flag', { ephemeralPrivacy: true }],
    ['workspace skill trust eligible flag', { workspaceSkillTrustEligible: true }],
    ['native group chat id', { groupChatId: 'grp-1' }],
    ['root group chat id', { rootGroupChatId: 'grp-root' }],
    [
      'private native group chat desktop control (cua_*)',
      { groupChatId: 'grp-1', privateOwnerGroup: true, toolName: 'cua_click' },
    ],
    ['owner_dm_only approval route', { approvalRoute: 'owner_dm_only' }],
    ['ownerDmOnly flag', { ownerDmOnly: true }],
    ['requesterOnly flag', { requesterOnly: true }],
    ['generic type must not shadow restricted approvalType', { type: 'tool_approval', approvalType: 'flow_approval' }],
    [
      'generic reason must not shadow restricted sensitiveReason',
      { reason: 'TOOL_APPROVAL_REQUIRED', sensitiveReason: 'BOT_PERMISSION_WIDEN_CONFIRMATION' },
    ],
  ];

  for (const [label, details] of blockedCases) {
    assert.equal(isTrustedUpgradeEligibleApprovalDetails(details), false, `expected blocked: ${label}`);
  }

  assert.equal(
    isTrustedUpgradeEligibleApprovalDetails({
      type: 'controlled_shell',
      toolName: 'run_shell',
      groupChatId: 'grp-1',
      privateOwnerGroup: true,
      riskLevel: 'medium',
    }),
    true,
    'private owner native group non-CUA approval should be eligible for trusted upgrade',
  );

  for (const blockedType of NON_TRUSTED_UPGRADEABLE_APPROVAL_TYPES) {
    assert.equal(
      isTrustedUpgradeEligibleApprovalDetails({ type: blockedType }),
      false,
      `expected blocked type: ${blockedType}`,
    );
    assert.equal(
      isTrustedUpgradeEligibleApprovalDetails({ approvalType: blockedType }),
      false,
      `expected blocked approvalType: ${blockedType}`,
    );
  }

  for (const blockedReason of NON_TRUSTED_UPGRADEABLE_APPROVAL_REASONS) {
    assert.equal(
      isTrustedUpgradeEligibleApprovalDetails({ reason: blockedReason }),
      false,
      `expected blocked reason: ${blockedReason}`,
    );
    assert.equal(
      isTrustedUpgradeEligibleApprovalDetails({ sensitiveReason: blockedReason }),
      false,
      `expected blocked sensitiveReason: ${blockedReason}`,
    );
  }

  assert.equal(
    isTrustedUpgradeEligibleApprovalDetails({
      type: 'controlled_shell',
      toolName: 'run_shell',
      riskLevel: 'high',
      reason: 'ENV_DUMP_CONFIRM',
    }),
    false,
    'full env dump confirmation must never offer one-click trusted upgrade',
  );
  assert.equal(
    isTrustedUpgradeEligibleApprovalDetails({
      type: 'tool_approval',
      toolName: 'read_file',
      riskLevel: 'high',
      reason: 'SENSITIVE_CREDENTIAL_PROMPT_EACH_TIME',
    }),
    false,
    'per-call sensitive credential confirmation must never offer one-click trusted upgrade',
  );
});
