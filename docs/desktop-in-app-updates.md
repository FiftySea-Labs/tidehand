# Desktop In-App Auto-Updates

TideHand Desktop provides end-to-end in-app updates powered by `electron-builder` and `electron-updater` (Squirrel.Mac on macOS, NSIS on Windows, AppImage on Linux), preserving OS code signatures, Apple notarization, ASAR integrity fuses, and OS Keychain (`safeStorage`) credentials across upgrades.

## 1. Distribution & Automatic Failover

- **Primary Mirror**: Packaged builds default to the read-only static mirror `https://ota.tidehand.app/desktop` (backed by the shared private Cloudflare R2 bucket `tidehand-mobile-updates` via `packages/mobile-updates-worker`), supporting RFC 9110 HTTP `Range` (`206 Partial Content` / `416`) and strong-ETag `If-Range` conditional validation for `.blockmap` differential downloads, resumable full-package transfers, and baseline pre-warming.
- **GitHub Releases Fallback & Cross-Origin Resume**: If the primary mirror is unreachable, times out, or stalls without byte progress, the updater transparently fails over to GitHub Releases (`FiftySea-Labs/tidehand`). During full-artifact resumable downloads, partial bytes staged in `<updaterCacheDir>/resume-staging/` are preserved across mirror-to-GitHub failover using the shared manifest `sha512` digest so transfers resume from the exact byte offset instead of restarting from 0%.
- **Override**: Set `TIDEHAND_UPDATE_MIRROR_URL` to a custom HTTPS mirror, or `TIDEHAND_UPDATE_MIRROR_URL=none` to query GitHub Releases directly.
- **Automatic CI & Local Release Mirror Sync**:
  - **GitHub Actions (default)**: Both `.github/workflows/release.yml` (non-draft, non-dry-run desktop releases, controlled by `sync_r2_mirror`, default `true`) and `.github/workflows/release-mobile.yml` (non-draft `production-apk` Android releases, controlled by `sync_r2_mirror`, default `true`) automatically invoke `scripts/publish-desktop-mirror.mjs` and `scripts/publish-android-mirror.mjs` via S3-compatible Cloudflare R2 credentials (`CLOUDFLARE_ACCOUNT_ID`, `MOBILE_OTA_R2_ACCESS_KEY_ID`, `MOBILE_OTA_R2_SECRET_ACCESS_KEY`), skipping cleanly with a notice when R2 secrets are absent on community forks.
  - **Local fallback (Wrangler CLI)**:
    - Desktop: after building and signing desktop artifacts locally, run `node scripts/publish-desktop-mirror.mjs --dist-dir dist --bucket tidehand-mobile-updates` to update `desktop/releases-notes.json` and upload binaries (including macOS `arm64`/`x64`, Windows `x64`, and Linux `x86_64`/`arm64`), `.blockmap` files, and platform manifests under `desktop/` in safe pointer order (payloads first, manifests last).
    - Android direct APK: after building and signing the production APK locally, run `node --import tsx scripts/publish-android-mirror.mjs --apk <file.apk> --bucket tidehand-mobile-updates` to verify the APK, upload `android/<file>.apk` + `.sha256`, and update `policy.json` with `https://ota.tidehand.app/android/<file>.apk` and a GitHub Releases `fallbackApkUrl`.

## 2. Background Checking, Resumable Downloads, Stall Watchdog & Differential Pre-Warm

- **Cadence**: Initial background check runs 15 seconds after startup, repeating every **1 hour**, with a wake-from-sleep recheck if at least **30 minutes** have elapsed since the previous check.
- **Per-Request Idle Timeout Repair**: At backend initialization, TideHand patches `ElectronHttpExecutor.prototype.addTimeOutHandler` (`src/main/desktop/updater-idle-timeout-patch.ts`) so Electron `net.ClientRequest` streams enforce a real 60-second inactivity watchdog rather than waiting for Node's unemitted `socket` event.
- **Dual-Track Download & Breakpoint Resume (`src/main/desktop/resumable-update-downloader.ts`)**:
  - **Differential-First**: When no matching partial transfer exists and the local differential baseline is intact, `electron-updater` attempts compact `.blockmap` incremental transfer first.
  - **Resumable Breakpoint Engine**: When a matching `<updaterCacheDir>/resume-staging/<fileName>.part` + `.meta.json` exists, no differential baseline is available, or differential download fails mid-transfer, TideHand runs `ResumableUpdateDownloader` (using Electron `net.fetch` to inherit system proxy configuration) with RFC 9110 `Range`, same-origin strong-ETag `If-Range`, strict `206 Content-Range` validation, `200` truncate-and-restart protection, `416` EOF reconciliation, `statfs` free-space preflight (`remaining + 128 MiB`), low-speed self-healing reconnect (`< 4 KiB/s` over 30 s), and progress-aware retry budgets (resetting whenever bytes advance).
  - **Zero-Network Handoff to `electron-updater`**: Once the full artifact completes and passes streaming `SHA-512` verification, TideHand atomically promotes it into `<updaterCacheDir>/pending/<fileName>` with `update-info.json` and calls `downloadUpdate()` so `DownloadedUpdateHelper` verifies and hands off to Squirrel.Mac / NSIS / AppImage with zero additional network traffic.
  - **Pause, Resume, & Persistence**: Users can pause (`updates.pauseDownload`), resume (`updates.resumeDownload`), or cancel (`updates.cancelDownload`) downloads; partial bytes survive pauses, network drops, system sleep, and app restarts. Network-interrupted downloads (`pausedReason: 'network'`) auto-resume on system wake or reconnect when `autoDownload` is enabled, while explicit user pauses (`pausedByUser: true`) remain paused until resumed manually. Stale partial files for superseded versions, switched channels, or untouched files older than 7 days are pruned automatically.
