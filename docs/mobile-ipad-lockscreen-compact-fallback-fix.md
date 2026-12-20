# iPad Intermittent Compact (Phone) Layout Fallback After Lock/Unlock Fix

## Background

On iPad (landscape full-screen with hardware keyboard or split/regular viewports), TideHand occasionally drops out of the iPad Navigation Rail + Split View shell into the compact phone layout — most noticeably right after locking the screen and unlocking it again.

When this happens, the native root view remains full iPad landscape width (edge-to-edge header chrome), while `AdaptiveTabletShell` and `useAdaptiveLayout()` compute `sizeClass: 'compact'` with `width = 390`:

- The left `TabletNavigationRail` disappears and the compact `FloatingGlassTabBar` (`maxWidth: 420`) reappears at the bottom.
- Root tab headers (`MobileRootTabHeader`) drop their `maxContentWidth` constraint and expose phone-only Inbox and Workspace Tools buttons.
- Centered content lists (such as the Projects `FlatList`) clamp to `390pt` (`350pt` card width after `20pt` horizontal padding) in the middle of the wide iPad canvas.
- The layout stays stuck in phone mode until a subsequent orientation change or Split View / Stage Manager resize emits a fresh window frame update.

## Root Causes

Three compounding issues across React Native 0.79 iOS native proxies, the UIScene config plugin, and JS viewport consumption produce this failure:

1. **Background / Lock-Screen `{0, 0}` Poisoning in `RCTKeyWindowValuesProxy.mm`**:
   - React Native 0.79's `observeValueForKeyPath:` for `UIWindow.frame` posts `RCTWindowFrameDidChangeNotification` _before_ updating `_currentWindowSize`, and then unconditionally executes `_currentWindowSize = RCTKeyWindow().bounds.size;`.
   - Under `UIApplicationSceneManifest`, `RCTKeyWindow()` in `RCTUtils.m` only matches `UISceneActivationStateForegroundActive` or `UISceneActivationStateForegroundInactive`. When the device locks or enters `UISceneActivationStateBackground`, `RCTKeyWindow()` returns `nil`.
   - Any `frame` KVO notification during lock/background snapshotting evaluates `nil.bounds.size` (`{0, 0}`), poisoning `_currentWindowSize` to `CGSizeZero`.
2. **Missed Re-Sync on Unlock & Unobserved Notification in `with-ios-scene-lifecycle.js` / `RCTDeviceInfo.mm`**:
   - `_reattachKeyWindowObserverIfNeeded` in `apps/mobile/plugins/with-ios-scene-lifecycle.js` only refreshed `_currentWindowSize` when `keyWindow != _observedWindow`. Unlocking returns to the _same_ `UIWindow` instance, so `_currentWindowSize` remained `{0, 0}`.
   - `RCTDeviceInfo.mm` (`RCTExportedDimensions`) documents a screen-size fallback when no key window is found, but never guards against `windowSize.width <= 0 || windowSize.height <= 0`. On `UISceneDidActivateNotification` / `UIApplicationDidBecomeActiveNotification`, `RCTIsAppActive()` is `YES`, so `RCTDeviceInfo` actively broadcasts `didUpdateDimensions` with `window: { width: 0, height: 0 }` to JS (and `interfaceOrientationDidChange` lacks nil-window / unknown-orientation / non-positive dimension guards).
   - `RCTDeviceInfo.mm` also never observes `RCTWindowFrameDidChangeNotification`, making `SceneDelegate.sceneDidBecomeActive`'s notification a no-op.
3. **Blind `0 -> 390` Fallback in JS Shell Layout**:
   - `AdaptiveTabletShell`, `ResponsiveLayout`, `RootNavigator`, and modal/lightbox views read `useWindowDimensions()` directly without measuring the full-screen root container via `onLayout` or preserving the last known positive viewport.
   - `computeTabletShellGeometry` and `computeAdaptiveLayout` fall back to hardcoded `390` whenever `width <= 0`, snapping an active full-width iPad window into compact phone layout even while Yoga/Fabric already knows the true root bounds.

