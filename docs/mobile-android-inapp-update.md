# Android In-App Update Policy Resolution and Direct APK Installer

## 1. Background and Root Cause

Users running Android `0.1.2` (`tidehand-mobile-0.1.2-android-preview.apk`, `versionCode: 45`) reported that tapping **Check now** in **Settings → Updates** failed to detect Android `0.1.4` (`mobile-v0.1.4`).

Investigation confirmed three contributing gaps:

1. **Missing `policy.json` on both production and staging update Workers (primary root cause)**:
   - Mobile in-app update checking (`apps/mobile/src/features/updates/mobileUpdateService.ts`) runs two parallel channels:
     - Static cold-update policy: `GET ${otaPolicyBaseUrl}/policy.json` (fail-open on `404` or network errors).
     - Expo OTA manifest: `GET ${updates.url}` (RSA-signed JS bundle updates scoped to matching native `runtimeVersion` fingerprints only; cannot cross native APK upgrades such as `0.1.2` → `0.1.4`).
   - `mobile-v0.1.2` was built with the `preview` EAS profile (`otaPolicyBaseUrl = https://ota-staging.tidehand.app`), whereas `0.1.3` / `0.1.4` introduced `production-apk` (`otaPolicyBaseUrl = https://ota.tidehand.app`).
   - Both `https://ota-staging.tidehand.app/policy.json` and `https://ota.tidehand.app/policy.json` returned `HTTP 404 (Policy not configured.)` because no release step generated or uploaded `policy.json` to R2.
2. **Unwired in-app APK verifier/installer and JS OOM risk**:
   - `apps/mobile/modules/tidehand-android-installer` and `apps/mobile/src/features/updates/androidInstallerBridge.ts` were implemented and unit-tested, but never wired into `mobileUpdateService.ts`.
   - Furthermore, `downloadAndInstallVerifiedApk` previously read the entire APK (~122 MB) into the JS heap via Base64 (`readPickedFileBytes`) before hashing, creating a high OOM crash risk on Android devices even though the native Kotlin verifier (`TideHandAndroidInstallerModule.verifyAndInstallApk`) already streams SHA-256 with a 64 KiB buffer.
3. **Silent manual check feedback**:
   - Tapping **Check now** in `UpdatesSectionContent.tsx` returned silently with no toast feedback when already up to date or when the check failed, and previously dismissed update IDs suppressed rediscovery on explicit manual checks.

### 1.1 Follow-up Regression Found on Android Devices (`mobile-v0.1.2` – `mobile-v0.1.7`)

After the Worker `/policy.json` fix shipped in PR `#373`, Android users still experienced broken in-app updates even when a newer release (`0.1.7`) was published and served by `https://ota.tidehand.app/policy.json`. Investigation identified four remaining issues:

1. **Hermes runtime crash on `AbortSignal.timeout()` (primary root cause)**:
   - `checkStaticPolicy()` in `apps/mobile/src/features/updates/mobileUpdateService.ts` passed `signal: AbortSignal.timeout(8_000)` to `fetchImpl(...)`.
   - React Native `0.79.2` (`Libraries/Core/setUpXHR.js`) polyfills global `AbortSignal` from `abort-controller@3.0.0`, which does not implement the static `AbortSignal.timeout()` method (neither Expo SDK 53 Winter nor `apps/mobile/src/transport/polyfills.ts` polyfills it).
   - On every real Android and iOS binary, `AbortSignal.timeout(8_000)` threw `TypeError: AbortSignal.timeout is not a function` synchronously before `fetch()` was ever invoked, and the bare `catch {}` block swallowed the error and returned `'error'`. Node.js unit tests did not catch this because Node.js provides native `AbortSignal.timeout()`.
2. **Incomplete in-page status and error-code UX**:
   - `UpdatesSectionContent.tsx` did not display inline check/install status or guidance messages inside the Settings section, relying solely on transient toasts.
   - `showApplyUpdateFeedbackToast()` mapped non-verification failures (`OPEN_URL_FAILED`, `APK_INSTALL_FAILED`, `OTA_RELOAD_FAILED`) to the misleading "Update verification failed" copy.
   - `ForcedUpdateGate.tsx` did not emit check-result feedback when tapping **Retry**.
