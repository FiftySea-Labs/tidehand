# Mobile OTA Native Fingerprint Parity & Verification Fix

## Background

TideHand Mobile uses Expo's `runtimeVersion: { policy: 'fingerprint' }` (`apps/mobile/fingerprint.config.cjs`) so OTA updates only apply to native binaries with matching native modules and configuration.

During the `v0.1.17` / `iOS v0.1.2 (94)` hotfix release, real installed binaries missed OTA updates (`HTTP 204` / "Up to date") even though the hotfix contained only pure JS changes, because native build environments and `.github/workflows/mobile-ota.yml` computed different `runtimeVersion` hashes for the same commit:

1. **`postinstall` vs. `expo prebuild` native patch drift**: `apps/mobile/package.json` ran `with-ios-rnscreens-fabric-fix.js` in `postinstall`, while `with-expo-native-guards.js` (patching `expo-sharing`, `expo-network`, `expo-document-picker`, `expo-clipboard` iOS Swift sources) and `with-ios-scene-lifecycle.js` (patching React Native 0.79 UIScene Objective-C++ files) only ran during `expo prebuild`. Consequently, CI OTA jobs (`npm ci` without `expo prebuild`) hashed unpatched `node_modules` sources while local Xcode archives hashed post-`prebuild` patched sources.
2. **Non-ABI EAS metadata in `expoConfig`**: `apps/mobile/fingerprint.config.cjs` did not skip `ExpoConfigEASProject` (`owner`, `extra.eas.projectId`, `updates.url`), so GitHub Actions / EAS builds (where `EAS_PROJECT_ID` / `EAS_OWNER` are set) diverged from local macOS builds (where they are unset).
3. **Signing-only `ios.appleTeamId` in `expoConfig`**: Local macOS Xcode builds set `TIDEHAND_APPLE_TEAM_ID`, injecting `ios.appleTeamId` into `expoConfig`, whereas CI OTA jobs never set an Apple Team ID. `appleTeamId` only affects Xcode signing (`DEVELOPMENT_TEAM`) and has zero impact on the native runtime ABI.
4. **Missing platform/variant environment variables in `.github/workflows/mobile-ota.yml`**:
   - `mobile-ota.yml` omitted `TIDEHAND_MOBILE_PLATFORM="${PLATFORM}"`, so `app.config.ts` resolved `version: "0.1.17"` instead of `"0.1.2"` when fingerprinting iOS.
   - On Android `production`, `eas.json` ships two distinct native variants — `production-apk` (`TIDEHAND_ENABLE_SELF_UPDATE_APK=1`, which adds `REQUEST_INSTALL_PACKAGES`) and `production` Google Play AAB (`TIDEHAND_ENABLE_SELF_UPDATE_APK` unset) — while `preview` always sets `TIDEHAND_ENABLE_SELF_UPDATE_APK=1`. `mobile-ota.yml` only computed the unflagged AAB fingerprint, missing direct-install APK and preview binaries.
5. **Opaque `file:fingerprint` in `scripts/verify-ios-release.mjs`**: `verify-ios-release.mjs` inspected `Expo.plist`'s `EXUpdatesRuntimeVersion` (which is the literal placeholder `"file:fingerprint"` under `policy: 'fingerprint'`) without reading `EXUpdates.bundle/fingerprint`, so release logs never surfaced the true compiled iOS `runtimeVersion` and `--expected-runtime` could not validate it.

## Requirements & Design

### 1. Deterministic `apps/mobile/fingerprint.config.cjs`

- Add `'ExpoConfigEASProject'` to `sourceSkips` (alongside `'PackageJsonAndroidAndIosScriptsIfNotContainRun'`), removing `owner`, `extra.eas`, and `updates.url` from the hashed `expoConfig` while keeping channel isolation intact via `extra.appEnv`, `updates.requestHeaders['expo-channel-name']`, and R2 `pointers/<channel>/<platform>/<runtimeVersion>.json`.
- Add a `fileHookTransform` hook that strips signing-only `ios.appleTeamId` from `{ type: 'contents', id: 'expoConfig' }` before hashing, leaving all other files and config keys byte-identical.

### 2. Unified Idempotent `postinstall` Native Patching

