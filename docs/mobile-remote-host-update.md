# Mobile Remote Host App Update (`host-update-v1`)

## 1. Overview & Product Scope

Allow the paired **Owner** of a TideHand Desktop Host to inspect host app update status, check for updates, download updates, and safely trigger an update restart directly from the TideHand Mobile app — over both direct (LAN / Overlay) and zero-knowledge Relay links — without interrupting active conversations, scheduled runs, file transfers, or runtime downloads.

### Confirmed Scope (Phase 1)

1. **Client surface**: Mobile app first (`apps/mobile/`). Protocol actions use a dedicated `hostUpdates.*` namespace (separate from client-local `updates.*` in `src/shared/local-host-actions.ts`), keeping the wire protocol natively compatible with Desktop Remote Mode (`remote-desktop`) in a future phase.
2. **Busy-host restart policy**: Default to graceful **drain-and-restart (`when_idle`)** — pausing new scheduled task triggers while waiting for active workloads to finish naturally — with an explicit, high-warning two-step **force restart (`now`, `confirmForce: true`)** fallback for stuck tasks.
3. **Remote operation scope**: View version & release notes, check for updates, download update, install & restart (auto-chaining download → install when needed), and cancel pending drain restart. Release channel (`stable`/`beta`) and unattended idle auto-install preferences remain host-local.
4. **Access control**: Strictly **Owner-only** (`isOwner === true`). Non-owner / shared-bot / family / viewer clients never see the UI entry, never receive host update push events, and are hard-rejected by the Host RPC ACL gateway with `ACL_FORBIDDEN`.

---

## 2. Design Rationale & Pattern Evaluation

The design combines proven operational remote-update patterns tailored to TideHand's E2EE desktop-host architecture:

- **Optimistic version locking & delayed apply**:
  - Carry `expectedVersion` on install requests (`UPDATE_VERSION_CHANGED` if a newer release supersedes the previewed one).
  - Return `{ accepted: true, phase: 'restarting' }` before a `400 ms` grace delay so the remote caller receives confirmation cleanly before the host exits.
  - Perform fail-closed activity checks and verify observed `hostVersion` after reconnect.
- **Capability-gated drain & restart coordination**:
  - Gate all actions behind negotiated capability `host-update-v1` and Owner-only ACL, so legacy hosts degrade cleanly to read-only version display.
  - Support `when_idle` drain + `cancelPendingRestart` with itemized `waitingReasons`, pausing new scheduled runs (`scheduler.pause()`) during drain (and restoring via `scheduler.resume()` on cancel/failure) so recurring jobs never starve an update restart.
  - Broadcast `host.restarting` on `host:status` prior to shutdown so clients show a calm restarting transition state instead of an unexpected disconnect error.
- **TideHand Native Foundation**:
  - Reuses `createUpdateService` (`src/main/desktop/updater.ts`), `electron-updater` adapter (`src/main/desktop/electron-updater-adapter.ts`), and macOS Squirrel.Mac ShipIt handover & cold-start failure reconciliation (`src/main/desktop/update-install-guard.ts`).

---

## 3. Architecture & Protocol Contract (`host-update-v1`)

### 3.1 Capability Negotiation

- Constant: `HOST_UPDATE_CAPABILITY = 'host-update-v1'` in `@tidehand/remote-protocol`.
- Advertised by Desktop Host (`src/main/remote/gateway.ts`) and Mobile (`apps/mobile/src/transport/connectHost.ts`).
- **Legacy host compatibility**: When connected to an older host that does not advertise `host-update-v1`, Mobile omits remote update controls and preserves read-only version display with zero errors.

### 3.2 RPC Actions (`REMOTE_ACTION_SPECS` + `OWNER_ONLY_ROLE`)

All actions require negotiated capability `host-update-v1` and Owner ACL (`OWNER_ONLY_ROLE` in `src/main/remote/acl/rpc-policies.ts`):

