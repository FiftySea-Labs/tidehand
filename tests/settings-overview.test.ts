import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  formatOverviewCost,
  formatOverviewTokens,
  isRemoteActionAllowed,
  parseRemoteSettingsOverview,
  SETTINGS_OVERVIEW_CAPABILITY,
} from '@tidehand/remote-protocol';
import { createChannels } from '../src/main/channels';
import { createSettingsOverviewService } from '../src/main/core/settings-overview';
import { createMcp } from '../src/main/domains/mcp';
import { createRemoteAclEnforcer, createRemoteAclStore } from '../src/main/remote/acl';
import { createRuntime } from '../src/main/runtime/runs';
import { openWorkspace } from '../src/main/storage/sqlite';
import type { SettingsOverviewSnapshot } from '../src/shared/settings-overview';

test('settings.getOverview aggregates all real main-process health contracts with zero secrets', async () => {
  const warnings: string[] = [];
  const svc = createSettingsOverviewService({
    getModelsDirectory: () => ({
      selection: { kind: 'direct', connectionId: 'conn-local', modelId: 'qwen3' },
      botSelection: { kind: 'direct', connectionId: 'conn-ds', modelId: 'deepseek-chat' },
      connections: [
        {
          id: 'conn-ds',
          name: 'DeepSeek',
          kind: 'pi',
          presetId: 'deepseek-api',
          baseUrl: 'https://api.deepseek.com/v1',
          enabled: true,
          hasCredential: false,
          authStatus: 'unverified',
          apiKey: 'sk-should-never-leak',
        },
        {
          id: 'conn-local',
          name: 'Ollama (Local)',
          kind: 'pi',
          presetId: 'ollama',
          baseUrl: 'http://127.0.0.1:11434/v1',
          enabled: true,
          hasCredential: false,
          authStatus: 'passed',
        },
        {
          id: 'conn-oauth',
          name: 'OpenAI OAuth',
          kind: 'codex',
          authMode: 'oauth',
          enabled: true,
          hasCredential: true,
          authStatus: 'failed',
        },
        {
          id: 'conn-acp',
          name: 'DeepSeek Harness',
          kind: 'acp-plugin',
          pluginEngineId: 'deepseek-harness',
          enabled: true,
          hasCredential: true,
          authStatus: 'passed',
        },
      ],
      models: [
        {
          id: 'deepseek-chat',
          connectionId: 'conn-ds',
          name: 'DeepSeek Chat',
          modelKey: 'deepseek-chat',
          available: true,
        },
        {
          id: 'qwen3',
          connectionId: 'conn-local',
          name: 'Qwen 3 Local',
          modelKey: 'qwen3',
          available: true,
        },
      ],
      routes: [{ id: 'r1', name: 'Smart Default', enabled: true }],
    }),
    getRuntimesInventory: async () => ({
      tools: [
        {
          id: 'codex',
          group: 'harness',
          displayName: 'Codex',
          source: 'managed',
          updateAvailable: true,
          checkStatus: 'checked',
          phase: 'ready',
          canManage: true,
          canSwitchSource: true,
          canRestorePinned: false,
        },
        {
          id: 'deepseek-harness',
          group: 'harness',
          displayName: 'DeepSeek Harness',
          source: 'missing',
          updateAvailable: false,
          checkStatus: 'checked',
          phase: 'idle',
          canManage: true,
          canSwitchSource: false,
          canRestorePinned: false,
        },
      ],
      preferences: { autoCheck: true, autoUpdateManaged: false },
      updatesAvailableCount: 1,
    }),
    getChannels: () => [
      {
        id: 'ch-feishu',
        version: 4,
        platform: 'feishu',
        name: 'Work Feishu',
        enabled: true,
        status: 'error',
        errorCode: 'AUTH_EXPIRED',
      },
      { id: 'ch-tg', version: 2, platform: 'telegram', name: 'Personal TG', enabled: true, status: 'connected' },
    ],
    getWebhooks: () => [{ id: 'wh-1', enabled: true, secret: 'whsec_secret_never_leak' }],
    getRemoteState: async () => ({
      settings: { enabled: true, relayMode: 'default' },
      lan: { listening: true },
      relay: { mode: 'default', status: 'online' },
      activeConnections: [{ deviceId: 'dev-1', route: 'relay' }],
      pendingPairings: [{ requestId: 'pair-1' }],
    }),
    getMcpServers: () => [
      { id: 'mcp-1', enabled: true, status: 'ready' },
      { id: 'mcp-2', enabled: true, status: 'MCP_CONNECTION_FAILED' },
      { id: 'mcp-3', enabled: true, status: 'configured' },
    ],
    getSkills: () => [{ id: 'sk-1', enabled: true }],
    getApprovalRules: () => [{ id: 'rule-1' }, { id: 'rule-2' }],
    getBrowserSettings: () => ({ enabled: true }),
    getComputerUseSettings: () => ({ enabled: false }),
    getUpdatesState: () => ({
      status: 'downloaded',
      downloadedRelease: { version: '0.2.0', releaseDate: '2026-12-04' },
    }),
    getDesktopSettings: () => ({ loginItem: { enabled: true, supported: true, requiresApproval: true } }),
    getBots: () => [
      { id: 'bot-1', name: 'Harbor', archived: false },
      {
        id: 'bot-2',
        name: 'Quill',
        archived: false,
        selection: { kind: 'direct', connectionId: 'conn-ds', modelId: 'deepseek-chat' },
      },
      { id: 'bot-3', name: 'ArchivedBot', archived: true },
    ],
    getGroupChats: () => [{ id: 'grp-1', archived: false }],
    getFlows: () => [{ id: 'flow-1', archived: false }],
    getSchedules: () => ({
      rules: [
        { id: 'sch-1', name: 'Morning Brief', enabled: true, nextAt: 2_000_000 },
        { id: 'sch-2', name: 'Disabled', enabled: false, nextAt: 1_000_000 },
      ],
    }),
    getUsage7d: async () =>
      ({
        totals: { totalTokens: 420_000, todayTokens: 55_000, apiCostUsd: 1.85 },
        preferences: { currency: 'CNY', retentionDays: 90, dailyBudgetUsd: 5, monthlyBudgetUsd: 50 },
        budgetStatus: {
          dailySpentUsd: 4.5,
          monthlySpentUsd: 10,
          dailyBudgetUsd: 5,
          monthlyBudgetUsd: 50,
          dailyState: 'warning',
          monthlyState: 'ok',
        },
        series: {
          legend: [],
          points: [
            {
              bucket: '1',
              label: 'D1',
              startDay: '2026-12-01',
              endDay: '2026-12-01',
              totalTokens: 1000,
              totalCostUsd: 0.01,
              values: {},
            },
            {
              bucket: '2',
              label: 'D2',
              startDay: '2026-12-02',
              endDay: '2026-12-02',
              totalTokens: 2000,
              totalCostUsd: 0.02,
              values: {},
            },
          ],
        },
      }) as never,
    getAppVersion: () => ({ version: '0.1.0', gitCommit: 'abc1234' }),
    onWarn: (domain) => warnings.push(domain),
  });

  const snap = (await svc.handlers['settings.getOverview']!({})) as SettingsOverviewSnapshot;
  assert.equal(warnings.length, 0);
  assert.equal(snap.models.activeConnectionsCount, 4);
  assert.equal(snap.models.defaultModelLabel, 'Qwen 3 Local');
  // Non-local pi without authMode is flagged; local Ollama without credentials is NOT flagged
  assert.deepEqual(snap.models.missingCredentialConnectionIds, ['conn-ds']);
  assert.equal(snap.channels.connectedCount, 1);
  assert.equal(snap.channels.errorCount, 1);
  assert.equal(snap.channels.enabledWebhooksCount, 1);
  assert.equal(snap.remote.mode, 'both');
  assert.equal(snap.remote.relayConnected, true);
  assert.equal(snap.remote.lanListening, true);
  assert.equal(snap.remote.relayDevicesCount, 1);
  assert.equal(snap.remote.lanDevicesCount, 0);
  assert.equal(snap.remote.pendingPairingsCount, 1);
  assert.equal(snap.capabilities.connectedMcpCount, 1);
  assert.equal(snap.capabilities.errorMcpCount, 1);
  assert.equal(snap.capabilities.approvalRulesCount, 2);
  assert.equal(snap.updates.availableVersion, '0.2.0');
  assert.equal(snap.workspace.activeBotsCount, 2);
  assert.equal(snap.workspace.nextScheduleName, 'Morning Brief');
  assert.equal(snap.usage7d?.dailyTokens.length, 7);
  assert.equal(snap.usage7d?.currency, 'CNY');
  assert.equal(snap.usage7d?.budgetAlert, 'warning');

  const codes = snap.attention.map((item) => item.code);
  assert.ok(codes.includes('model_missing_credential'));
  assert.ok(codes.includes('model_auth_expired'));
  assert.ok(codes.includes('runtime_missing_required'));
  assert.ok(codes.includes('channel_disconnected'));
  assert.ok(codes.includes('remote_pending_pairing'));
  assert.ok(codes.includes('login_item_approval'));
  assert.ok(codes.includes('usage_budget_alert'));
  assert.ok(codes.includes('runtime_updates_available'));
  assert.ok(codes.includes('app_update_ready'));

  // Verify channel reconnect quickAction carries channelVersion for optimistic locking
  const channelGap = snap.attention.find((item) => item.code === 'channel_disconnected')!;
  assert.deepEqual(channelGap.quickAction, {
    kind: 'reconnect_channel',
    channelId: 'ch-feishu',
    channelVersion: 4,
  });

  // Verify strict severity ordering (error <= warning <= info)
  const rank = { error: 0, warning: 1, info: 2 };
  for (let i = 1; i < snap.attention.length; i += 1) {
    assert.ok(rank[snap.attention[i - 1]!.severity] <= rank[snap.attention[i]!.severity]);
  }

  // Verify affected bots honor botSelection (Harbor inherits botSelection -> conn-ds, Quill uses conn-ds directly)
  const missingKeyGap = snap.attention.find((item) => item.code === 'model_missing_credential')!;
  assert.deepEqual(missingKeyGap.params.affectedBots, ['Harbor', 'Quill']);

  // Verify zero secret leakage
  const serialized = JSON.stringify(snap);
  assert.ok(!serialized.includes('sk-should-never-leak'));
  assert.ok(!serialized.includes('whsec_secret_never_leak'));
});

