# iOS Live Activity Intermittent Blank Lock Screen Platter Fix

## Background

On iOS 26 Lock Screen, TideHand's Live Activity intermittently renders as a completely blank translucent glass container (~64–68 pt tall) with no avatar, no status dot, no title/detail copy, no privacy redaction bars, and no `.activityBackgroundTint` fill.

End-to-end audit across the Swift WidgetKit extension, ActivityKit native module, Expo config plugin, JS sync bridge, and Cloudflare APNs gateway ruled out empty copy, `.privacySensitive()` redaction branches, and APNs Live Activity push races (`pushType: nil`; `services/push-cf/src/apns.ts` sends `alert` notifications only). Instead, every unconditional Lock Screen element and the background tint disappeared together, pointing to out-of-process WidgetKit view archiving failure, daemon throttling/Jetsam termination, or silent `Codable` decoding failure.

## Root Causes

1. **`Color(UIColor(dynamicProvider:))` in WidgetKit Lock Screen archiving & nested `.activityBackgroundTint`**:
   - `TideHandLiveActivityWidget.swift` previously resolved every Lock Screen color (including `.activityBackgroundTint` and `.activitySystemActionForegroundColor`) via `Color(UIColor { $0.userInterfaceStyle == .dark ? dark : light })`.
   - WidgetKit serializes SwiftUI display lists across process boundaries (`chronod` -> `SpringBoard`); dynamic closure-backed `UIDynamicProviderColor` values are fragile under Lock Screen appearance, AOD, and iOS 26 Liquid Glass `widgetRenderingMode` transitions. Additionally, `.activityBackgroundTint` was nested inside `AdaptiveLiveActivityBannerView -> LockScreenLiveActivityView` rather than applied at the root banner view.
2. **4 Hz `activity.update()` storm, uncoalesced native task chain, and repeated synchronous disk PNG decoding**:
   - `LIVE_ACTIVITY_RUNNING_THROTTLE_MS` was `250 ms`. During streaming `reasoningText`, `extractLatestThinkingSnippet` mutated `detail` every 250 ms, bypassing deduplication and issuing up to 240 `activity.update()` calls/min without `NSSupportsLiveActivitiesFrequentUpdates`.
   - `LiveActivityCoordinator.runSerialized` queued every intermediate update sequentially without latest-wins coalescing.
   - `loadCachedAvatarImage` read and decoded PNG files from the App Group synchronously inside `View.body` across multiple widget regions on every update without in-process caching, and `writeDownscaledAvatarToAppGroup` did not explicitly specify `.completeFileProtectionUntilFirstUserAuthentication`.
3. **Non-backward-compatible `ContentState` decoding & terminal `staleDate` collision**:
   - `TideHandLiveActivityAttributes.ContentState` used synthesized `Codable` with non-optional fields added across builds, risking silent decode failure for persisted activities across TestFlight upgrades.
   - `performEnd` passed `staleDate: Date().addingTimeInterval(20)` on `.after(now + 20s)` ended activities instead of `staleDate: nil`, scheduling an unnecessary background stale re-archive at the exact dismissal instant, and did not skip `.dismissed` activities.
4. **Defensive SwiftUI rendering hazards**:
   - `startedAt...Date.distantFuture` lacked `isFinite` / future clamping and relied on an unbounded distant-future date range.
   - `TideHandFlowProgressRail` used `GeometryReader` inside Lock Screen / Dynamic Island views.
   - The widget entry point used `@main struct ...: Widget` instead of a standard `@main WidgetBundle`.

## Requirements & Contracts

### 1. Widget Extension (`apps/mobile/plugins/live-activity-widget/TideHandLiveActivityWidget.swift`)

- Replace all `Color(UIColor(dynamicProvider:))` helpers with pure value-type SwiftUI `Color(red:green:blue:opacity:)` parameterized by `@Environment(\.colorScheme)`.
- Lift `.activityBackgroundTint`, `.activitySystemActionForegroundColor`, and `.widgetURL` onto dedicated root banner containers (`AdaptiveLiveActivityBannerRoot` on iOS 18+ and `LegacyLockScreenBannerRoot` on iOS 16.2–17, passing `nil` tint/action foreground for `.small` Watch Smart Stack presentation).
- Implement tolerant `init(from decoder: Decoder)` on `TideHandLiveActivityAttributes.ContentState` using `decodeIfPresent` with safe non-empty defaults.
- Clamp `startedDate(from:)` to finite positive timestamps `<= Date()` and use a bounded 24-hour `timerInterval` (`startedAt...startedAt.addingTimeInterval(24 * 60 * 60)`).
- Replace `GeometryReader` in `TideHandFlowProgressRail` with native linear `ProgressView(value:total:)`.
- Cache loaded App Group avatar `UIImage` entries in a bounded in-process `NSCache` keyed by filename and modification timestamp (`countLimit = 16`).
- Standardize `@main` entry point to `TideHandLiveActivityWidgetBundle: WidgetBundle`.

### 2. Native ActivityKit Module (`apps/mobile/modules/tidehand-live-activity/ios/`)