## Requirements & Design

### 1. Resilient JS Root Viewport Layer

- Add pure viewport resolution helpers in `apps/mobile/src/theme/reliableViewport.ts`:
  - `isPositiveViewportSize(size)` validates finite positive width and height (`> 0`).
  - `hasMeaningfulViewportDelta(prev, next)` filters sub-pixel floating-point jitter (`< 0.5pt`) to avoid redundant re-renders.
  - `resolveReliableViewportSize({ measuredRoot, windowDims, lastValid, preferMeasuredRoot, fallback })` applies platform-aware priority:
    - **iOS (`preferMeasuredRoot: true`)**: positive root `onLayout` (`measuredRoot`) -> positive `windowDims` -> `lastValid` -> `{ 390, 844 }`. Always tracks UIKit/Yoga bounds across full-screen, Split View, Slide Over, Stage Manager, rotation, and lock/unlock even if `Dimensions` emits `{ 0, 0 }`.
    - **Android / non-iOS (`preferMeasuredRoot: false`)**: positive `windowDims` -> positive `measuredRoot` -> `lastValid` -> `{ 390, 844 }`. Preserves full window height when Android `softwareKeyboardLayoutMode: 'resize'` (`adjustResize`) shrinks the root Activity view for the soft keyboard so modal keyboard avoidance and composer height caps remain accurate.
- Export `RootViewportProvider`, `useHasRootViewportProvider`, and `useReliableWindowDimensions()` from `apps/mobile/src/components/ResponsiveLayout.tsx`:
  - `RootViewportProvider` wraps `RootNavigator` in `apps/mobile/app/_layout.tsx` (outside `DemoModeBanner` and `AdaptiveTabletShell`) with a full-bleed `<View style={{ flex: 1 }} onLayout={...}>`.
  - Uses React state + `useEffect` (no render-phase ref reads/writes) and stabilizes the Context value on primitive `[width, height]` scalars so transient `{0, 0}` updates that resolve to the same dimensions trigger zero full-tree re-renders.
  - `AdaptiveTabletShell` trusts `useReliableWindowDimensions()` when inside `RootViewportProvider` (avoiding 1-frame double layout lag) and keeps its local `onLayout` width fallback for standalone mounts.
  - `AdaptiveSheetFrame` measures its own `tabletRoot` via `useMeasuredViewport()` and passes `viewport` into `useKeyboardHeight` so Android tablet `Dialog` windows never borrow the parent Activity's height.
- Migrate all viewport-size `useWindowDimensions()` consumers across `apps/mobile/src` and `apps/mobile/app` to `useReliableWindowDimensions()` (or `usePaneWidth()` for split-detail panes such as `MobileProjectGalleryView`), enforced by a guard test in `tests/guards/mobile-resilience-contracts.test.ts` (allowing only `ResponsiveLayout.tsx` and font-scale-only `Voyage.tsx`).

### 2. Native iOS UIScene Dimension Guards (`apps/mobile/plugins/with-ios-scene-lifecycle.js`)