3. **Android OEM unknown-sources permission flow & download-stage UX**:
   - `applyStoreTarget()` previously flipped `installingApk = true` and `apkDownloadProgress = 0` before checking `hasInstallPermission()`, causing buttons to display `Downloading update (0%)…` while Android System Settings was open.
   - `TideHandAndroidInstallerModule.requestInstallPermission()` relied exclusively on `OnActivityResult` to settle `permissionPromise`. On OEM Android ROMs (MIUI/HyperOS, ColorOS, HarmonyOS) or when users return via Home/Recents instead of Back, `OnActivityResult` may never fire—leaving `permissionPromise` unsettled indefinitely and permanently locking the button in `installingApk = true` (or rejecting retries with `ERR_INSTALL_BUSY`).
   - `downloadResumable.downloadAsync()` lacked an inactivity/stall guard and indeterminate progress display when `Content-Length` is unavailable.
4. **Local Android APK build drift risk in `eas.json`**:
   - `apps/mobile/app.config.ts` only injects `android.permission.REQUEST_INSTALL_PACKAGES` when `TIDEHAND_ENABLE_SELF_UPDATE_APK === '1'`, which was previously exported only in `.github/workflows/release-mobile.yml` and omitted from `apps/mobile/eas.json`.
   - Building `preview` or `production-apk` locally without manually exporting that env var silently stripped `REQUEST_INSTALL_PACKAGES`, causing `isInAppApkInstallerSupported()` to return `false` and `resolveInstallTarget()` to classify the direct APK as a Google Play AAB (`installUrl: null` → silently reporting "Up to date").

## 2. Requirements

1. **Immediate compatibility with existing Android `0.1.2` / `0.1.3` / `0.1.4` installs**:
   - Both `https://ota-staging.tidehand.app/policy.json` and `https://ota.tidehand.app/policy.json` must automatically serve valid `schemaVersion: 1` policy JSON reflecting the newest published GitHub `mobile-v*` Android APK release without requiring manual R2 uploads on every release.
2. **R2 static override precedence**:
   - Maintainers must retain the ability to upload a static `policy.json` object to R2 to enforce `minimumVersion` forced-update gates, pin/roll back versions, attach `notes`, or configure `storeUrl` for iOS / Google Play without code changes.
3. **Zero-rate-limit upstream resolution and strict validation**:
   - Reuse the proven three-tier cascade from `apps/site/worker/release-resolver.ts`:
     - Tier 1: Git Smart HTTP v2 `ls-refs` (`ref-prefix refs/tags/mobile-v`) + `releases/expanded_assets/<tag>` HTML probing (exempt from unauthenticated GitHub REST API 60 req/hr limits).
     - Tier 2A: `releases.atom` + `releases/expanded_assets/<tag>`.
     - Tier 2B: `api.github.com/repos/<repo>/releases?per_page=100` (optional `GITHUB_TOKEN` support).
   - Extract optional `apkSha256` from matching `.apk.sha256` checksum assets or GitHub asset `digest` (`sha256:<hex>`).
   - Strictly validate tags, filenames, GitHub release download URL prefixes, and 64-char SHA-256 digests.
4. **Google Play policy isolation on Android**:
   - Direct-install APK builds (`isInAppApkInstallerSupported() === true`, declaring `REQUEST_INSTALL_PACKAGES`) may use `apkUrl` and invoke the verified in-app APK downloader/installer (with browser fallback on download/environment errors, never on checksum/verification failures).
   - Google Play AAB builds (`isInAppApkInstallerSupported() === false`) must ignore external `apkUrl` and `releaseUrl`, using `storeUrl` exclusively so Play binaries never trigger external APK sideloading.
