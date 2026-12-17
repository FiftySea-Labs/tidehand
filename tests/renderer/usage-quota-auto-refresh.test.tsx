import { afterEach, describe, expect, it } from 'vitest';
import { UsageSettings } from '../../src/renderer/features/usage/UsageSettings';
import type { UsageDashboardDto, UsageQuotaConnectionView } from '../../src/shared/usage';
import { flushUi, renderWithProviders } from './render-helper';

function makeDashboard(quotas: UsageQuotaConnectionView[]): UsageDashboardDto {
  return {
    todayKey: '2026-12-10',
    generatedAt: Date.now(),
    range: '30d',
    metric: 'tokens',
    groupBy: 'model',
    bucketKind: 'day',
    totals: {
      todayTokens: 0,
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      cacheHitRate: null,
      apiCostUsd: 0,
      todayApiCostUsd: 0,
      subscriptionValueUsd: 0,
      runCount: 0,
      succeededCount: 0,
      failedCount: 0,
      cancelledCount: 0,
      successRate: null,
      avgTtftMs: null,
      p50TtftMs: null,
      p95TtftMs: null,
      avgDurationMs: null,
      avgTokensPerSec: null,
      p50TokensPerSec: null,
      p95TokensPerSec: null,
      modelCount: 0,
      streak: { current: 0, longest: 0 },
      toolCalls: 0,
      toolErrors: 0,
      childRuns: 0,
      routedRuns: 0,
      fallbackRuns: 0,
      fallbackRate: null,
    },
    integrity: {
      collectionStartedAt: '2026-12-01',
      earliestDay: null,
      unpricedCount: 0,
      incompleteCount: 0,
      backfilledCount: 0,
      pricingSourceLabel: 'bundled',
      overrideCount: 0,
    },
    heatmap: { mode: 'short', days: [] },
    series: { legend: [], points: [] },
    breakdowns: {
      model: [],
      provider: [],
      harness: [],
      executor: [],
      trigger: [],
      routing: [],
      tools: [],
    },
    runs: { total: 0, items: [] },
    quotas,
    preferences: {
      currency: 'USD',
      retentionDays: 0,
      dailyBudgetUsd: null,
      monthlyBudgetUsd: null,
    },
    budgetStatus: {
      dailySpentUsd: 0,
      monthlySpentUsd: 0,
      dailyBudgetUsd: null,
      monthlyBudgetUsd: null,
      dailyState: 'ok',
      monthlyState: 'ok',
    },
    pricingStatus: {
      source: 'bundled',
      updatedAt: null,
      modelCount: 10,
      overrideCount: 0,
      unpricedRuns: 0,
    },
    availableHarnesses: [],
    availableTriggers: [],
  };
}

let unmount: (() => void) | undefined;

afterEach(() => {
  unmount?.();
  unmount = undefined;
});