- Add `--skip-provider-validation` CLI support to `apps/mobile/plugins/with-expo-native-guards.js` so `postinstall` can apply the 4 Expo native Swift guard patches cleanly before `ios/` exists (while CocoaPods `post_install` keeps `--require-generated-providers` strict).
- Add `apps/mobile/scripts/apply-native-patches.mjs` and invoke it from `apps/mobile/package.json`'s `postinstall` script to apply all three cross-platform, idempotent `node_modules` patches consistently on every `npm install` / `npm ci`:
  1. `with-ios-rnscreens-fabric-fix.js --apply-project .`
  2. `with-expo-native-guards.js --apply-project . --skip-provider-validation`
  3. `with-ios-scene-lifecycle.js --apply-rn-uiscene .`
- Result: `expo-updates fingerprint:generate --platform ios` produces the exact same SHA-1 hash on Linux CI (`npm ci`), local macOS pre-`prebuild`, and local macOS post-`prebuild` / `xcodebuild archive`.

### 3. Real Embedded Fingerprint Inspection in `scripts/verify-ios-release.mjs`

- Read `EXUpdates.bundle/fingerprint` (trimmed UTF-8) in `inspectIosIpa()` as `meta.embeddedFingerprint`.
- Export `resolveIosEmbeddedRuntimeVersion(meta)` returning `meta.embeddedFingerprint` when `Expo.plist` has `EXUpdatesRuntimeVersion === 'file:fingerprint'` (or the raw `EXUpdatesRuntimeVersion` string otherwise).
- In `evaluateIosReleaseMetadata()` when `requireOta` is enabled:
  - Fail if `EXUpdatesRuntimeVersion === 'file:fingerprint'` and `embeddedFingerprint` is missing/empty.
  - Validate `expectedRuntimeVersion` against `resolveIosEmbeddedRuntimeVersion(meta)`.
- Print `runtimeVersion=<resolved-hash>` in the `[tidehand:verify-ios] OK ...` release summary line.

### 4. Platform- & Variant-Aware `.github/workflows/mobile-ota.yml`

- Always pass `TIDEHAND_MOBILE_PLATFORM="${PLATFORM}"` when running `expo-updates fingerprint:generate`, `expo export`, and `expo config`.
- Add optional `android_variant` workflow input (`all` | `production-apk` | `production-aab`, defaulting to `all`, ignored when `platform=ios` or explicit `runtime_version` is given):
  - `channel=preview` + `platform=android`: sets `TIDEHAND_ENABLE_SELF_UPDATE_APK="1"` to match `eas.json` `preview`.
  - `channel=production` + `platform=android` + `runtime_version=""` + `android_variant=all`: resolves and publishes/operates on both the `production-apk` (`TIDEHAND_ENABLE_SELF_UPDATE_APK="1"`) and `production` AAB (`TIDEHAND_ENABLE_SELF_UPDATE_APK="0"`) fingerprints (deduplicated if equal), archiving both in the GitHub Release.
- Explicit `runtime_version` overrides continue to work identically for targeted hotfixes or legacy binaries (such as `v0.1.2 (94)`).

## Rollout Compatibility Note

Updating `fingerprint.config.cjs` and applying native patches in `postinstall` intentionally establishes a canonical deterministic fingerprint for all future native builds (`v0.1.2 (95)+` / `v0.1.18 (61)+`). Any already-distributed older binary (such as `v0.1.2 (94)`) can still receive targeted OTA updates via the explicit `runtime_version` input on `mobile-ota.yml`.

## Acceptance Criteria

- `expo-updates fingerprint:generate --platform ios` produces the exact same hash:
  - with vs. without `TIDEHAND_APPLE_TEAM_ID`, `EAS_OWNER`, and `EAS_PROJECT_ID`;
  - before vs. after `npx expo prebuild --platform ios --clean --no-install` (and `createFingerprintForBuildAsync`).
- `scripts/verify-ios-release.mjs` resolves `EXUpdates.bundle/fingerprint`, rejects missing embedded fingerprints when `--require-ota` is passed, validates `--expected-runtime`, and prints `runtimeVersion=...`.
- `.github/workflows/mobile-ota.yml` passes `TIDEHAND_MOBILE_PLATFORM` and covers both Android `production-apk` and `production` AAB fingerprints automatically.
- `pnpm lint`, `pnpm typecheck`, `pnpm test:mobile`, `tests/apple-developer-readiness.test.ts`, `tests/release-automation.test.ts`, `tests/guards/mobile-native-contracts.test.ts`, and all repo hygiene/health/terminology checks pass.
