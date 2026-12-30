# Mobile OTA Native Fingerprint Parity & Verification Fix

## Background

TideHand Mobile uses Expo's `runtimeVersion: { policy: 'fingerprint' }` (`apps/mobile/fingerprint.config.cjs`) so OTA updates only apply to native binaries with matching native modules and configuration.

During the `v0.1.17` / `iOS v0.1.2 (94)` hotfix release, real installed binaries missed OTA updates (`HTTP 204` / "Up to date") even though the hotfix contained only pure JS changes, because native build environments and `.github/workflows/mobile-ota.yml` computed different `runtimeVersion` hashes for the same commit:

1. **`postinstall` vs. `expo prebuild` native patch drift**: `apps/mobile/package.json` ran `with-ios-rnscreens-fabric-fix.js` in `postinstall`, while `with-expo-native-guards.js` (patching `expo-sharing`, `expo-network`, `expo-document-picker`, `expo-clipboard` iOS Swift sources — all hashed by `@expo/fingerprint`) only ran during `expo prebuild`. Consequently, CI OTA jobs (`npm ci` without `expo prebuild`) hashed unpatched `node_modules/expo-*/ios` sources while local Xcode archives hashed post-`prebuild` patched sources.
2. **Non-ABI EAS metadata in `expoConfig`**: `apps/mobile/fingerprint.config.cjs` did not skip `ExpoConfigEASProject` (`owner`, `extra.eas.projectId`, `updates.url`), so GitHub Actions / EAS builds (where `EAS_PROJECT_ID` / `EAS_OWNER` are set) diverged from local macOS builds (where they are unset).
3. **Signing-only `ios.appleTeamId` in `expoConfig`**: Local macOS Xcode builds set `TIDEHAND_APPLE_TEAM_ID`, injecting `ios.appleTeamId` into `expoConfig`, whereas CI OTA jobs never set an Apple Team ID. `appleTeamId` only affects Xcode signing (`DEVELOPMENT_TEAM`) and has zero impact on the native runtime ABI.
4. **Non-ABI `EAS_SLUG` / `expo.slug` drift in `expoConfig`**: GitHub Actions workflows set `EAS_SLUG=tidehand` (via repository variable `vars.EAS_SLUG`), while local macOS builds left `EAS_SLUG` unset and fell back to `'tidehand-mobile'` in `apps/mobile/app.config.ts`. `@expo/fingerprint`'s `SourceSkips.ExpoConfigEASProject` removes `owner`, `extra.eas`, and `updates.url` but leaves `slug` intact (and `SourceSkips.ExpoConfigSchemes` cannot be used because it also strips native deep-link `scheme`). As a result, local iOS TestFlight `Build 95` embedded `10326caed0cb806ce2cb977b3024a02d8cc2b9f2` while CI computed `b33fb666859aa263714c090b475edd2ccfcf4b22`.
5. **Missing platform/variant environment variables in `.github/workflows/mobile-ota.yml`**:
   - `mobile-ota.yml` omitted `TIDEHAND_MOBILE_PLATFORM="${PLATFORM}"`, so `app.config.ts` resolved `version: "0.1.17"` instead of `"0.1.2"` when fingerprinting iOS.
   - On Android `production`, `eas.json` ships two distinct native variants — `production-apk` (`TIDEHAND_ENABLE_SELF_UPDATE_APK=1`, which adds `REQUEST_INSTALL_PACKAGES`) and `production` Google Play AAB (`TIDEHAND_ENABLE_SELF_UPDATE_APK` unset) — while `preview` always sets `TIDEHAND_ENABLE_SELF_UPDATE_APK=1`. `mobile-ota.yml` only computed the unflagged AAB fingerprint, missing direct-install APK and preview binaries.
6. **Opaque `file:fingerprint` in `scripts/verify-ios-release.mjs`**: `verify-ios-release.mjs` inspected `Expo.plist`'s `EXUpdatesRuntimeVersion` (which is the literal placeholder `"file:fingerprint"` under `policy: 'fingerprint'`) without reading `EXUpdates.bundle/fingerprint`, so release logs never surfaced the true compiled iOS `runtimeVersion` and `--expected-runtime` could not validate it.

## Requirements & Design

### 1. Deterministic `apps/mobile/app.config.ts` & `apps/mobile/fingerprint.config.cjs`

