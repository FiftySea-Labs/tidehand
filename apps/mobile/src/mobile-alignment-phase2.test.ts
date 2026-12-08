import assert from 'node:assert/strict';
import test from 'node:test';
import { WORKSPACE_SKILL_TRUST_CAPABILITY, type EffectiveAclView } from '@tidehand/remote-protocol';
import {
  normalizeUsageBreakdownRows,
  resolveMobileWeixinStatus,
  type MobileChannelSummary,
} from './features/bots/controlAndInsightsStore';
import {
  canBrowseWorkspaceTreeOnHost,
  canGlobalSearchOnHost,
  canInspectCapabilitiesOnHost,
  canManageCapabilitiesOnHost,
  canTrustWorkspaceSkillsOnHost,
  canViewUsageOnHost,
  formatRemoteErrorMessage,
} from './features/security/aclPermissions';
import { MOBILE_REMOTE_CAPABILITIES } from './transport/connectHost';

test('MOBILE_REMOTE_CAPABILITIES advertises Phase 2 capabilities (search-v1, usage-v1, capabilities-manage-v1)', () => {
  const caps = new Set<string>(MOBILE_REMOTE_CAPABILITIES);
  assert.equal(caps.has('search-v1'), true);
  assert.equal(caps.has('usage-v1'), true);
  assert.equal(caps.has('capabilities-manage-v1'), true);
  assert.equal(caps.has(WORKSPACE_SKILL_TRUST_CAPABILITY), true);
});

test('Phase 2 ACL helpers degrade gracefully on older hosts and enforce owner/member boundaries', () => {
  const fullCaps = new Set(['search-v1', 'usage-v1', 'capabilities-manage-v1']);
  const legacyCaps = new Set(['diff-v1', 'sync-v1']);

  const ownerAcl: EffectiveAclView = {
    principalId: 'owner',
    displayName: 'Owner',
    preset: 'owner',
    aclVersion: 1,
    isOwner: true,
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
  };

  const familyAcl: EffectiveAclView = {
    principalId: 'member:alice',
    displayName: 'Alice',
    preset: 'family',
    aclVersion: 2,
    isOwner: false,
    botModes: { b1: 'chat_isolated' },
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
  };

  // Legacy hosts safely hide Phase 2 surfaces
  assert.equal(canGlobalSearchOnHost(legacyCaps), false);
  assert.equal(canViewUsageOnHost(legacyCaps), false);
  assert.equal(canInspectCapabilitiesOnHost(ownerAcl, legacyCaps), false);
  assert.equal(canManageCapabilitiesOnHost(ownerAcl, legacyCaps), false);
  assert.equal(canBrowseWorkspaceTreeOnHost(ownerAcl, legacyCaps), false);

  // Updated hosts expose search/usage to both Owner and Family, while restricting MCP/Skills & workspace tree properly
  assert.equal(canGlobalSearchOnHost(fullCaps), true);
  assert.equal(canViewUsageOnHost(fullCaps), true);
  assert.equal(canInspectCapabilitiesOnHost(ownerAcl, fullCaps), true);
  assert.equal(canManageCapabilitiesOnHost(ownerAcl, fullCaps), true);
  assert.equal(canTrustWorkspaceSkillsOnHost(ownerAcl, fullCaps), false);
  assert.equal(canTrustWorkspaceSkillsOnHost(ownerAcl, new Set([...fullCaps, WORKSPACE_SKILL_TRUST_CAPABILITY])), true);
  assert.equal(
    canTrustWorkspaceSkillsOnHost(familyAcl, new Set([...fullCaps, WORKSPACE_SKILL_TRUST_CAPABILITY])),
    false,
  );
  assert.equal(canBrowseWorkspaceTreeOnHost(ownerAcl, fullCaps), true);

  assert.equal(canInspectCapabilitiesOnHost(familyAcl, fullCaps), false);
  assert.equal(canManageCapabilitiesOnHost(familyAcl, fullCaps), false);
  assert.equal(canBrowseWorkspaceTreeOnHost(familyAcl, fullCaps), false);

  // Clear bilingual message for auto-rolled-back MCP probe failure
  assert.ok(formatRemoteErrorMessage({ code: 'MCP_PROBE_FAILED' }, 'zh-CN').includes('回滚'));
  assert.ok(formatRemoteErrorMessage({ code: 'MCP_PROBE_FAILED' }, 'en').includes('rolled back'));
});

test('normalizeUsageBreakdownRows maps host totalTokens/share/secondary fields safely without NaN', () => {
  const rows = normalizeUsageBreakdownRows([
    {
      key: 'openai:gpt-4o',
      label: 'gpt-4o',
      secondary: 'OpenAI',
      totalTokens: 1500,
      share: 0.425,
      runs: 3,
      apiCostUsd: 0.05,
    },
    {
      key: 'bot:b1',
      label: 'Helper',
      tokens: 500,
      runs: 1,
    },
    {
      key: 'bad',
      label: 'Malformed',
      totalTokens: Number.NaN,
      runs: -2,
    },
    null,
  ]);
  assert.equal(rows.length, 3);
  assert.equal(rows[0]!.tokens, 1500);
  assert.equal(rows[0]!.sharePercent, 42.5);
  assert.equal(rows[0]!.sublabel, 'OpenAI');
  assert.equal(rows[1]!.tokens, 500);
  assert.equal(rows[2]!.tokens, 0);
  assert.equal(rows[2]!.runs, 0);
});

test('resolveMobileWeixinStatus maps connected, expired, reply-window, connecting, and offline states accurately', () => {
  const base: MobileChannelSummary = {
    id: 'ch_wx',
    name: 'Personal WeChat',
    platform: 'weixin',
    enabled: true,
    status: 'connected',
    ownerBound: true,
    updatedAt: 1700000000000,
  };

  assert.deepEqual(resolveMobileWeixinStatus(base), {
    tone: 'success',
    labelKey: 'mobile.settings.weixinStatusConnected',
    hintKey: 'mobile.settings.weixinDesktopManageHint',
  });
  assert.deepEqual(resolveMobileWeixinStatus({ ...base, status: 'error', errorCode: 'WEIXIN_SESSION_EXPIRED' }), {
    tone: 'danger',
    labelKey: 'mobile.settings.weixinStatusExpired',
    hintKey: 'mobile.settings.weixinExpiredHint',
  });
  assert.deepEqual(resolveMobileWeixinStatus({ ...base, lastDeliveryError: 'WEIXIN_REPLY_WINDOW_EXPIRED' }), {
    tone: 'warning',
    labelKey: 'mobile.settings.weixinStatusConnected',
    hintKey: 'mobile.settings.weixinReplyWindowHint',
  });
  assert.deepEqual(resolveMobileWeixinStatus({ ...base, status: 'connecting' }), {
    tone: 'warning',
    labelKey: 'mobile.settings.weixinStatusConnecting',
    hintKey: 'mobile.settings.weixinDesktopManageHint',
  });
  assert.deepEqual(resolveMobileWeixinStatus({ ...base, enabled: false, status: 'offline' }), {
    tone: 'muted',
    labelKey: 'mobile.settings.weixinStatusOffline',
    hintKey: 'mobile.settings.weixinDesktopManageHint',
  });
});
