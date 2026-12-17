# Built-in Browser CDP Deadlock & Timeout Resilience

## 1. Background & Incident Summary

In production unattended scheduled runs (TideHand Desktop v0.1.23), calling `browser_screenshot({ fullPage: true })` against a background/parked Electron `WebContentsView` followed by `browser_read` triggered a 45-minute turn stall (`MODEL_TURN_STALL_TIMEOUT` / `EXECUTION_UNKNOWN`) and permanently deadlocked the profile's `BrowserLaneManager` lane until desktop restart.

### Root Cause Chain

1. **Parked invisible `WebContentsView` screenshot stall**: Unattended runs host browser tabs inside a hidden `parkingWindow` (`show: false`) with `view.setVisible(false)`. When Playwright sends CDP `Page.captureScreenshot` (especially with `captureBeyondViewport: true` for `fullPage: true`), Chromium's compositor can wait indefinitely for a frame that is never produced on an invisible `WebContentsView`. Playwright aborts client-side after `ACTION_TIMEOUT_MS` (`10s`), but the in-flight Electron `webContents.debugger.sendCommand` promise remains unresolved.
2. **Head-of-line blocking in Electron CDP relay**: `connectCdpClient` in `src/main/browser/electron-views.ts` chained every incoming CDP WebSocket message onto a single serial promise queue (`queue = queue.then(...)`) with no per-command timeout. One hung `Page.captureScreenshot` permanently blocked all subsequent CDP commands (`Runtime.evaluate`, `Target.*`, etc.) across the entire WebSocket connection.
3. **Unbounded `page.evaluate()`, preflight sensitivity probes, and non-abortable lane execution**: Playwright's `page.setDefaultTimeout()` does not apply to `page.evaluate()`. `executeBrowserRead`, `executeBrowserSnapshot`, `executeBrowserEvaluate`, `executeBrowserNavigate`, `scroll`, `waitTwoAnimationFrames`, `probeVisibleSensitiveForms`, and `probeElement` all awaited `evaluate()` without a timeout; `inspectSensitivity` ran outside the lane without timeout/abort bounds; and `BrowserLaneManager.runInLane()` only checked `AbortSignal` while waiting in the queue — once `fn()` started, neither an execution timeout nor `ctx.signal` abort could reject or release the lane.
4. **Stuck profile lane & in-flight session races**: Because `fn()` never settled even after `TurnStallWatchdog` aborted the run after 45 minutes, `finally { release() }` never executed, leaving the profile lane permanently locked (`BROWSER_LANE_BUSY` on all subsequent browser calls).

## 2. Requirements & Design Contracts

### 2.1 Electron CDP Relay (`src/main/browser/electron-cdp-relay.ts`, `src/main/browser/electron-views.ts`)

- **No WebSocket-wide head-of-line blocking**:
  - Extract the CDP WebSocket relay into `src/main/browser/electron-cdp-relay.ts`.
  - Dispatch `sessionId`-scoped CDP commands without awaiting prior `webContents.debugger.sendCommand(...)` completions in a global WebSocket serial queue.
  - Perform synchronous routing (`sessions.get`, `touch`, `ensureDebugger`, `frameId` rewriting) and invoke `wc.debugger.sendCommand(...)` immediately in message arrival order so Chromium's DevTools agent preserves wire order while slow/hung commands never block unrelated commands.
- **Per-command CDP timeout & quiet diagnostics**:
  - Bound every `webContents.debugger.sendCommand(...)` call with a timeout (`DEFAULT_CDP_COMMAND_TIMEOUT_MS = 25_000`, `DEFAULT_CDP_CAPTURE_TIMEOUT_MS = 6_000` for `Page.captureScreenshot`, configurable via `createElectronBrowserController` options for tests).
  - Emit structured runtime warnings (`browser:cdp`) strictly on `BrowserTimeoutError` or failed screenshot captures (avoiding log spam on expected routine Playwright CDP errors such as `Execution context was destroyed`), and reply immediately with a CDP JSON-RPC error (`code: -32000`).
  - Bound `Target.detachFromTarget` native detach calls (`2_000ms`) so detach never stalls the relay.
