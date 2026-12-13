# Model-Scoped Quota Display Across Model Picker & Route Flow Map

## Background

Google Antigravity splits subscription rate limits into independent model-family pools (currently **Gemini Models** and **Claude and GPT models**), each carrying its own 5-hour and 7-day rolling windows.

Production inspection on TideHand desktop (`v0.1.12`) revealed a display defect in the model picker when browsing `Google · Antigravity`:

- Backend quota collection (`src/main/models/antigravity-quota.ts`), storage (`model_connection_quota`), `models.list` projection, and routing evaluation (`src/main/models/strategy.ts`) already preserve per-pool windows (`pool: 'gemini' | 'claude_gpt'`, optional `models?: string[]`, and pool-prefixed labels such as `Gemini 5h` / `Claude/GPT 5h`).
- Detail and usage surfaces (`ProviderDetail.tsx`, `QuotaStrip.tsx`, and mobile `UsageOverviewModal.tsx`) render every window row individually and are unaffected.
- However, `ModelPicker.tsx` computed each model row's remaining percentage by taking `Math.min(...)` across **all** active windows on the connection without filtering by the row's `modelId`. When `Gemini 5h` was at `88.5%` and `Claude/GPT 5h`/`7d` were at `100%`, every Claude and Gemini model row in the picker displayed `89%`.
- `RouteFlowMap.tsx` exhibited the same issue on `modelRoute` ("By model") source nodes, where each node represents a specific `(connectionId, modelId)` pair yet called a connection-wide `Math.min(...)`.

TideHand already has the canonical two-stage model-window matcher (`selectWindowsForModel`) in `src/main/models/strategy.ts`, so elevating that single source of truth to `src/shared/model-routing.ts` provides zero-drift parity between backend routing and desktop UI.

## Requirements & Contracts

### 1. Shared Quota Pool Model & Window Selector (`src/shared/model-routing.ts`)

- Define and export `QuotaPool = 'gemini' | 'claude_gpt'`.
- Extend `RateWindow` with optional backward-compatible scoping fields:
  - `pool?: QuotaPool`
  - `models?: string[]`
- Export shared, pure helper functions so main-process routing, Antigravity quota parsing, and renderer UI share identical matching semantics:
  - `inferQuotaPoolFromText(raw?: string): QuotaPool | undefined` — maps group names / window labels (`gemini` → `'gemini'`; `claude`, `gpt`, `openai`, `anthropic`, `3p`, `third-party`, `third party` → `'claude_gpt'`).
  - `inferQuotaPoolForModel(modelId?: string): QuotaPool | undefined` — strips known provider prefixes (`antigravity/`, `google/`, `models/`, `anthropic/`, `openai/`, `vertex/`, `publishers/google/models/`) and classifies model IDs into `'gemini'` or `'claude_gpt'`.
  - `isScopedQuotaWindow(window: RateWindow): boolean` — returns `true` when `window.models` is non-empty, `window.pool` is set, or `inferQuotaPoolFromText(window.label)` resolves to a pool.
  - `selectQuotaWindowsForModel(allWindows: readonly RateWindow[], modelId?: string): RateWindow[]`:
    - When `modelId` is omitted or empty, returns all windows.
    - **Stage 1 (explicit model list)**: first checks exact matches against `window.models` (after provider-prefix normalization) to prevent sibling-model prefix collisions (e.g., `gemini-pro-orchestrator` vs `gemini-pro-orchestrator-argon`); if no exact match exists, falls back to hyphen-delimited variant prefix matching. Returns matching windows plus any unscoped connection-wide windows.
    - **Stage 2 (pool fallback)**: infers `candidatePool = inferQuotaPoolForModel(modelId)`. If recognized, keeps only genuinely unscoped windows (`!isScopedQuotaWindow(window)`) and scoped windows whose resolved pool (`window.pool ?? inferQuotaPoolFromText(window.label)`) equals `candidatePool` — preventing `models`-only windows without a pool/label hint from leaking into unrelated models. If unrecognized, returns all windows.
  - `quotaRemainingPercentForModel(quota: RouteQuota | undefined, modelId?: string, now = Date.now()): number | undefined`:
    - Guards against malformed snapshots where `quota.windows` is missing or non-array.
    - Selects windows via `selectQuotaWindowsForModel(quota.windows, modelId)`.
    - Filters to active windows with finite numeric `remaining` (`typeof window.remaining === 'number' && Number.isFinite(window.remaining) && (!window.resetsAt || window.resetsAt > now)`).
    - Clamps each rounded percentage into `0..100` (matching `ProviderDetail`, `QuotaStrip`, and mobile `UsageOverviewModal`) and returns `Math.min(...)`, or `undefined` when no active matching windows remain.

