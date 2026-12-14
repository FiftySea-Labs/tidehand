# Provider Catalog Auto-Refresh, Honest Verification Status, and Default Model Fallback

## Background & Problem Statement

Users configuring or editing model providers (including local gateways such as Magpie, local servers such as Ollama/LM Studio, custom OpenAI/Anthropic endpoints, and locally imported configurations) could end up in a contradictory state:

1. Opening **Settings → Model Providers** and clicking **Test** (`models.testConnection`) reported green **Verified** badges for **Configure**, **Model catalogue**, and **Authentication**.
2. Despite the green **Model catalogue: Verified** badge, both the provider sidebar count and the **Model catalogue** tab remained at **`0`**, and the workspace default model stayed at **No model selected**.
3. Attempting to send a message in any BOT conversation failed with `runtime/MODEL_SELECTION_REQUIRED` until the user switched to the **Model catalogue** tab and manually clicked **Refresh catalogue**.

## Root Cause Analysis

Tracing every provider lifecycle path revealed five compounding defects:

1. **`models.testConnection` (and model-less `models.test`) discarded fetched catalogs**:
   - `models.testConnection` already called `runtime[kind].catalog(...)` or `runtime[kind].inspectAccount(...)` and read `models.length`, then wrote `authStatus: 'passed'` and `catalogStatus: 'passed'` without calling `storeCatalog(...)`.
   - Even when the upstream endpoint returned `0` models (for example, a newly started local Magpie gateway verified via `/api/hello` before enabling upstream models), both `models.testConnection` and `storeCatalog` unconditionally wrote `catalogStatus: 'passed'`.
2. **Editing a connection bumped `identityEpoch` and cleared models without refreshing**:
   - In `models.saveConnection`, editing `executionHarness` (`pi` / `claude` / `codex`), `protocol`, `baseUrl`, `executable`, or credentials incremented `identityEpoch`. Because `models.list` filters models strictly by `model.identityEpoch === connection.identityEpoch`, all existing models disappeared immediately.
   - `ConnectionEditor` only triggered `models.refreshCatalog` when `kind === 'opencode'` changed or cleared its API key, leaving all `pi` and other provider edits at `0` models.
   - Furthermore, changing only `executionHarness` on a `pi` connection does not change the network destination or credentials, yet it invalidated all catalog models instead of carrying them forward to the new epoch.
3. **Missing automatic catalog refresh on local import and local server onboarding**:
   - `createLocalProviderImport` (`models.commitLocalImport`) did not receive or invoke `models.refreshCatalog` (unlike JSON file import `createProviderImport`, which runs a 6-second bounded refresh), and `ModelConnections` did not pass `onImported` to `<ProviderImport>`.
   - `LocalServersModal` invoked `models.refreshCatalog` fire-and-forget without awaiting or refreshing host views when initial discovery returned `0` models; `QuickModelConnectBar` skipped `models.refreshCatalog` altogether on empty local server discovery.
   - `ProviderWizard` did not forward `onConnected` to `ProviderEndpointForm`, leaving newly created connections unfocused until manual selection.
4. **`configured: false` blocked non-Magpie connections saved with empty models**:
   - In `storeCatalog`, models received `configured: !!fingerprint || connection.configuredModels || isDynamicGateway || old?.configured`.
   - Any non-Magpie provider created with `configuredModels: false` (e.g., empty local server probe, local/JSON import without an explicit `models` array, ACP Registry agent) stored refreshed catalog models with `configured: false, verified: false`, causing `automaticDefaultSelection` to skip them and `routes.resolve` to reject them with `MODEL_UNVERIFIED`.
5. **Stale saved default referencing a removed or disconnected connection**:
   - `defaultSelection` only fell back to `automaticDefaultSelection` when no `default` row existed in `model_settings`. If a previously saved direct default pointed to a removed or disconnected connection, adding a new working provider left the workspace stuck with no usable default.

## Design & Contracts

### 1. Cohesive Catalog Sync & Epoch Migration Module (`src/main/models/catalog-sync.ts`)

Extract cohesive catalog persistence, epoch migration, and bounded refresh helpers from `src/main/models/settings.ts`:

- **`syncConnectionCatalog(...)`**:
  - Validates the connection version via `writeProbe`, upserts all incoming live-discovered models at `connection.identityEpoch` (preserving `old?.id ?? modelRecordKey(...)` so connections with legacy key formats never create duplicate rows), marks retired catalog models unavailable for dynamic/account-backed providers (`codex`, `opencode`, `antigravity`, and `magpie`), and preserves manual models plus existing user overrides (`hidden`, `disabled`, `overrides`, `price`, `verified`).
  - Sets `configured: true` for all persisted catalog models, ensuring live-discovered models on every provider kind are immediately eligible for routing and `automaticDefaultSelection`.
  - Sets `catalogStatus` honestly: **`'passed'` if and only if at least one model was supplied by the upstream catalog (`models.length > 0`); otherwise `'unverified'`**.
  - Supports an `authPassed` flag so `models.testConnection` and model-less `models.test` atomically update `authStatus: 'passed'`, `catalogStatus`, `accountFingerprint` (when inspected), and the model catalog in a single transaction.
- **`migrateConnectionModelsAcrossEpoch(store, connectionId, previousEpoch, nextEpoch)`**:
  - Copies all available models from `previousEpoch` to `nextEpoch` inside the `saveConnection` transaction when **only** `executionHarness` changes on a `pi` connection (same `kind`, `baseUrl`, `executable`, `protocol`, credentials, and account identity).
  - Keeps `identityEpoch` incremented so prior `harness_sessions` remain cleanly isolated across execution harnesses while preserving `accountFingerprint`, `catalogStatus`, `authStatus`, and all model metadata/overrides without dropping the catalog to `0`.
- **`runBoundedCatalogRefresh` & `runBoundedCatalogRefreshBatch`**:
  - Best-effort, timeout-bounded catalog refresh helpers shared by `models.importEnvApiKey`, `createProviderImport`, and `createLocalProviderImport`.
  - Batch imports (`createProviderImport`, `createLocalProviderImport`) persist all selected connections first, then refresh newly saved connections with bounded concurrency (`4`) and a shared total budget (`12_000 ms`, `6_000 ms` per item) so offline entries in a large batch never block commit indefinitely.

### 2. Connection Test & Save Behavior (`src/main/models/settings.ts`, `src/main/models/local-import.ts`, `src/main/models/index.ts`)

- **`models.testConnection`**:
  - Prefers `rt.inspectAccount` for `codex` (including standalone connections where `authMode` is unset), `local`/`subscription` connections, or runtimes without `catalog`; also forwards `credentials` through `codex.catalog` so custom `envVars` and `accountFingerprint` are never dropped.
  - When `rt.catalog` or `rt.inspectAccount` succeeds, enforce the `2_000` model safety cap (`MODEL_CATALOG_TOO_LARGE`) and persist discovered models atomically via `syncConnectionCatalog(..., { authPassed: true })` inside `store.transaction(...)`.
  - Continue tolerating `MODEL_VERSION_CONFLICT` cleanly when a concurrent edit updates the connection mid-probe.
  - Return `{ ok: true, latencyMs, modelCount }`.
- **`models.test` (without `modelId`)**:
  - Persist discovered models via `syncConnectionCatalog(..., { authPassed: true })` instead of discarding them.
- **`models.saveManualModel`**:
  - Marks manually entered model IDs as `configured: true` so users following the empty-catalog guidance ("add a model ID manually") can immediately route and auto-select the model without hitting `MODEL_UNVERIFIED`.
- **`models.saveConnection`**:
  - Separate `endpointDestinationChanged` (`kind`, `baseUrl`, `executable`, `protocol`) from `harnessOnlyChanged` (only `executionHarness` changed on a `pi` connection).
  - `MODEL_CONFIRM_CREDENTIALS` continues guarding `endpointDestinationChanged` without credential replacement; `harnessOnlyChanged` increments `identityEpoch`, migrates existing models via `migrateConnectionModelsAcrossEpoch`, and preserves `accountFingerprint`, `catalogStatus`, and `authStatus`.
- **`createLocalProviderImport` & `createProviderImport`**:
  - Wire `models.refreshCatalog` into `createLocalProviderImport` and run `runBoundedCatalogRefreshBatch` across newly saved connections so imported entries populate immediately without serial timeout blowup.

### 3. Default Model Fallback (`src/main/models/default-selection.ts`)

- Preserve explicit clearing: when `model_settings['default']` exists with `selection === undefined` (written by `models.setDefault({ selection: null })`), `defaultSelection` MUST continue returning `undefined`.
- Recover from permanently removed or intentionally signed-out direct defaults:
  - When `saved.selection` is a `direct` selection referencing a missing or `removed` connection — or an explicitly disconnected connection (`disconnected === true && authStatus !== 'failed'`) — fall back to `automaticDefaultSelection(store)` if an active usable model exists; otherwise return `saved.selection` unchanged.
  - When the expired/removed explicit default was a non-free connection, exclude anonymous zero-key free-tier connections (`authMode === 'free' && !secretId`) from automatic fallback so private prompts are never silently routed to an anonymous free tier.
  - Do **not** silently override a saved default whose connection is paused (`enabled: false`) or passively lost auth (`disconnected: true, authStatus: 'failed'`), preserving explicit `MODEL_CONNECTION_DISABLED` / `MODEL_AUTH_REQUIRED` renewal diagnostics.
  - Explicit smart/provider route references are always preserved so removed-route diagnostics (`MODEL_ROUTE_UNAVAILABLE`) stay intact.