describe('UsageSettings account quota auto-refresh & stale display', () => {
  it('displays stale cached windows immediately and auto-triggers refreshIfStale on mount, with manual forceRefresh on card button', async () => {
    const now = Date.now();
    const staleQuotas: UsageQuotaConnectionView[] = [
      {
        connectionId: 'c-codex',
        connectionName: 'OpenAI · Codex',
        harness: 'codex',
        reportsQuota: true,
        observedAt: now - 3 * 3_600_000,
        stale: true,
        blocked: false,
        windows: [
          { label: '5h', remaining: 82, minutes: 300, resetsAt: now + 2 * 3_600_000, paceRemainingPercent: 40 },
        ],
      },
    ];
    const freshQuotas: UsageQuotaConnectionView[] = [
      {
        connectionId: 'c-codex',
        connectionName: 'OpenAI · Codex',
        harness: 'codex',
        reportsQuota: true,
        observedAt: now,
        stale: false,
        blocked: false,
        windows: [
          { label: '5h', remaining: 79, minutes: 300, resetsAt: now + 2 * 3_600_000, paceRemainingPercent: 40 },
        ],
      },
    ];

    let currentQuotas = staleQuotas;
    const view = renderWithProviders(() => <UsageSettings desktop />, {
      handlers: {
        'usage.dashboard': () => makeDashboard(currentQuotas),
        'usage.quotas': (input) => {
          if (input?.refreshIfStale || input?.forceRefresh) {
            currentQuotas = freshQuotas;
          }
          return currentQuotas;
        },
      },
    });
    unmount = view.unmount;

    await flushUi(5);

    const quotaCalls = view.bridge.calls.filter((c) => c.action === 'usage.quotas');
    expect(quotaCalls.length).toBeGreaterThanOrEqual(1);
    expect(quotaCalls[0]?.input).toEqual({ refreshIfStale: true });
    expect(view.container.textContent).toContain('79%');
    expect(view.container.textContent).toContain('Updated just now');

    // Clicking the quota section refresh button triggers explicit forceRefresh: true.
    const quotaRefreshBtn = view.container.querySelector('button[aria-label="Refresh quotas"]') as HTMLButtonElement;
    expect(quotaRefreshBtn).toBeTruthy();
    quotaRefreshBtn.click();
    await flushUi(4);

    const afterManualCalls = view.bridge.calls.filter((c) => c.action === 'usage.quotas');
    expect(afterManualCalls[afterManualCalls.length - 1]?.input).toEqual({ forceRefresh: true });
  });

  it('auto-refreshes remote host owner quotas when usage.quotas returns { scope: "owner", connections }', async () => {
    const now = Date.now();
    const emptyQuotas: UsageQuotaConnectionView[] = [
      {
        connectionId: 'c-ds',
        connectionName: 'DeepSeek',
        harness: 'pi',
        reportsQuota: true,
        stale: true,
        windows: [],
      },
    ];
    const refreshedQuotas: UsageQuotaConnectionView[] = [
      {
        connectionId: 'c-ds',
        connectionName: 'DeepSeek',
        harness: 'pi',
        reportsQuota: true,
        observedAt: now,
        stale: false,
        credits: true,
        windows: [],
        balances: [{ currency: 'CNY', amount: 42.5, toppedUp: 32.5, granted: 10 }],
      },
    ];

    let currentQuotas = emptyQuotas;
    const view = renderWithProviders(() => <UsageSettings desktop />, {
      remoteHost: {
        hostId: 'remote-mac-1',
        alias: 'Studio Mac',
        hostName: 'Studio-Mac.local',
        fingerprint: 'fp-test-1',
        relayUrl: 'https://relay.example.test',
        pairedAt: now - 10_000,
        lastConnectedAt: now,
        connectionState: { kind: 'online', route: 'lan', connectedAt: now },
        route: 'lan',
        subscriptionMode: 'full',
        pendingAttentionCount: 0,
        capabilities: ['usage-v1'],
      },
      handlers: {
        'usage.dashboard': () => makeDashboard(currentQuotas),
        'usage.quotas': (input) => {
          if (input?.refreshIfStale || input?.forceRefresh) {
            currentQuotas = refreshedQuotas;
          }
          return { scope: 'owner', connections: currentQuotas };
        },
      },
    });
    unmount = view.unmount;

    await flushUi(5);

    const quotaCalls = view.bridge.calls.filter((c) => c.action === 'usage.quotas');
    expect(quotaCalls.length).toBeGreaterThanOrEqual(1);
    expect(quotaCalls[0]?.input).toEqual({ refreshIfStale: true });
    expect(view.container.textContent).toContain('Balance');
    expect(view.container.textContent).toContain('¥42.50');
    expect(view.container.textContent).not.toContain('100%');
    expect(view.container.querySelector('.usage-quota-track')).toBeNull();
  });

  it('renders exhausted balance badge instead of limit reached for depleted pay-as-you-go accounts', async () => {
    const now = Date.now();
    const depletedQuotas: UsageQuotaConnectionView[] = [
      {
        connectionId: 'c-ds-empty',
        connectionName: 'DeepSeek',
        harness: 'pi',
        reportsQuota: true,
        observedAt: now,
        stale: false,
        blocked: true,
        credits: false,
        windows: [],
        balances: [{ currency: 'CNY', amount: 0 }],
      },
    ];

    const view = renderWithProviders(() => <UsageSettings desktop />, {
      handlers: {
        'usage.dashboard': () => makeDashboard(depletedQuotas),
        'usage.quotas': () => depletedQuotas,
      },
    });
    unmount = view.unmount;

    await flushUi(5);

    expect(view.container.textContent).toContain('Balance exhausted');
    expect(view.container.textContent).toContain('¥0.00');
    expect(view.container.textContent).not.toContain('0%');
    expect(view.bridge.calls.filter((c) => c.action === 'usage.quotas')).toHaveLength(0);
  });

  it('surfaces inline error message alongside preserved historical windows when refresh fails', async () => {
    const now = Date.now();
    const staleWithWindow: UsageQuotaConnectionView[] = [
      {
        connectionId: 'c-codex',
        connectionName: 'OpenAI · Codex',
        harness: 'codex',
        reportsQuota: true,
        observedAt: now - 2 * 3_600_000,
        stale: true,
        blocked: false,
        windows: [
          { label: '7d', remaining: 47, minutes: 10_080, resetsAt: now + 3 * 86_400_000, paceRemainingPercent: 43 },
        ],
      },
    ];

    const view = renderWithProviders(() => <UsageSettings desktop />, {
      handlers: {
        'usage.dashboard': () => makeDashboard(staleWithWindow),
        'usage.quotas': () => staleWithWindow.map((item) => ({ ...item, refreshError: 'MODEL_AUTH_REQUIRED' })),
      },
    });
    unmount = view.unmount;

    await flushUi(5);

    expect(view.container.textContent).toContain('47%');
    expect(view.container.textContent).toContain('Sign-in expired');
  });

  it('renders dedicated timeout guidance for MODEL_QUOTA_TIMEOUT errors', async () => {
    const emptyQuota: UsageQuotaConnectionView[] = [
      {
        connectionId: 'c-agy',
        connectionName: 'Google · Antigravity',
        harness: 'antigravity',
        reportsQuota: true,
        windows: [],
      },
    ];

    const view = renderWithProviders(() => <UsageSettings desktop />, {
      handlers: {
        'usage.dashboard': () => makeDashboard(emptyQuota),
        'usage.quotas': () => emptyQuota.map((item) => ({ ...item, refreshError: 'MODEL_QUOTA_TIMEOUT' })),
      },
    });
    unmount = view.unmount;

    await flushUi(5);

    expect(view.container.textContent).toContain('Quota refresh timed out');
  });
});
