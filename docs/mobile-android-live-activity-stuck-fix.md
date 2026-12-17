# Android Live Update Stuck Ongoing Notification Fix

## Background

Android users (especially on Chinese OEM ROMs such as HyperOS / MyOS / ColorOS with aggressive background process freezing) reported that TideHand's ongoing Live Update notification (`tidehand_live_activity`, ID `7042`) remained pinned in the notification shade indefinitely—for example, stuck on a BOT's thinking snippet (`Let me search:`) with an active indeterminate progress bar and a chronometer ticking past `38:53` long after the underlying run had already finished on the Mac desktop host.

End-to-end audit across the Android native Live Activity module, Android FCM push service, Mobile JS/TS run-stream lifecycle, and Mac desktop host / relay / cloud push services confirmed that Android Live Updates are driven exclusively by the in-process mobile JS runtime over the WebSocket `run:<id>` topic (fixed `NOTIFICATION_ID = 7042`, ruling out `notificationId` / `tag` mismatch). Cloud push (`services/push-cf/src/fcm.ts` + `src/main/remote/push.ts`) sends separate sealed alerts and never updates Live Updates.

## Root Causes

1. **Missing system-level `setTimeoutAfter` on Android notifications (`LiveActivityDelivery.kt`)**:
   - Both API 26–35 (`NotificationCompat.Builder`) and API 36+ (`Notification.Builder`) built `setOngoing(true)` + `setUsesChronometer(true)` notifications without calling `setTimeoutAfter(...)`.
   - Expiration relied solely on `AlarmManager.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME, ...)` delivering a broadcast to `LiveActivityExpiryReceiver` after 15 minutes.
   - When an OEM ROM freezes or kills TideHand in the background, `AlarmManager` broadcasts targeting a frozen app process are suppressed or deferred indefinitely, leaving the notification alive with infinite TTL and a continuously ticking chronometer (`38:53+`).
   - Additionally, `markStale(...)` posted a replacement notification without verifying whether `NOTIFICATION_ID = 7042` was still active or matched the current `cycleId`, allowing a late-firing alarm to resurrect a dismissed/expired notification.
2. **Silent background disconnect without Live Activity notification (`recovery.ts` + `LiveActivitySyncBridge.tsx`)**:
   - When the WebSocket drops while `AppState === 'background'`, `packages/remote-protocol/src/recovery.ts` sets `backgroundDisconnectPending = true` and returns without transitioning `connectionState` out of `'online'`.
   - `LiveActivitySyncBridge` only checked `isDisconnectedForLiveActivity(host.connectionState)` and ignored the active host pool entry's `subscriptionMode === 'disconnected'`, so background socket loss never stopped or reconciled the Live Update.
3. **Stale `activeRuns` reconciliation gaps on reconnect, foreground resume, and `conversations.openBot`**:
   - On reconnect (`RemoteAppContext.tsx`), `remote.syncSnapshot` returns the host's authoritative `activeEntityRuns`, but `onSettleStaleStreamingRows(fetched.activeRunIds)` only settled chat message rows and never pruned zombie `useRunStreamStore.activeRuns` entries when `catchUpRun` threw or `runs.get` returned `null`.
   - On foreground resume (`useOsAndPushLifecycle.ts`), `onForegroundActive()` (`runForegroundSessionCatchUp`) ran synchronously _before_ `poolRef.current.onAppStateChange('active')` probed or rebuilt a dead background socket, causing `catchUpRun` RPCs to fail silently against a stale connection.
   - On opening a BOT (`hydrateBotActiveRuns.ts`), when `conversations.openBot` returned `activeRuns: []`, `applyHydratedBotActiveRuns` returned early without reconciling lingering local `activeRuns` for that BOT.
   - In `liveActivityController.ts`, `orphanSweepDone` was a one-shot flag; after cold start, returning to the foreground with an idle store never checked or cleared an orphaned native `7042` notification.
4. **Unserialized Android native `startOrUpdate` / `end` race (`TideHandLiveActivityModule.kt`)**:
   - Unlike iOS (`TideHandLiveActivityModule.swift` `LiveActivityCoordinator` actor with monotonic `nextOpSeq`), Android executed `AsyncFunction("startOrUpdate")` and `AsyncFunction("end")` concurrently on Expo's thread pool with zero synchronization or sequence guard, allowing an in-flight `running` update to overwrite a fast `end()`.
5. **FCM terminal push did not clear stale Live Update (`TideHandMessagingService.kt`)**:
   - On GMS devices receiving sealed `run.completed` or `run.failed` pushes, `TideHandMessagingService` posted a standard notification on `CHANNEL_RUNS` without cancelling `NOTIFICATION_ID = 7042`.

## Design & Contracts

### 1. Android Native Hard Timeout, Serialization & Orphan Probe (`apps/mobile/modules/tidehand-live-activity/`)

