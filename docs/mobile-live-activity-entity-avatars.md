# Mobile Live Activity & Dynamic Island Entity Avatars

## Background & Problem

In `#582`, TideHand added pre-rendered entity avatar notifications (covering all 336 `@tidehand/avatar-kit` vector presets, custom uploaded images, emojis, and initials) for iOS Push Communication Notifications (`NotificationService.swift`) and Android FCM notifications (`TideHandMessagingService.kt`).

However, iOS Lock Screen Live Activities, Dynamic Island (`compactLeading`, `minimal`, `expanded.leading`), and Android Live Updates (`LiveActivityDelivery.kt`) remained on an earlier avatar pipeline with two gaps:

1. **Built-in `preset` vector avatars always fell back to initials on iOS Live Activity & Dynamic Island**:
   - `apps/mobile/src/features/notifications/liveActivityPresentation.ts` (`avatarFromConfig`) handled only `config.kind === 'image'` and `config.kind === 'emoji'`, causing every `config.kind === 'preset'` BOT/Flow (including default auto-allocated presets) to emit `avatarKind: 'initials'`.
   - `apps/mobile/src/components/LiveActivitySyncBridge.tsx` (`warmForTarget`) checked raw `bot?.avatar?.kind === 'image'` instead of resolving the entity's effective avatar (`resolveBotAvatar` / `resolveFlowAvatar`) and never rasterized `preset` avatars into the App Group `live-activity-avatars/` directory.
   - `apps/mobile/modules/tidehand-live-activity/ios/TideHandLiveActivityModule.swift` only accepted local cached photo URIs under `Caches/tidehand-avatars/` and had no vector rasterizer.
2. **Android Live Updates never attached entity avatar large icons**:
   - `TideHandLiveActivityModule.kt` and `LiveActivityDelivery.kt` did not parse `avatarKind` / `avatarFileName` / `avatarTone` / `avatarGlyph` or set `setLargeIcon(...)` on API 26–35 or API 36+ `ProgressStyle` notifications.

## Platform Constraint Evaluation

- **Apple ActivityKit / WidgetKit constraints**:
  - `ActivityAttributes.ContentState` enforces a strict **4 KB** serialized payload budget, making inline `AvatarLayer[]` vector arrays infeasible.
  - The WidgetKit extension runs in an isolated sandbox (`TideHandLiveActivityWidget.appex`) and must read bounded small PNGs (`<= 256 KB`, `128×128 px` for sharp `@3x` rendering on 38 pt Lock Screen platters) from the shared App Group container (`live-activity-avatars/`) written with `.completeFileProtectionUntilFirstUserAuthentication`.
  - Using the light pastel tone backdrop (`AVATAR_TONE_PALETTES.light[tone]`) + `#24252a` dark-ink companion artwork (identical to `#582` Push Communication Notifications) provides crisp legibility at 20 pt on pure-black Dynamic Island pills as well as Light/Dark Lock Screen Liquid Glass.
- **Android API 26–36 constraints**:
  - Lock-screen privacy (`VISIBILITY_PRIVATE` + `setPublicVersion(publicNotification)`) requires `setLargeIcon` to be attached ONLY to the private notification builder, NEVER to `publicNotification`.
  - Multi-codepoint / ZWJ emoji glyphs (`👨‍💻`, `❤️‍🔥`) must be truncated by grapheme clusters (`BreakIterator.getCharacterInstance()`), never by UTF-16 `Char` count.

## Architecture & Contracts

### 1. Shared Avatar Cache Helper (`apps/mobile/src/features/notifications/liveActivityAvatar.ts`)

Cohesive pure TypeScript module shared by `liveActivityPresentation.ts` and `LiveActivitySyncBridge.tsx`:

- `LIVE_ACTIVITY_AVATAR_CACHE_LIMIT = 48`: aligned across the JS write-order cache, iOS App Group pruning, and Android `filesDir` pruning so workspaces with 20–40 entities never thrash.
- `buildLiveActivityAvatarCacheKey(config)`:
  - `preset` -> `preset:${config.id}:${config.tone}`
  - `image` -> `image:${config.assetId.toLowerCase()}`
  - `emoji` / `initials` -> `null` (no pre-rasterized file required on iOS; Android renders lightweight fallback badge directly when no file is provided)
- `buildLiveActivityAvatarFileName(config)`:
  - Strictly matches native sanitizer `^[a-zA-Z0-9][a-zA-Z0-9._-]{0,43}\.png$` (no path separators, no `..`).
  - `image` -> `avatar-${assetId.slice(0, 16)}.png` (backward-compatible with existing format).
  - `preset` -> `p1-${presetId}-${tone}.png` when length `<= 48` and ASCII-safe, else deterministic FNV-1a hash `p1-${fnv1aHex(id)}-${tone}.png`.
