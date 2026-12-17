# Account Monetary Balance vs. Percentage Quota Display (DeepSeek API)

## Background

Production inspection on TideHand desktop revealed a misleading `100%` quota indicator on pay-as-you-go **DeepSeek** API-key connections (`kind: 'pi'`, `presetId: 'deepseek'`, `baseUrl: 'https://api.deepseek.com/v1'`):

1. **Synthetic `100%` window from a balance-only API (`src/main/models/quota-providers.ts`)**:
   - `QUOTA_CAPABLE_PRESET_IDS` includes `'deepseek'`, so `readExternalConnectionQuota()` calls DeepSeek's official `GET https://api.deepseek.com/user/balance` endpoint.
   - DeepSeek `/user/balance` returns absolute monetary balances (`is_available`, `balance_infos: [{ currency, total_balance, granted_balance, topped_up_balance }]`) with no percentage limit or reset window.
   - Because `RouteQuota` previously modeled only percentage-based `RateWindow[]`, `parseDeepSeekBalance()` discarded the currency and monetary amounts and synthesized a fake window `windows: [{ remaining: available ? 100 : 0 }]`. Any positive balance (whether `¥1000` or `¥0.01`) rendered as `100%`.
2. **Misleading UI across Desktop, Mobile, and Tray**:
   - `ModelPicker.tsx` and `RouteFlowMap.tsx` displayed `100%` next to DeepSeek API models via `quotaRemainingPercentForModel()`.
   - `ProviderDetail.tsx`, `QuotaStrip.tsx`, and Mobile `UsageOverviewModal.tsx` rendered a full `100%` quota progress bar labeled `Remaining quota` / `Limit`.
   - Desktop tray `getTraySummary()` included the synthetic `100%` window in `lowestQuotaRemainingPercent`.
3. **Hidden smart-routing miscalculation (`src/main/models/strategy.ts`)**:
   - `quotaMetrics()` computed `included = windows.length > 0 && !exhausted && !effectiveQuotaBlocked` and `headroom = Math.min(...windows.map(w => w.remaining))`.
   - As a result, pay-as-you-go DeepSeek API connections were misclassified as `included: true` (zero-cost subscription) under `cheapest` routing and reported `headroom: 100` under `headroom` routing, outranking real subscription accounts with partial remaining capacity.

## Requirements & Contracts

### 1. Shared Balance Model & Cross-Platform Formatter (`src/shared/model-routing.ts`, `src/shared/usage.ts`, `packages/i18n/src/compact-format.ts`)

- Define and export `QuotaBalance` in `src/shared/model-routing.ts`:
  - `currency: string` — trimmed uppercase currency code (e.g. `'CNY'`, `'USD'`).
  - `amount: number` — finite total monetary balance (`total_balance`).
  - `granted?: number` — optional finite granted/promotional balance (`granted_balance`).
  - `toppedUp?: number` — optional finite prepaid/topped-up balance (`topped_up_balance`).
- Extend `RouteQuota` with optional `balances?: QuotaBalance[]` while keeping `windows: RateWindow[]` strictly for real percentage-based quota windows.
- Export pure helper `hasQuotaReading(quota?: Pick<RouteQuota, 'windows' | 'balances'> | null): boolean` returning `true` when either `windows` or `balances` is non-empty.
- Extend `UsageQuotaConnectionView` in `src/shared/usage.ts` (and Mobile `MobileUsageQuotasResult` owner connections in `apps/mobile/src/features/bots/controlAndInsightsStore.ts`) with optional `balances?: QuotaBalance[]`.
- Export `formatCurrencyBalance(amount: number, currency: string): string` from `packages/i18n/src/compact-format.ts` (re-exported via `@tidehand/i18n`) so Desktop and Mobile render monetary balances identically (`CNY` → `¥`, `USD` → `$`, `EUR` → `€`, `GBP` → `£`, `JPY` → `¥`, unknown codes → `${CODE} `; `0` → `0.00`, `0 < |amount| < 0.01` → 4 decimals, `>= 0.01` → 2 decimals with grouping for `>= 1,000`, preserving `-` prefix for negative balances).

### 2. DeepSeek Balance Parsing (`src/main/models/quota-providers.ts`)