- Unify `apps/mobile/app.config.ts` so `easSlug` defaults to `'tidehand'` (matching the canonical EAS project slug and GitHub repository variable `EAS_SLUG=tidehand`).
- Keep `'ExpoConfigEASProject'` in `sourceSkips` (alongside `'PackageJsonAndroidAndIosScriptsIfNotContainRun'`), removing `owner`, `extra.eas`, and `updates.url` from the hashed `expoConfig` while keeping channel isolation intact via `extra.appEnv`, `updates.requestHeaders['expo-channel-name']`, and R2 `pointers/<channel>/<platform>/<runtimeVersion>.json`.
- Strip both non-ABI `slug` and signing-only `ios.appleTeamId` from `{ type: 'contents', id: 'expoConfig' }` inside `fileHookTransform` before hashing, preserving native `scheme` (`"tidehand"`) and all other native config keys byte-identical. This removes one source of drift. The fingerprint in a shipped Android binary can still differ from a fresh CI calculation.

### 2. Unified Idempotent `postinstall` Native Patching

- Add `--skip-provider-validation` CLI support to `apps/mobile/plugins/with-expo-native-guards.js` so `postinstall` can apply the 4 Expo native Swift guard patches cleanly before `ios/` exists (while CocoaPods `post_install` keeps `--require-generated-providers` strict).
- Invoke both fingerprint-tracked `node_modules` native patches from `apps/mobile/package.json`'s `postinstall` script on every `npm install` / `npm ci`:
  1. `with-ios-rnscreens-fabric-fix.js --apply-project .`
  2. `with-expo-native-guards.js --apply-project . --skip-provider-validation`
- Result: `expo-updates fingerprint:generate --platform ios` produces the exact same SHA-1 hash on Linux CI (`npm ci`), local macOS pre-`prebuild`, and local macOS post-`prebuild` / `xcodebuild archive`. (`with-ios-scene-lifecycle.js` patches `node_modules/react-native/React/**`, which `@expo/fingerprint` does not hash, so it stays in `expo prebuild` and `Podfile`.)

### 3. Real Embedded Fingerprint Inspection in `scripts/verify-ios-release.mjs`

- Read `EXUpdates.bundle/fingerprint` (trimmed UTF-8) in `inspectIosIpa()` as `meta.embeddedFingerprint`.
- Export `resolveIosEmbeddedRuntimeVersion(meta)` returning `meta.embeddedFingerprint` when `Expo.plist` has `EXUpdatesRuntimeVersion === 'file:fingerprint'` (or the raw `EXUpdatesRuntimeVersion` string otherwise).
- In `evaluateIosReleaseMetadata()` when `requireOta` is enabled:
  - Fail if `EXUpdatesRuntimeVersion === 'file:fingerprint'` and `embeddedFingerprint` is missing/empty.
  - Validate `expectedRuntimeVersion` against `resolveIosEmbeddedRuntimeVersion(meta)`.
- Print `runtimeVersion=<resolved-hash>` in the `[tidehand:verify-ios] OK ...` release summary line.

### 4. Platform- & Variant-Aware Workflows (`.github/workflows/mobile-ota.yml`, `.github/workflows/release-mobile.yml`)

- Always pass `EAS_SLUG: ${{ vars.EAS_SLUG || 'tidehand' }}` across both `mobile-ota.yml` and `release-mobile.yml` so unset variables never diverge from the canonical default.
- Always pass `TIDEHAND_MOBILE_PLATFORM="${PLATFORM}"` when running `expo-updates fingerprint:generate`, `expo export`, and `expo config`.
- Add optional `android_variant` workflow input (`all` | `production-apk` | `production-aab`, defaulting to `all`, ignored when `platform=ios` or explicit `runtime_version` is given):
  - `channel=preview` + `platform=android`: sets `TIDEHAND_ENABLE_SELF_UPDATE_APK="1"` to match `eas.json` `preview`.
  - `channel=production` + `platform=android` + `runtime_version=""` + `android_variant=all`: resolves and publishes/operates on both the `production-apk` (`TIDEHAND_ENABLE_SELF_UPDATE_APK="1"`) and `production` AAB (`TIDEHAND_ENABLE_SELF_UPDATE_APK=""` / unset) fingerprints (deduplicated if equal), archiving both in the GitHub Release.
