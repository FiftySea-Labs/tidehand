<p align="right">
  <strong>English</strong> · <a href="RELEASING.zh.md">简体中文</a>
</p>

# Release & Versioning Guide

All TideHand releases are **explicitly human-triggered** from GitHub Actions (or by pushing a release Git tag). Merging pull requests to `main` runs CI verification only and **never** silently publishes installers, mobile builds, OTA updates, Docker images, or Cloudflare Workers.

## 1. Version Sources of Truth

| Deliverable    | Version File(s)                                                                                   | Tag Convention                            | GitHub Release `Latest` |
| -------------- | ------------------------------------------------------------------------------------------------- | ----------------------------------------- | ----------------------- |
| **Desktop**    | `package.json` (`version`)                                                                        | `vX.Y.Z` / `vX.Y.Z-beta.N`                | Stable `vX.Y.Z` only    |
| **Mobile**     | `apps/mobile/package.json`, `apps/mobile/app.config.ts` (`version`, `buildNumber`, `versionCode`) | `mobile-vX.Y.Z`                           | `false`                 |
| **Mobile OTA** | Derived from `apps/mobile/package.json` + native Expo fingerprint                                 | `mobile-ota-<channel>-vX.Y.Z-<short-sha>` | `false`                 |
| **Relay**      | `packages/remote-relay/package.json` (`version`)                                                  | `relay-vX.Y.Z`                            | `false`                 |
| **Workers**    | Deployed directly from `main` (`relay-cf`, `push-cf`, `mobile-updates-worker`)                    | N/A                                       | N/A                     |

## 2. Step 1 — Prepare Version Bump (One Click)

Before cutting a release, run the **Prepare Release** workflow (`.github/workflows/prepare-release.yml`) from GitHub Actions (or run `node scripts/prepare-release.mjs` locally):

1. Open **Actions → Prepare Release → Run workflow**.
2. Choose `target` (`desktop`, `mobile`, `relay`, or `all`) and `bump` (`patch`, `minor`, `major`, `beta`, or `custom`).
3. The workflow bumps the target version files (including incrementing iOS `buildNumber` and Android `versionCode` when `mobile` is included), runs `lint` / `typecheck` / `check:assets`, and opens a `chore(release): prepare <target> v<version>` pull request to `main`.
4. Review and squash-merge the PR after `CI` passes. Merging the PR does **not** publish anything yet.

## 3. Step 2 — Trigger Releases & GitHub Release Artifacts

All manual release runs default to **`draft: true`** so maintainers can inspect uploaded assets and auto-generated release notes (`.github/release.yml`) before clicking **Publish release**.

### Desktop (`Desktop Release` — `.github/workflows/release.yml`)

- **Trigger**: **Actions → Desktop Release → Run workflow** (`draft: true` recommended; `dry_run: true` for build-only verification), or push tag `vX.Y.Z` / `vX.Y.Z-beta.N`.
- **Uploaded GitHub Release assets**:
  - macOS (`arm64` + `x64`): `.dmg`, `.zip`, `.zip.blockmap`, merged `latest-mac.yml` (or `beta-mac.yml`)
  - Windows (`x64`): `.exe`, `.exe.blockmap`, `latest.yml`
  - Linux (`x64` + `arm64`): `.AppImage`, `latest-linux.yml`, `latest-linux-arm64.yml`
  - Checksums: `SHA256SUMS.txt`

### Mobile Native (`Mobile Release (Android & iOS)` — `.github/workflows/release-mobile.yml`)

- **Trigger**: **Actions → Mobile Release (Android & iOS) → Run workflow** (`platform: both | android | ios`).
- **Android assets uploaded to `mobile-vX.Y.Z`**:
  - `preview`: signed `tidehand-mobile-<version>-android-preview.apk` + `.sha256` (v1 + v2 + v3 APK signing verified by `scripts/android-apk-release.ts`, staging OTA/telemetry + in-app APK self-update permission)
  - `production-apk`: signed `tidehand-mobile-<version>-android-production-apk.apk` + `.sha256` (Android-only direct-install APK with v1 + v2 + v3 signing verified by `scripts/android-apk-release.ts`, production OTA/telemetry + in-app APK self-update permission; not for iOS or Google Play submission)
  - `production`: `tidehand-mobile-<version>-android-production.aab` + `.sha256` (Google Play App Bundle without `REQUEST_INSTALL_PACKAGES`; optional Google Play internal track submission via `submit_stores: true`)
  - **In-app update discovery (`/policy.json`)**: Once `mobile-vX.Y.Z` is published (non-draft) on GitHub Releases with an `.apk` asset (and optional `.apk.sha256`), `mobile-updates-worker` (`ota.tidehand.app/policy.json` and `ota-staging.tidehand.app/policy.json`) automatically resolves the latest Android version and checksum within the 5-minute edge cache TTL. Uploading a static `policy.json` to R2 overrides or supplements dynamic fields (e.g. `minimumVersion` forced-update gates, `storeUrl`, or `notes`).