- `buildLiveActivityAvatarRasterEntry(config, entityKind, entityName, imageUri?)`:
  - Produces a `NativeNotificationAvatarEntry` (`kind: 'vector'` via `avatarFrame(config.id, { state: 'idle', dark: false, size: 128, still: true })` with `AVATAR_TONE_PALETTES.light[tone]`, or `kind: 'image'` when `imageUri` is present) so native rasterization reuses the exact same contract as `#582`.

### 2. Presentation & Sync Bridge (`liveActivityPresentation.ts`, `LiveActivitySyncBridge.tsx`)

- `LiveActivityInputSnapshot` adds `avatarFilesByKey?: Readonly<Record<string, string>>` while keeping `avatarFilesByAssetId?: Readonly<Record<string, string>>` backward-compatible.
- `avatarFromConfig()` looks up `avatarFilesByKey` for both `config.kind === 'preset'` and `config.kind === 'image'` (with `avatarFilesByAssetId` fallback for `image`). When a cached filename is present, it emits `avatarKind: 'image'` with `avatarFileName` (still preserving `avatarTone` and `avatarGlyph` as safe fallback metadata if disk read fails in the extension). On a miss the bridge looks up or schedules the selected portrait through `resolveAvatarFile`. Until ready, the view uses the entity fallback.
- `LiveActivitySyncBridge.tsx`:
  - Resolves the visible primary run or pending attention entity via `resolveBotAvatar(bot)` / `resolveFlowAvatar(flowItem)` so explicit presets, auto-allocated default presets, and custom images are all warmed.
  - For `preset`: invokes `cacheLiveActivityAvatarEntry(fileName, entry)` (bridged to `TideHandPushSeal.cacheLiveActivityAvatar`).
  - For `image`: resolves local disk URI via `resolveMobileAvatarImageUri(assetId)`, invokes `cacheLiveActivityAvatarImage(fileName, uri)` on iOS and falls back to `cacheLiveActivityAvatarEntry(fileName, imageEntry)` on Android.
  - Calls `scheduler.flushNow()` upon cache completion so newly rasterized avatars appear on the Live Activity / Dynamic Island immediately instead of waiting for the 1500 ms running throttle.
  - Because `avatarFileName` encodes `(presetId, tone)` or `assetId`, editing a BOT/Flow avatar during an active run changes `serializePayloadKey(payload)` and triggers an immediate native update.

### 3. Native Rasterization Bridge (`TideHandPushSealModule.swift` & `TideHandPushSealModule.kt`)

Reuse the existing CoreGraphics (`NotificationAvatarRasterizer`) and Android Canvas (`NotificationAvatarStorage.renderAvatarBitmap`) SVG vector rasterizers with zero parser duplication:

- Expose `AsyncFunction("cacheLiveActivityAvatar")` accepting `(fileName: String, entry: [String: Any]) -> String?` (iOS) / `(fileName: String, entry: Map<String, Any?>) -> String?` (Android).
- **Security & Path Boundaries**:
  - Validate `fileName` strictly (`<= 48` chars total including `.png`, `^[a-zA-Z0-9][a-zA-Z0-9._-]{0,43}\.png$`, no leading `.`, no `/`, no `..`).
  - Rasterize in `strict = true` mode (returning `nil`/`null` on missing vector layers or image decode failure instead of polluting the cache with an initials placeholder), fail-closed on ImageIO downsampling, and serialize disk writes/pruning via a dedicated serial queue (iOS) or lock (Android).
  - For `entry.kind == "image"`, validate `imageUri` against the authorized avatar cache root (`Caches/tidehand-avatars/` on iOS, `cacheDir/tidehand-avatars/` on Android) via canonical/symlink-resolved path prefix check, regular-file check, and `<= 512 KB` ceiling before downsampled decoding.
  - Write 128×128 PNG atomically into `<AppGroup>/live-activity-avatars/<fileName>` with `.completeFileProtectionUntilFirstUserAuthentication` (iOS) or `<filesDir>/live-activity-avatars/<fileName>` via `.tmp` rename (Android), then prune oldest files beyond `48` entries.
- Update `TideHandLiveActivityModule.swift`: raise `avatarTargetPixelSize` from `88` to `128` (crisp `@3x` on 38 pt banners) and `maxCachedAvatarFiles` from `24` to `48` to align with `TideHandPushSealModule.swift`.