- Update `parseDeepSeekBalance(payload, observedAt)`:
  - Parse every valid item in `balance_infos` into a `QuotaBalance` entry (`currency`, `amount`, optional `granted` and `toppedUp`), falling back to `(granted ?? 0) + (toppedUp ?? 0)` only if `total_balance` is missing while at least one component is finite.
  - Determine availability as `root.is_available && (balances.length === 0 || balances.some((b) => b.amount > 0))`.
  - Return `windows: []` (never synthesizing a fake `100%` or `0%` percentage window), `...(balances.length > 0 ? { balances } : {})`, `observedAt`, `credits: available`, `blocked: !available`, and `...(!available ? { accountBlocked: true } : {})`.
- Keep existing origin pinning (`https://api.deepseek.com` only) and `xai-api` OAuth Unified Billing contracts unchanged.

### 3. Legacy Snapshot Sanitization, Refresh Scheduling & Routing (`src/main/models/routes.ts`, `account-quota.ts`, `quota-targets.ts`, `quota-scheduler.ts`, `usage/quotas.ts`, `strategy.ts`)

- **Legacy snapshot compatibility (`routes.ts`)**:
  - Add a pure sanitizer inside `readQuotaWithMeta` (`readQuota`) and `readQuotaSnapshot` for persisted `model_connection_quota` records belonging to `presetId === 'deepseek'`: if a legacy snapshot lacks `balances` and contains only unscoped synthetic window(s) (`!minutes && !resetsAt && !label && !pool && !models?.length && (remaining === 100 || remaining === 0)`), strip `windows` to `[]` and return `strippedLegacySyntheticWindow: true` (flagging `stale: true` in `readQuotaSnapshot`) so stale legacy caches never flash `100%` and immediately refresh to populate real `balances`.
- **Reading-aware freshness & scoring (`account-quota.ts`, `quota-targets.ts`, `quota-scheduler.ts`, `UsageSettings.tsx`, `quotaRefreshState.ts`)**:
  - `account-quota.ts`: inspect `readQuotaWithMeta(...)` and bypass `autoTtlMs` only when `strippedLegacySyntheticWindow` is true, preserving 4-minute TTL throttling for legitimate empty `balance_infos: []` responses while still upgrading legacy `100%` snapshots immediately.
  - `quota-targets.ts`: count both active `windows` and `balances` when scoring candidate snapshots.
  - `quota-scheduler.ts`: treat a connection as needing refresh when `snapshot.stale || !hasQuotaReading(snapshot.quota)` so fresh balance-only snapshots do not trigger redundant polls.
  - Desktop `UsageSettings.tsx` and Mobile `quotaRefreshState.ts`: evaluate `needsRefresh` using both `windows` and `balances` (`!hasQuotaReading(item)` / `windows.length === 0 && (balances?.length ?? 0) === 0`) so fresh balance-only snapshots do not trigger redundant `refreshIfStale` requests on mount or reconnect.
- **Usage projection & tray (`usage/quotas.ts`, `usage/index.ts`)**:
  - `queryUsageQuotas` forwards `balances` when present.
  - `getTraySummary` iterates only `conn.windows`, naturally excluding balance-only API connections from `lowestQuotaRemainingPercent`.
- **Routing (`strategy.ts`)**:
  - With `windows: []`, a funded DeepSeek API connection evaluates to `blocked: false`, `belowReserve: false`, `included: false`, `headroom: undefined` — using actual API pricing in `cheapest` routes and never faking `100%` headroom.
  - When depleted (`is_available: false` or balance `<= 0`), `accountBlocked: true` still produces `blocked: true` so smart routes fail over cleanly.

### 4. Desktop & Mobile UI Presentation (`ProviderDetail.tsx`, `QuotaStrip.tsx`, `ModelPicker.tsx`, `RouteFlowMap.tsx`, `UsageOverviewModal.tsx`, `@tidehand/i18n`)

- **`ModelPicker.tsx` & `RouteFlowMap.tsx`**:
  - Continue deriving percentage labels from `quotaRemainingPercentForModel()`. Because `windows` is empty for DeepSeek API connections, no misleading `100%` badge appears on model rows or route source nodes.
