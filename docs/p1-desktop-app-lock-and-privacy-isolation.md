# P1-4: Desktop Whole-App Lock & Project `privacyIsolated` 7-Point Anti-Leakage Fence

> **Scope**: PR-3 (`feat/p1-desktop-lock-and-privacy-fence`)  
> **Upstream Design**: P1 Technical Design (Section 3, Section 6, Section 7)

## 1. Goals & Non-Goals

### Goals

1. **Desktop Whole-App Lock**: Authoritative Main-process lock for the TideHand Desktop client supporting macOS native `LAContext` (Touch ID, Apple Watch, and macOS login password via `.deviceOwnerAuthentication`), `systemPreferences.promptTouchID` fallback, and a cross-platform salted `scrypt` local passcode with exponential lockout backoff.
2. **Uninterrupted Background Host**: Locking the desktop client must NEVER call `host.pause()`. Scheduled runs, remote E2EE Relay connections, mobile clients, external IM channels, and active BOT/Flow runs continue executing uninterrupted in the background.
3. **Zero Cold-Start Keychain Prompt Invariant**: Never call Electron `safeStorage` during cold start or when App Lock is disabled. Passcode credentials are stored as salted `scryptSync` digests in `<userData>/app-lock.secret.json` (`0o600`), and lock configuration in `<userData>/app-lock.config.json` (`0o600`).
4. **Project-Level `privacyIsolated` 7-Point Anti-Leakage Fence**: Provide a fail-closed, Owner-only isolation boundary for sensitive Projects (enabled by default on the `personal-ops-v1` `journal` focus mode) that blocks all 7 cross-BOT, global memory, global profile, session-history, unscoped 1:1 mount, global search, and dual-path family sharing leakage vectors.

### Non-Goals (Deferred to P2)

- Per-project secondary hiding and independent per-project unlock passwords.
- New remote RPC protocol actions (`appLock.*` is strictly client-local via `LOCAL_ALWAYS_PREFIXES`, and `privacyIsolated` reuses existing `projects.create` / `projects.update`).

---

## 2. Desktop Whole-App Lock Architecture

### 2.1 Storage & Cryptography

- **Config (`<userData>/app-lock.config.json`, `0o600`)**:
  - `enabled: boolean`
  - `timeout: 'off' | 'immediate' | '1m' | '5m' | '15m'`
  - `lockOnScreenLock: boolean`
  - `lockOnSuspend: boolean`
- **Passcode Secret (`<userData>/app-lock.secret.json`, `0o600`)**:
  - Salted `crypto.scryptSync(passcode, salt, 64, { N: 16384, r: 8, p: 1 })` with 16-byte random salt.
  - Constant-time comparison via `crypto.timingSafeEqual`.
  - Passcode length: 6–128 characters.
  - Exponential backoff starting on the 5th consecutive failed passcode attempt: `5s -> 15s -> 60s -> 300s`. Cleared upon any successful unlock.
  - Zero `safeStorage` invocations anywhere in the App Lock lifecycle.

### 2.2 Authentication Backends

1. **macOS Native `LAContext`**: Extended `native/macos-permissions/macos_permissions.mm` (`canEvaluateSystemAuth`, `evaluateSystemAuth`) using `LocalAuthentication.framework` with `LAPolicyDeviceOwnerAuthentication` (seamlessly covering Touch ID, Apple Watch, and macOS login password).
2. **Electron Fallback**: When the native addon is unavailable or lacks `evaluateSystemAuth`, falls back to `systemPreferences.promptTouchID(reason)` if `systemPreferences.canPromptTouchID()` is true.
3. **Cross-Platform Passcode**: Always available on macOS (clamshell / external keyboard), Windows, and Linux. Enabling App Lock requires at least one credential (system auth/Touch ID or local passcode); clearing the local passcode while App Lock is enabled without system auth is rejected (`APP_LOCK_CREDENTIAL_REQUIRED`).

### 2.3 Local-Only IPC Contract (`appLock.*`)

Added `'appLock.'` to `LOCAL_ALWAYS_PREFIXES` in `src/shared/local-host-actions.ts`:

- `appLock.getState`
- `appLock.configure`
- `appLock.setPasscode`
- `appLock.clearPasscode`
- `appLock.lockNow`
- `appLock.unlockBiometric`
- `appLock.unlockPasscode`

### 2.4 All 7 Desktop Surface Gates While Locked

1. **Main IPC Hard Gate (`src/main/index.ts`)**: `tidehand:invoke` rejects all actions with `{ ok: false, error: { code: 'APP_LOCKED' } }` except the explicit allowlist:
   - `appLock.getState`
   - `appLock.unlockBiometric`
   - `appLock.unlockPasscode`
   - `window.control`
   - `appearance.getSnapshot`
   - `desktop.platformCapabilities`
2. **All Primary Windows**: Broadcasts `appLock` state over `tidehand:changed`, enables `win.setContentProtection(true)` on every primary window (restored to `false` on unlock), immediately stops active Read Aloud (`SpeechTts`) playback, disables global renderer keyboard shortcuts (`Cmd+K`, `Cmd+N`, `Cmd+I`, host switching) while locked, and unmounts the entire main workspace DOM in `App.tsx` to render a calm L3 `DesktopAppLockScreen` (Clasp Tide vector mark, biometric/system auth CTA, passcode fallback, lockout countdown).
3. **Auxiliary Overlays & Global Shortcuts**: Immediately hides and suppresses Top Status Island (`#overlay/island`) and Quick Mini Dock (`#overlay/mini-dock`), and blocks `summonQuickDock` / `toggleStatusIsland` global shortcuts while locked.
4. **Browser Dock**: Calls `host.closeBrowserDock()` immediately on lock so native `WebContentsView` surfaces cannot float above the lock screen.
5. **Deep Links, DevTools & Menu**: Defers `openDeepLink` / `openPath` navigation until unlocked, closes open DevTools on lock and blocks `toggleDevTools` menu activation while locked, and adds a `"Lock TideHand"` (`CmdOrCtrl+Alt+L`) App menu item.
6. **OS Desktop Notification Redaction**: Redacts OS notification title/body previews to a generic locked placeholder while locked.
7. **Automatic Lock Triggers**: Listens to `powerMonitor` (`lock-screen`, `suspend`) and polls `powerMonitor.getSystemIdleTime()` on a 5-second `unref()` interval when `timeout` > 0; starts locked on boot when `enabled` is true.

