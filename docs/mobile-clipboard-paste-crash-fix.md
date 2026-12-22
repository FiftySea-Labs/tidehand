# Mobile Clipboard Paste Crash Fix (iOS & Android)

## 1. Background & Root Causes

Real-world iOS usage reported an immediate app crash when tapping the `+` attach menu's **Paste image from clipboard** action (`BotAttachSheet` → `selectImageFromClipboard`). A full code audit paired with real iPhone 18 Pro / iPad Pro 13-inch Simulator reproduction (capturing the live `.ips` `SIGABRT` crash stack) identified **five coupled crash and failure defects** across iOS and Android:

1. **Fatal iOS `SIGABRT` Crash in `uploadImagePreprocess.ts` via Dynamic `await import('react-native')` (Verified #1 Immediate Crash)**:
   - Unlike Camera and Photo Library assets (which carry `width`/`height` from `expo-image-picker`), clipboard images, direct composer pasted images, and OS-shared images have `width: undefined, height: undefined`.
   - When `useBotAttachmentMedia.ts` hands the pasted image to `preprocessMobileImageForUpload`, `probeDimensionsNative` (`apps/mobile/src/features/media/uploadImagePreprocess.ts`) executed `await import('react-native')`.
   - Under React Native 0.79 New Architecture, Metro compiles dynamic `import('react-native')` to `metroImportAll`, which eagerly evaluates every lazy getter on `react-native` — invoking the removed `PushNotificationIOS` getter → `new NativeEventEmitter(null)` → `Unhandled JS Exception: Invariant Violation: new NativeEventEmitter() requires a non-null argument` → fatal `SIGABRT` inside `ObjCTurboModule::performVoidMethodInvocation` immediately after every successful clipboard image paste!
2. **Unbounded Lossless PNG + Base64 Memory Amplification (iOS & Android OOM Crash)**:
   - `apps/mobile/src/features/media/clipboardImage.ts` calls `expo-clipboard`'s `Clipboard.getImageAsync({ format: 'png' })` with no byte or dimension cap.
   - Even when the clipboard contains a compressed JPEG/HEIC camera photo or a 3x Retina scrolling screenshot, `expo-clipboard` decodes the full uncompressed bitmap (`UIImage` / Android `Bitmap`), re-encodes it as lossless PNG (5–10× larger for photos), encodes Base64 into a massive UTF-8/UTF-16 string, bridges it across JSI into Hermes, slices it via regex in `clipboardUtils.ts`, and passes it back across the bridge to `FileSystem.writeAsStringAsync(..., Base64)` — followed immediately by `preprocessMobileImageForUpload` and `ExpoImage` thumbnail decoding. Android `ClipboardImage.kt` also never calls `bitmap.recycle()`. Peak transient RAM easily exceeds 250–450 MB on modern phone photos/screenshots, causing iOS Jetsam OOM kills or Android `OutOfMemoryError` crashes.
   - Additionally, `clipboardImage.ts` does not validate `FileSystem.cacheDirectory` for `null`/empty and writes into `tidehand-share-clip-*` directories that `pruneStalePastedTempFiles()` never reclaims.
3. **iOS Background-Queue `UIPasteboard` Access & `<SafeModal>` Dismiss Race**:
   - In `expo-clipboard@7.1.5` (`ClipboardModule.swift`), `getImageAsync`, `getStringAsync`, `hasImageAsync`, and other `UIPasteboard.general` async functions omit `.runOnQueue(.main)` and therefore execute on `expo.modules.AsyncFunctionQueue` (a non-main GCD queue). Accessing UIKit's `UIPasteboard.general.image` (which instantiates `UIImage`, triggers the iOS 16+ system paste permission alert, and invokes `image.pngData()`) off the main thread violates UIKit thread affinity and risks `EXC_BAD_ACCESS` / `SIGABRT` / deadlocks on iOS 17–18+.
   - In `apps/mobile/src/features/media/pickerHelpers.ts`, `requiresAttachSheetDismissBeforePick('clipboard')` returned `false`, so `BotChatScreenModals.tsx` dismissed `BotAttachSheet` (`<SafeModal>`) and invoked `selectImageFromClipboard()` in the same tick (`0ms`). On iOS 16+, the system "Allow Paste" alert races UIKit's in-flight `dismissViewControllerAnimated:YES` transition on `RCTModalHostViewComponentView`.
4. **Android Uncaught Background-Thread Exception in `TideHandComposerPasteModule.kt`**:
   - In `apps/mobile/modules/tidehand-composer-paste/android/.../TideHandComposerPasteModule.kt`, `copyUrisInBackground()` executes on `sharedIoExecutor`, but calls `resolver.getType(uri)` and `destDir.mkdirs()` **outside** the `try { ... } catch (err: Throwable)` block after `OnReceiveContentListener` has already returned. If the temporary `content://` URI grant expires or the provider throws `SecurityException` / `IllegalArgumentException`, the uncaught exception on `tidehand-composer-paste-io` crashes the Android process immediately.
   - `mainHandler.post` also dispatches view events without verifying `isAttachedToWindow`.
5. **Android API 28+ `ImageDecoder` Hardware Bitmap Compression Failure**:
   - `expo-clipboard@7.1.5`'s `ClipboardImage.kt` calls `ImageDecoder.decodeBitmap(source)` without specifying `decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE`, producing a `Bitmap.Config.HARDWARE` bitmap on Android 9+ (API 28+). Calling `bitmap.compress(...)` on a hardware bitmap fails with `IllegalStateException` (or compounds OOM under large images).
   - Separately, iOS `TideHandComposerPasteModule.swift` swizzled `UITextView` methods lacked `self.window != nil` guards during Fabric view recycling and lacked a `loadDataRepresentation` fallback when apps publish raw clipboard data without file-provider backing.

---

## 2. Requirements, Contracts & Interactions

### 2.1 Native Streaming Clipboard Image Reader (`modules/tidehand-composer-paste`)

Extend TideHand's existing `tidehand-composer-paste` native module with a dedicated imperative async function `readClipboardImageToFileAsync(maxBytes?: number)` so the `+` attach sheet reuses the exact same bounded streaming file-copy architecture as direct composer paste — **zero `UIImage`/`Bitmap` decode, zero lossless PNG bloat, zero Base64 over the JS bridge**:

- **JS/TS contract (`apps/mobile/modules/tidehand-composer-paste/index.ts`)**:

  ```ts
  export type NativeClipboardImageResult =
    | { status: 'ok'; file: PastedNativeFile }
    | { status: 'empty' }
    | { status: 'error'; error: PastedNativeError };

  export async function readNativeClipboardImage(options?: {
    maxBytes?: number;
  }): Promise<NativeClipboardImageResult | null>;
  ```

  Returns `null` only when the current native binary predates `readClipboardImageToFileAsync` (enabling graceful OTA fallback).
- **iOS (`TideHandComposerPasteModule.swift`)**:
  - `AsyncFunction("readClipboardImageToFileAsync") { (maxBytes: Double, promise: Promise) in ... }.runOnQueue(.main)`:
    1. Clamps `maxBytes` safely into `[1 KiB, 100 MiB]` via `clampMaxPasteBytes` (preventing Swift `Int64` trap on `>= Int64.max` or `NaN` and preventing fractional values `< 1` from truncating to `0`).
    2. Inspects `UIPasteboard.general.types(forItemSet: nil)` on the **Main Thread** (`findClipboardImageMetadataCandidates()`, metadata-only with zero OS prompt) to locate the first pasteboard item advertising an image UTI and orders candidate UTIs by preference (`jpeg`, `png`, `heic`, `webP`, `gif`, then any other `UTType.conforms(to: .image)`). If none exists, resolves `["status": "empty"]`.
    3. Reads the raw compressed bytes on the **Main Thread** via `UIPasteboard.general.data(forPasteboardType:inItemSet:)`. Unlike programmatic `NSItemProvider` reads (which iOS 16–27 `pasted` rejects with `PBErrorDomain Code=13 "Operation not authorized."` outside a trusted edit-menu / `UIPasteControl` gesture), `data(forPasteboardType:inItemSet:)` cleanly triggers the system "Allow Paste" alert, returns `nil` → `empty` when denied, and delivers raw compressed bytes with **zero `UIImage` bitmap decode, zero lossless PNG bloat, and zero Base64 bridge copies**.
    4. Enforces `data.count <= limitBytes` before touching disk (resolving `FILE_TOO_LARGE` immediately on overflow), then writes raw bytes off-main-thread (`DispatchQueue.global(qos: .userInitiated)`) into `<tmp>/tidehand-paste/<uuid>/<sanitizedName>` (rejecting `.`/`..`/leading `.`, bounding filename length to `<= 128` chars, and deleting `destDir` on write error).
    5. Triggers one-shot 24h stale `tidehand-paste/` pruning on module initialization as well as view initialization.
  - Composer direct paste (`handlePasteFromPasteboard` inside trusted `UITextView.paste(_:)`) continues using `copyItemProviderToTempFile` (`loadFileRepresentation` + `loadDataRepresentation` fallback, single-settlement guard, `size > 0 && copiedSize > 0` check, `isUserCancelledError` including `PBErrorDomain Code=13`, error directory cleanup) and guards `th_composerCanPerformAction` / `th_composerPaste` with `self.window != nil` for React Native 0.79 Fabric view recycling safety.
- **Android (`TideHandComposerPasteModule.kt`)**:
  - `AsyncFunction("readClipboardImageToFileAsync") { maxBytes: Double, promise: Promise -> ... }`:
    1. Acquires `ClipboardManager` from `applicationContext` before hopping onto the looper-less `sharedIoExecutor`, clamps `maxBytes` into `[1 KiB, 100 MiB]`, and wraps the executor body in an outer `try { ... } catch (err: Throwable)` so the daemon executor can never crash with an uncaught exception.
    2. Checks `clipboardManager.primaryClipDescription?.hasMimeType("image/*") == true` (metadata-only, avoiding Android 12+ paste toast when no image is present) and derives a concrete `clipFallbackMime` from `ClipDescription`.
    3. Finds the first `content://` item matching `image/*` (also accepting `null` or `application/octet-stream` from custom `FileProvider`s when `ClipDescription` advertises `image/*`) and streams `contentResolver.openInputStream(uri)` in 16 KiB chunks (`n < 0` EOF, `n == 0` continue) directly into `cacheDir/tidehand-paste/<uuid>/<safeName>` (`<= 128` chars) with a hard `limitBytes` cap and recursive directory cleanup on overflow or error.
    4. Settles the promise with `status: "ok" | "empty" | "error"` — bypassing `ImageDecoder` and `Bitmap.compress` completely.
  - Harden `TideHandComposerPasteView`:
    1. Move `resolver.getType(uri)`, `resolveDisplayName(uri, ext)`, and `destDir.mkdirs()` inside the `try { ... } catch (err: Throwable)` block, wrap the entire `sharedIoExecutor.execute` runnable in an outer `try/catch (Throwable)`, and retain the `ContentInfoCompat` reference through a `finally` `Reference.reachabilityFence` (API 28+ / field touch fallback) so temporary URI permissions are not prematurely GC-released.
    2. Check `if (!isAttachedToWindow) return@post` inside `mainHandler.post` before emitting `onPasteFiles` / `onPasteError`.

### 2.2 Modal Dismiss Handoff & JS Clipboard Orchestration

- **`apps/mobile/src/features/media/pickerHelpers.ts`**:
  - Update `requiresAttachSheetDismissBeforePick(kind)` to return `true` for `'clipboard'` alongside `'camera'`, `'library'`, and `'file'`, so `BotChatScreenModals.tsx` always waits for `BotAttachSheet`'s `<SafeModal>` `onDismiss` before accessing `UIPasteboard` (preventing iOS 16+ system paste alert vs. modal dismissal collisions).
- **`apps/mobile/src/features/media/clipboardImageLogic.ts` & `clipboardImage.ts`**:
  - Extract pure orchestration (`selectImageFromClipboardWithDeps`) into `clipboardImageLogic.ts` for deterministic Node unit testing without React Native imports.
  - Guard `selectImageFromClipboard()` with a single-flight guard (`createSingleFlightPickerGuard`) to prevent concurrent pasteboard reads on rapid double-taps.
  - Normalize all unexpected native bridge or filesystem rejections into `CLIPBOARD_READ_FAILED` (cleaning up any partially created temp slot) so raw English exception stacks never leak into user-facing Toasts.
  - Prefer `readNativeClipboardImage({ maxBytes: MAX_PASTED_FILE_BYTES })`:
    - `ok` → normalize via `normalizePastedNativeFiles`, propagate `fileSize: file.bytes`, return `PickedMobileAssetMeta` whose `uri` resides under `/tidehand-paste/` (automatically reclaimed by `cleanupPastedTempUri` and `pruneStalePastedTempFiles`).
    - `empty` → throw `CLIPBOARD_NO_IMAGE`.
    - `error` → throw `CLIPBOARD_IMAGE_TOO_LARGE` when `code === 'FILE_TOO_LARGE'`, otherwise `CLIPBOARD_READ_FAILED`.
  - Legacy OTA fallback (only when `readNativeClipboardImage` returns `null`):
    - Use `Clipboard.getImageAsync({ format: 'jpeg', jpegQuality: 0.92 })` instead of lossless `'png'` to shrink memory pressure 5–10× on older binaries.
    - Validate `FileSystem.cacheDirectory` is non-empty (throw `CLIPBOARD_READ_FAILED` if unavailable).
    - Write to `<cacheDirectory>tidehand-paste/<uuid>/clipboard-<ts>.<ext>` so temp cleanup covers fallback files too.
    - Omit `img.size` (`width`/`height`) because iOS `expo-clipboard` reports `UIImage.size` in logical points (`pt`) rather than pixels (`px`), letting `preprocessMobileImageForUpload` probe true pixel dimensions via `Image.getSize`.
- **`apps/mobile/src/features/bots/useBotAttachmentMedia.ts`**:
  - Map `CLIPBOARD_IMAGE_TOO_LARGE` to `mobile.bots.pastedFileTooLarge` (`tone: 'error'`) and `CLIPBOARD_READ_FAILED` to `mobile.bots.pasteReadFailed` (`tone: 'error'`), keeping `CLIPBOARD_NO_IMAGE` as `mobile.bots.noImageFoundInClipboard` (`tone: 'info'`).

### 2.3 Expo Native Main-Thread Guard for `expo-clipboard` iOS (`with-expo-native-guards.js`)

- Extend `apps/mobile/plugins/with-expo-native-guards.js` with `applyClipboardModulePatch(source)` targeting `expo-clipboard/ios/ClipboardModule.swift` (idempotent, marker `[tidehand:clipboard-main-queue-guard]`):
  - Appends `.runOnQueue(.main)` to `getStringAsync`, `setStringAsync`, `hasStringAsync`, `getUrlAsync`, `setUrlAsync`, `hasUrlAsync`, `setImageAsync`, `hasImageAsync`, and `getImageAsync`.
  - Protects all remaining `expo-clipboard` callers on iOS (`BotAttachSheet` `hasImageAsync`, `PairCodeInputSheet` `getStringAsync`, and all copy-to-clipboard `setStringAsync` actions) from off-main-thread `UIPasteboard.general` access.

### 2.4 Eliminate Fatal Dynamic `import('react-native')` in Image Dimension Probing (`uploadImagePreprocess.ts`)

- Replace `await import('react-native')` in `probeDimensionsNative` (`apps/mobile/src/features/media/uploadImagePreprocess.ts`) with CommonJS `require('react-native')` so Metro never wraps `react-native` with `metroImportAll` (eliminating the immediate `PushNotificationIOS` → `new NativeEventEmitter(null)` `SIGABRT` crash on every clipboard/pasted/shared image lacking pre-populated `width`/`height`).
- Enforce a repo-wide static contract guard in `tests/guards/mobile-resilience-contracts.test.ts` scanning every non-test file under `apps/mobile/{src,app}` so runtime dynamic `import('react-native')` can never be reintroduced.

---

## 3. Failure Handling & Safety Invariants

- **Empty / Denied Pasteboard**: Tapping "Don't Allow Paste" on iOS 16+ or pasting when the clipboard changed since sheet open resolves `{ status: 'empty' }` → localized info toast (`No image found in clipboard`), zero crash.
- **Oversized Clipboard Images (`> 20 MiB`)**: Rejected natively during file stat / streaming copy with immediate temp directory deletion → localized error toast (`Pasted file exceeds the 20 MB limit.`).
- **Expired Android URI Grants / Corrupt Provider**: Caught inside `try/catch (Throwable)` on `sharedIoExecutor` → localized error toast (`Could not read the pasted image or file.`), never crashing the background thread.
- **OTA Backward Compatibility**: Older native binaries without `readClipboardImageToFileAsync` still receive the modal-dismiss fix, JPEG compression fallback, `tidehand-paste/` cleanup path, and `cacheDirectory` guard seamlessly via JS; native builds receive the full streaming + main-thread fix and automatically rotate Expo `fingerprint` (`modules/tidehand-composer-paste/ios` and `android` are already tracked in `fingerprint.config.cjs`).

---

## 4. Acceptance Criteria

- **AC-1 (iOS & Android Streaming Clipboard Read)**: `TideHandComposerPasteModule` exposes `readClipboardImageToFileAsync` on iOS (`.runOnQueue(.main)` for `UIPasteboard.general`, off-main-thread `loadFileRepresentation` + `loadDataRepresentation` fallback, `20 MiB` cap) and Android (metadata check + 16 KiB streaming `ContentResolver` copy, zero `ImageDecoder`/`Bitmap.compress`, `20 MiB` cap).
- **AC-2 (Modal Dismiss Sequencing)**: `requiresAttachSheetDismissBeforePick('clipboard') === true`; `BotAttachSheet` always completes `SafeModal` `onDismiss` before invoking clipboard paste.
- **AC-3 (Android Direct Paste Crash Guard)**: `TideHandComposerPasteModule.kt` wraps `resolver.getType(uri)`, `resolveDisplayName`, `mkdirs`, and the entire `sharedIoExecutor` task in `try/catch (Throwable)`, retains `ContentInfoCompat` during background copy, and checks `isAttachedToWindow` before dispatching view events.
- **AC-4 (iOS `expo-clipboard` Main-Queue Guard)**: `with-expo-native-guards.js` dry-runs and applies `[tidehand:clipboard-main-queue-guard]` cleanly to `expo-clipboard/ios/ClipboardModule.swift`, adding `.runOnQueue(.main)` to all pasteboard async functions.
- **AC-5 (No Dynamic `import('react-native')` Crash)**: `probeDimensionsNative` uses `require('react-native')`, `tests/guards/mobile-resilience-contracts.test.ts` enforces zero runtime dynamic `import('react-native')` across `apps/mobile`, and real iPhone & iPad E2E clipboard image paste completes staging, E2EE upload, and sending with zero `SIGABRT`.
- **AC-6 (Verification & Native Build)**: Mobile typecheck, mobile unit tests (including new `clipboardImageLogic.test.ts`), repo guard tests (`mobile-native-contracts.test.ts`, `mobile-resilience-contracts.test.ts`, `mobile-composer-multiline-contract.test.ts`), root quality gates, Expo iOS & Android bundle export, and real iOS native compilation + tri-platform E2E acceptance all pass cleanly.