| Action                             | Kind                 | Timeout     | Purpose                                                                                                                                |
| ---------------------------------- | -------------------- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `hostUpdates.getState`             | `read` (coalescable) | default     | Fetch sanitized `RemoteHostUpdateState` snapshot                                                                                       |
| `hostUpdates.check`                | `write`              | `95_000 ms` | Trigger host update check and return updated snapshot                                                                                  |
| `hostUpdates.download`             | `write`              | `30_000 ms` | Start (or resume / join single-flight) background download; returns immediately once started; progress streams via `host.update_state` |
| `hostUpdates.pauseDownload`        | `write`              | default     | Pause an active host update download while preserving resumable `.part` bytes on disk                                                  |
| `hostUpdates.resumeDownload`       | `write`              | `30_000 ms` | Resume a paused host update download from its saved breakpoint                                                                         |
| `hostUpdates.install`              | `write`              | `30_000 ms` | Request install & restart (`{ expectedVersion, mode: 'when_idle' \| 'now', confirmForce?: boolean }`)                                  |
| `hostUpdates.cancelPendingRestart` | `write`              | default     | Cancel a queued `when_idle` drain (or download-then-install chain) and resume paused schedules                                         |

### 3.3 Snapshot Schema (`RemoteHostUpdateState`)

```ts
export type HostUpdateUnsupportedReason =
  | 'dev_build'
  | 'unsigned_build'
  | 'move_to_applications_required'
  | 'package_manager_managed'
  | 'unsupported_platform';

export type HostUpdateBlockerReason =
  | 'active_runs'
  | 'active_file_transfers'
  | 'runtime_download'
  | 'active_terminals'
  | 'browser_takeover'
  | 'remote_interactive_session'
  | 'updater_busy'
  | 'move_to_applications_required';

export type HostUpdateRestartMode = 'when_idle' | 'now';

export interface RemoteHostUpdatePendingRestart {
  mode: HostUpdateRestartMode;
  targetVersion: string;
  phase: 'downloading' | 'draining' | 'restarting';
  requestedByDeviceName?: string;
  requestedAt: number;
  restartingStartedAt?: number;
  waitingReasons: HostUpdateBlockerReason[];
}

export interface RemoteHostUpdateOutcome {
  kind: 'succeeded' | 'failed';
  fromVersion?: string;
  targetVersion: string;
  errorCode?: string;
  at: number;
}
```

`RemoteHostUpdateState` contains:

- `currentVersion`, `platform`, `channel`, `status` (`UpdateStatusKind`), `nativeSupported`, `unsupportedReason?`
- `availableRelease?`, `downloadedRelease?` (version, publishedAt, truncated notes ≤ 2000 chars, https releaseUrl)
- `downloadProgress?` (`percent`, `transferredBytes`, `totalBytes`, `bytesPerSecond`)
- `lastCheckedAt?`, `errorCode?`, `previousFailedVersion?`
- `readiness`: `{ safeToRestart, reasons, activeRunCount, activeFileTransferCount, activeRuntimeDownloadCount, activeTerminalCount, browserTakeoverActive }`
- `pendingRestart?: RemoteHostUpdatePendingRestart`
- `lastOutcome?: RemoteHostUpdateOutcome`

### 3.4 Owner-Only Push Events on `host:status`

Two event types are emitted on existing topic `host:status` and filtered strictly to `isOwnerPolicy(policy)` subscribers in `src/main/remote/event-bus.ts`:

1. `host.update_state`: Sanitized `RemoteHostUpdateState` snapshot, throttled (~500 ms or ≥ 2% download delta; immediate on status / `pendingRestart` transitions).
2. `host.restarting`: `{ fromVersion, targetVersion, requestedByDeviceName?, startedAt }` emitted right before the 400 ms pre-shutdown grace delay.

---

## 4. Graceful Drain & Restart Coordination (`HostUpdateDrainCoordinator`)

Implemented in `src/main/desktop/host-update-drain.ts`:

1. **Workload readiness detection (`src/main/desktop/update-readiness.ts`)**:
   - Active runs (`countUpdateBlockingRuns`: BOT turns, group chats, Flow DAG runs, scheduled `schedule`/`schedule_trial` runs, `waiting_approval`, `waiting_input`, `cancelling`).
   - Active remote file transfers (`activeFileTransferCount`).
   - Active model/dictation/speech runtime downloads (`activeRuntimeDownloadCount`).
   - Active interactive agent PTY terminals (`activeTerminalCount`).
   - Active browser human takeover (`browserTakeoverActive`).
   - Hard installation blockers (`move_to_applications_required`, `dev_build`, `unsigned_build`, `package_manager_managed`, `unsupported_platform`).
   - Fail-closed: if readiness inspection throws, treat host as busy (`active_runs`).
