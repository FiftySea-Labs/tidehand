# Built-in Browser CDP Deadlock & Timeout Resilience

## 1. Background & Incident Summary

In production unattended scheduled runs (TideHand Desktop v0.1.23), calling `browser_screenshot({ fullPage: true })` against a background/parked Electron `WebContentsView` followed by `browser_read` triggered a 45-minute turn stall (`MODEL_TURN_STALL_TIMEOUT` / `EXECUTION_UNKNOWN`) and permanently deadlocked the profile's `BrowserLaneManager` lane until desktop restart.

### Root Cause Chain

1. **Parked invisible `WebContentsView` screenshot stall**: Unattended runs host browser tabs inside a hidden `parkingWindow` (`show: false`) with `view.setVisible(false)`. When Playwright sends CDP `Page.captureScreenshot` (especially with `captureBeyondViewport: true` for `fullPage: true`), Chromium's compositor can wait indefinitely for a frame that is never produced on an invisible `WebContentsView`. Playwright aborts client-side after `ACTION_TIMEOUT_MS` (`10s`), but the in-flight Electron `webContents.debugger.sendCommand` promise remains unresolved.
2. **Head-of-line blocking in Electron CDP relay**: `connectCdpClient` in `src/main/browser/electron-views.ts` chained every incoming CDP WebSocket message onto a single serial promise queue (`queue = queue.then(...)`) with no per-command timeout. One hung `Page.captureScreenshot` permanently blocked all subsequent CDP commands (`Runtime.evaluate`, `Target.*`, etc.) across the entire WebSocket connection.
3. **Unbounded `page.evaluate()` and non-abortable lane execution**: Playwright's `page.setDefaultTimeout()` does not apply to `page.evaluate()`. `executeBrowserRead`, `executeBrowserSnapshot`, `executeBrowserEvaluate`, `executeBrowserNavigate`, and `probeVisibleSensitiveForms` all awaited `page.evaluate()` without a timeout. In addition, `BrowserLaneManager.runInLane()` only checked `AbortSignal` while waiting in the queue — once `fn()` started, neither an execution timeout nor `ctx.signal` abort could reject or release the lane.
4. **Stuck profile lane after abort**: Because `fn()` never settled even after `TurnStallWatchdog` aborted the run after 45 minutes, `finally { release() }` never executed, leaving the profile lane permanently locked (`BROWSER_LANE_BUSY` on all subsequent browser calls).

## 2. Requirements & Design Contracts

### 2.1 Electron CDP Relay (`src/main/browser/electron-views.ts`)

- **No WebSocket-wide head-of-line blocking**:
  - Dispatch `sessionId`-scoped CDP commands without awaiting prior `webContents.debugger.sendCommand(...)` completions in a global WebSocket serial queue.
  - Perform synchronous routing (`sessions.get`, `touch`, `ensureDebugger`, `frameId` rewriting) and invoke `wc.debugger.sendCommand(...)` immediately in message arrival order so Chromium's DevTools agent preserves wire order while slow/hung commands never block unrelated commands.
- **Per-command CDP timeout**:
  - Bound every `webContents.debugger.sendCommand(...)` call with a timeout (`DEFAULT_CDP_COMMAND_TIMEOUT_MS = 25_000`, `DEFAULT_CDP_CAPTURE_TIMEOUT_MS = 8_000` for `Page.captureScreenshot`, configurable via `createElectronBrowserController` options for tests).
  - On timeout, log a structured warning (`browser:cdp`) and reply immediately with a CDP JSON-RPC error (`code: -32000`) so Playwright rejects cleanly.
  - Bound `Target.detachFromTarget` native detach calls (`2_000ms`) so detach never stalls the relay.
- **Parked `WebContentsView` screenshot resilience**:
  - When `Page.captureScreenshot` targets a `parked` view (`entry.hostMode === 'parked'`), temporarily mark the child view visible (`setVisible(true)`, ref-counted across concurrent captures; `parkingWindow` remains `show: false` so nothing flashes on screen) and disable background throttling for the duration of the capture, restoring `setVisible(false)` in `finally` if the entry is still parked.
  - If `Page.captureScreenshot` times out or fails on a `parked` view, attempt a bounded `webContents.capturePage()` fallback (`2_000ms` timeout) and return a base64 PNG/JPEG payload when non-empty; otherwise return a deterministic CDP error well before Playwright's 10s client timeout.

### 2.2 Driver Timeout Guards (`src/main/browser/driver/`)

- Introduce shared timeout helpers (`withTimeout`, `BrowserTimeoutError`) in `src/main/browser/driver/timeout.ts` with unref'd timers and guaranteed cleanup.
- Define explicit bounds in `src/main/browser/driver/session-types.ts`:
  - `EVAL_TIMEOUT_MS = 15_000`
  - `PROBE_TIMEOUT_MS = 5_000`
  - `PDF_TIMEOUT_MS = 25_000`
  - `TOOL_EXECUTION_TIMEOUT_MS = 30_000`
  - `NAV_TOOL_EXECUTION_TIMEOUT_MS = 35_000`
  - `SESSION_CLOSE_TIMEOUT_MS = 2_000`