### 4. Desktop Settings & Onboarding UI (`src/renderer/features/settings/`, `src/renderer/features/onboarding/`, `packages/i18n/`)

- **`ProviderDetail.tsx`**:
  - Compute the displayed **Model catalogue** status honestly: if `models().length === 0` and `catalogStatus === 'passed'`, render `'notYetVerified'` (`muted`) rather than a misleading green `'verified'` chip (covering pre-upgrade persisted rows).
  - When `testResult().ok` and `res().modelCount === 0`, show a dedicated status message (`desktop.settingsModels.connectionOkNoModels`) informing the user that the endpoint is reachable but returned no models, and guiding them to enable models on the provider or add a model ID manually.
- **`ModelConnections.tsx`**:
  - In `ConnectionEditor`, after saving a connection where destination/credentials/protocol changed (non-harness-only) or the connection currently has `0` available models, trigger a best-effort bounded `models.refreshCatalog` (keeping `opencode` credential refreshes throwing explicit errors as before) and call `refreshHostViews()`.
  - In `LocalServersModal`, `await` a bounded `models.refreshCatalog` when `initialModels.length === 0`, then call `refreshHostViews()` and `props.onConnected()`.
  - Pass `onImported={() => { refreshHostViews(); void catalog.refresh(); }}` to `<ProviderImport>`.
- **`ProviderWizard.tsx` & `ProviderEndpointForm.tsx`**:
  - Forward `onConnected` to `ProviderEndpointForm` so newly saved connections are selected and refreshed immediately in the provider list.
- **`QuickModelConnectBar.tsx`**:
  - When one-click connecting a `local_server` with `models.length === 0`, perform a best-effort bounded `models.refreshCatalog` on the saved connection before calling `refreshHostViews()`.

## Failure Handling & Edge Cases

- **Concurrent mutation during `models.testConnection`**: `MODEL_VERSION_CONFLICT` during catalog persistence is caught and ignored without failing the test response.
- **Empty Magpie catalog**: `probeMagpieHello` confirms gateway identity, `models.testConnection` returns `{ ok: true, latencyMs, modelCount: 0 }`, `authStatus` becomes `'passed'`, `catalogStatus` stays `'unverified'`, and the UI displays actionable guidance instead of a green catalog badge.
- **Offline or slow upstream during post-save/import auto-refresh**: Bounded 6-second timeout ensures saving or importing a connection always succeeds; users can still retry manually via **Test** or **Refresh catalogue**.
- **Explicitly cleared or paused default model**: `setDefault({ selection: null })` stays empty; paused connections (`enabled: false`) keep returning `MODEL_CONNECTION_DISABLED`.

## Acceptance Criteria

1. Clicking **Test** (`models.testConnection`) on a connection with `0` local models persists all upstream models into SQLite, updates `models.list` immediately, marks `catalogStatus: 'passed'`, and enables automatic default model selection without clicking **Refresh catalogue**.
2. When `models.testConnection` or `models.refreshCatalog` succeeds with `0` upstream models (e.g., empty Magpie), `authStatus` is `'passed'` while `catalogStatus` remains `'unverified'`, and the UI shows clear empty-catalog guidance instead of a green **Verified** catalog chip.
3. Editing a `pi` connection to switch only `executionHarness` (`pi` / `claude` / `codex`) increments `identityEpoch` for session isolation while preserving all available models and verification badges without requiring credential re-entry or manual catalog refresh.
4. Editing endpoint/protocol/credentials in `ConnectionEditor`, importing local configs via `models.commitLocalImport`, or connecting an empty local server via `LocalServersModal` / `QuickModelConnectBar` automatically refreshes and persists the catalog.
5. Non-Magpie connections created with `configuredModels: false` become immediately routable and eligible for `automaticDefaultSelection` once live models are synced into the catalog.
6. If a previously saved workspace default references a removed or disconnected connection, `defaultSelection` automatically falls back to `automaticDefaultSelection` while preserving explicit `null` clears and paused-connection diagnostics.
7. All existing tests, new regression tests, and `pnpm check` pass cleanly.