### 4. iOS WidgetKit Extension (`TideHandLiveActivityWidget.swift`)

- `TideHandLiveActivityWidget.swift`:
  - Keep `loadCachedAvatarImage` strictly scoped to flat sanitized `*.png` files in `<AppGroup>/live-activity-avatars/` (zero new directory traversal surface) and bump `WidgetAvatarImageCache.countLimit` from `16` to `24`.
  - Add a subtle `0.75 pt` hairline inner ring (`.strokeBorder`) around `avatarKind == "image"` (`Color.white.opacity(0.16)` on Dynamic Island / Dark Mode, `Color.black.opacity(0.08)` in Light Mode) while preserving `.privacySensitive()` redaction to the Clasp Tide brand mark on locked screens.
- Circular BOT vector presets apply a `0.86×` centered optical inset inside `NotificationAvatarRasterizer` / `NotificationAvatarStorage` (while Flow presets keep `1.0×` to align with their built-in `94×94` rounded frame) so companion ears, antennae, and limbs never clip against circular masks.
- `packages/avatar-kit/src/schema.ts`: provide a Unicode grapheme-cluster regex fallback for `isSingleGrapheme` and `entityInitial` on JS runtimes lacking `Intl.Segmenter` (React Native Hermes) so composite / ZWJ emojis (`👨‍💻`, `❤️‍🔥`, `👍🏽`, `🇺🇸`, `1️⃣`) validate consistently across Desktop, iPhone, and iPad.

### 5. Android Live Updates (`TideHandLiveActivityModule.kt` & `LiveActivityDelivery.kt`)

- Parse optional `entityKind`, `avatarKind`, `avatarTone`, `avatarGlyph`, and strictly sanitized `avatarFileName` into `LiveActivityState`.
- In `LiveActivityDelivery.kt`:
  - Add bounded bitmap loader reading `<filesDir>/live-activity-avatars/<safeFileName>` (`<= 256 KB`, downsampled to `128 px`, circular clip) when `avatarKind == "image"`, plus a lightweight circular tone+emoji/initial fallback badge when `avatarKind == "emoji"` or `"initials"` (omitted for `brand` or `isStale`).
  - Attach `.setLargeIcon(bitmap)` on both API 26–35 (`NotificationCompat.Builder`) and API 36+ (`Notification.Builder` with `ProgressStyle`).
  - **Privacy invariant**: NEVER attach `setLargeIcon` to `publicNotification` (`VISIBILITY_PRIVATE`).

## Failure Handling & Degraded Modes

- If native `TideHandPushSeal.cacheLiveActivityAvatar` is unavailable (older native binary receiving JS OTA, pure Node tests, or App Group unavailable), `cacheLiveActivityAvatarEntry` returns `null`, `LiveActivitySyncBridge` enters a 30 s per-key retry cooldown, and `avatarFromConfig` cleanly emits `avatarKind: 'initials'` (or `'emoji'`).
- If a cached PNG file is evicted or corrupt when WidgetKit renders, `loadCachedAvatarImage` returns `nil` and `TideHandEntityAvatarGraphic` falls back seamlessly to the tone-matched initials/flow glyph without blanking the platter.
- Because iOS WidgetKit extension and native Swift/Kotlin modules are modified, `apps/mobile/fingerprint.config.cjs` (which tracks `modules/tidehand-push-seal/{ios,android}`, `modules/tidehand-live-activity/{ios,android}`, and `plugins/live-activity-widget`) automatically computes a new `runtimeVersion`, requiring a native iOS TestFlight / Android build rather than JS-only OTA.

## Acceptance Criteria

1. All 336 `@tidehand/avatar-kit` preset BOT and Flow avatars render their actual vector artwork (matching Push Communication Notifications) on iOS Lock Screen Live Activity, Dynamic Island (`compactLeading`, `minimal`, `expanded`), and Android Live Updates (`setLargeIcon`).
2. Custom uploaded `image` avatars continue to work on iOS and now also render as circular large icons on Android Live Updates.
3. Changing an active BOT/Flow's avatar updates `avatarFileName` and refreshes the active Live Activity immediately without stale cache collisions.
4. Lock-screen privacy redaction stays intact: iOS `.privacySensitive()` still masks image/preset avatars to the Clasp Tide brand mark when locked; Android `publicNotification` never attaches `setLargeIcon`.
5. Native contracts, Swift SDK typecheck (`TideHandPushSealModule.swift`, `TideHandLiveActivityModule.swift`, `TideHandLiveActivityWidget.swift`), mobile unit tests, guard tests (`tests/guards/mobile-native-contracts.test.ts`), and `pnpm check:system-skills` all pass.