### 2. Backend Deduplication (`src/main/models/antigravity-quota.ts`, `src/main/models/strategy.ts`)

- `antigravity-quota.ts` re-exports `type AntigravityQuotaPool = QuotaPool` and `type ScopedRateWindow = RateWindow`, and delegates group-name pool classification to `inferQuotaPoolFromText`.
- `strategy.ts` removes its private pool/window matcher copy and delegates directly to `isScopedQuotaWindow` and `selectQuotaWindowsForModel` from `../../shared/model-routing`.

### 3. Desktop UI Consumers (`src/renderer/features/settings/ModelPicker.tsx`, `src/renderer/features/settings/RouteFlowMap.tsx`)

- **`ModelPicker.tsx`**:
  - Compute row quota via `createMemo(() => quota(choice))` backed by `quotaRemainingPercentForModel(connection?.quota, first?.id)` so `direct`, `providerRoute`, and `modelRoute` rows each reflect the quota pool of `choice.models[0]` (consistent with the existing `"Remaining quota on the first source"` tooltip) with a single memoized calculation per reactive update.
- **`RouteFlowMap.tsx`**:
  - Pass `candidate.modelId` to `quotaRemainingPercentForModel(connection?.quota, modelId)` for `modelRoute` source nodes.
  - Keep `modelId = undefined` for `providerRoute` source nodes (which represent an entire connection across all model families).

## Failure Handling & Impact

- **Single-pool & unscoped providers unaffected**: Providers whose windows carry no `pool`, `models`, or pool-prefixed `label` (e.g., Codex, Claude OAuth, OpenRouter, Kimi Code, OpenCode Go, DeepSeek, Zhipu, MiMo, StepFun, xAI, Copilot) match all active windows identically to prior behavior.
- **Partial pool snapshot safety**: If a connection's quota snapshot only contains scoped windows for one pool (e.g., `gemini`) and none for another (`claude_gpt`), `quotaRemainingPercentForModel` returns `undefined` for `claude_gpt` models rather than displaying another pool's remaining percentage.
- **Expired windows**: Windows whose `resetsAt <= now` are excluded before computing the minimum; if all matching windows have reset, `undefined` is returned cleanly.
- **Mobile & Remote**: `models.list` remote projection (`sanitizeGenericValue`) already preserves `pool` and `models` on quota windows; Mobile's model picker does not display quota percentages and Mobile's Usage sheet renders per-window rows directly, so no Mobile UI change is required.
- **System Skills & Product Catalog**: This fix corrects an internal display calculation defect without changing user-facing capabilities, tools, permissions, settings, or workflows; `pnpm check:system-skills` must still pass.

## Acceptance Criteria

1. In `ModelPicker`, given an Antigravity connection with `Gemini 5h = 88.5%`, `Gemini 7d = 97.3%`, `Claude/GPT 5h = 100%`, `Claude/GPT 7d = 100%`:
   - `Claude Opus 5.5` (`claude-opus-5-5`) and `Claude Sonnet 5.5` (`claude-sonnet-5-5`) display `100%`.
   - `Orchestrator (Argon)` (`gemini-pro-orchestrator-argon`), `Orchestrator (Carbon)` (`gemini-pro-orchestrator`), `Orchestrator (Neon)` (`gemini-pro-orchestrator-neon`), and `Gemini 4` variants display `89%`.
2. In `ModelPicker`, `providerRoute` and `modelRoute` entries reflect the quota pool matching their first candidate model (`choice.models[0].id`).
3. In `RouteFlowMap`, `modelRoute` source nodes show pool-scoped quota per `(connectionId, modelId)` while `providerRoute` source nodes continue showing connection-level minimum quota.
4. `selectQuotaWindowsForModel` and `quotaRemainingPercentForModel` handle explicit `window.models`, `window.pool`, legacy label-only windows, provider-prefixed model IDs, expired `resetsAt`, partial-pool snapshots, and unscoped providers consistently across backend routing (`strategy.ts`) and frontend UI.
5. `pnpm check` passes cleanly with zero lint, typecheck, or regression failures.