2. **`hostUpdates.install` state transitions**:
   - Rejects if `!nativeSupported` (`UPDATE_INSTALL_UNSUPPORTED`), `move_to_applications_required` (`UPDATE_MOVE_TO_APPLICATIONS_REQUIRED`), or `status === 'installing'` (`UPDATE_ALREADY_RESTARTING`).
   - Validates `expectedVersion` against `downloadedRelease?.version ?? availableRelease?.version`; mismatches reject with `UPDATE_VERSION_CHANGED`.
   - If `mode === 'now'` while busy and `confirmForce !== true`, rejects with `UPDATE_FORCE_CONFIRM_REQUIRED`.
   - If the target release is not yet downloaded (`status === 'available'` or retryable download error with matching release), records `pendingRestart` with `phase: 'downloading'` and triggers `downloadAvailableUpdate()`; once download reaches `downloaded`, automatically advances to `draining` or `restarting`.
   - If `downloaded` and `mode === 'when_idle'` and `!readiness.safeToRestart`:
     - Enters `phase: 'draining'` and invokes `pauseScheduler()` to prevent new scheduled jobs from starting.
     - Polls readiness every `2_500 ms`; once `safeToRestart === true` continuously for a `3_000 ms` quiet window, re-verifies readiness, broadcasts `host.restarting`, waits `400 ms`, and calls `installAndRestart({ force: false })`.
   - If `downloaded` and (`readiness.safeToRestart` or (`mode === 'now' && confirmForce === true`)):
     - Enters `phase: 'restarting'`, broadcasts `host.restarting`, returns `{ accepted: true, phase: 'restarting', targetVersion }`, and after `400 ms` calls `installAndRestart({ force: mode === 'now' })`.
   - `cancelPendingRestart`: clears timers, clears `pendingRestart`, calls `resumeScheduler()`, and broadcasts updated state. Rejects with `UPDATE_ALREADY_RESTARTING` once `installing` has begun.
3. **Cold-start outcome reconciliation (`src/main/desktop/update-install-guard.ts`)**:
   - `reconcilePreviousUpdateInstall` now returns both failure outcomes (`failedVersion`, `autoInstallSuppressed`) and success outcomes (`succeededUpgrade: { fromVersion, targetVersion, completedAt }`) when `currentVersion` advances past `record.fromVersion`.

---

## 5. Unsupported / Non-Standard Host Detection

| Host Environment                                         | `nativeSupported` | `unsupportedReason`             | Mobile UX                                                                    |
| -------------------------------------------------------- | ----------------- | ------------------------------- | ---------------------------------------------------------------------------- |
| Unpackaged dev build (`!app.isPackaged`)                 | `false`           | `dev_build`                     | Show version/notes; explain local dev build must be updated manually         |
| macOS outside `/Applications` (DMG / Downloads)          | `true` (blocked)  | `move_to_applications_required` | Show version/notes; prompt user to move TideHand into `/Applications` on Mac |
| macOS unsigned / ad-hoc signed bundle                    | `false`           | `unsigned_build`                | Cached check via `codesign -dv`; explain unsigned build cannot auto-update   |
| Nix (`/nix/store/`) / Linux non-AppImage / Homebrew Cask | `false`           | `package_manager_managed`       | Show version/notes; instruct updating via package manager or desktop         |
| Other unsupported platform                               | `false`           | `unsupported_platform`          | Read-only version display                                                    |

---

## 6. Mobile Client Experience & Reconnect Verification

1. **State Store (`apps/mobile/src/features/updates/hostUpdateStore.ts`)**:
   - Per-host store holding live `RemoteHostUpdateState` and an active `pendingRestartTracker` (`hostId`, `fromVersion`, `targetVersion`, `startedAt`, `deadlineAt = startedAt + 180_000`).
   - On `host.restarting` (or `install` returning `phase: 'restarting'`), arms `pendingRestartTracker`.
   - While `pendingRestartTracker` is active and the host socket closes/reconnects, Mobile renders a calm **"Updating & restarting host (vX → vY)..."** transition state rather than an alarming red offline error.
   - On reconnect (`session.ready` with `hostSummary.hostVersion`):
     - If `compareRemoteVersion(newVersion, targetVersion) >= 0` or `compareRemoteVersion(newVersion, fromVersion) > 0`: clears tracker, shows unified Toast ("Host updated to vY"), refreshes host overview & update state.
     - If `newVersion === fromVersion`: refreshes `hostUpdates.getState` to inspect `lastOutcome` / `previousFailedVersion` and shows an actionable failure Toast ("Host update did not take effect — still running vX").
     - If 180 s elapses without reconnect: transitions to timeout state with guidance to check the host computer.
