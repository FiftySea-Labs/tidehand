import assert from 'node:assert/strict';
import test from 'node:test';
import { createSettingsOverviewService } from '../src/main/core/settings-overview';
import type { SettingsOverviewSnapshot } from '../src/shared/settings-overview';

test('settings.getOverview aggregates all health gaps sorted by severity with zero secrets', async () => {
  const warnings: string[] = [];
  const svc = createSettingsOverviewService({
    getModelsDirectory: () => ({
      selection: { kind: 'direct', connectionId: 'conn-ds', modelId: 'deepseek-chat' },
      connections: [
        {
          id: 'conn-ds',
          name: 'DeepSeek',
          kind: 'pi',
          authMode: 'api-key',
          enabled: true,
          hasCredential: false,
          apiKey: 'sk-should-never-leak',
        },
        {
          id: 'conn-oauth',
          name: 'OpenAI OAuth',
          kind: 'codex',
          authMode: 'oauth',
          enabled: true,
          hasCredential: true,
          authStatus: 'expired',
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
          id: 'pi',
          group: 'harness',
          displayName: 'Pi',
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
        platform: 'feishu',
        name: 'Work Feishu',
        enabled: true,
        status: 'error',
        errorCode: 'AUTH_EXPIRED',
      },
      { id: 'ch-tg', platform: 'telegram', name: 'Personal TG', enabled: true, status: 'connected' },
    ],
    getWebhooks: () => [{ id: 'wh-1', enabled: true, secret: 'whsec_secret_never_leak' }],
    getRemoteState: async () => ({
      settings: { enabled: true, relayMode: 'default' },
      lan: { listening: true },
      relay: { mode: 'default', status: 'connected' },
      activeConnections: [{ id: 'dev-1' }],
      pendingPairings: [{ id: 'pair-1' }],
    }),
    getMcpServers: () => [{ id: 'mcp-1', enabled: true, status: 'connected' }],
    getSkills: () => [{ id: 'sk-1', enabled: true }],
    getApprovalRules: () => [{ id: 'rule-1' }, { id: 'rule-2' }],
    getBrowserSettings: () => ({ enabled: true }),
    getComputerUseSettings: () => ({ enabled: false }),
    getUpdatesState: () => ({ status: 'downloaded', availableVersion: '0.2.0' }),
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
        preferences: { currency: 'USD', retentionDays: 90, dailyBudgetUsd: 5, monthlyBudgetUsd: 50 },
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
  assert.equal(snap.models.activeConnectionsCount, 2);
  assert.equal(snap.models.defaultModelLabel, 'DeepSeek Chat');
  assert.deepEqual(snap.models.missingCredentialConnectionIds, ['conn-ds']);
  assert.equal(snap.channels.connectedCount, 1);
  assert.equal(snap.channels.errorCount, 1);
  assert.equal(snap.channels.enabledWebhooksCount, 1);
  assert.equal(snap.remote.mode, 'both');
  assert.equal(snap.remote.pendingPairingsCount, 1);
  assert.equal(snap.capabilities.connectedMcpCount, 1);
  assert.equal(snap.capabilities.approvalRulesCount, 2);
  assert.equal(snap.workspace.activeBotsCount, 2);
  assert.equal(snap.workspace.nextScheduleName, 'Morning Brief');
  assert.equal(snap.usage7d?.dailyTokens.length, 7);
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

  // Verify strict severity ordering (error <= warning <= info)
  const rank = { error: 0, warning: 1, info: 2 };
  for (let i = 1; i < snap.attention.length; i += 1) {
    assert.ok(rank[snap.attention[i - 1]!.severity] <= rank[snap.attention[i]!.severity]);
  }

  // Verify affected bots include both direct and default-inherited active BOTs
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