5. **Memory-safe native streaming verification**:
   - Remove whole-file Base64 JS reads from `downloadAndInstallVerifiedApk` and rely on `TideHandAndroidInstaller.verifyAndInstallApk` (64 KiB streaming SHA-256 + `packageName` + `versionName` + monotonic `versionCode` check) with guaranteed cleanup of stale or invalid cached APKs.
6. **Clear manual check, permission, & download UX**:
   - Manual **Check now** clears any dismissed ID for a newly re-discovered update and displays both unified mobile Toast feedback and quiet inline status/guidance lines inside **Settings → Updates** (without nested cards).
   - Distinguish install lifecycle stages (`requesting_permission` → `downloading` → `verifying`) across **Settings → Updates**, `UpdateReadyBanner`, and `ForcedUpdateGate`, displaying indeterminate download copy when `Content-Length` is unknown and `0–100%` when known.
   - Map `INSTALL_PERMISSION_DENIED`, `APK_CHECKSUM_MISMATCH` / `APK_VERIFY_FAILED`, `APK_INSTALL_FAILED`, `OPEN_URL_FAILED`, and `OTA_RELOAD_FAILED` to distinct user-facing messages.
7. **Hermes-compatible policy timeout & OEM-resilient permission settlement**:
   - Never call `AbortSignal.timeout()` in React Native / Hermes code; bound `GET /policy.json` using `new AbortController()` + `setTimeout` with guaranteed timer cleanup and diagnostic error capture.
   - Settle `TideHandAndroidInstallerModule.requestInstallPermission()` via `OnActivityResult` OR `OnActivityEntersForeground` (after `OnActivityEntersBackground`) with fallback to generic `Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES` if a ROM rejects the `package:` URI, preventing stuck promises on Home/Recents return.
8. **Local APK build parity & verification**:
   - Pin `"TIDEHAND_ENABLE_SELF_UPDATE_APK": "1"` directly inside `apps/mobile/eas.json` for `preview` and `production-apk` profiles (never in `production` Play AAB), and verify `android.permission.REQUEST_INSTALL_PACKAGES` inside `scripts/android-apk-release.ts`.

## 3. Contracts

### 3.1 `GET /policy.json` (`@tidehand/mobile-updates-worker`)

Response (`200 OK`, `Cache-Control: public, max-age=300`, `Content-Type: application/json; charset=utf-8`):

```json
{
  "schemaVersion": 1,
  "updatedAt": "2026-12-15T00:00:00.000Z",
  "surfaces": {
    "android": {
      "latestVersion": "0.1.4",
      "minimumVersion": null,
      "apkUrl": "https://github.com/FiftySea-Labs/tidehand/releases/download/mobile-v0.1.4/tidehand-mobile-0.1.4-android-production-apk.apk",
      "apkSha256": "<64-char-lowercase-hex>",
      "releaseUrl": "https://github.com/FiftySea-Labs/tidehand/releases/tag/mobile-v0.1.4"
    }
  }
}
```

Merge precedence with R2 `policy.json`:

- If R2 contains no `policy.json`: serve the dynamically resolved `surfaces.android` document.
- If R2 contains a valid `schemaVersion: 1` `policy.json`:
  - If `surfaces.android.latestVersion` is explicitly set in R2, preserve R2's `surfaces.android` verbatim (supports pinning, rollback, and emergency forced gates).
  - If `surfaces.android` is absent or omits `latestVersion`, fill `latestVersion`, `apkUrl`, `apkSha256`, and `releaseUrl` from GitHub dynamic resolution while preserving any R2-specified `minimumVersion`, `storeUrl`, or `notes`.
  - Preserve all other R2 surfaces (`ios`, `desktop`) untouched.
