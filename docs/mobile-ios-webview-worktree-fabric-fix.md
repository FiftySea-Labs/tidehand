# Mobile iOS Blank White WebView Fix (`react-native-webview` Fabric Codegen under `.worktree/`)

## Background

On iOS builds produced under TideHand's `.worktree/` Git worktree layout (React Native `0.79.2` with New Architecture / Fabric enabled, Expo SDK 53), all inline and fullscreen HTML previews (such as `html_artifact` UI blocks in `InteractiveUiBlockCard`, Markdown ` ```html ` / ` ```html-preview ` blocks in `MobileHtmlArtifactCard`, `SimpleMediaPreviewModal`, `LibraryDetailModal`), as well as every other `<SandboxedWebView>` surface (Tier 2 offline KaTeX, Tier 2 offline Mermaid host, offline PDF preview, and complex SVG WebView fallback), rendered as a solid blank white `#FFFFFF` rectangle — even in Dark Mode and even for static HTML documents with explicit dark backgrounds and zero scripts. Desktop rendering (`tidehand-artifact://sandbox/` inside Electron `<iframe>`) and iOS long-image sharing (native Swift `TideHandShareSnapshotModule` using `WKWebView` directly) were unaffected.

### Root Cause

Investigation of the compiled `ReactCodegen` archive artifacts and React Native 0.79 codegen pipeline identified an exact four-step failure chain:

1. **Missing `codegenConfig.ios.componentProvider` in `react-native-webview@13.13.5`**:
   - Unlike every other third-party Fabric component package in `apps/mobile` (`react-native-screens`, `react-native-svg`, `react-native-safe-area-context`, `react-native-keyboard-controller`, `react-native-gesture-handler`), `react-native-webview@13.13.5` omitted `codegenConfig.ios.componentProvider` (and `modulesProvider`) in its `package.json`.
2. **React Native 0.79 Codegen skips hidden directory segments during fallback crawling**:
   - When `codegenConfig.ios.componentProvider` is absent, `react-native/scripts/codegen/generate-artifacts-executor.js` falls back to scanning `.mm` files via `findFilesWithExtension(libraryPath, '.mm')`.
   - Line 837 of `findFilesWithExtension` skips any path containing `${path.sep}.` (intended to ignore hidden folders inside a package).
   - Because TideHand builds inside `.worktree/<slug>/`, every `absolutePath` contains `/.worktree/`, causing the crawl to return `[]`.
3. **`RNCWebView` omitted from `RCTThirdPartyComponentsProvider.mm`**:
   - Consequently, `RCTThirdPartyComponentsProvider.thirdPartyFabricComponents` was compiled without `@"RNCWebView": NSClassFromString(@"RNCWebView")`.
4. **Silent Legacy Interop fallback drops `newSource` and loads an empty document**:
   - At runtime on iOS Fabric, `RCTComponentViewFactory` failed to locate `RNCWebView` in `thirdPartyFabricComponents` and silently fell back to the Legacy ViewManager Interop layer (`RNCWebViewManager`).
   - `WebView.ios.tsx` passes HTML via `newSource={{ html }}` (the only source prop listed in `RNCWebViewNativeComponent.js` `validAttributes`; legacy `source` is stripped by Fabric), while `RNCWebViewManager.mm` defines `RCT_CUSTOM_VIEW_PROPERTY(newSource, NSDictionary, RNCWebViewImpl) {}` as an empty no-op.
   - `RNCWebViewImpl._source` remained `nil`, so `visitSource` executed `[webView loadHTMLString:@"" baseURL:nil]`, displaying a permanent blank white canvas regardless of HTML content or system color scheme.

## Design & Contracts

### 1. Upgrade `react-native-webview` to `13.16.1` (`apps/mobile/package.json`)

- Pin `react-native-webview` to `13.16.1` in `apps/mobile/package.json` and refresh `apps/mobile/package-lock.json`.
- `13.16.1` stays on the Expo SDK 53 / React Native 0.79 compatible `13.x` release line, explicitly declares:

  ```json
  "ios": {
    "modulesProvider": { "RNCWebViewModule": "RNCWebViewModule" },
    "componentProvider": { "RNCWebView": "RNCWebView" }
  }
  ```

  and avoids the accidental `@typescript/native-preview` runtime dependency introduced upstream in `13.16.2+`.
- Verified `react-native-webview@13.16.1`'s `RNCWebView.mm` against React Native `0.79.2` `RCTViewComponentView.mm`: `RNCWebView.mm` still does not override `setBackgroundColor:` or forward `backgroundColor` to its child `RNCWebViewImpl`. Because `buildSandboxedArtifactDocument` injects host `--th-bg` / explicit HTML theme styling once the document loads, this does not cause blank screens; native `backgroundColor` forwarding to `RNCWebViewImpl` is intentionally left out of scope here to avoid patching upstream ObjC++ unnecessarily and can be followed up separately if any dark-mode first-paint flash is observed on device.

