import { afterEach, describe, expect, it } from 'vitest';
import { UsageSettings } from '../../src/renderer/features/usage/UsageSettings';
import type { UsageDashboardDto } from '../../src/shared/usage';
import { flushUi, renderWithProviders } from './render-helper';

function makeRichDashboard(overrides: Partial<UsageDashboardDto> = {}): UsageDashboardDto {
  const now = Date.now();
  return {
    todayKey: '2026-12-17',
    generatedAt: now,
    range: '7d',
    metric: 'tokens',
    groupBy: 'model',
    bucketKind: 'day',
    totals: {
      todayTokens: 420_000,
      totalTokens: 2_850_000,
      inputTokens: 900_000,
      outputTokens: 350_000,
      cacheReadTokens: 1_500_000,
      cacheWriteTokens: 100_000,
      reasoningTokens: 80_000,
      cacheHitRate: 0.6,
      cacheSavingsUsd: 4.05,
      apiCostUsd: 0,
      todayApiCostUsd: 0,
      subscriptionValueUsd: 28.6,
      runCount: 42,
      succeededCount: 40,
      failedCount: 2,
      cancelledCount: 0,
      successRate: 40 / 42,
      avgTtftMs: 950,
      p50TtftMs: 880,
      p95TtftMs: 1_900,
      avgDurationMs: 4_200,
      avgTokensPerSec: 65,
      p50TokensPerSec: 68.4,
      p95TokensPerSec: 94.2,
      modelCount: 2,
      streak: { current: 6, longest: 14 },
      toolCalls: 12,
      toolErrors: 1,
      childRuns: 0,
      routedRuns: 10,
      fallbackRuns: 1,
      fallbackRate: 0.1,
    },
    integrity: {
      collectionStartedAt: '2026-12-01',
      earliestDay: '2026-12-01',
      unpricedCount: 1,
      incompleteCount: 0,
      backfilledCount: 0,
      pricingSourceLabel: 'models.dev cached catalog',
      overrideCount: 0,
    },
    heatmap: {
      mode: 'short',
      days: [
        { day: '2026-12-16', tokens: 1_200_000, apiCostUsd: 1.5, runs: 18 },
        { day: '2026-12-17', tokens: 420_000, apiCostUsd: 0.5, runs: 8 },
      ],
    },
    series: {
      legend: [
        {
          key: 'claude:claude-sonnet-4-5',
          label: 'claude-sonnet-4-5',
          colorIndex: 1,
          totalTokens: 2_000_000,
          totalCostUsd: 0,
        },
        { key: 'pi:deepseek-chat', label: 'deepseek-chat', colorIndex: 2, totalTokens: 850_000, totalCostUsd: 2.1 },
      ],
      points: [
        {
          bucket: '2026-12-16',
          label: '12-16',
          startDay: '2026-12-16',
          endDay: '2026-12-16',
          totalTokens: 1_200_000,
          totalCostUsd: 1.5,
          values: { 'claude:claude-sonnet-4-5': 800_000, 'pi:deepseek-chat': 400_000 },
        },
        {
          bucket: '2026-12-17',
          label: '12-17',
          startDay: '2026-12-17',
          endDay: '2026-12-17',
          totalTokens: 420_000,
          totalCostUsd: 0.5,
          values: { 'claude:claude-sonnet-4-5': 300_000, 'pi:deepseek-chat': 120_000 },
        },
      ],
    },
    breakdowns: {
      model: [
        {
          key: 'claude:claude-sonnet-4-5',
          label: 'claude-sonnet-4-5',
          secondary: 'Claude Pro',
          harness: 'claude',
          colorIndex: 1,
          runs: 30,
          todayTokens: 300_000,
          totalTokens: 2_000_000,
          inputTokens: 600_000,
          outputTokens: 250_000,
          cacheReadTokens: 1_100_000,
          cacheWriteTokens: 50_000,
          reasoningTokens: 50_000,
          share: 0.7,
          cacheHitRate: 0.62,
          apiCostUsd: 0,
          subscriptionValueUsd: 28.6,
          unpricedRuns: 0,
          avgTtftMs: 900,
          p50TtftMs: 850,
          p95TtftMs: 1_800,
          avgDurationMs: 4_000,
          p50TokensPerSec: 70,
          p95TokensPerSec: 95,
          successRate: 1,
          errorCount: 0,
          fallbackCount: 0,
        },
        {
          key: 'pi:deepseek-chat',
          label: 'deepseek-chat',
          secondary: 'DeepSeek',
          harness: 'pi',
          colorIndex: 2,
          runs: 12,
          todayTokens: 120_000,
          totalTokens: 850_000,
          inputTokens: 300_000,
          outputTokens: 100_000,
          cacheReadTokens: 400_000,
          cacheWriteTokens: 50_000,
          reasoningTokens: 30_000,
          share: 0.3,
          cacheHitRate: 0.53,
          apiCostUsd: 2.1,
          subscriptionValueUsd: 0,
          unpricedRuns: 0,
          avgTtftMs: 1_050,
          p50TtftMs: 920,
          p95TtftMs: 2_100,
          avgDurationMs: 4_500,
          p50TokensPerSec: 64,
          p95TokensPerSec: 88,
          successRate: 10 / 12,
          errorCount: 2,
          fallbackCount: 1,
        },
      ],
      provider: [],
      harness: [],
      executor: [],
      trigger: [],
      routing: [],
      tools: [
        {
          key: 'tool:shell',
          label: 'shell',
          secondary: '1 failed',
          colorIndex: 1,
          runs: 12,
          todayTokens: 0,
          totalTokens: 12,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          share: 1,
          cacheHitRate: null,
          apiCostUsd: 0,
          subscriptionValueUsd: 0,
          unpricedRuns: 0,
          avgTtftMs: null,
          p50TtftMs: 320,
          p95TtftMs: 980,
          avgDurationMs: 410,
          p50TokensPerSec: null,
          p95TokensPerSec: null,
          successRate: 11 / 12,
          errorCount: 1,
        },
      ],
    },
    runs: {
      total: 1,
      items: [
        {
          runId: 'run-1',
          occurredAt: now - 60_000,
          localDay: '2026-12-17',
          executorKind: 'bot',
          executorId: 'bot-1',
          executorName: 'Harbor',
          sessionId: 'sess-1',
          triggerKind: 'bot_message',
          status: 'succeeded',
          connectionName: 'Claude Pro',
          harness: 'claude',
          modelId: 'claude-sonnet-4-5',
          billingKind: 'subscription',
          inputTokens: 20_000,
          outputTokens: 4_000,
          cacheReadTokens: 10_000,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 34_000,
          incompleteUsage: false,
          costKind: 'subscription_value',
          costUsd: 0.12,
          pricingSource: 'catalog_bundled',
          ttftMs: 850,
          durationMs: 3_200,
          tokensPerSec: 68.4,
          toolCalls: 1,
          toolErrors: 0,
          childRuns: 0,
        },
      ],
    },
    quotas: [
      {
        connectionId: 'c-ds',
        connectionName: 'DeepSeek',
        harness: 'pi',
        reportsQuota: true,
        observedAt: now,
        stale: false,
        credits: true,
        windows: [],
        balances: [{ currency: 'CNY', amount: 48.2 }],
      },
      {
        connectionId: 'c-or',
        connectionName: 'OpenRouter',
        harness: 'pi',
        reportsQuota: true,
        observedAt: now,
        stale: false,
        credits: true,
        windows: [{ label: 'Limit', remaining: 73, paceRemainingPercent: null }],
        balances: [{ currency: 'USD', amount: 14.6, total: 20 }],
      },
    ],
    preferences: {
      currency: 'CNY',
      retentionDays: 90,
      dailyBudgetUsd: 5,
      monthlyBudgetUsd: 50,
    },
    budgetStatus: {
      dailySpentUsd: 1,
      monthlySpentUsd: 12.5,
      dailyBudgetUsd: 5,
      monthlyBudgetUsd: 50,
      dailyState: 'ok',
      monthlyState: 'ok',
    },
    pricingStatus: {
      source: 'cached',
      updatedAt: '2026-12-16T12:00:00Z',
      modelCount: 240,
      overrideCount: 0,
      unpricedRuns: 1,
    },
    availableHarnesses: ['claude', 'pi'],
    availableTriggers: ['bot_message'],
    ...overrides,
  };
}