- **`ProviderDetail.tsx`**:
  - Update `needsRefresh` to use `!hasQuotaReading(conn.quota)` and exclude `authStatus === 'failed'` from passive auto-refresh (matching manual refresh and scheduler guardrails).
  - Display the section when `quotaWindows().length > 0 || quotaBalances().length > 0 || (reportsQuota && authStatus === 'passed')`, and allow manual refresh whenever `reportsQuota && authStatus !== 'failed'` (and enabled) if a snapshot exists or `authStatus === 'passed'`.
  - When the connection has `balances` and no `windows`, title the section **Account balance** (`账户余额`) with refresh action **Refresh balance** (`刷新余额`), balance-specific empty fallback copy (`noRecentBalanceSnapshotYet`), and calm, borderless `tabular-nums` balance rows showing formatted total balance (with reactive `.quota-balance-amount.quota-low` danger tint when `<= 0` or `blocked`) plus optional muted dot-separated breakdown (`Topped up … · Granted …` / `充值 … · 赠金 …`) when either breakdown component is present — with zero progress bar and zero `%`.
- **`QuotaStrip.tsx` & Mobile `UsageOverviewModal.tsx`**:
  - Update stale/empty checks to account for `balances`.
  - Render balance entries inline in a calm `tabular-nums` row (`Balance` / `余额` + formatted amount(s), tinted danger when `blocked` or `<= 0`, plus optional subtle breakdown on Mobile) without progress bars or percentage labels.
- **i18n (`en` & `zh-CN`)**:
  - Add localized keys for Desktop (`desktop.settingsModels.accountBalance`, `desktop.settingsModels.refreshBalance`, `desktop.settingsModels.balanceToppedUp`, `desktop.settingsModels.balanceGranted`, `desktop.settingsModels.balanceUnavailable`, `desktop.usage.balance`, `desktop.usage.balanceExhausted`) and Mobile (`mobile.bots.balance`, `mobile.bots.balanceToppedUp`, `mobile.bots.balanceGranted`, `mobile.bots.balanceExhausted`).

## Failure Handling & Impact

- **Empty `balance_infos`**: If DeepSeek returns `{ is_available: true, balance_infos: [] }`, `windows` is `[]`, `balances` is omitted, `blocked` is `false`, and no fake `100%` is shown.
- **Zero / negative / unavailable balance**: Preserves exact parsed numeric amount, sets `credits: false`, `blocked: true`, `accountBlocked: true`, displays danger styling in UI, and triggers automatic route failover.
- **Multi-currency accounts**: Accounts returning both `CNY` and `USD` entries in `balance_infos` preserve every valid currency entry and render them cleanly in order.
- **Remote & Mobile compatibility**: `models.list` remote projection (`sanitizeGenericValue`) and `usage.quotas` owner passthrough preserve `balances` automatically; older Mobile clients ignore unknown optional fields cleanly.
- **System Skills & Product Catalog**: This fix replaces synthetic `100%` quota display on pay-as-you-go balance APIs with accurate balance display and fixes routing classification without changing user-facing tools, permissions, or workflows; `pnpm check:system-skills` must continue passing cleanly.

## Acceptance Criteria

1. `parseDeepSeekBalance` returns `windows: []` and populated `balances` (preserving `currency`, `amount`, `granted`, `toppedUp`) for valid `/user/balance` payloads, sets `accountBlocked: true` and `blocked: true` when unavailable or depleted, and never emits a synthetic `100%` or `0%` window.
2. `readQuota` and `readQuotaSnapshot` sanitize legacy cached DeepSeek snapshots containing unscoped `[{ remaining: 100 }]` / `[{ remaining: 0 }]` windows without `balances`, stripping `windows` to `[]` and marking `readQuotaSnapshot` as `stale: true` so the UI immediately refreshes instead of showing `100%`.
3. `quotaMetrics` evaluates funded DeepSeek API snapshots as `blocked: false`, `included: false`, `headroom: undefined`, and depleted snapshots as `blocked: true`.
4. `quotaRemainingPercentForModel` returns `undefined` for DeepSeek balance snapshots, eliminating `100%` from `ModelPicker`, `RouteFlowMap`, and tray `lowestQuotaRemainingPercent`.
5. `ProviderDetail`, `QuotaStrip`, and Mobile `UsageOverviewModal` render formatted monetary balances (with `tabular-nums` and optional breakdown) without progress bars or `%`, in both `en` and `zh-CN`.
6. `QuotaRefreshScheduler` treats fresh balance-only snapshots as populated (`hasQuotaReading`) and does not redundantly refresh them.
7. `pnpm check`, `pnpm check:system-skills`, and `pnpm test:mobile` pass with zero lint, typecheck, or test failures.