---

## 3. Project-Level `privacyIsolated` 7-Point Anti-Leakage Fence

### 3.1 Model & Ownership Rules

- Added `privacyIsolated?: boolean` to `ProjectRecord`, `ProjectManifestV1` (persisted by `sanitizeManifest`), `ScenarioPackFocusMode`, and `ScenarioPackFocusModeSummary`.
- Set `privacyIsolated: true` on `personal-ops-v1` -> `journal` focus mode. `createProject` defaults `privacyIsolated: true` from the chosen focus mode unless explicitly overridden by the Owner.
- `updateProject` enforces an **Owner-only** guard on `privacyIsolated` (non-owner `manage` collaborators receive `FORBIDDEN`).
- Toggling `privacyIsolated: false -> true` on an already-shared project rejects with `PROJECT_PRIVACY_ISOLATED_HAS_ACTIVE_SHARES` unless the Owner explicitly passes `revokeExistingShares: true` (revoking all non-owner grants on that project) or `confirmKeepExistingShares: true`.

### 3.2 Seven Mandatory Anti-Leakage Fences

| #   | Vector                                        | Implementation & Fail-Closed Behavior                                                                                                                                                                                                                                                                                                                                                                                            |
| --- | --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **BOT Memory Reviews & Idle Flush**           | `memory-reviews.ts` (`resolveEffectiveSessionIds` and `turns`) excludes all sessions belonging to `privacyIsolated` projects; `domains/index.ts` (`onTurnSettled`) skips `maybeTriggerEventReview` and `scheduleIdleFlush` for isolated project sessions.                                                                                                                                                                        |
| 2   | **In-Turn BOT Memory Write Tools**            | `register-tools.ts` omits `propose_memory` and `forget_memory` when the active run belongs to a `privacyIsolated` project; `tools/memory-tools.ts` also fails closed with `TOOL_NOT_AVAILABLE`. Local `.tidehand/memory/` tools (`project_memory_read`/`write`/`propose`) remain available inside the project.                                                                                                                   |
| 3   | **Global User Profile Writes**                | `settings-tools/mutations.ts` fails closed with `PRIVACY_ISOLATED_PROJECT` when `app_settings_update({ section: 'user_profile' })` is invoked inside a `privacyIsolated` project run.                                                                                                                                                                                                                                            |
| 4   | **Cross-Session History Search & Read**       | `bots/session-history.ts` (`searchBotSessionHistory`, `readBotSessionHistory`, `searchBotConversationMessages`), `bots.ts` (`conversations.search`), and `tools/memory-tools.ts` thread `activeProjectId`; sessions belonging to a `privacyIsolated` project are visible ONLY when `callerActiveProjectId === session.projectId`.                                                                                                |
| 5   | **Unscoped 1:1 BOT Secondary Project Mounts** | `policy/project-scope.ts` (`findAllProjectsForExecutor(..., { excludePrivacyIsolated: true })`) filters out `privacyIsolated` projects at all 4 unscoped 1:1 BOT surfaces: `workspace-scope.ts` (`secondaryWorkspaces`), `projects/decorate.ts` (`<linked_projects>`), `projects/memory-tools.ts` (`project_memory_read`), and `projects/search-tool.ts` (`project_search`).                                                     |
| 6   | **Global `Cmd+K` Search**                     | `domains/global-search.ts` defaults `includePrivacyIsolated: false`, excluding files, FTS hits, BOT sessions, messages, and group messages belonging to `privacyIsolated` projects (unless matching `activeProjectId`), while preserving in-project `projects.search` and project title navigation.                                                                                                                              |
| 7   | **Dual-Path Remote Family Sharing Fence**     | Enforced via shared `assertPrivacyIsolatedSharingAllowed()` in BOTH `projects/remote-admin-handlers.ts` (`projects.sharing.update`) AND `remote/service.ts` (`remote.savePrincipal` and `remote.decidePairing` with `newPrincipal`), blocking any non-`'none'` grant or non-`'none'` `defaultMode` without explicit exclusion (`PROJECT_PRIVACY_ISOLATED_SHARING_BLOCKED`) unless `confirmSharePrivacyIsolated: true` is passed. |

---

## 4. Failure Handling & Acceptance Criteria

- **App Lock**:
  - Invalid passcode returns `APP_LOCK_INVALID_PASSCODE` with attempt/lockout metadata; rate-limited attempts return `APP_LOCK_RATE_LIMITED`.
  - Cancelled biometric auth keeps the app locked cleanly without crashing or dropping passcode fallback.
  - Zero `safeStorage` calls occur on disabled startup or during passcode hashing/verification.
  - Main IPC rejects non-allowlisted actions with `APP_LOCKED`; background host stays awake and serves remote clients/schedules.
- **Privacy Isolation**:
  - Creating a `personal-ops-v1` project in `journal` focus mode defaults `privacyIsolated: true`.
  - Automated tests verify all 7 fences independently and confirm zero leakage across memory reviews, `propose_memory`/`forget_memory`, `user_profile`, session history, unscoped 1:1 mounts, global search, and both remote sharing endpoints.