test('settings.getOverview returns silent healthy state and isolates single-domain failures', async () => {
  const warnings: string[] = [];
  let usageCalled = false;

  const svc = createSettingsOverviewService({
    getModelsDirectory: () => ({
      connections: [
        { id: 'c1', name: 'OpenAI', kind: 'codex', authMode: 'api-key', enabled: true, hasCredential: true },
      ],
      models: [{ id: 'm1', connectionId: 'c1', name: 'GPT-5', modelKey: 'gpt-5', available: true }],
      routes: [],
    }),
    getRuntimesInventory: async () => {
      throw new Error('simulated runtime inventory failure');
    },
    getUsage7d: async () => {
      usageCalled = true;
      return undefined;
    },
    onWarn: (domain) => warnings.push(domain),
  });

  const snap = (await svc.handlers['settings.getOverview']!({ includeUsage7d: false })) as SettingsOverviewSnapshot;
  assert.equal(usageCalled, false);
  assert.deepEqual(warnings, ['runtimes']);
  assert.equal(snap.attention.length, 0);
  assert.equal(snap.models.usableModelsCount, 1);
  assert.equal(snap.usage7d, undefined);
});

test('settings.getOverview integrates with real createMcp and createChannels stores without VERSION_CONFLICT', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-overview-real-'));
  const store = openWorkspace(dir);
  const vault = new Map<string, string>();
  const secrets = {
    get: async (id: string) => vault.get(id),
    set: async (id: string, value: string) => {
      vault.set(id, value);
    },
    remove: async (id: string) => {
      vault.delete(id);
    },
  };

  try {
    const runtime = createRuntime(store);
    const mcp = createMcp(store, secrets);
    const channels = createChannels(store, runtime.runs, secrets);

    // Seed real MCP rows matching createMcp storage format
    store.put('mcp_servers', {
      id: 'mcp-ready',
      name: 'Filesystem',
      transport: 'stdio',
      enabled: true,
      status: 'ready',
      tools: [],
      optOuts: [],
      version: 1,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    store.put('mcp_servers', {
      id: 'mcp-err',
      name: 'Broken MCP',
      transport: 'http',
      url: 'https://example.com/mcp',
      enabled: true,
      status: 'MCP_CONNECTION_FAILED',
      tools: [],
      optOuts: [],
      version: 1,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    // Seed real channel row with version 3 in error state
    store.put('channels', {
      id: 'ch-real-1',
      platform: 'telegram',
      name: 'Ops Bot',
      enabled: true,
      status: 'error',
      errorCode: 'CHANNEL_AUTH_FAILED',
      groupPolicy: 'mention_only',
      pushSchedules: false,
      pushFollowUps: false,
      version: 3,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    const svc = createSettingsOverviewService({
      getMcpServers: () => mcp.handlers['tools.list']!({}) as never,
      getChannels: () => channels.handlers['channels.list']!({}) as never,
    });

    const snap = (await svc.handlers['settings.getOverview']!({ includeUsage7d: false })) as SettingsOverviewSnapshot;
    assert.equal(snap.capabilities.connectedMcpCount, 1);
    assert.equal(snap.capabilities.errorMcpCount, 1);

    const gap = snap.attention.find((item) => item.code === 'channel_disconnected');
    assert.ok(gap);
    assert.equal(gap.quickAction?.kind, 'reconnect_channel');
    if (gap.quickAction?.kind === 'reconnect_channel') {
      assert.equal(gap.quickAction.channelId, 'ch-real-1');
      assert.equal(gap.quickAction.channelVersion, 3);
      // Calling real channels.reconnect with channelVersion must NOT throw VERSION_CONFLICT
      let thrownCode: string | undefined;
      try {
        await channels.handlers['channels.reconnect']!({
          id: gap.quickAction.channelId,
          expectedVersion: gap.quickAction.channelVersion,
        });
      } catch (err) {
        thrownCode = err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : '';
      }
      assert.notEqual(thrownCode, 'VERSION_CONFLICT');
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('remote protocol and ACL restrict settings.getOverview strictly to owner with settings-overview-v1 capability', () => {
  assert.equal(isRemoteActionAllowed('settings.getOverview', new Set()), false);
  assert.equal(isRemoteActionAllowed('settings.getOverview', new Set([SETTINGS_OVERVIEW_CAPABILITY])), true);

  const dir = mkdtempSync(join(tmpdir(), 'tidehand-overview-acl-'));
  const store = openWorkspace(dir);
  try {
    const aclStore = createRemoteAclStore(store);
    const enforcer = createRemoteAclEnforcer({ store, aclStore });

    const ownerPolicy = aclStore.ensureOwnerPrincipal();
    assert.deepEqual(enforcer.authorizeRpc(ownerPolicy, 'settings.getOverview', {}), { allowed: true });

    const familyPolicy = aclStore.savePrincipal({
      displayName: 'Family Member',
      preset: 'family',
      bots: { grants: {} },
    });
    const familyDecision = enforcer.authorizeRpc(familyPolicy, 'settings.getOverview', {});
    assert.equal(familyDecision.allowed, false);
    if (!familyDecision.allowed) {
      assert.equal(familyDecision.code, 'ACL_FORBIDDEN');
    }

    const viewerPolicy = aclStore.savePrincipal({
      displayName: 'Read-only Viewer',
      preset: 'viewer',
      bots: { grants: {} },
    });
    const viewerDecision = enforcer.authorizeRpc(viewerPolicy, 'settings.getOverview', {});
    assert.equal(viewerDecision.allowed, false);
    if (!viewerDecision.allowed) {
      assert.equal(viewerDecision.code, 'ACL_FORBIDDEN');
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }

  assert.equal(parseRemoteSettingsOverview(null), null);
  assert.equal(parseRemoteSettingsOverview({}), null);
  const parsedWithFutureCode = parseRemoteSettingsOverview({
    generatedAt: 1,
    attention: [
      { id: 'known-1', code: 'model_no_provider', severity: 'error', params: {} },
      { id: 'future-1', code: 'future_unknown_code', severity: 'warning', params: {} },
    ],
    models: { activeConnectionsCount: 0, usableModelsCount: 0, routesCount: 0, missingCredentialConnectionIds: [] },
    runtimes: { readyCount: 0, missingRequiredCount: 0, updatesAvailableCount: 0 },
    channels: { totalEnabled: 0, connectedCount: 0, errorCount: 0, enabledWebhooksCount: 0 },
    remote: {
      enabled: false,
      mode: 'off',
      connectedDevicesCount: 0,
      lanDevicesCount: 0,
      relayDevicesCount: 0,
      pendingPairingsCount: 0,
      lanListening: false,
      relayConnected: false,
    },
    capabilities: {
      connectedMcpCount: 0,
      errorMcpCount: 0,
      enabledSkillsCount: 0,
      approvalRulesCount: 0,
      browserEnabled: false,
      computerUseEnabled: false,
    },
    updates: { currentVersion: '0.1.0', status: 'idle' },
    workspace: { activeBotsCount: 0, groupChatsCount: 0, activeFlowsCount: 0, activeSchedulesCount: 0 },
  });
  assert.deepEqual(
    parsedWithFutureCode?.attention.map((item) => item.code),
    ['model_no_provider'],
  );
  assert.equal(formatOverviewTokens(1_280_000), '1.28M');
  assert.equal(formatOverviewCost(1.5, 'USD'), '$1.50');
  assert.equal(formatOverviewCost(1.5, 'CNY'), '¥10.80');
});