- **Stall-Based Download Timeout**: Downloads use a **60-second zero-byte stall watchdog** (reset on every progress increment) with a **30-minute total ceiling**, so slow-but-steady connections complete reliably without premature aborts while hung sockets fail fast for resumable retry.
- **Differential Cache Hygiene & Pre-Warm**:
  - On startup, TideHand reconciles `<updaterCacheDir>/base-version.json` against the running app version and evicts mismatched cached installers/blockmaps left behind after manual DMG or package installs.
  - 60 seconds after startup (packaged builds with automatic downloads enabled and no in-flight update), TideHand silently pre-warms the running version's verified baseline archive from the primary mirror using resumable HTTP `Range` requests so even the first upgrade after a fresh install uses compact blockmap deltas. Any active update download immediately aborts pre-warming.

  - The updater owns cancellation through an AbortSignal across manifest, transfer, verification and commit. Native download, supersession, installation and shutdown interrupt pre-warming. Interrupted bytes can resume. Integrity failures discard invalid bytes.
  - Each real download progress event feeds the watchdog and in-memory state. Publish ordinary progress at most once per 250 ms, reusing the snapshot for remote listeners. Retry and terminal transitions publish immediately and invalidate queued progress.
  - Run lifecycle events record recent activity. With unattended installs enabled and a release staged, tray refreshes also sample blockers to preserve the 60-second quiet period for transfers, terminals and browser takeover. Installation checks current blockers again.
  - A channel switch invalidates outstanding checks, downloads, pending restart plans and baseline transfers before accepting results on the new channel. A native busy state prevents pre-warm even when it predates polling. Remote listeners receive retries immediately and the latest suppressed progress after the throttle window. Terminal states supersede pending notifications.
  - Active run counts, schedule overlap checks and outbound MCP limits use the status index. If it disappears during statement execution, retry the query without the index hint.
  - A native check reporting `isUpdateAvailable: false` invalidates the candidate even when the manifest advertises a newer version. Both primary and fallback downloads require a current, eligible channel candidate. Native busy events take precedence over scheduled and outstanding checks, including the 15-second startup check.

## 3. Safe Installation, Local Idle Drain & Install on Quit

- **Multi-Dimensional Readiness Guard**: Restarts check active BOT/Flow runs, pending approvals/inputs, mobile file transfers, model runtime downloads, active terminals, browser takeover, and macOS `/Applications` placement.
- **Local `when_idle` Drain**: When clicking **Restart & Update** while work is active, users can choose **Update when idle** (pausing new scheduled triggers and restarting automatically after a 3-second quiet window once active workloads finish) or explicitly force an immediate restart. Local desktop drains share the same coordinator as remote mobile host updates.
- **Install Automatically on Quit (`installOnQuit`)**: Enabled by default (configurable in **Settings → Updates & About**). When an update is downloaded and not skipped (`skippedVersion`) and the user quits normally (`Cmd+Q` / tray Quit) with no blocking workloads, TideHand runs bounded host shutdown (`beforeInstall`) and hands off silent installation without reopening the window, so the next launch starts on the new version. Skipping a version suppresses the sidebar badge, tray restart shortcut, `installOnQuit`, and `autoInstallOnIdle` until a higher version is released.
- **macOS Applications Folder Relocation**: If TideHand is launched from a read-only DMG or App Translocation path, both the update dialog and Settings provide a one-click **Move to Applications** action.

## 4. In-App Update UI

- **Sidebar Footer Badge**: Invisible at rest; appears quietly beside Settings only when an update is ready to install, actively downloading, paused with saved progress (`Paused XX%`), awaiting idle drain, or available (when automatic downloads are off), respecting **Skip this version** until a newer release is published.
- **Software Update Modal**: Displays version transition (`vX → vY`), localized multi-version Markdown release notes (aggregated from `releases-notes.json` across skipped versions), download progress bar with bytes/speed/ETA, **Incremental** or **Resumed** indicator, **Pause** / **Resume download** controls, L1 paused/failover rail guidance, **Skip this version**, and busy-host drain controls.
- **Tray Menu & Post-Upgrade Toast**: System tray surfaces a direct **Restart to update to vX.Y.Z** action when staged; after a successful upgrade, a dismissible one-time toast announces the new version with a **What's new** link.

## 5. Acceptance Criteria

- A 1,024-chunk baseline transfer performs zero workload queries. An interrupted transfer cannot publish a stale baseline. Each progress publication computes readiness once. With idle installation disabled, tray version reads and idle polling perform zero update readiness checks.
- Test native busy events before polling, cancellation during verification, delayed channel results, remote retry resets and disposal. A task ending five seconds before idle evaluation must block unattended installation.
- Status lookups seek by status even with large historical runs and preserve counts for duplicate filters and pending approvals.

- Ready/available/paused updates surface in the sidebar footer and tray menu without navigating into Settings; skipping hides the badge until a higher version appears.
- Slow continuous downloads (> 120 s) complete without timeout, while zero-byte stalls abort after 60 s and preserve resumable `.part` progress in `resume-staging/`.
- Pausing, network loss, mirror-to-GitHub failover, or app restart preserves partial bytes and resumes via HTTP `Range` (`206`) without resetting to 0%; responses returning `200` truncate safely and `SHA-512` mismatches discard corrupted bytes.
- Primary mirror supports `GET`/`HEAD`/`Range` 206 + `If-Range` with strict artifact allowlisting, and desktop updates fall back cleanly to GitHub Releases on mirror failure.
- Stale cache baselines are cleared on version mismatch, and 60 s pre-warm verifies SHA-512 before committing.
- Local `when_idle` drain pauses schedules and restarts cleanly once workloads settle; normal quit with `installOnQuit` silently applies ready updates when idle without relaunching.