let unmount: (() => void) | undefined;

afterEach(() => {
  unmount?.();
  unmount = undefined;
});

describe('UsageSettings redesigned five-zone UI & pure SVG charts', () => {
  it('renders monetary balances without fake 100%, pure SVG stacked chart, Hero cache savings, and budget progress', async () => {
    const view = renderWithProviders(() => <UsageSettings desktop />, {
      handlers: {
        'usage.dashboard': () => makeRichDashboard(),
      },
    });
    unmount = view.unmount;
    await flushUi(5);

    // 1. Monetary balances route into compact balance strip: DeepSeek shows ¥48.20 (no 100%), OpenRouter shows $14.60 / $20.00 (no duplicate Limit bar)
    const balanceStrip = view.container.querySelector('.usage-balance-strip');
    expect(balanceStrip).toBeTruthy();
    const quotaText = balanceStrip?.textContent ?? '';
    expect(quotaText).toContain('¥48.20');
    expect(quotaText).toContain('$14.60 / $20.00');
    expect(quotaText).not.toContain('100%');
    expect(quotaText).not.toContain('Limit');
    expect(view.container.querySelector('.usage-balance-row[data-tone="healthy"]')).toBeTruthy();
    expect(view.container.querySelector('.usage-quota-list')).toBeNull();

    // Breakdown share bars encode usage concentration tiers (`dominant` >= 50%, `significant` 25-49%)
    expect(view.container.querySelector('.usage-share-fill[data-tier="dominant"]')).toBeTruthy();
    expect(view.container.querySelector('.usage-share-fill[data-tier="significant"]')).toBeTruthy();

    // 2. Pure SVG stacked bar chart rendered with zero solid-recharts wrapper
    expect(view.container.querySelector('svg.usage-svg-chart')).toBeTruthy();
    expect(view.container.querySelector('.recharts-wrapper')).toBeNull();

    // 3. Hero stage shows CNY-converted cache savings & budget progress meters
    const heroText = view.container.querySelector('.usage-hero-stage')?.textContent ?? '';
    expect(heroText).toContain('2.85M');
    expect(heroText).toContain('¥29.16'); // 4.05 * 7.2
    expect(heroText).toContain('20%'); // daily budget 1/5
    expect(heroText).toContain('25%'); // monthly budget 12.5/50

    // 4. ActivityHeatmap integrates streak
    const heatText = view.container.querySelector('.usage-heatmap-card')?.textContent ?? '';
    expect(heatText).toContain('Streak 6d (best 14d)');
  });

  it('supports expandable breakdown detail drawer, row drill-down filtering, failed-only runs, and Manage modal', async () => {
    const view = renderWithProviders(() => <UsageSettings desktop />, {
      handlers: {
        'usage.dashboard': () => makeRichDashboard(),
      },
    });
    unmount = view.unmount;
    await flushUi(5);

    // Click first breakdown row to expand L1 detail drawer
    const firstRow = view.container.querySelector('tr.usage-expandable-row') as HTMLTableRowElement;
    expect(firstRow).toBeTruthy();
    firstRow.click();
    await flushUi(3);

    const openDetail = view.container.querySelector('tr.usage-detail-row.open');
    expect(openDetail).toBeTruthy();
    expect(openDetail?.textContent).toContain('600K'); // Input tokens
    expect(openDetail?.textContent).toContain('70 tok/s');

    // Click "Filter dashboard" inside detail drawer -> passes `modelId` to usage.dashboard and shows drill chip
    const drillBtn = openDetail?.querySelector('button.usage-ghost-btn') as HTMLButtonElement;
    expect(drillBtn).toBeTruthy();
    drillBtn.click();
    await flushUi(4);

    const dashboardCalls = view.bridge.calls.filter((c) => c.action === 'usage.dashboard');
    expect(dashboardCalls[dashboardCalls.length - 1]?.input).toMatchObject({ modelId: 'claude-sonnet-4-5' });
    expect(view.container.querySelector('.usage-drill-chip')?.textContent).toContain('claude-sonnet-4-5');

    // Toggle "Failed only" in Recent Runs -> passes `statusFilter: 'failed'`
    const failedToggle = view.container.querySelector('button.usage-toggle-pill') as HTMLButtonElement;
    expect(failedToggle).toBeTruthy();
    failedToggle.click();
    await flushUi(4);

    const afterFailedCalls = view.bridge.calls.filter((c) => c.action === 'usage.dashboard');
    expect(afterFailedCalls[afterFailedCalls.length - 1]?.input).toMatchObject({ statusFilter: 'failed' });

    // Open Manage modal via header Manage button
    const manageBtn = view.container.querySelector('button.usage-manage-btn') as HTMLButtonElement;
    expect(manageBtn).toBeTruthy();
    manageBtn.click();
    await flushUi(4);

    expect(view.container.querySelector('.usage-manage-modal')).toBeTruthy();
  });

  it('keeps engine filter removable, auto-opens Manage modal on async usage.budget highlight, and preserves dashboard on empty Flow filter', async () => {
    let resolveDashboard: ((dto: UsageDashboardDto) => void) | undefined;
    let callCount = 0;

    const view = renderWithProviders(() => <UsageSettings desktop />, {
      handlers: {
        'usage.dashboard': (input) => {
          callCount += 1;
          if (callCount === 1) {
            return new Promise<UsageDashboardDto>((resolve) => {
              resolveDashboard = resolve;
            });
          }
          if (input?.executorKind === 'flow') {
            return makeRichDashboard({
              totals: { ...makeRichDashboard().totals, runCount: 0, totalTokens: 0 },
              heatmap: { mode: 'short', days: [] },
              breakdowns: { model: [], provider: [], harness: [], executor: [], trigger: [], routing: [], tools: [] },
              runs: { total: 0, items: [] },
            });
          }
          return makeRichDashboard({
            availableHarnesses: ['claude', 'pi'],
          });
        },
      },
    });
    unmount = view.unmount;
    await flushUi(2);

    // Manage button stays disabled while initial dashboard load is pending
    const pendingManageBtn = view.container.querySelector('button.usage-manage-btn') as HTMLButtonElement;
    expect(pendingManageBtn).toBeTruthy();
    expect(pendingManageBtn.disabled).toBe(true);

    // Resolve initial async dashboard load AFTER mount
    resolveDashboard?.(makeRichDashboard());
    await flushUi(5);
    expect(pendingManageBtn.disabled).toBe(false);

    // P0-4: Highlighting async-mounted `usage.budget` anchor automatically opens Manage modal
    const budgetAnchor = view.container.querySelector('[data-setting-target="usage.budget"]') as HTMLButtonElement;
    expect(budgetAnchor).toBeTruthy();
    budgetAnchor.setAttribute('data-setting-highlighted', 'true');
    await flushUi(4);
    expect(view.container.querySelector('.usage-manage-modal')).toBeTruthy();

    // Close Manage modal
    const closeBtn = view.container.querySelector(
      '.usage-manage-modal button[aria-label="Close"]',
    ) as HTMLButtonElement;
    closeBtn?.click();
    await flushUi(3);

    // P1-5: Collapsed breakdown detail row is inert and expands via keyboard Enter
    const firstRow = view.container.querySelector('tr.usage-expandable-row') as HTMLTableRowElement;
    const detailRow = view.container.querySelector('tr.usage-detail-row') as HTMLTableRowElement;
    expect(detailRow.hasAttribute('inert')).toBe(true);
    firstRow.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await flushUi(3);
    expect(detailRow.classList.contains('open')).toBe(true);
    expect(detailRow.hasAttribute('inert')).toBe(false);

    // P1-5: Switching to Flow scope with 0 matching runs stays in dashboard (does not fall back to cold-start empty state)
    const flowBtn = Array.from(view.container.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Flow');
    expect(flowBtn).toBeTruthy();
    flowBtn?.click();
    await flushUi(5);
    expect(view.container.querySelector('.usage-hero-stage')).toBeTruthy();
  });

  it('places real-time quotas above historical filters and splits subscriptions from balance accounts (Option A)', async () => {
    const now = Date.now();
    const mixedDashboard = makeRichDashboard({
      quotas: [
        {
          connectionId: 'c-agy',
          connectionName: 'Google · Antigravity',
          accountLabel: 'Google Antigravity',
          harness: 'antigravity',
          reportsQuota: true,
          observedAt: now,
          stale: false,
          windows: [
            { label: 'Gemini 5h', remaining: 91, minutes: 300, resetsAt: now + 102 * 60_000, paceRemainingPercent: 34 },
            { label: 'Claude/GPT 5h', remaining: 100, minutes: 300, paceRemainingPercent: null },
          ],
        },
        {
          connectionId: 'c-codex',
          connectionName: 'OpenAI · Codex',
          accountLabel: 'user@example.test',
          harness: 'codex',
          reportsQuota: true,
          observedAt: now,
          stale: false,
          windows: [
            { label: '5h', remaining: 94, minutes: 300, resetsAt: now + 193 * 60_000, paceRemainingPercent: 64 },
            { label: '7d', remaining: 95, minutes: 10_080, resetsAt: now + 5 * 86_400_000, paceRemainingPercent: 72 },
          ],
        },
        {
          connectionId: 'c-ds',
          connectionName: 'DeepSeek',
          harness: 'pi',
          reportsQuota: true,
          observedAt: now,
          stale: false,
          credits: true,
          windows: [],
          balances: [{ currency: 'CNY', amount: 19.9 }],
        },
        {
          connectionId: 'c-hybrid',
          connectionName: 'Hybrid Plan',
          harness: 'claude',
          reportsQuota: true,
          observedAt: now,
          stale: false,
          windows: [
            { label: '5h', remaining: 68, minutes: 300, resetsAt: now + 90 * 60_000, paceRemainingPercent: 30 },
          ],
          balances: [{ currency: 'USD', amount: 12.5 }],
        },
      ],
    });

    const view = renderWithProviders(() => <UsageSettings desktop />, {
      handlers: {
        'usage.dashboard': () => mixedDashboard,
      },
    });
    unmount = view.unmount;
    await flushUi(5);

    // 1. Scope separation: Quota section precedes the Historical Usage section & its filter strip
    const quotaSection = view.container.querySelector('.usage-quota-section');
    const historySection = view.container.querySelector('.usage-history-section');
    const filterBar = view.container.querySelector('.usage-filter-bar');
    expect(quotaSection).toBeTruthy();
    expect(historySection).toBeTruthy();
    expect(filterBar).toBeTruthy();
    expect(Boolean(quotaSection!.compareDocumentPosition(historySection!) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(
      true,
    );
    expect(historySection!.contains(filterBar!)).toBe(true);

    // 2. Option A semantic split: subscription + hybrid accounts in unified single-column L2 list,
    //    pay-as-you-go balance account in compact horizontal balance strip
    const subGroups = Array.from(view.container.querySelectorAll('.usage-quota-list .usage-quota-group'));
    expect(subGroups).toHaveLength(3);
    expect(subGroups[0]?.textContent).toContain('Google · Antigravity');
    expect(subGroups[1]?.textContent).toContain('OpenAI · Codex');
    expect(subGroups[2]?.textContent).toContain('Hybrid Plan');
    expect(subGroups[2]?.querySelector('.usage-quota-inline-balances')?.textContent).toContain('$12.50');

    // Every window row (including 100% row without resetsAt) preserves the 4th reset column cell for alignment
    const windowRows = Array.from(view.container.querySelectorAll('.usage-quota-window-row'));
    expect(windowRows).toHaveLength(5);
    for (const row of windowRows) {
      expect(row.querySelector('.usage-quota-reset')).toBeTruthy();
    }

    // Balance-only account renders in compact horizontal balance strip without fake progress track
    const balanceItems = Array.from(view.container.querySelectorAll('.usage-balance-strip .usage-balance-item'));
    expect(balanceItems).toHaveLength(1);
    expect(balanceItems[0]?.textContent).toContain('DeepSeek');
    expect(balanceItems[0]?.textContent).toContain('¥19.90');
    expect(balanceItems[0]?.querySelector('.usage-quota-track')).toBeNull();
    expect(view.container.querySelector('.usage-balance-strip.single')).toBeTruthy();
  });

  it('handles quota edge cases: empty quotas, expired resetsAt, low/depleted/multi-currency balances, blocked hybrid, and errors', async () => {
    const now = Date.now();

    // 1. Empty quotas hides quota section cleanly
    const emptyView = renderWithProviders(() => <UsageSettings desktop />, {
      handlers: {
        'usage.dashboard': () => makeRichDashboard({ quotas: [] }),
      },
    });
    unmount = emptyView.unmount;
    await flushUi(5);
    expect(emptyView.container.querySelector('.usage-quota-section')).toBeNull();
    expect(emptyView.container.querySelector('.usage-history-section')).toBeTruthy();
    emptyView.unmount();
    unmount = undefined;

    // 2. Expired resetsAt collapses 4th column (.no-reset), blocked hybrid preserves positive balance,
    //    low balance (<=10%) syncs danger dot without depleted flag, negative balance marks depleted,
    //    multi-currency renders both amounts, and refresh errors surface with/without cached readings.
    const edgeDashboard = makeRichDashboard({
      quotas: [
        {
          connectionId: 'c-expired',
          connectionName: 'OpenAI · Codex',
          harness: 'codex',
          reportsQuota: true,
          observedAt: now - 3_600_000,
          stale: true,
          blocked: true,
          refreshError: 'MODEL_RATE_LIMITED',
          windows: [{ label: '5h', remaining: 0, minutes: 300, resetsAt: now - 60_000, paceRemainingPercent: null }],
          balances: [{ currency: 'USD', amount: 12.5 }],
        },
        {
          connectionId: 'c-err-empty',
          connectionName: 'Google · Antigravity',
          harness: 'antigravity',
          reportsQuota: true,
          refreshError: 'MODEL_QUOTA_TIMEOUT',
          windows: [],
        },
        {
          connectionId: 'c-or-low',
          connectionName: 'OpenRouter',
          harness: 'pi',
          reportsQuota: true,
          observedAt: now,
          stale: false,
          blocked: false,
          credits: true,
          windows: [{ label: 'Limit', remaining: 7.5, paceRemainingPercent: null }],
          balances: [{ currency: 'USD', amount: 1.5, total: 20 }],
        },
        {
          connectionId: 'c-ds-neg',
          connectionName: 'DeepSeek',
          harness: 'pi',
          reportsQuota: true,
          observedAt: now,
          stale: false,
          blocked: true,
          credits: false,
          windows: [],
          balances: [
            { currency: 'CNY', amount: -1.25 },
            { currency: 'USD', amount: 0 },
          ],
        },
      ],
    });

    const view = renderWithProviders(() => <UsageSettings desktop />, {
      handlers: {
        'usage.dashboard': () => edgeDashboard,
        'usage.quotas': () => edgeDashboard.quotas,
      },
    });
    unmount = view.unmount;
    await flushUi(5);

    // Expired resetsAt collapses 4th column cleanly
    const list = view.container.querySelector('.usage-quota-list');
    expect(list?.classList.contains('no-reset')).toBe(true);

    // Blocked hybrid account keeps positive $12.50 balance available (not depleted) and surfaces inline error
    const subGroups = Array.from(view.container.querySelectorAll('.usage-quota-list .usage-quota-group'));
    expect(subGroups).toHaveLength(2);
    expect(subGroups[0]?.textContent).toContain('Limit reached');
    expect(subGroups[0]?.textContent).toContain('Rate limited');
    const hybridBalanceRow = subGroups[0]?.querySelector('.usage-quota-inline-balances .usage-balance-row');
    expect(hybridBalanceRow?.getAttribute('data-depleted')).toBeNull();
    expect(hybridBalanceRow?.textContent).toContain('$12.50');
    expect(hybridBalanceRow?.textContent).toContain('Balance available');

    // Empty-reading error account renders timeout copy cleanly
    expect(subGroups[1]?.textContent).toContain('Quota refresh timed out');

    // Balance strip: OpenRouter 7.5% low balance has danger dot (aligned with danger bar) but NOT data-depleted;
    // DeepSeek negative multi-currency balance has data-depleted="true" and renders both CNY & USD amounts.
    const balanceItems = Array.from(view.container.querySelectorAll('.usage-balance-strip .usage-balance-item'));
    expect(balanceItems).toHaveLength(2);
    expect(balanceItems[0]?.getAttribute('data-tone')).toBe('danger');
    expect(balanceItems[0]?.getAttribute('data-depleted')).toBeNull();
    expect(balanceItems[0]?.querySelector('.usage-dot.danger')).toBeTruthy();
    expect(balanceItems[0]?.textContent).toContain('$1.50 / $20.00');

    expect(balanceItems[1]?.getAttribute('data-depleted')).toBe('true');
    expect(balanceItems[1]?.textContent).toContain('Balance exhausted');
    expect(balanceItems[1]?.textContent).toContain('-¥1.25');
    expect(balanceItems[1]?.textContent).toContain('$0.00');
  });
});
