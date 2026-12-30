import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { WorkspaceFrameCache, type EffectiveAclView, type RemoteRpcClient } from '@tidehand/remote-protocol';
import { createMultiHostPool, type HostPoolProfile } from '@tidehand/remote-client';
import { runBackgroundQuickApproval } from './features/notifications/quickApprovalRunner';
import {
  canChatWithBot,
  canCreateBotSession,
  canManageSchedules,
  canReadBotWorkspace,
  canRunFlow,
  canSwitchBotModel,
  canTriggerScheduleTrial,
  canUndoBotTurnChanges,
  canUploadBotAttachment,
  formatRemoteErrorMessage,
  getAclRoleLabel,
  isOwnerAcl,
} from './features/security/aclPermissions';
import { interceptIncomingDeepLink } from './transport/pairIntentStore';

const __dirname = dirname(fileURLToPath(import.meta.url));
const mobileRoot = join(__dirname, '..');
const repoRoot = join(mobileRoot, '..', '..');

test('P0-2: runBackgroundQuickApproval dials ephemeral session when disconnected, closes it, and emits local receipt', async () => {
  const notices: Array<{ title: string; body: string }> = [];
  let ephemeralClosed = false;
  const responded: Array<Record<string, unknown>> = [];

  const mockRpc = {
    invoke: async (action: string, input: Record<string, unknown>) => {
      if (action === 'attention.list') {
        return [
          {
            id: 'att-99',
            kind: 'approval',
            version: 2,
            status: 'pending',
            details: { toolName: 'read_file', path: 'notes.md', summary: 'Read file' },
          },
        ];
      }
      if (action === 'attention.respond') {
        responded.push(input);
        return { ok: true };
      }
      throw new Error(`unexpected ${action}`);
    },
  } as unknown as RemoteRpcClient;

  const res = await runBackgroundQuickApproval({
    hostId: 'host-1',
    attentionId: 'att-99',
    decision: 'allow',
    requiresUnlock: false,
    requestId: 'req-bg-1',
    language: 'zh-CN',
    getExistingRpc: () => null,
    connectEphemeralHost: async () => ({
      rpc: mockRpc,
      close: () => {
        ephemeralClosed = true;
      },
    }),
    notifyOutcome: (title, body) => {
      notices.push({ title, body });
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.usedEphemeralConnection, true);
  assert.equal(ephemeralClosed, true);
  assert.equal(responded.length, 1);
  assert.equal(responded[0]!.decision, 'allow');
  assert.equal(notices.length, 1);
  assert.ok(notices[0]!.body.includes('批准'));

  // High-risk L1 approval is strictly blocked before dialing.
  let dialedForHighRisk = false;
  const blocked = await runBackgroundQuickApproval({
    hostId: 'host-1',
    attentionId: 'att-100',
    decision: 'allow',
    requiresUnlock: true,
    requestId: 'req-bg-2',
    language: 'en',
    getExistingRpc: () => null,
    connectEphemeralHost: async () => {
      dialedForHighRisk = true;
      return null;
    },
    notifyOutcome: (title, body) => {
      notices.push({ title, body });
    },
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'HIGH_RISK_LOCKSCREEN_FORBIDDEN');
  assert.equal(dialedForHighRisk, false);

  // Deep link preserves query parameters for Android quick actions and Flow runId.
  assert.equal(
    interceptIncomingDeepLink('tidehand://host/host-1/attention/att-99?quickAction=allow_once'),
    '/inbox?attentionId=att-99&quickAction=allow_once',
  );
  assert.equal(
    interceptIncomingDeepLink('tidehand://host/host-1/bots/bot-a/sessions/sess-1'),
    '/bots/bot-a?sessionId=sess-1',
  );
  assert.equal(
    interceptIncomingDeepLink('tidehand://host/host-1/flows/flow-a?runId=run-42'),
    '/flows/flow-a?runId=run-42',
  );
});

test('P0-3: multi-host pool invokes probeAlive on short foreground resume and reconnects when half-open', async () => {
  let fakeNow = 10_000;
  let connectCount = 0;
  let probeCalls = 0;
  const probeResult = false;

  const kvMap = new Map<string, string>();
  const pool = createMultiHostPool({
    workspaceCache: new WorkspaceFrameCache({
      getItem: (k) => kvMap.get(k) ?? null,
      setItem: (k, v) => {
        kvMap.set(k, v);
      },
      removeItem: (k) => {
        kvMap.delete(k);
      },
    }),
    now: () => fakeNow,
    monotonicNow: () => fakeNow,
    connectHost: async (_profile, mode) => {
      connectCount++;
      return {
        mode,
        route: 'relay',
        probeAlive: async () => {
          probeCalls++;
          return probeResult;
        },
        promoteToFull: async () => {},
        demoteToPresence: async () => {},
        close: () => {},
      };
    },
  });

  const profile: HostPoolProfile = {
    hostId: 'host-probe-1',
    alias: 'Mac',
    hostPubKey: 'pk-1',
    relayUrl: 'https://relay.tidehand.app',
    order: 0,
  };
  pool.addHost(profile);
  pool.start(profile.hostId);
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(connectCount, 1);

  // Short background (<25s) followed by foreground must probe and reconnect if probe returns false.
  await pool.onAppStateChange('background');
  fakeNow += 5_000;
  await pool.onAppStateChange('active');
  await new Promise((r) => setTimeout(r, 25));

  assert.equal(probeCalls, 1);
  assert.equal(connectCount, 2);

  // Rate-limit Retry-After propagates cleanly without throwing.
  pool.reportHostRetryAfter(profile.hostId, 5_000);
  pool.stopAll();
});

test('P0-4: M18 ACL permission helpers enforce read_only vs chat_isolated vs owner and format quota errors', () => {
  const memberAcl: EffectiveAclView = {
    principalId: 'mem-1',
    displayName: 'Alex',
    preset: 'family',
    isOwner: false,
    aclVersion: 1,
    botModes: {
      'bot-ro': 'read_only',
      'bot-chat': 'chat_isolated',
    },
    flowModes: {
      'flow-view': 'view_results',
      'flow-run': 'run',
    },
    capabilities: {
      canApproveTools: 'delegate_to_owner',
      workspaceBrowseAndDiff: true,
      workspaceApplyUndo: false,
      artifactDownload: true,
      attachmentUpload: false,
      canSelectBotModel: false,
      canToggleSchedules: false,
    },
  };

  assert.equal(getAclRoleLabel(memberAcl, 'en'), 'Shared member · Alex');
  assert.equal(canChatWithBot(memberAcl, 'bot-ro'), false);
  assert.equal(canCreateBotSession(memberAcl, 'bot-ro'), false);
  assert.equal(canReadBotWorkspace(memberAcl, 'bot-ro'), true);
  assert.equal(canChatWithBot(memberAcl, 'bot-chat'), true);
  assert.equal(canUploadBotAttachment(memberAcl, 'bot-chat'), false);
  assert.equal(canSwitchBotModel(memberAcl, 'bot-chat'), false);
  assert.equal(canUndoBotTurnChanges(memberAcl, 'bot-chat'), false);
  assert.equal(canRunFlow(memberAcl, 'flow-view'), false);
  assert.equal(canRunFlow(memberAcl, 'flow-run'), true);
  assert.equal(canManageSchedules(memberAcl), false);
  assert.equal(canTriggerScheduleTrial(memberAcl), false);

  // Strict fail-closed when remote effectiveAcl is unloaded (null/undefined).
  assert.equal(isOwnerAcl(null), false);
  assert.equal(canChatWithBot(null, 'bot-chat'), false);
  assert.equal(canCreateBotSession(null, 'bot-chat'), false);
  assert.equal(canSwitchBotModel(null, 'bot-chat'), false);
  assert.equal(canRunFlow(null, 'flow-run'), false);
  assert.equal(canManageSchedules(null), false);

  // Session ownership enforcement for canSwitchBotModel on chat_shared sessions.
  const modelMemberAcl: EffectiveAclView = {
    ...memberAcl,
    botModes: { ...memberAcl.botModes, 'bot-shared': 'chat_shared' },
    capabilities: { ...memberAcl.capabilities, canSelectBotModel: true },
  };
  assert.equal(canSwitchBotModel(modelMemberAcl, 'bot-shared', { ownerPrincipalId: 'mem-1' }), true);
  assert.equal(canSwitchBotModel(modelMemberAcl, 'bot-shared', { ownerPrincipalId: 'owner' }), false);
  assert.equal(canSwitchBotModel(modelMemberAcl, 'bot-shared', {}), false);

  assert.ok(formatRemoteErrorMessage({ code: 'QUOTA_EXCEEDED' }, 'zh-CN').includes('配额'));
  assert.ok(formatRemoteErrorMessage({ code: 'ACL_FORBIDDEN' }, 'en').toLowerCase().includes('shared access'));
});

test('P0-5 & P0-6: Geist TTF assets, font loading, real settings diagnostics, and CI workflows are in place', () => {
  for (const name of ['Geist-Regular.ttf', 'Geist-Medium.ttf', 'Geist-SemiBold.ttf', 'Geist-Bold.ttf']) {
    assert.equal(existsSync(join(mobileRoot, 'assets', 'fonts', name)), true, `Missing ${name}`);
  }
  const layoutSrc = readFileSync(join(mobileRoot, 'app', '_layout.tsx'), 'utf8');
  assert.ok(layoutSrc.includes('useFonts'));
  assert.ok(layoutSrc.includes('Geist-Regular'));

  const settingsSrc = readFileSync(join(mobileRoot, 'app', '(tabs)', 'settings.tsx'), 'utf8');
  const settingsHomeSrc = readFileSync(
    join(mobileRoot, 'src', 'features', 'settings', 'components', 'SettingsHomeList.tsx'),
    'utf8',
  );
  const hostSectionSrc = readFileSync(
    join(mobileRoot, 'src', 'features', 'settings', 'sections', 'HostSectionContent.tsx'),
    'utf8',
  );
  assert.equal(settingsSrc.includes('LAN direct handshake verified with Ed25519 device cert'), false);
  assert.equal(hostSectionSrc.includes('LAN direct handshake verified with Ed25519 device cert'), false);
  assert.ok(settingsHomeSrc.includes('getAclRoleLabel'));
  assert.ok(hostSectionSrc.includes('getAclRoleLabel'));

  assert.equal(existsSync(join(mobileRoot, 'src', 'components', 'PrivacyOverlay.tsx')), false);
  assert.equal(existsSync(join(repoRoot, '.github', 'workflows', 'release-mobile.yml')), true);
  assert.equal(existsSync(join(repoRoot, '.github', 'workflows', 'deploy-remote-workers.yml')), true);

  const otaWorkflow = readFileSync(join(repoRoot, '.github', 'workflows', 'mobile-ota.yml'), 'utf8');
  assert.ok(otaWorkflow.includes('--r2-bucket'));
  assert.ok(otaWorkflow.includes('MOBILE_OTA_R2_ACCESS_KEY_ID'));
});

test('RemoteAppContext advertises full MOBILE_REMOTE_CAPABILITIES including bot-groups-v1 and group-chat-v1', () => {
  const connectHostSrc = readFileSync(join(mobileRoot, 'src', 'transport', 'connectHost.ts'), 'utf8');
  assert.ok(connectHostSrc.includes('export const MOBILE_REMOTE_CAPABILITIES'));
  for (const cap of ['diff-v1', 'push-seal-v1', 'voice-host-stt-v1', 'sync-v1', 'bot-groups-v1', 'group-chat-v1']) {
    assert.ok(connectHostSrc.includes(`'${cap}'`), `MOBILE_REMOTE_CAPABILITIES missing ${cap}`);
  }
  const ctxSrc = readFileSync(join(mobileRoot, 'src', 'context', 'remote-app', 'useMultiHostPool.ts'), 'utf8');
  assert.ok(ctxSrc.includes('capabilities: MOBILE_REMOTE_CAPABILITIES'));
  assert.equal(
    ctxSrc.includes("capabilities: ['diff-v1', 'push-seal-v1', 'voice-host-stt-v1', 'sync-v1']"),
    false,
    'RemoteAppContext must not hardcode stale capability subsets',
  );
});

test('AC-M02-9: iOS ATS configures ts.net exception and mobile filters raw 100.64.0.0/10 overlay hints', () => {
  const appConfigSrc = readFileSync(join(mobileRoot, 'app.config.ts'), 'utf8');
  assert.ok(appConfigSrc.includes("'ts.net'"), 'app.config.ts must declare ts.net ATS exception');
  assert.ok(appConfigSrc.includes('NSIncludesSubdomains: true'));
  assert.ok(appConfigSrc.includes('NSExceptionAllowsInsecureHTTPLoads: true'));

  const ctxSrc = readFileSync(join(mobileRoot, 'src', 'context', 'remote-app', 'useMultiHostPool.ts'), 'utf8');
  assert.ok(ctxSrc.includes('isIosAtsSafeDirectEndpoint'));
  assert.ok(ctxSrc.includes('tryUpgradeRelayToOverlay'));
  assert.ok(ctxSrc.includes('updateHostOverlayHints'));
});

test('a stale lock-screen allow action cannot grant a changed, hidden or incomplete operation', async () => {
  for (const patch of [
    { details: { toolName: 'write_file' } },
    { delegatedToOwner: true },
    { approvalViewMode: 'readonly_waiting' },
    { status: 'denied' },
    { expiresAt: 1 },
    { kind: 'input' },
    { details: { toolName: 'write_file', path: 'report.md', riskLevel: 'high' } },
  ]) {
    const calls: string[] = [];
    const rpc = {
      invoke: async (action: string) => {
        calls.push(action);
        return [
          {
            id: 'approval',
            kind: 'approval',
            version: 2,
            status: 'pending',
            details: { toolName: 'write_file', path: 'report.md' },
            ...patch,
          },
        ];
      },
    } as unknown as RemoteRpcClient;
    const result = await runBackgroundQuickApproval({
      hostId: 'host',
      attentionId: 'approval',
      decision: 'allow',
      requiresUnlock: false,
      requestId: 'check',
      language: 'en',
      getExistingRpc: () => rpc,
      connectEphemeralHost: async () => null,
    });
    assert.equal(result.ok, false);
    assert.deepEqual(calls, ['attention.list']);
  }
});