### 2. Build-Time Fabric Codegen & Registration Guard (`apps/mobile/plugins/with-expo-native-guards.js`)

Extend `with-expo-native-guards.js` with two deterministic build-time checks executed during both `expo prebuild` (`withDangerousMod('ios', ...)`) and CocoaPods `post_install` (`--apply-project`):

1. **`validateIosFabricCodegenConfigs(projectRoot)`**:
   - Inspects every dependency across `dependencies`, `devDependencies`, and `peerDependencies` in `apps/mobile/package.json` (falling back to walking `node_modules/<pkg>/package.json` when Node `exports` omits `./package.json`), supporting both single-object `codegenConfig` and legacy `codegenConfig.libraries` arrays.
   - For every iOS package (shipping a `.podspec`) that declares a component-capable `codegenConfig` (`type !== 'modules'`), fails fast with an actionable error if `codegenConfig.ios.componentProvider` is absent or contains empty class-name values (preventing future dependency upgrades or additions from silently breaking under `.worktree/` builds).
2. **`validateGeneratedIosFabricProviders(platformProjectRoot, { requireFiles })`**:
   - During `expo prebuild` (`withDangerousMod('ios')`), `validateGeneratedProviders` is disabled so incremental prebuilds never fail on stale pre-upgrade `.mm` files before `pod install` runs Codegen.
   - During CocoaPods `post_install` (`--apply-project ... --platform-root ... --require-generated-providers`), asserts that both `RCTThirdPartyComponentsProvider.mm` and `RCTModuleProviders.mm` exist and — after stripping Objective-C `//` and `/* ... */` comments — register non-empty class mappings for required Fabric components (`RNCWebView`) and TurboModules (`RNCWebViewModule`).

### 3. Release Verification Gate (`scripts/verify-ios-release.mjs`)

- Extend `evaluateIosReleaseMetadata(meta, options)` and `scripts/verify-ios-release.mjs` with optional Fabric registration metadata (`fabricComponents`, `fabricModules`) and a strict `--codegen-dir <path>` CLI option (failing fast on empty/missing flag values, requiring both `RCTThirdPartyComponentsProvider.mm` and `RCTModuleProviders.mm`, stripping Objective-C comments before matching non-empty class names, and logging `fabric=<c>c/<m>m` on success) so release verification fails if `RNCWebView` or `RNCWebViewModule` is ever missing from an iOS release build.

### 4. Version Bump for Native iOS Cold Release

- Because upgrading `react-native-webview` and updating the Expo native plugin changes native iOS code (updating the native fingerprint), increment `apps/mobile/app.config.ts` `ios.buildNumber` to `'74'` (advancing past prior local TestFlight uploads) and build + upload a fresh TestFlight build locally.

## Impact & Failure Handling

- **Scope**: Mobile iOS native dependency registration, prebuild/CocoaPods guardrails, iOS release verification script, and contract tests. Zero Desktop, Relay, Protocol, or System Skills changes.
- **Failure Handling**:
  - Missing `codegenConfig.ios.componentProvider` on any third-party component package aborts `expo prebuild` / `pod install` immediately with the offending package name.
  - Missing `RNCWebView` / `RNCWebViewModule` in generated `RCTThirdPartyComponentsProvider.mm` / `RCTModuleProviders.mm` aborts `pod install` and `verify-ios-release.mjs` before an `.ipa` can be shipped.
- **Compatibility**: Android (`react-native-webview` `13.16.1`) and Expo Hermes bundling remain fully compatible with React Native `0.79.2` and Expo SDK 53.

## Acceptance Criteria

1. `apps/mobile/package.json` and `apps/mobile/package-lock.json` resolve `react-native-webview` to `13.16.1` with explicit `codegenConfig.ios.componentProvider.RNCWebView` and `codegenConfig.ios.modulesProvider.RNCWebViewModule`, and zero `@typescript/native-preview` runtime dependency.
2. `with-expo-native-guards.js` exports and runs `validateIosFabricCodegenConfigs` and `validateGeneratedIosFabricProviders`, failing loudly when a component package lacks `ios.componentProvider` or when `RCTThirdPartyComponentsProvider.mm` omits `RNCWebView`.
3. `verify-ios-release.mjs` verifies required Fabric provider registrations when `--codegen-dir` / `fabricComponents` metadata is supplied, with unit tests in `tests/apple-developer-readiness.test.ts` and `tests/guards/mobile-resilience-contracts.test.ts`.
4. Running a clean iOS prebuild + `pod install` inside `.worktree/` generates `RCTThirdPartyComponentsProvider.mm` containing `@"RNCWebView": NSClassFromString(@"RNCWebView")` and `RCTModuleProviders.mm` containing `@"RNCWebViewModule": @"RNCWebViewModule"`.
5. `pnpm test:mobile`, `pnpm check`, and local iOS TestFlight archive + `verify-ios-release.mjs` + upload succeed cleanly.