## Follow-up interaction checks

- Derive the visual and tap destination from the same selected run. Open the host-scoped Flow run detail (including the run ID), even when several runs share a Flow. Keep BOT session and actionable attention destinations intact. Opening a Flow definition alone does not subscribe to all remote runs.
- Warm only the selected visual. More than 48 concurrent targets must not evict one another in a continuous render loop. Respect the local opt-out.
- Show a running wave at zero completed steps on the compact island. After the first completion, show a bounded progress ring with a visible track. Keep the Flow badge inside the minimal island ring and allow moderate title scaling in expanded mode.
- Keep composite avatar glyphs intact on clients without a segmenter. Use a safe fallback if an Android cluster exceeds the rendering budget. Do not promote incomplete PNG writes to cache hits.
- Verify by following a live run on phone and tablet, leaving the app, expanding and tapping the activity, and checking the selected run, avatar and eventual dismissal. Test notification shade and locked privacy separately.
- A pending item from a different host must not borrow a same-name entity or matching run ID from the active host. Use its sanitized name and a fallback badge, and leave the review destination scoped to the originating host.
- Label the active step explicitly in English and Chinese on Desktop and Mobile Flow lists. In the first step of a three-step run the list should read “Running step 1/3” while the run detail and the activity progress rail still report zero steps completed. Preserve the existing counters and the list layout.
- Prefer live Flow step execution results to older roster progress. An executing DAG step counts as work even without a nested tool call. Count succeeded, skipped and cached steps towards the current position, ignore tool calls in the denominator and retain the summary fallback for runs without live step data. Do not turn a queued or settled run into active work.
- On iOS, do not enqueue ActivityKit updates, end operations or avatar writes on Expo's default serial queue. A notification permission lookup can block that queue indefinitely. Assign an ordered lifecycle queue and utility image queues at the Expo function boundary, before any asynchronous work is dispatched. Verify that the card starts, changes and ends while the default queue is occupied. Preserve ActivityKit authorization, in-app opt-out and swipe dismissal.
- Treat a Flow explicitly marked running as working even before the first step event arrives. The roster must not show “Preparing” beside a running detail. Reserve that label for pre-execution states such as queued and dispatching. Keep BOT thinking behavior unchanged.
- A stalled iOS notification permission probe must also leave Expo file APIs available for downloading and reading a previously unseen custom photo. Use the existing iOS native guards plugin to give Expo notification permission lookup and request a private serial queue. Preserve the original requester, authorization settings, callbacks and prompt behavior. Test both clean install and repeat application of the guard against the installed Swift source. Validate a new photo in the chat and on the operating system surface.

### First presentation after an iOS app update

On a cold ActivityKit start, the selected preset may still be rendering. Sending initials followed by a replacement image starts two archive requests for the same UI. An iPad simulator also once failed to show a Flow after accepting it. System acceptance cannot establish visibility, and that single miss alone does not establish a cause.

- Allow the first foreground iOS running frame to wait up to 150 ms for an in-flight local preset. Use one fixed deadline for the cycle, send the latest selected content as soon as it is ready, and never send an internal pending marker across the bridge. Never wait for a photo download, a user decision, an already visible activity or Android delivery. Flush before leaving the foreground.
- Cancel the pending frame on disconnect, withdrawal, disable, dismissal or disposal. Do not create a terminal card for a run that ended during the wait. After timeout, let the normal avatar update replace the fallback without resetting the timer.
- Record failed start/update acknowledgements separately from successful sends. On foreground return, reconcile current state and retry an unchanged failed request once. Do not resurrect a dismissed cycle, retry stale content, schedule a retry loop, or recreate a successfully accepted activity based on guessed system visibility.
- Verify ordering with controlled timers and late native completions. Compare the first real system request after an in-place install, the lock-screen-style Notification Center card and the exact run reached on tap. Keep device-only privacy and simultaneous-activity behavior as separate release checks.
- Ignore delayed dismissal callbacks for older cycles so an older event cannot undo the current user's swipe dismissal.

### Lock Screen readability during the first-use prompt

On iPad the system can composite a light consent platter behind a banner archived with dark-mode text colors. Keep the medium banner's complete padded background and foreground in the same SwiftUI color-scheme environment. Apply the full warm tint at the root as well so the system action labels keep their contrast against bright wallpaper. Increase the contrast of the description, elapsed time and completed-step count. Do not change the layout, link target, privacy masks, Dynamic Island or small presentation. Verify on light and dark iPad appearances with the permission prompt, then confirm iPhone return navigation and Lock Screen rendering.