- If R2 has no `policy.json` and dynamic GitHub resolution fails: return `404 Policy not configured.` (`Cache-Control: no-store`) and negative-cache for `60s` at the edge to avoid hammering upstream while recovering quickly.
- If R2 contains a partial `policy.json` (e.g. `ios` only) and dynamic GitHub Android resolution fails: return `200 OK` with the R2 document but degrade both response and edge cache TTL to `60s` (`NEGATIVE_POLICY_CACHE_SECONDS`) so Android discovery recovers promptly.
- Prerelease tags (`mobile-vX.Y.Z-*`) never leapfrog stable tags (`mobile-vX.Y.Z`), `debug`/`unsigned` APKs are excluded (`rank = 0`), Tier 2B API results are sorted strictly by SemVer descending with canonicalized `buildAssetUrl` URLs, and all upstream response bodies are byte-capped before decoding (`4 KiB` for `.sha256`, `512 KiB` for Git/Atom/HTML, `1 MiB` for REST API JSON).

### 3.2 Mobile Update Service (`apps/mobile/src/features/updates/mobileUpdateService.ts`)

- `MobilePendingUpdate` (`store_available`) adds optional `apkUrl`, `apkSha256`, and `canInstallInApp`.
- `MobileApkInstallStage`: `'idle' | 'requesting_permission' | 'downloading' | 'verifying'`.
- `MobileUpdateSnapshot` adds:
  - `apkDownloadProgress: number | null`
  - `apkInstallStage: MobileApkInstallStage`
  - `installingApk: boolean`
  - `lastCheckOutcome: 'idle' | 'update_available' | 'up_to_date' | 'failed'`
  - `lastApplyErrorCode: string | null`
- `MobileUpdateServiceOptions.installApk` accepts `onProgress: (percent: number | null) => void` and optional `onStage?: (stage: Exclude<MobileApkInstallStage, 'idle'>) => void`.
- `applyPendingUpdate()` and `applyForcedUpdate()` return:
  - `{ applied: true; method: 'ota_reload' | 'in_app_apk' | 'external_url'; fallbackCode?: string }`
  - `{ applied: false; blockedByGuard?: boolean; code?: string }`

## 4. Failure Handling and Security