- Add optional `extra_runtime_versions` input (comma-separated runtime fingerprints) to `mobile-ota.yml` so maintainers can co-publish/rollout/rollback/inspect legacy shipped binaries alongside auto-computed target(s) in a single dispatch during a native fingerprint transition window.
- Explicit `runtime_version` overrides remain available for targeted rollbacks or status inspection.

### 5. Android production runtime selection

In Android 0.1.29 both EAS artifacts shipped with a different runtime from the corresponding source estimate. Expo Updates reads the literal asset named by `file:fingerprint`. A successful publish to a predicted hash can therefore leave both installed variants receiving HTTP 204.

- Before uploading an Android production artifact, read exactly one `assets/fingerprint` in the APK or `base/assets/fingerprint` in the AAB. Require exactly 40 lowercase hexadecimal bytes and report the runtime alongside the artifact in the job summary. Pin newly created native release tags to the build commit.
- Automatic Android production actions resolve the exact requested variants from the published, stable `mobile-v<apps/mobile/package.json version>` release. Check each file against its GitHub SHA-256 digest and companion checksum before reading its embedded runtime. Existing releases need no metadata migration. Never target a guessed hash or another version.
- For concurrent cold and OTA releases, publish waits up to 40 minutes for every requested artifact and checksum. Other actions check immediately. No pointer changes occur if selection, validation or download fails. Use a single variant for a single-format release. Keep explicit overrides, extra runtime deduplication, preview and iOS behavior.
- Before auto-publishing against a released build, compare the checked-out Android native inputs with the release tag. Permit JS and UI hotfixes. Stop on native configuration, plugin, module, dependency or native asset changes. Publish a new native build if incompatible. Status, rollout and rollback still address the shipped runtimes.
- Acceptance requires both 0.1.29 runtimes to resolve from verified binaries, even when local estimates differ. Exercise missing, malformed, stale and partially uploaded builds plus single-variant, override and duplicate targets without writing to production.

## Rollout & Transition Note

Stripping `slug` in `fingerprint.config.cjs` updates the canonical native fingerprint hash for subsequent native binaries. Before the next native cold release (Android `v0.1.19+` and iOS `Build 96+`) replaces installed binaries, any pure-JS OTA targeting already-shipped builds can be co-published in one `mobile-ota.yml` run via `extra_runtime_versions`:

- **iOS `v0.1.2 (Build 95)` (TestFlight)**: `10326caed0cb806ce2cb977b3024a02d8cc2b9f2`
- **Android `v0.1.18 (61)` (`production-aab`, Google Play)**: `876dbfdcbd9e0262eb9be79cf95aab42ae5ebdcd`
- **Android `v0.1.18 (61)` (`production-apk`, direct-install)**: `e22d259d8b0f217207678567242003e633e958f4`

When running `expo-updates fingerprint:generate` locally in a long-lived checkout, ensure `npm --prefix apps/mobile ci` has run after any `postinstall` / native-guard updates so `node_modules/expo-*/ios` matches CI byte-for-byte.

## Acceptance Criteria

- `apps/mobile/app.config.ts` resolves `expo.slug === 'tidehand'` when `EAS_SLUG` is unset.
- `expo-updates fingerprint:generate --platform ios` and `--platform android` produce the exact same hash:
  - with `EAS_SLUG` unset, `EAS_SLUG=tidehand`, `EAS_SLUG=tidehand-mobile`, or any custom fork slug;
  - with vs. without `TIDEHAND_APPLE_TEAM_ID`, `EAS_OWNER`, and `EAS_PROJECT_ID`;
  - before vs. after `npx expo prebuild --platform ios --clean --no-install` (and `createFingerprintForBuildAsync`).
- `scripts/verify-ios-release.mjs` resolves `EXUpdates.bundle/fingerprint`, rejects missing embedded fingerprints when `--require-ota` is passed, validates `--expected-runtime`, and prints `runtimeVersion=...`.
- `.github/workflows/mobile-ota.yml` and `.github/workflows/release-mobile.yml` default `EAS_SLUG` to `tidehand`, and `mobile-ota.yml` passes `TIDEHAND_MOBILE_PLATFORM`, covers both Android `production-apk` and `production` AAB variants automatically, and supports `extra_runtime_versions`.
- `pnpm lint`, `pnpm typecheck`, `pnpm test:mobile`, `tests/apple-developer-readiness.test.ts`, `tests/release-automation.test.ts`, `tests/guards/mobile-native-contracts.test.ts`, and all repo hygiene/health/terminology checks pass.
