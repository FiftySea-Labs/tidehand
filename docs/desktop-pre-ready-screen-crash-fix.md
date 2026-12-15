# Desktop Pre-Ready `screen` Crash Fix & Bootstrap Fatal Guard

## Background

After upgrading macOS TideHand Desktop from `main` (containing PR #397, commit `1723462b`), launching the app left the process running in the Dock with **zero BrowserWindows**, **zero Renderer processes**, and **zero log entries** written to `logs/app-*.ndjson`.

### Root Cause

1. **Pre-ready Electron `screen` access in top-level bootstrap**:
   - `src/main/index.ts` creates `const workbench = createDesktopWorkbenchBridges(...)` synchronously at module evaluation time—**before** `app.requestSingleInstanceLock()` and `app.whenReady()`.
   - `createDesktopWorkbenchBridges()` (`src/main/desktop/workbench-bridges.ts`) synchronously constructs `new OverlayWindowsController(...)`.
   - `OverlayWindowsController`'s constructor (`src/main/desktop/overlay-windows.ts`) called `this.attachDisplayListeners()`, which invoked `screen.on('display-metrics-changed' | 'display-added' | 'display-removed', ...)`.
   - In Electron (verified on Electron 45.7.0), calling `screen.on(...)` before the `app` `ready` event throws synchronously:
     `Error: The 'screen' module can't be used before the app 'ready' event`.
2. **Silent zero-window zombie amplification**:
   - `process.on('uncaughtException', ...)` was already registered earlier in `src/main/index.ts`, suppressing Electron's default error dialog and process exit.
   - Because the file logger (`createDesktopHost()`) and `startAttempts` had not initialized yet, `processLog.fatal(...)` wrote only to `stderr` (`/dev/null` when launched from Finder/Dock), leaving no on-disk trace.
   - Top-level execution aborted before `app.requestSingleInstanceLock()` and `app.whenReady().then(() => startDesktopApp())`, so Electron entered its native `NSApplication` runloop permanently without creating any window or tray.

## Design & Contracts

### 1. Ready-Safe Overlay Lifecycle (`src/main/desktop/overlay-windows.ts`, `src/main/desktop/workbench-bridges.ts`)

- Remove `this.attachDisplayListeners()` from `OverlayWindowsController.constructor` so construction never touches ready-gated Electron modules (`screen`, `BrowserWindow`).
- Add an idempotent `start(): void` method on `OverlayWindowsController` and invoke it from `workbench.startOverlays()` (called inside `startDesktopApp()` after `app.whenReady()`).
- Guard `attachDisplayListeners()` and `detachDisplayListeners()` with `app.isReady()` (when `app.isReady` is a function) and idempotent listener tracking; also invoke `this.attachDisplayListeners()` opportunistically inside `ensureIslandWindow()` so standalone callers after `ready` still stay protected.
- Allow injecting an optional `screenApi` / `isAppReady` dependency override (defaulting to Electron's `screen` and `() => (typeof app?.isReady === 'function' ? app.isReady() : true)`) for deterministic unit testing of pre-ready guards.

### 2. Early Bootstrap Fatal Error Guard (`src/main/desktop/bootstrap-fatal.ts`, `src/main/index.ts`)

- Introduce `handleMainBootstrapFatalError()` in `src/main/desktop/bootstrap-fatal.ts` invoked from `process.on('uncaughtException')` **only when `host` has not initialized yet** (early pre-host startup failure):
  - Guard against re-entrancy so cascading errors cannot loop.
  - Synchronously append a redacted NDJSON record (`ts`, `iso`, `level: 'fatal'`, `scope: 'bootstrap'`, `errRef: 'process/BOOTSTRAP_UNCAUGHT_EXCEPTION'`, sanitized message & stack) to `<userDataDir>/logs/bootstrap-fatal.ndjson` (`0o600`).
  - Surface a concise native error dialog via `dialog.showErrorBox(...)` (which Electron explicitly permits before `app` `ready`) unless suppressed via `TIDEHAND_NO_ERROR_DIALOG=1`.
  - Exit cleanly with non-zero status (`app.exit(1)`) so TideHand never hangs silently as a zero-window process.
- Keep post-host runtime `uncaughtException` handling unchanged (log + telemetry + `startAttempts.markFailed` without abruptly killing active sessions).

## Failure Handling & Impact

- No change to user-facing capabilities, permissions, settings, or System Skills.
- Existing user workspace data (`workspace.sqlite`, `window-bounds-v1.json`) is unaffected.
- Display metric changes on multi-monitor / notch displays continue to resize visible Status Island windows cleanly once `startOverlays()` runs after `app.whenReady()`.

## Acceptance Criteria

1. Constructing `OverlayWindowsController` when `isAppReady()` is `false` (and `screen.on` throws Electron's pre-ready error) succeeds with zero exceptions and defers display listener registration.
2. Calling `overlayController.start()` once `isAppReady()` becomes `true` attaches `display-metrics-changed`, `display-added`, and `display-removed` exactly once, and `dispose()` detaches all three cleanly (and never throws if called while not ready).
3. `handleMainBootstrapFatalError()` persists a redacted NDJSON entry to `logs/bootstrap-fatal.ndjson`, invokes the error box and exit callbacks once (ignoring re-entrant calls), and redacts sensitive tokens/paths.
4. `pnpm check` and `pnpm build:desktop` pass with zero errors.
5. Real packaged macOS Electron cold start reaches `startDesktopApp()`, creates and displays the main window, spawns the Renderer process, and records healthy startup logs.