2. **Mobile UI Surfaces (AGENTS.md compliant — zero nested cards)**:
   - **Primary entry (`Settings -> Host`, `HostSectionContent.tsx`)**:
     - `HostOverviewCard`: Owner taps `app_update_ready` row to focus/open the Host Update section (instead of static "Manage on Desktop" hint when `host-update-v1` is negotiated).
     - `HostUpdateSection`: Rendered only when `isOwnerAcl(effectiveAcl) && hostCapabilities.has('host-update-v1')`. Displays version, check button, available release + notes preview, live progress bar during download, readiness blocker summary, draining indicator + "Cancel scheduled restart", two-step confirmation dialogs (drain default + explicit force-restart confirmation when busy), restarting transition banner, and unsupported-host notice.
   - **Secondary entry (`Settings -> Updates & About`, `UpdatesSectionContent.tsx`)**:
     - For Owners connected to a `host-update-v1` host, the existing "Connected Host Version" row displays concise status (e.g., `v0.1.24 · Update v0.1.25`) and navigates directly to `/settings/host`.

---

## 7. Security, Audit & Failure Handling

- **Audit trail**: `src/main/remote/audit.ts` adds `host_update.checked`, `host_update.downloaded`, `host_update.install_requested`, and `host_update.drain_cancelled` (sanitized, no paths/secrets).
- **Transport parity**: Identical E2EE + `RemoteGateway` + ACL enforcement across LAN, Overlay, and Relay transports.
- **Download drop / phone sleep**: Host download runs independently of phone screen/connection; reconnecting restores live progress or `downloaded` ready state automatically.

---

## 8. Acceptance Criteria

- **AC-RHU-1 (Owner-only isolation)**: Non-owner principals receive `ACL_FORBIDDEN` on all `hostUpdates.*` RPCs, never receive `host.update_state` / `host.restarting` topic events, and see no remote host update controls on Mobile.
- **AC-RHU-2 (Legacy compatibility)**: Connecting Mobile to a host without `host-update-v1` hides remote host update controls cleanly without RPC errors.
- **AC-RHU-3 (Optimistic lock & pre-quit ACK)**: `hostUpdates.install` rejects mismatched `expectedVersion` with `UPDATE_VERSION_CHANGED`, broadcasts `host.restarting` before exiting, and delays `beforeInstall`/`quitAndInstall` by 400 ms so the caller receives `{ accepted: true }`.
- **AC-RHU-4 (Graceful drain & scheduler pause)**: Requesting `when_idle` while runs, transfers, runtime downloads, terminals, or browser takeover are active enters `draining`, pauses `scheduler`, waits until all blockers clear for the quiet window, and then restarts; `cancelPendingRestart` aborts the drain and calls `scheduler.resume()`.
- **AC-RHU-5 (Force restart safety gate)**: `mode: 'now'` while busy rejects unless `confirmForce: true`, and still hard-blocks on `move_to_applications_required` or `!nativeSupported`.
- **AC-RHU-6 (Unsupported host diagnostics)**: Unpackaged dev builds, unsigned macOS builds, non-`/Applications` macOS runs, and package-manager installs report structured `unsupportedReason` and disable remote install cleanly.
- **AC-RHU-7 (Reconnect verification & timeout)**: Mobile suppresses offline alarms during expected update restart, confirms upgrade success when `hostVersion` advances on reconnect, surfaces host-reconciled failure if version stays unchanged, and flags timeout after 180 s.
- **AC-RHU-8 (System skills & gates)**: `resources/system-skills/`, `_versions/`, and `product-catalog.ts` stay synced; `pnpm check:system-skills`, `pnpm lint`, `pnpm typecheck`, `pnpm check:i18n`, `pnpm test`, and `pnpm test:mobile` all pass.