- Apply bounded timeouts to all unguarded Playwright/CDP calls:
  - `executeBrowserRead`, `executeBrowserSnapshot`, `executeBrowserNavigate`, `executeBrowserEvaluate`, and `executeBrowserRunScript` (`snapshot`/`read` helpers): guard `page.evaluate(...)` with `EVAL_TIMEOUT_MS`, throwing structured `HostError('BROWSER_ACTION_FAILED', { action, reason, timedOut: true })` on timeout.
  - `probeVisibleSensitiveForms`: guard `page.evaluate(...)` with `PROBE_TIMEOUT_MS`, falling back cleanly to `{ hasVisiblePasswordInput: false, hasVisiblePaymentInput: false }` on timeout.
  - `executeBrowserExportPdf`: guard `cdp.send('Page.printToPDF', ...)` with `PDF_TIMEOUT_MS`.
  - `executeBrowserScreenshot`: when `fullPage: true` fails with a timeout, attempt one bounded viewport fallback (`fullPage: false`, `timeout: 5_000`, returning `fullPageFallback: true`); if screenshot still fails, throw `HostError('BROWSER_ACTION_FAILED', { action: 'screenshot', reason })` instead of raw Playwright errors.

### 2.3 Abort-Safe & Timeout-Bounded Lane Coordinator (`src/main/browser/lanes.ts`)

- Extend `BrowserLaneManager.runInLane()` with an optional options object (`queueWaitMs`, `executionTimeoutMs`, `onExecutionTimeout`, `onAbort`) while preserving backward compatibility with the numeric 4th `queueWaitMs` parameter.
- Once `fn()` starts executing:
  - Race `fn()` against `signal` abort (`RUN_CANCELLED`, invokes `onAbort`) and `executionTimeoutMs` (`BROWSER_ACTION_FAILED` with `timedOut: true`, invokes `onExecutionTimeout`).
  - Attach a no-op rejection handler to the underlying `fn()` promise if abandoned so Node never emits unhandled rejections.
  - Always invoke `release()` in `finally` when the race settles so subsequent tasks on the same profile lane are never permanently wedged.

### 2.4 Self-Healing Profile CDP Session Recovery (`src/main/browser/playwright-driver.ts`)

- Compute per-tool `executionTimeoutMs` (35s for navigation/PDF/scripts, `waitMs + 15s` for `browser_act` wait, 30s for all other tools).
- On lane `onExecutionTimeout`:
  - Log a structured runtime warning (`browser:driver`).
  - Evict the wedged `ProfileRuntimeSession` via `closeProfileSession(profileKey)` (bounded by `SESSION_CLOSE_TIMEOUT_MS` so closing a broken WebSocket cannot hang).
  - Invoke `electronController.detachDebuggers(profileKey)` so Chromium forcibly aborts any stuck native `webContents.debugger.sendCommand` without closing the user's open tabs.
  - The next browser tool call reconnects over a clean CDP WebSocket automatically.

## 3. Impact & Failure Handling

- **No user-facing breaking changes**: Tool names, schemas, approval policies, and browser profile persistence remain unchanged. User tabs stay open across CDP recovery.
- **No silent infinite hangs**: Every layer (Electron CDP relay, Playwright evaluate/capture, and profile lane coordinator) enforces finite bounds well below the 45-minute `TurnStallWatchdog`.
- **Clean diagnostics**: Timeout events emit structured `runtime` logs (`browser:cdp`, `browser:driver`) and structured `BROWSER_ACTION_FAILED` errors with actionable `reason` text.

## 4. Acceptance Criteria

1. **AC-1 (No CDP relay head-of-line blocking)**: A hung `Page.captureScreenshot` in `electron-views.ts` does not block a subsequent `Runtime.evaluate` on the same WebSocket; `Runtime.evaluate` completes promptly while the hung command times out cleanly with a CDP error.
2. **AC-2 (Parked view screenshot resilience)**: Calling `Page.captureScreenshot` on a parked (`setVisible(false)`) `WebContentsView` temporarily toggles view visibility without showing `parkingWindow`, restores `setVisible(false)` afterward, and falls back to bounded `webContents.capturePage()` when `Page.captureScreenshot` stalls.
3. **AC-3 (Bounded `browser_read` & `probeVisibleSensitiveForms`)**: A hung `page.evaluate()` inside `executeBrowserRead` rejects with `HostError('BROWSER_ACTION_FAILED')` after the configured timeout instead of hanging indefinitely; a hung `probeVisibleSensitiveForms` resolves safely after its timeout.
4. **AC-4 (Abort-safe & timeout-bounded `BrowserLaneManager`)**: When a running lane task hangs and either `signal` aborts or `executionTimeoutMs` expires, `runInLane` rejects immediately, fires recovery callbacks, releases the lane, and the very next task in the same lane executes without `BROWSER_LANE_BUSY`.
5. **AC-5 (Self-healing driver recovery)**: When a browser tool hits execution timeout in `createPlaywrightBrowserDriver`, the wedged session is evicted, `detachDebuggers` is triggered on the Electron controller, and a subsequent tool call reconnects and succeeds.
