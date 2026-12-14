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
6. **Clear manual check & download UX**:
   - Manual **Check now** clears any dismissed ID for a newly re-discovered update and displays unified mobile Toast feedback (`Up to date`, `TideHand vX.Y.Z is available`, `Update downloaded and ready`, or `Unable to check for updates`).
   - Show live download progress (`0–100%`) while downloading a verified APK and prevent concurrent download re-entry.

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
- `MobileUpdateSnapshot` adds:
  - `apkDownloadProgress: number | null`
  - `installingApk: boolean`
  - `lastCheckOutcome: 'idle' | 'update_available' | 'up_to_date' | 'failed'`
- `applyPendingUpdate()` returns:
  - `{ applied: true; method: 'ota_reload' | 'in_app_apk' | 'external_url'; fallbackCode?: string }`
  - `{ applied: false; blockedByGuard?: boolean; code?: string }`

## 4. Failure Handling and Security

- **Upstream timeouts**: Each GitHub subrequest is bounded by `4500ms` with a `10000ms` total budget per policy resolution.
- **Asset URL confinement**: Only URLs under `https://github.com/<owner>/<repo>/releases/download/` with safe `.apk` filenames (`^[A-Za-z0-9._-]+\.apk$`, no `..`) are accepted.
- **Verification failure containment**: `applyPendingUpdate()` and `applyForcedUpdate()` enforce a strict **allowlist** (`APK_DOWNLOAD_FAILED`, `CACHE_DIR_UNAVAILABLE`, `INSTALLER_UNSUPPORTED`) for external browser fallback. Any native SHA-256, `packageName`, `versionName`, `versionCode`, path-confinement, or unexpected `APK_INSTALL_FAILED` error immediately deletes the cached `.apk` and returns `{ applied: false, code }` without falling back to an unverified browser download.
- **Permission denial**: If the user has not yet enabled "Install unknown apps", `requestInstallPermission()` opens Android settings and returns `INSTALL_PERMISSION_DENIED` without launching the browser, allowing a clean retry once granted.
- **Forced-update toast & installer continuity**: `<MobileToastHost />` is mounted outside `<ForcedUpdateGate />` so permission/verification toasts remain visible on the forced-update screen; `ForcedUpdateTarget` carries verified APK metadata and `applyForcedUpdate()` installs directly without depending on the dismissible `pendingUpdate` slot.
- **Unhandled rejection containment**: Both `openUrl` and `reloadAsync` are guarded with `try/catch`, returning `{ applied: false, code: 'OPEN_URL_FAILED' | 'OTA_RELOAD_FAILED' }`.
- **Android 7.x compatibility**: `TideHandAndroidInstallerModule.isInstallerSupported()` checks `declaresInstallPermission()` directly (matching `canInstall()`'s API < 26 handling) so Android 7.x (API 24–25) direct APKs are never misclassified as Google Play AABs.

## 5. Acceptance Criteria

1. `GET https://ota-staging.tidehand.app/policy.json` and `GET https://ota.tidehand.app/policy.json` return `HTTP 200` with `schemaVersion: 1`, `surfaces.android.latestVersion: "0.1.4"`, verified `apkUrl`, `apkSha256`, and `releaseUrl`.
2. Worker unit tests verify: R2-absent dynamic resolution (Tier 1 Git v2 + `.sha256`, Tier 2A Atom, Tier 2B API with `digest`), R2 override precedence (`latestVersion` lock vs partial merge), `production-apk` preference over `preview`, negative-cache recovery, and invalid URL/digest rejection.
3. Mobile unit tests verify:
   - Direct APK build (`inAppApkInstallerSupported: true`) selects `apkUrl` + `apkSha256`, reports download progress, invokes native installer, blocks fallback on `APK_CHECKSUM_MISMATCH`, preserves retry on `INSTALL_PERMISSION_DENIED`, and falls back to browser on `APK_DOWNLOAD_FAILED`.
   - Google Play AAB build (`inAppApkInstallerSupported: false`) ignores `apkUrl`/`releaseUrl` and only surfaces `storeUrl`.
   - Manual check distinguishes `update_available`, `up_to_date`, and `failed`, and surfaces previously dismissed updates when triggered manually.
4. `downloadAndInstallVerifiedApk` never loads APK bytes into JS memory and cleans up stale or failed APKs under `cacheDir/tidehand-updates/`.
5. `pnpm lint`, `pnpm typecheck`, `pnpm --filter @tidehand/mobile-updates-worker test`, and `npm --prefix apps/mobile test` all pass.