- Extend `applyRctKeyWindowProxyPatch` for React Native 0.79 `RCTKeyWindowValuesProxy.mm` with per-hunk idempotency and clean in-place upgrade from v1 patches:
  - Lift `__weak UIWindow *_observedWindow` into a local strong `UIWindow *observedWindow = _observedWindow;` once per method/block to eliminate repeated weak reads (`-Warc-repeated-use-of-weak`).
  - In `_reattachKeyWindowObserverIfNeeded`: even when `keyWindow == observedWindow`, refresh `_currentWindowSize` (only when `width > 0 && height > 0`) and `_currentInterfaceOrientation` (when `!= UIInterfaceOrientationUnknown`), and post `RCTWindowFrameDidChangeNotification` _after_ updating `_currentWindowSize` whenever the window changed or the size updated.
  - In `observeValueForKeyPath:`: read `bounds.size` from the observed `UIWindow` (`object`) first before falling back to `RCTKeyWindow()`, ignore stale KVO notifications from previously observed windows, never overwrite `_currentWindowSize` with non-positive sizes, and update `_currentWindowSize` _before_ posting `RCTWindowFrameDidChangeNotification`.
  - In `windowSize`: only return cached `_currentWindowSize` when `_isObserving` and both dimensions are `> 0`; otherwise query `RCTKeyWindow() ?: observedWindow` on the main queue with `UIScreen.mainScreen.bounds.size` fallback and cache the positive result.
  - In `_interfaceOrientationDidChange`: avoid overwriting `_currentInterfaceOrientation` with `UIInterfaceOrientationUnknown` when `RCTKeyWindow()` is `nil`.
- Extend `applyRctDeviceInfoPatch` for React Native 0.79 `RCTDeviceInfo.mm` with per-hunk idempotency and clean in-place upgrade from v1 patches:
  - Subscribe to and clean up `RCTWindowFrameDidChangeNotification` -> `interfaceFrameDidChange` (without duplicating `UISceneDidActivateNotification` observers when upgrading an already-patched `node_modules`).
  - In `RCTExportedDimensions`: fall back to `screenSize` when `windowSize.width <= 0 || windowSize.height <= 0`.
  - In `interfaceOrientationDidChange`: return early when `keyWindow == nil || nextOrientation == UIInterfaceOrientationUnknown`, and verify `nextWindow.width > 0 && nextWindow.height > 0` before broadcasting `didUpdateDimensions`.
  - In `_interfaceFrameDidChange`: bail out without broadcasting `didUpdateDimensions` if the resolved `window.width <= 0 || window.height <= 0`.

## Rollout Note (`@expo/fingerprint` & OTA `runtimeVersion`)

`apps/mobile/app.config.ts` uses `runtimeVersion: { policy: 'fingerprint' }`, which hashes `plugins/with-ios-scene-lifecycle.js`:

- **To ship an immediate OTA fix to existing installed binaries** (e.g., current TestFlight / App Store builds without changing `runtimeVersion`): merge and publish the JS-only layer first (excluding `plugins/with-ios-scene-lifecycle.js`), then merge the native plugin patch in a follow-up commit for the next native build.
- **If shipping a new native build directly**: both layers can merge together into the next native release.

## Failure Handling & Acceptance Criteria

- Locking and unlocking an iPad in landscape or portrait never collapses `AdaptiveTabletShell` into `compact` (`390pt`) phone layout.
- Genuine compact transitions on iPad (Slide Over `320pt` or narrow 1/3 Split View `< 700pt`) still measure their real `< 700pt` root width via `onLayout` and transition cleanly, then expand back immediately when resized.
- Android `softwareKeyboardLayoutMode: 'resize'` soft-keyboard opening preserves full `windowDims` height for modal keyboard avoidance (`AdaptiveSheetModal` / `KeyboardAwareBottomSheet`) and composer line caps.
- Pure behavioral unit tests in `apps/mobile/src/theme/reliableViewport.test.ts` (zero `node:fs` reads so `check:test-hygiene` passes) cover iOS `{0, 0}` shielding, Slide Over shrink/expand, jitter suppression, and Android `adjustResize` precedence.
- Contract guard tests in `tests/guards/mobile-resilience-contracts.test.ts` verify `RootViewportProvider` wiring, zero stray raw `useWindowDimensions()` callers, clean dry-run against RN 0.79, strict idempotency, and clean v1 -> v2 in-place upgrade without duplicate ivars or observers.
- `node scripts/check-test-hygiene.mjs`, `node scripts/check-code-health.mjs`, `pnpm test:mobile`, `tests/guards/mobile-resilience-contracts.test.ts`, and `biome check` pass cleanly.