- Mirror the identical tolerant `init(from decoder: Decoder)` in `TideHandLiveActivityAttributes.swift`.
- Replace the unbounded serial task chain in `LiveActivityCoordinator` with a latest-wins coalescing drain loop guarded by a monotonic call sequence (`nextOpSeq` / `latestEnqueuedSeq`) and disposal guard (`isDisposed`): out-of-order unstructured `Task` invocations are dropped cleanly, newer `startOrUpdate` inputs supersede pending stale updates (resolving superseded waiters cleanly), newer `end` operations discard stale pending updates, and `endedByAppIds` is only populated while a dismissal observer task is active.
- Use `staleDate: nil` for terminal `performEnd` content and skip activities already in `.dismissed` state.
- Trim and guard `entityName` (fallback `"TideHand"`) and validate `startedAtEpochSec.isFinite && > 0` in `LiveActivityInput`.
- Write cached avatar PNGs with `[.atomic, .completeFileProtectionUntilFirstUserAuthentication]`.

### 3. JS Controller Throttle (`apps/mobile/src/features/notifications/liveActivityController.ts`)

- Raise `LIVE_ACTIVITY_RUNNING_THROTTLE_MS` from `250` to `1500` ms so routine `running` stream ticks coalesce to ≤40 updates/min while `attention`, terminal `completed`/`failed`, disconnect, and preference transitions remain zero-latency via `flushNow()`.

## Failure Handling & Acceptance Criteria

- Zero occurrences of `UIColor {` dynamic providers or `GeometryReader` in `TideHandLiveActivityWidget.swift`; `@main` wraps `TideHandLiveActivityWidget` in a `WidgetBundle`; `ContentState` decodes legacy partial JSON payloads cleanly.
- `TideHandLiveActivityModule.swift` coalesces bursty `startOrUpdate` calls to latest-wins, uses `staleDate: nil` on terminal `performEnd`, and writes App Group avatars with `.completeFileProtectionUntilFirstUserAuthentication`.
- `LIVE_ACTIVITY_RUNNING_THROTTLE_MS === 1500` with unit test coverage for coalescing and immediate priority flushes.
- Swift typecheck passes against the local Xcode iOS SDK for `TideHandLiveActivityWidget.swift`, `TideHandLiveActivityAttributes.swift`, and `TideHandLiveActivityModule.swift`; mobile typecheck, unit tests, and local Xcode build verification pass.

## Follow-up Root Cause & Fix (2026-12-21): Awake Blank / AOD Visible (`Text(timerInterval:)` + `.fixedSize` NaN Poisoning)

### Observed Symptom & Binary Archive Forensics

After the initial 2026-12-17 hardening, real-device testing on iOS 26 revealed a deterministic split: during `running` states the Lock Screen platter was **completely blank when awake** (`isLuminanceReduced == false`), yet **immediately rendered full content once the screen dimmed into Always-On Display** (`isLuminanceReduced == true`).

Inspecting the actual `.activity-archive` binary produced by `chronod` / `_ArchivedViewHost` for `TideHandLiveActivityWidget.swift` isolated the exact cause:

- In `LockScreenTrailingStatus`, `Text(timerInterval: timerRange, countsDown: false)` was rendered inside `if !isLuminanceReduced` under an `HStack` modified with `.fixedSize(horizontal: true, vertical: false)`.
- During WidgetKit's off-process archive pass, `Text(timerInterval:countsDown:)` reports an unbounded `+infinity` ideal width for `ProposedViewSize(width: nil)`. Applying `.fixedSize(horizontal: true, vertical: false)` propagated `+Inf` into the parent `HStack(alignment: .firstTextBaseline)` layout, where remaining-width subtraction produced **`NaN`**.
- The resulting awake Lock Screen archive entries (`isLuminanceReduced == false`) had root metadata **`size: [nan, 64.0]`** and **11–16 `NaN` + 4 `+Inf`** float64 entries in the archived DisplayList, causing SpringBoard / RenderBox to drop all drawing and display an empty 64pt Liquid Glass shell.
- In Always-On Display (`isLuminanceReduced == true`), `if !isLuminanceReduced` skipped `Text(timerInterval:)` entirely, producing a clean `[374.0, 64.0]` archive with zero `NaN`/`+Inf` values — explaining both why AOD rendered cleanly and why non-running states (`attention`, `completed`, `failed`, `stale`) were unaffected.
- `DynamicIslandExpandedRegion(.trailing)` had the same `Text(timerInterval:)` + `.fixedSize(horizontal: true, vertical: false)` pattern, producing 4 `+Inf` values in every expanded Dynamic Island archive attachment.

### Contract & Acceptance Criteria

- Encapsulate live-updating elapsed timers in `TideHandBoundedElapsedTimerView`: size the layout footprint via an invisible, single-line, VoiceOver-hidden static monospaced placeholder (`Text("00:00").monospacedDigit().lineLimit(1).hidden().accessibilityHidden(true)`, widening to `"0:00:00"` at `>= 45 min` and `"00:00:00"` at `>= 9h45m` to cover the 15-minute `running` `staleDate` window) and host `Text(timerInterval: timerRange, countsDown: false)` strictly inside `.overlay(alignment: .trailing)` with `.multilineTextAlignment(.trailing)`, `.lineLimit(1)`, and `.minimumScaleFactor(0.7)`.
- Use `TideHandBoundedElapsedTimerView` in both `LockScreenTrailingStatus` and `DynamicIslandExpandedRegion(.trailing)`; forbid bare `Text(timerInterval:)` outside `TideHandBoundedElapsedTimerView` via `tests/guards/mobile-native-contracts.test.ts`.
- Verified against the local iOS Simulator `chronod` `.activity-archive` binary for both BOT `running` (`[374.0, 64.0]`) and Flow `determinate` (`[374.0, 87.33]`) states: **0 `NaN` and 0 `+Inf`** values across all archived Lock Screen and Dynamic Island attachments.
