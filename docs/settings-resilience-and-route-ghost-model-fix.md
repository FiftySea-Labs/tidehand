# Settings Resilience, Route Ghost-Model Cleanup, Diagnostics Allowlist, and BotPage TDZ Fix

## Background

Production diagnostic forensics on TideHand Desktop `v0.1.18` (macOS `15.6` Intel `x64`, Electron `45.7.0`) and end-to-end source/runtime reproduction surfaced four concrete defects along the model deletion/re-creation, Settings overview, diagnostics export, and BOT workspace startup paths:

1. **Soft-deleted connection models leak into `models.list` and Smart Route editing (`MODEL_CONNECTION_MISSING`)**:
   - In `src/main/models/settings.ts`, `models.list` intentionally retains soft-deleted (`removed: true`) connection metadata so historical routes can still render human-readable connection names, **but** its `models` array only filters by `connection?.identityEpoch === model.identityEpoch` without checking `!connection.removed`.
   - In `src/renderer/features/settings/RouteEditorView.tsx`, `variants()` filters `!item.removed` for `providerRoute`, **but omits the `!connection.removed` check for `modelRoute`** (and `keys()` similarly reads `catalog.models` without filtering removed connections).
   - When a user deletes a provider connection referenced by a Smart Route and re-adds a same-named provider (e.g., deleting and re-adding DeepSeek), the route candidate picker displays duplicate ghost entries from the deleted connection alongside the newly added connection. Selecting a ghost entry triggers `MODEL_CONNECTION_MISSING` on `models.previewRouteDraft` and `models.saveRoute` (directly observed in the user's logs at `2026-12-14T21:54:58–21:55:11` and `2026-12-16T09:54:47`).
   - In `src/renderer/app/query-stabilizer.ts`, `extractItemKey()` keys objects strictly by `item.id`. Because `models.list().models` items share the same `id` (`modelId`, e.g., `deepseek-chat`) across multiple connections, `stabilizeQueryData` collides multiple connections' models onto a single `prevByKey` entry instead of distinguishing them by `modelKey` / `(connectionId, id)`.

2. **Duplicate concurrent runtime probes and unbounded `settings.getOverview` domain promises**:
   - In `src/main/models/runtimes/update-service.ts`, `inspectSingleLocal()` has a 15-second completed-result cache (`localInspectionCache`) but **no in-flight coalescing**. Concurrent `models.runtimesInventory` requests (e.g., from `SettingsOverview`, `ModelConnections`, and rapid invalidations during connection deletion/re-addition) spawn duplicate CLI version probes simultaneously. In the user's 48-hour Intel Mac logs, `models.runtimesInventory` logged 120 slow calls (mean `1.7s`, max `4.4s`, repeatedly firing 2–3 times back-to-back) and `settings.getOverview` logged 32 slow calls (mean `2.34s`, max `6.48s`), with main-process `eventLoopDelayMs.max` reaching `1207ms`.
   - In `src/main/core/settings-overview.ts`, `safeCollect()` awaits all 18 domain readers in `Promise.all` with **zero per-domain timeout**. Likewise, `src/main/platform/system-permissions/service.ts` awaits the native ObjC++ `addon.getNotificationStatus()` (`UNUserNotificationCenter.getNotificationSettingsWithCompletionHandler`) with no timeout guard. If any single async domain stalls or fails to invoke its completion callback, `settings.getOverview` stays pending indefinitely.

3. **Diagnostics export allowlist blind spots & unlogged hung IPC calls**:
   - `SectionErrorBoundary` (`src/renderer/ui/SectionErrorBoundary.tsx`) logs scoped Settings/modal render failures under `r:section-error-boundary`, and `createHostSettingsOverviewBridge` (`src/main/core/host/settings-overview-bridge.ts`) logs overview domain failures under `settings-overview`. Neither scope was included in `ALLOWED_ROOT_SCOPES` (`src/main/diagnostics/allowlist.ts`), causing `20` app log records to be silently dropped during bundle export (`droppedByAllowlist: 20`).
   - `createActions` (`src/main/desktop/actions.ts`) only emits `Slow IPC action` after `await handlers[name](input)` settles. An IPC action that hangs indefinitely leaves zero evidence in `logs/app.ndjson` or `logs/trace-summary.json`.

4. **`BotPage.tsx` startup TDZ `ReferenceError`**:
   - In `src/renderer/features/bots/BotPage.tsx`, the scroll-sync `createEffect` at line 585 calls `share.selectMode()` inside its synchronous compute pass, while `const share = createBotConversationShare(...)` is declared later at line 1024. On every workspace launch with at least one BOT, SolidJS 2.0 throws `ReferenceError: Cannot access 'share' before initialization` during initial mount (emitted to `console.error`, bypassing `window.onerror` and `app.ndjson`).

## Requirements & Contracts

### 1. Isolate Soft-Deleted Connection Models & Fix Keyed Array Stabilization

- **`models.list` (`src/main/models/settings.ts`)**:
  - Keep soft-deleted connections in `connections` (with `removed: true`) so existing routes and selectors can display historical connection names and unavailable status.
  - Exclude models whose connection is `removed === true` when building the `models` array returned by `models.list` (and when counting per-connection models for removed connections).
- **`RouteEditorView` (`src/renderer/features/settings/RouteEditorView.tsx`)**:
  - Compute `activeConnectionIds` from `connections().filter((item) => !item.removed)` and guard both `variants()` (`modelRoute` branch) and `keys()` so models belonging to removed or unknown connections are never offered as addable candidates or preview targets—providing defense-in-depth even when connected to an older remote host.
- **`stabilizeQueryData` (`src/renderer/app/query-stabilizer.ts`)**:
  - Update `extractItemKey()` to prioritize `(connectionId, id)` (the unique SQLite primary key per model row, ensuring multi-account pooled providers that intentionally share `modelKey` across connections never collide) before falling back to `modelKey`, `id`, `runId`, `path`, and `key`.
  - Detect duplicate extracted keys across both `prev` and `next` arrays (and ensure each `prevByKey` entry is consumed at most once via `usedPrevKeys`), falling back to positional matching for any ambiguous duplicate key so distinct entries never alias onto the same previous object reference.

### 2. Coalesce Concurrent Runtime Probes & Bound Async Overview / Permission Reads

- **`RuntimeUpdateService` (`src/main/models/runtimes/update-service.ts`)**:
  - Add an `inflightLocalProbes = new Map<ToolRuntimeId, Promise<void>>()` single-flight map and monotonic `localProbeEpoch = new Map<ToolRuntimeId, number>()` guard in `createRuntimeUpdateService`.
  - When `inspectSingleLocal(id, force = false)` is called with `!force`: if a fresh cached entry exists (`< 15_000ms`), return immediately; if an in-flight probe already exists for `id`, await and reuse it instead of spawning duplicate CLI subprocesses.
  - When `force === true`: bump `localProbeEpoch`, start a fresh probe, publish it as the active promise in `inflightLocalProbes`, skip cache write if a newer epoch has started before settlement, and delete from the map in `finally` only if the map still references the same promise instance.
- **`createSettingsOverviewService` (`src/main/core/settings-overview.ts`)**:
  - Add a per-domain timeout (`DEFAULT_OVERVIEW_DOMAIN_TIMEOUT_MS = 6_000`, overridable via `SettingsOverviewDeps.domainTimeoutMs` for deterministic tests) inside `safeCollect()`.
  - Always `clearTimeout(timer)` on settlement and call `timer.unref?.()` so resolved domains never leak active timers.
  - On timeout, report via `onWarn(domain, error)` and resolve `undefined` so all remaining domains still render cleanly in Settings Overview.
- **`createSystemPermissionsService` (`src/main/platform/system-permissions/service.ts`)**:
  - Bound `addon.getNotificationStatus()` in both `getSnapshot()` and `requestPermission('notifications')` with a `2_500ms` timeout (overridable via `notificationStatusTimeoutMs` in deps), wrapping the call in `Promise.resolve().then(...)` so synchronous native bridge throws are also caught cleanly.
  - On timeout, emit a structured warning under the allowlisted `notifications` scope (`errRef: 'notifications/STATUS_PROBE_TIMEOUT'`) and optional `onNotificationProbeTimeout` hook before falling back to `'unsupported'`.

### 3. Close Diagnostics Allowlist Blind Spots & Add In-Flight Stuck IPC Watchdog

- **`ALLOWED_ROOT_SCOPES` (`src/main/diagnostics/allowlist.ts`)**:
  - Add `'r:section-error-boundary'` and `'settings-overview'` so scoped Settings/search render crashes and overview domain warnings/timeouts are preserved in exported diagnostic bundles. Both scopes emit only redacted error metadata/stacks and domain names with zero user content or credentials.
- **`createActions` (`src/main/desktop/actions.ts`)**:
  - Add a non-blocking watchdog timer (`DEFAULT_STUCK_ACTION_MS = 15_000`, overridable via `CreateActionsOptions.stuckActionMs`) for non-quiet actions.
  - Skip interactive OS open/save dialog actions (`INTERACTIVE_DIALOG_ACTIONS`) where user think-time is unbounded, and apply a higher threshold (`DEFAULT_LONG_RUNNING_STUCK_ACTION_MS = 120_000`, overridable via `longRunningStuckActionMs`) for legitimately long-running runtime downloads, model tests, OAuth flows, and permission prompts (`LONG_RUNNING_ACTIONS`).
  - If an IPC handler has not settled by its effective threshold, emit a single `log.warn(\`IPC action still pending: \${name}\`, { action: name, elapsedMs }, { reqId, runId, errRef: 'ipc/STUCK_PENDING' })`.
  - Clear the timer in `finally` (with `timer.unref?.()`) so normal actions incur zero noise or timer retention.

### 4. Eliminate `BotPage.tsx` `share` TDZ Error

- Move `const share = createBotConversationShare(...)` in `src/renderer/features/bots/BotPage.tsx` above the scroll-sync `createEffect` (which references `share.selectMode()`). All inputs (`props.bot`, `session`, `selected`, `transcript`, `showNotice`) are already declared above line 585.

## Failure Handling & Impact

- **Historical route readability preserved**: Soft-deleted connections remain in `models.list().connections` with `removed: true` so existing routes referencing deleted providers still show the original provider name and unavailable status rather than raw UUIDs.
- **Graceful overview degradation**: If a single overview domain times out, only that domain degrades to its safe fallback while the remaining overview sections load normally, and the timeout warning is captured in `logs/app.ndjson` under the now-allowlisted `settings-overview` scope.
- **No user-facing workflow/tool contract changes**: No tools, permissions, or settings workflows are added or removed; `pnpm check:system-skills` remains unchanged and green.

## Acceptance Criteria

1. `models.list` never returns models belonging to a `removed: true` connection, while keeping `connections` entries for historical route display.
2. Deleting a provider referenced by a `modelRoute` and re-adding a same-named provider shows only the active connection's models in `RouteEditorView`, and saving/previewing the route never fails with `MODEL_CONNECTION_MISSING`.
3. `stabilizeQueryData` reconciles arrays of model objects with identical `id` across distinct `connectionId` / `modelKey` values without aliasing or clobbering references, and degrades safely on duplicate keys.
4. Concurrent `models.runtimesInventory` calls coalesce onto a single local probe per runtime ID (`probeLocalTool` invoked once per ID rather than N times).
5. A hung domain reader in `settings.getOverview` or a stalled `getNotificationStatus()` in `systemPermissions.getSnapshot` times out cleanly, emits a warning via `onWarn`, and returns a valid snapshot without hanging.
6. `isScopeExportAllowed('r:section-error-boundary')` and `isScopeExportAllowed('settings-overview')` both return `true`, and `createActions` emits an `ipc/STUCK_PENDING` warning when a handler remains unsettled past `stuckActionMs`.
7. Mounting `BotPage` in real Electron `45.7.0` with an active BOT produces zero `Cannot access 'share' before initialization` console errors, and the full delete-and-readd DeepSeek + Smart Routing + Settings reload flow succeeds cleanly.
8. All relevant unit tests, UI tests, typecheck, lint, system-skills check, and desktop build pass.