- **Parked `WebContentsView` screenshot resilience**:
  - When `Page.captureScreenshot` targets a `parked` view (`entry.hostMode === 'parked'`), call `entry.view.setVisible(true)` first and increment `entry.parkedCaptureCount` only after `setVisible(true)` succeeds (preventing ref-count leaks if `setVisible` throws; `parkingWindow` remains `show: false` for zero visual flash), disable background throttling for the duration of the capture, and restore `setVisible(false)` in `finally` only when `parkedCaptureCount === 0 && hostMode === 'parked'`. `parkEntry` likewise preserves visibility while `parkedCaptureCount > 0`.
  - If `Page.captureScreenshot` times out (`6s`) or fails on a `parked` view while `socket.readyState === 1`, attempt a bounded `webContents.capturePage()` fallback (`2_000ms` timeout, total budget `8s < 10s ACTION_TIMEOUT_MS`) and return a base64 PNG/JPEG payload when non-empty; otherwise return a deterministic CDP error well before Playwright's 10s client timeout.

### 2.2 Driver Timeout Guards & Preflight Bounds (`src/main/browser/driver/`, `src/main/browser/background-input.ts`)

- Introduce shared timeout helpers (`withTimeout`, `withTimeoutAndSignal`, `BrowserTimeoutError`, `isBrowserTimeoutError`) in `src/main/browser/driver/timeout.ts` with unref'd timers, abort listeners, and guaranteed cleanup.
- Define explicit bounds in `src/main/browser/driver/session-types.ts`:
  - `EVAL_TIMEOUT_MS = 15_000`
  - `PROBE_TIMEOUT_MS = 5_000`
  - `PDF_TIMEOUT_MS = 25_000`
  - `SCREENSHOT_FALLBACK_TIMEOUT_MS = 8_500` (strictly above the `6s + 2s` relay capture+fallback budget)
  - `TOOL_EXECUTION_TIMEOUT_MS = 30_000`
  - `NAV_TOOL_EXECUTION_TIMEOUT_MS = 35_000`
  - `SESSION_CLOSE_TIMEOUT_MS = 2_000`
- Apply bounded timeouts to all unguarded Playwright/CDP calls:
  - `executeBrowserRead`, `executeBrowserSnapshot`, `executeBrowserNavigate`, `executeBrowserEvaluate`, and `executeBrowserInteraction` (`scroll`): guard `page.evaluate(...)` with `EVAL_TIMEOUT_MS`, throwing structured `HostError('BROWSER_ACTION_FAILED', { action, reason, timedOut: true, timeoutMs })` on timeout (or falling back cleanly on post-navigation metadata extraction).
  - `waitTwoAnimationFrames` (`background-input.ts`): bound `page.evaluate(...)` with `Math.max(2_000, limitMs + 1_000)` and match `/timed?\s*out/i` in `describeBrowserActionError`.
  - `executeBrowserRunScript` (`script-bridge.ts`): bound `snapshot`, `read`, and `scroll` `page.evaluate(...)` calls with `EVAL_TIMEOUT_MS`; script-level timeouts surface through `script-runner.ts` as `HostError('BROWSER_SCRIPT_TIMEOUT', { timeoutMs })`.
  - `probeVisibleSensitiveForms` & `probeElement`: guard `evaluate(...)` with `PROBE_TIMEOUT_MS`, degrading cleanly on timeout.
  - `inspectBrowserToolSensitivity` (`sensitivity.ts`): bound every browser-touching preflight probe (`ensureSession`, `resolvePage`, `resolveLocator`, `probeElement`, `probeVisibleSensitiveForms`) with `withTimeoutAndSignal` against `ctx.signal`, immediately propagating `HostError('RUN_CANCELLED')` on abort and invoking `onProbeInterrupted` on timeout/abort so hung session initialization is reset instead of hanging outside the lane.
  - `executeBrowserExportPdf`: guard `cdp.send('Page.printToPDF', ...)` and `page.pdf(...)` with `PDF_TIMEOUT_MS`, fail fast on `BrowserTimeoutError` (without burning a second 25s window) with `HostError('BROWSER_ACTION_FAILED', { action: 'export_pdf', timedOut: true, timeoutMs })`, and bound `cdp.detach()` to `2_000ms`.
  - `executeBrowserScreenshot`: when `fullPage: true` fails with a timeout, attempt one bounded viewport fallback (`fullPage: false`, `timeout: SCREENSHOT_FALLBACK_TIMEOUT_MS = 8_500`, returning `fullPageFallback: true`); if screenshot still fails, throw `HostError('BROWSER_ACTION_FAILED', { action: 'screenshot', reason, timedOut })`.

### 2.3 Abort-Safe & Timeout-Bounded Lane Coordinator (`src/main/browser/lanes.ts`)