- **Upstream timeouts**: Each GitHub subrequest is bounded by `4500ms` with a `10000ms` total budget per policy resolution.
- **Asset URL confinement**: Only URLs under `https://github.com/<owner>/<repo>/releases/download/` with safe `.apk` filenames (`^[A-Za-z0-9._-]+\.apk$`, no `..`) are accepted.
- **Verification failure containment**: `applyPendingUpdate()` and `applyForcedUpdate()` enforce a strict **allowlist** (`APK_DOWNLOAD_FAILED`, `CACHE_DIR_UNAVAILABLE`, `INSTALLER_UNSUPPORTED`) for external browser fallback. Any native SHA-256, `packageName`, `versionName`, `versionCode`, path-confinement, or unexpected `APK_INSTALL_FAILED` error immediately deletes the cached `.apk` and returns `{ applied: false, code }` without falling back to an unverified browser download.
- **Permission denial & OEM recovery**: If the user has not yet enabled "Install unknown apps", `downloadAndInstallVerifiedApk()` reports stage `'requesting_permission'` and invokes `requestInstallPermission()` without falsely showing `0%` download progress. Native `TideHandAndroidInstallerModule` guards all promise state transitions under `permissionLock`, defers premature `singleTask` `RESULT_CANCELED` callbacks briefly (`600ms`) so `OnActivityEntersBackground` → `OnActivityEntersForeground` can take over when OEM Settings opens in a separate task, and returns `INSTALL_PERMISSION_DENIED` without launching the browser so the user can retry immediately after granting.
- **Download stall & late-callback containment**: `runVerifiedApkInstallFlow()` enforces an inactivity watchdog (60s without byte growth beyond `0`) on `FileSystem.createDownloadResumable`, ignores late `expo-file-system` progress callbacks once `downloadSettled === true` (preventing orphan watchdog timers or `verifying` → `downloading` stage regression), cancels stalled transfers, deletes partial `.apk` files, and returns `APK_DOWNLOAD_FAILED` to trigger the browser fallback.
- **Hermes timeout safety**: Policy fetches use `new AbortController()` + `setTimeout` (with `Promise.race` fallback if `AbortController` is absent) instead of `AbortSignal.timeout()` and retain error diagnostics in `snapshot.errorMessage`.
- **Forced-update toast & installer continuity**: `<MobileToastHost />` is mounted outside `<ForcedUpdateGate />` so permission/verification toasts remain visible on the forced-update screen; `ForcedUpdateTarget` carries verified APK metadata and `applyForcedUpdate()` installs directly without depending on the dismissible `pendingUpdate` slot.
- **Unhandled rejection containment**: Both `openUrl` and `reloadAsync` are guarded with `try/catch`, returning `{ applied: false, code: 'OPEN_URL_FAILED' | 'OTA_RELOAD_FAILED' }`.
- **Android 7.x compatibility**: `TideHandAndroidInstallerModule.isInstallerSupported()` checks `declaresInstallPermission()` directly (matching `canInstall()`'s API < 26 handling) so Android 7.x (API 24–25) direct APKs are never misclassified as Google Play AABs.

## 5. Acceptance Criteria

1. `GET https://ota-staging.tidehand.app/policy.json` and `GET https://ota.tidehand.app/policy.json` return `HTTP 200` with `schemaVersion: 1`, the newest published stable `mobile-v*` Android version (e.g. `surfaces.android.latestVersion: "0.1.7"`), verified `apkUrl`, `apkSha256`, and `releaseUrl`.
2. Worker unit tests verify: R2-absent dynamic resolution (Tier 1 Git v2 + `.sha256`, Tier 2A Atom, Tier 2B API with `digest`), R2 override precedence (`latestVersion` lock vs partial merge), `production-apk` preference over `preview`, negative-cache recovery, and invalid URL/digest rejection.
3. Mobile unit tests verify:
   - Direct APK build (`inAppApkInstallerSupported: true`) selects `apkUrl` + `apkSha256`, reports install stages (`requesting_permission` → `downloading` → `verifying`) and download progress, invokes native installer, blocks fallback on `APK_CHECKSUM_MISMATCH`, preserves retry on `INSTALL_PERMISSION_DENIED`, and falls back to browser on `APK_DOWNLOAD_FAILED`.
   - Policy checking succeeds even when `AbortSignal.timeout` is `undefined` (Hermes runtime simulation) and aborts cleanly via `AbortController` on timeout.
   - Google Play AAB build (`inAppApkInstallerSupported: false`) ignores `apkUrl`/`releaseUrl` and only surfaces `storeUrl`.
   - Manual check distinguishes `update_available`, `up_to_date`, and `failed`, surfaces previously dismissed updates when triggered manually, and maps distinct install error codes (`INSTALL_PERMISSION_DENIED`, `APK_CHECKSUM_MISMATCH`, `APK_INSTALL_FAILED`, `OPEN_URL_FAILED`, `OTA_RELOAD_FAILED`) to accurate user feedback.
4. `downloadAndInstallVerifiedApk` never loads APK bytes into JS memory, cleans up stale or failed APKs under `cacheDir/tidehand-updates/`, and aborts stalled downloads cleanly.
5. `apps/mobile/eas.json` sets `TIDEHAND_ENABLE_SELF_UPDATE_APK: "1"` in `preview` and `production-apk` profiles (absent in `production` Play AAB), and `scripts/android-apk-release.ts` verifies `android.permission.REQUEST_INSTALL_PACKAGES` in direct-install APKs.
## 6. Resumable APK Downloads & Foreground Keepalive (2027-01-02)

### 6.1 Motivation

Previously, `runVerifiedApkInstallFlow()` used `expo-file-system`'s `createDownloadResumable` without persisting `resumeData`, deleted `targetUri` immediately on stall/error/cancel, restarted from 0% on R2-to-GitHub failover, lacked pause/resume/byte-speed progress controls, and did not reuse verified completed APKs when the user dismissed the system installer. Furthermore, `expo-file-system@18.1.11` (`FileSystemModule.kt`) opens `FileOutputStream(file, isResume)` unconditionally without validating HTTP `206` vs `200`/`4xx`/`5xx`, risking silent corruption on non-range responses.

### 6.2 Architecture & Contracts

1. **Edge Mirror Protocol (`packages/mobile-updates-worker/src/binary-mirror.ts`, `scripts/publish-android-mirror.mjs`)**:
   - `binary-mirror.ts` enforces RFC 9110 `If-Range` strong-ETag validation (matching strong ETag serves `206 Partial Content`; mismatched or weak `If-Range` transparently falls back to `200 OK` full content).
   - `policy.json` `surfaces.android` includes optional `apkSize` (exact byte length populated by `publish-android-mirror.mjs` and Tier 2B GitHub API fallback) for pre-download free-space checks and immediate byte progress rendering.
2. **Native Kotlin Resumable Downloader (`apps/mobile/modules/tidehand-android-installer`)**:
   - `ResumableApkDownloader.kt` streams via `HttpURLConnection` with a 64 KiB buffer into `cacheDir/tidehand-updates/tidehand-<version>-<sha12>.apk.part` alongside atomic `.meta.json` metadata (`version`, `expectedSha256`, `primaryUrl`, `fallbackUrl`, `activeSource`, `etag`, `totalBytes`, `downloadedBytes`, `pausedByUser`, `updatedAt`).
   - Enforces HTTPS-only redirect validation (max 5 hops, stripping sensitive headers cross-origin), `StatFs` available-space preflight (`remaining + 32 MiB`, returning `APK_DISK_FULL` without discarding `.part`), strict `206` + `Content-Range: bytes <offset>-<end>/<total>` verification before appending, automatic truncation on `200 OK`, `416` EOF reconciliation, 60 s read-stall timeout, progress-aware retry budget, and same-SHA-256 cross-origin failover from R2 mirror to GitHub Releases preserving existing `.part` bytes.
   - Reuses already-downloaded verified `tidehand-<version>-<sha12>.apk` files on disk (0-byte instant install after SHA-256 verification).
   - `TideHandUpdateDownloadService.kt` (`foregroundServiceType="dataSync"`, reusing existing `FOREGROUND_SERVICE_DATA_SYNC` permission and strictly gated behind `isInstallerSupported()`) keeps active downloads alive across backgrounding/screen-lock with an ongoing progress notification offering inline **Pause** / **Resume** / **Cancel** actions, stopping foreground mode immediately when paused or settled and catching `ForegroundServiceStartNotAllowedException` cleanly.
   - Exposes `inspectCachedApkUpdate`, `startOrResumeApkDownload`, `pauseApkDownload`, `cancelApkDownload`, and throttled `onApkDownloadEvent` updates on `TideHandAndroidInstallerModule`.
   - Legacy native binaries (`<= 0.1.34`, lacking `startOrResumeApkDownload`) degrade gracefully in JS (`androidApkInstallerFlow.ts`), reusing intact cached APKs before falling back to the legacy download path.
3. **Mobile Service & UX (`mobileUpdateService.ts`, `UpdatesSectionContent.tsx`, `UpdateReadyBanner.tsx`, `ForcedUpdateGate.tsx`)**:
   - Extends `MobileApkInstallStage` with `'paused'` and `'ready_to_install'`, plus live byte progress (`apkDownloadedBytes`, `apkTotalBytes`, `apkBytesPerSecond`, `apkResumedFromBytes`, `apkActiveSource`, `apkPauseReason`).
   - Adds `pauseApkDownload()`, `resumeApkDownload()`, `restartApkDownload()`, and `cancelApkDownload()`.
   - Auto-resumes network-interrupted downloads (`apkPauseReason === 'network'`) via `expo-network` / foreground checks when connectivity returns (never overriding explicit user pauses); prompts before transferring `> 50 MiB` over metered cellular networks and pauses with confirmation when switching from Wi-Fi to cellular.
   - Renders inline progress bar, bytes/speed, **Pause** / **Resume download** / **Restart**, and **Install now** controls across **Settings → Updates**, `UpdateReadyBanner`, and `ForcedUpdateGate` without nested cards.
   - Google Play AAB builds remain 100% isolated (`isInAppApkInstallerSupported() === false`).