- **System-enforced `setTimeoutAfter(...)` (`LiveActivityDelivery.kt`)**:
  - Apply `builder.setTimeoutAfter(timeoutMs)` in both `buildNotification` (API 26–35) and `buildPromotedApi36Notification` (API 36+):
    - `running`: `RUNNING_TIMEOUT_MS = 180_000L` (3 minutes, enforced directly by Android `system_server` `NotificationManagerService` with zero app wakeup required; legitimately long foreground/active runs are renewed via JS heartbeat every 90s. Trade-off note: on Android, React Native's `JavaTimerManager.onHostPause()` pauses JS `setTimeout` while backgrounded, so a backgrounded run with zero stream events for >3 minutes intentionally auto-clears via `setTimeoutAfter` rather than risking a 39-minute zombie notification, and resumes cleanly on the next stream event or on foreground return via `needsHeartbeatRefresh`).
    - `attention`: `ATTENTION_TIMEOUT_MS = 3_600_000L` (60 minutes).
    - `completed` / `failed`: `TERMINAL_TIMEOUT_MS = 20_000L` (20 seconds).
    - `stale`: `STALE_TIMEOUT_MS = 60_000L` (60 seconds).
  - Cancel any pending `AlarmManager` expiry alarm for `running` / `attention` states (relying on `setTimeoutAfter` so OEM-deferred alarms can never resurrect an expired notification as `"Stale"`). Keep `EXPIRY_MODE_CANCEL` alarm only as a belt-and-suspenders guard on terminal `completed`/`failed` banners.
  - Guard `markStale` (retained for compatibility) so it only posts if `cycleId == activeCycleId` and `hasActiveNotification(context)` is `true`.
- **Serialized process-scoped monotonic sequence protection (`LiveActivityDelivery.kt` + `TideHandLiveActivityModule.kt` + `LiveActivityExpiryReceiver.kt`)**:
  - Host `nextOpSeq: AtomicLong` inside process-level singleton `object LiveActivityDelivery` (exposed via `LiveActivityDelivery.nextSeq()`) so `nextOpSeq` and `lastAppliedSeq` share the exact same lifecycle across React Native reloads / Activity recreations.
  - Synchronize all state transitions and `NotificationManager` calls under a dedicated `stateLock` monitor in `LiveActivityDelivery`.
  - Drop out-of-order calls where `seq > 0L && seq < lastAppliedSeq`.
  - Track `activeCycleId`; refuse to post a brand-new `completed`/`failed` notification in `showOrUpdate` when `activeCycleId == null`, and guard `end(..., immediate = false)` so terminal banners are never resurrected if `NOTIFICATION_ID = 7042` has already expired or been cancelled in the notification shade.
  - Pass `expectedCycleId` from `LiveActivityExpiryReceiver` into `LiveActivityDelivery.cancel(...)` so a delayed prior-cycle alarm can never cancel a newer cycle's active notification.
- **Native active notification probe (`hasActiveNotification`)**:
  - Expose synchronous `Function("hasActiveNotification")` on Android (`NotificationManager.activeNotifications.any { it.id == NOTIFICATION_ID && it.tag == null }` on API 23+) and iOS (`Activity<TideHandLiveActivityAttributes>.activities.contains { $0.activityState != .dismissed }`).
  - Export `hasActiveNativeLiveActivity()` in `apps/mobile/modules/tidehand-live-activity/index.ts`.

### 2. Android FCM Terminal Push Cleanup (`apps/mobile/modules/tidehand-push-seal/`)

- `LiveActivityDelivery` attaches lightweight notification extras (`tidehand_la_status`, `tidehand_la_running_count`, `tidehand_la_attention_count`) to both API 26–35 and API 36+ builders.
- In `TideHandMessagingService.kt`, when a decrypted sealed push has `opened?.kind == "run.completed" || opened?.kind == "run.failed"`, inspect active notification `7042` extras on API 23+: preserve the banner if `status == "attention"`, `attentionCount > 0`, or `runningCount > 1`, and cancel `LIVE_ACTIVITY_NOTIFICATION_ID = 7042` for single-run progress banners. No cross-module Gradle dependency is introduced; non-GMS devices continue to rely on `setTimeoutAfter` and foreground/reconnect reconciliation without requiring FCM.

### 3. Mobile JS Heartbeat Renewal, Foreground Orphan Sweep & Background Disconnect Detection

- **`liveActivityController.ts`**:
  - Add `LIVE_ACTIVITY_HEARTBEAT_MS = 90_000` and optional `heartbeatIntervalMs` option (default `90_000`, `0` disables).
  - Track `lastSentAtMs` and schedule a heartbeat refresh timer while `lastStatus === 'running'` (and `enabled`, not dismissed, connected). When the timer fires and `now() - lastSentAtMs >= heartbeatIntervalMs`, re-invoke `adapter.startOrUpdate(lastActivePayload)` to reset Android's 3-minute `setTimeoutAfter` window without altering `cycleId` or `startedAtEpochSec`. Clear the heartbeat timer on `attention`, terminal transition, `resetToIdle`, dismiss, disable, and `dispose`.
  - Add `sweepOrphanIfIdle()` to `LiveActivityController`: when `activeCycleId === null && lastStatus === 'idle'`, query `adapter.hasActiveNotification?.() ?? true` and call `adapter.end({ immediate: true })` if an orphaned native notification is still present.
  - Extend `isDisconnectedForLiveActivity(connectionState, subscriptionMode?)` so an active host whose pool handle dropped to `subscriptionMode === 'disconnected'` while `connectionState.kind === 'online'` (background disconnect) is treated as disconnected and resets Live Activity cleanly without emitting a misleading `"Completed"` card.
- **`LiveActivitySyncBridge.tsx`**:
  - Subscribe to `subscribeEffectiveAppState`; on transition to `'active'`, invoke `controller.sweepOrphanIfIdle()` and `scheduler.flushNow()`.
  - Pass the active host's `subscriptionMode` from `host.hostPoolEntries` into `controller.reconcile(...)`.

### 4. Authoritative Reconnect, Foreground Resume & BOT Hydration Reconciliation

- **Reconnect stale `activeRuns` pruning (`activeRunSyncHelpers.ts` + `RemoteAppContext.tsx`)**:
  - Add `reconcileStaleActiveRunsAgainstSnapshot(...)`: after reconnect `remote.syncSnapshot` + `catchUpRun` attempts, any run that existed in `preSnapshotRunIds` (captured before `fetchHostSnapshotOrLegacy` started) that is still `isRunStatusActive` in `useRunStreamStore.activeRuns` and absent from authoritative `fetched.activeRunIds` is force-converged to terminal (`status: 'succeeded'`, `endedAt: now`, preserving `lastSeq >= current.lastSeq` so `shouldApplyRunSnapshot` never rejects the write against a freshly recreated `chatCtrl`), cleared from `streamBatcher` and `runTargets`, and unsubscribed from `run:<id>`.
  - Intersecting with `preSnapshotRunIds` guarantees newly-triggered runs started concurrently during reconnect are never pruned.
- **`conversations.openBot` empty/partial active run reconciliation (`hydrateBotActiveRuns.ts` + `RemoteAppContext.tsx`)**:
  - Capture `preOpenBotRunIds` (currently active `bot` runs belonging to `botId`) before invoking `conversations.openBot`, and pass `{ preExistingBotRunIds: preOpenBotRunIds }` into `hydrateBotActiveRuns` / `applyHydratedBotActiveRuns`. Any pre-existing active run for `botId` absent from `opened.activeRuns` (including when `opened.activeRuns` is `[]`) is converged cleanly.
- **Foreground resume ordering (`useOsAndPushLifecycle.ts` + `packages/remote-client/src/host-pool.ts`)**:
  - On `AppState -> active`, `host-pool.ts` awaits the active host's foreground probe/reconnect while launching secondary host recovery concurrently in the background (preventing offline secondary hosts from head-of-line blocking active-host recovery).
  - `useOsAndPushLifecycle.ts` awaits `poolRef.current?.onAppStateChange('active')` and verifies `mounted && seq === appStateSeq && latestMappedState === 'active' && poolRef.current === pool` before calling `onForegroundActive()`, preventing stale or duplicate catch-ups during rapid foreground/background toggles.

## Failure Handling & Acceptance Criteria

- **System-enforced timeout**: `LiveActivityDelivery.kt` applies `setTimeoutAfter` on both API 26–35 and API 36+ builders (`180_000L` running, `3_600_000L` attention, `20_000L` terminal, `60_000L` stale), guaranteeing Android `NotificationManagerService` removes abandoned notifications even when the app process is frozen or killed by Chinese OEM ROMs.
- **Zero out-of-order resurrection**: `TideHandLiveActivityModule.kt` assigns monotonic `AtomicLong` sequence numbers and `LiveActivityDelivery.kt` serializes operations under `stateLock`, dropping stale out-of-order `startOrUpdate` calls after `end`.
- **Long-running online runs stay alive**: Unit tests verify `createLiveActivityController` sends a heartbeat renewal after `90_000ms` of quiet `running` state without resetting `startedAtEpochSec` or `cycleId`, skips redundant heartbeats when regular updates arrive, and cancels the heartbeat timer on `attention`, terminal, disconnect, dismiss, disable, and `dispose`.
- **Foreground & reconnect self-healing**:
  - `sweepOrphanIfIdle()` clears orphaned native notifications on `AppState -> active` even after `orphanSweepDone === true`, while avoiding unnecessary native `end` calls when `hasActiveNotification()` returns `false`.
  - Background socket drop (`connectionState.kind === 'online'` + `subscriptionMode === 'disconnected'`) resets Live Activity cleanly without emitting a `"Completed"` summary.
  - Reconnect `remote.syncSnapshot` with `activeRunIds` prunes zombie pre-snapshot `activeRuns` even when `catchUpRun` throws or `runs.get` returns `null`, without pruning newly-started runs.
  - `conversations.openBot` returning `activeRuns: []` reconciles stale local `activeRuns` for that `botId`.
  - Foreground resume awaits `pool.onAppStateChange('active')` before triggering `onForegroundActive()`.
- **FCM terminal cleanup**: `TideHandMessagingService.kt` cancels `NOTIFICATION_ID = 7042` on decrypted `run.completed` / `run.failed`.
- **Verification**: Root `pnpm check`, `pnpm test:mobile`, and Kotlin/Swift source contract tests pass cleanly.