- Extend `BrowserLaneManager.runInLane()` with an optional options object (`queueWaitMs`, `executionTimeoutMs`, `onExecutionTimeout`, `onAbort`) while preserving backward compatibility with the numeric 4th `queueWaitMs` parameter.
- Once `fn()` starts executing:
  - Race `fn()` against `signal` abort (`RUN_CANCELLED`, invokes `onAbort`) and `executionTimeoutMs` (`BROWSER_ACTION_FAILED` with `timedOut: true`, invokes `onExecutionTimeout`).
  - Attach a no-op rejection handler to the underlying `fn()` promise if abandoned so Node never emits unhandled rejections.
  - Always invoke `release()` in `finally` when the race settles so subsequent tasks on the same profile lane are never permanently wedged.

### 2.4 Self-Healing Profile CDP Session Recovery (`src/main/browser/playwright-driver.ts`)

- Compute per-tool `executionTimeoutMs` (35s for navigation/PDF/scripts; 30s default for all other tools including schema-capped 10s `browser_act` waits).
- Maintain per-profile monotonic `sessionEpochByProfile` and serialized `closing` promises:
  - `closeProfileSession(profileKey)` bumps the profile's session epoch, clears `opening`, detaches/closes any active session bounded by `SESSION_CLOSE_TIMEOUT_MS`, and records the close promise in `closing` so non-Electron persistent Chromium profiles never race `SingletonLock` on immediate reconnect. `closeAll()` tears down both `sessions` and in-flight `opening` profiles.
  - `ensureSession(profile)` awaits any pending `closing.get(profile.key)` before starting, records `epoch`, and verifies `currentSessionEpoch(profile.key) === epoch` after each async launch/connect/newPage boundary; if invalidated mid-flight, it closes the late-arriving browser/context cleanly and throws `HostError('RUN_CANCELLED')` so zombie sessions can never resurrect or overwrite newer sessions.
- Wire unified `resetProfileSession(profileKey, meta)` to **both** `onExecutionTimeout` and `onAbort` (as well as `sensitivityDeps.onProbeInterrupted`):
  - Log a structured runtime warning (`browser:driver`).
  - Invoke `electronController.detachDebuggers(profileKey)` to abort stuck Chromium native CDP commands without closing user tabs.
  - Evict and serialize-close the wedged session via `closeProfileSession(profileKey)`.

## 3. Impact & Failure Handling

- **No user-facing breaking changes**: Tool names, schemas, approval policies, and browser profile persistence remain unchanged. User tabs stay open across CDP recovery.
- **No silent infinite hangs**: Every layer (Electron CDP relay, Playwright evaluate/capture/preflight probes, and profile lane coordinator) enforces finite bounds well below the 45-minute `TurnStallWatchdog`.
- **Clean diagnostics**: Timeout events emit structured `runtime` logs (`browser:cdp`, `browser:driver`) and structured `BROWSER_ACTION_FAILED` errors with actionable `reason` text.

## 4. Acceptance Criteria

1. **AC-1 (No CDP relay head-of-line blocking)**: A hung `Page.captureScreenshot` in `electron-cdp-relay.ts` does not block a subsequent `Runtime.evaluate` on the same WebSocket; `Runtime.evaluate` completes promptly while the hung command times out cleanly with a CDP error.
2. **AC-2 (Parked view screenshot resilience & ref-count safety)**: Calling `Page.captureScreenshot` on a parked (`setVisible(false)`) `WebContentsView` temporarily toggles view visibility without showing `parkingWindow`, ref-counts overlapping captures cleanly without leaking if `setVisible(true)` throws, restores `setVisible(false)` afterward, and falls back to bounded `webContents.capturePage()` when `Page.captureScreenshot` stalls.
3. **AC-3 (Bounded evaluate, screenshot fallback, PDF fail-fast, & probes)**: Hung `page.evaluate()` calls in `executeBrowserRead`, `executeBrowserSnapshot`, `executeBrowserEvaluate`, `scroll`, and `waitTwoAnimationFrames` reject cleanly on timeout; `executeBrowserExportPdf` fails fast with `HostError('BROWSER_ACTION_FAILED')` and bounded `cdp.detach()`; `probeVisibleSensitiveForms` and `probeElement` degrade safely on timeout.
4. **AC-4 (Abort-safe & timeout-bounded `BrowserLaneManager`)**: When a running lane task hangs and either `signal` aborts or `executionTimeoutMs` expires, `runInLane` rejects immediately, fires recovery callbacks, releases the lane, and the very next task in the same lane executes without `BROWSER_LANE_BUSY`.
5. **AC-5 (Self-healing driver recovery, abort reset, epoch invalidation, & preflight bounds)**: When a browser tool times out or aborts mid-execution, `detachDebuggers` is triggered, in-flight `ensureSession` launches are invalidated by epoch (late arrivals close cleanly without resurrecting zombie sessions), `inspectSensitivity` honors `ctx.signal` & timeout bounds, and subsequent calls reconnect and succeed cleanly.