- **iOS assets uploaded to `mobile-vX.Y.Z`**:
  - Always uploads a clean **unsigned IPA** (`tidehand-mobile-<version>-ios-<profile>-unsigned.ipa` + `.sha256`) with zero Apple signing/provisioning artifacts:
    - `ios_build_mode: unsigned-ipa` (default): builds directly via Xcode with `CODE_SIGNING_ALLOWED=NO` (no Apple signing certificates required; works with both `preview` and `production`).
    - `ios_build_mode: signed-eas`: runs EAS signed build and strips `_CodeSignature` / `embedded.mobileprovision` from a copy for the GitHub Release. **TestFlight / App Store builds (`submit_stores: true`) always require `profile: production`** (`preview` uses Apple Ad Hoc internal distribution and cannot be submitted to TestFlight).

### Mobile OTA (`Mobile OTA Release` — `.github/workflows/mobile-ota.yml`)

- **Trigger**: **Actions → Mobile OTA Release → Run workflow** (`action: publish | rollout | rollback | status`).
- For production Android, leave `runtime_version` empty to use the embedded fingerprints of the verified packages in the matching public `mobile-v<version>` release. Choose `android_variant=all` for both (default), or select `production-apk` or `production-aab` for a single package. Publish waits up to 40 minutes for the selected builds and checksums. Other actions check immediately.
- Missing or invalid packages stop automatic targeting. Native input changes since the release tag block automatic publishing. Check the native release summary and ship a new build for native changes. For custom native tags or a manually verified compatible build, set `runtime_version` explicitly. Use `extra_runtime_versions` for additional verified runtimes. iOS and Android preview still compute their defaults from source.
- On `action: publish`, the signed OTA bundle is uploaded to Cloudflare R2 **and** archived as `tidehand-mobile-ota-<channel>-<platform>-<fingerprint>-<sha>.tar.gz` + `.sha256` on GitHub Release `mobile-ota-<channel>-v<version>-<sha>`.

### Self-Hosted Relay (`Publish Relay Docker Image` — `.github/workflows/publish-relay-docker.yml`)

- **Trigger**: **Actions → Publish Relay Docker Image → Run workflow**, or push tag `relay-vX.Y.Z` (or `vX.Y.Z`).
- Runs protocol/relay unit tests and a non-root container `/healthz` smoke test, then:
  - Pushes multi-arch (`linux/amd64`, `linux/arm64`) Docker images to Docker Hub when `push: true`.
  - Uploads standalone deployment bundle `tidehand-relay-<version>-bundle.tar.gz` (containing `dist/relay.mjs`, `LICENSE`, `NOTICE`, `docker-compose.yml`, `.env.example`, `Caddyfile`, `README.md`, and `self-hosted-relay.md`) + `.sha256` to GitHub Release `relay-v<version>`.

### Cloudflare Workers (`Deploy Cloudflare Workers` — `.github/workflows/deploy-remote-workers.yml`)

- **Trigger**: Manually run **Deploy Cloudflare Workers** (`service: all | relay-cf | push-cf | mobile-updates-worker`, `environment: staging | production`) from GitHub Actions. Supports `dry_run: true`.

## 4. Rollback & Recovery

- **Desktop**: Unpublish or replace the draft/prerelease on GitHub Releases, or publish a patch release `vX.Y.(Z+1)` so `electron-updater` advances users cleanly.
- **Mobile OTA**: Run **Mobile OTA Release** with `action: rollback` for the affected `channel` and `platform` to publish a signed `rollBackToEmbedded` directive immediately.
- **Relay Docker**: Re-point consumers to the previous immutable version tag (e.g. `:0.1.0` or `:sha-<commit>`).
