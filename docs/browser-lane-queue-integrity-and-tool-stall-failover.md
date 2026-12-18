# Browser Lane Queue Integrity & Active-Tool Stall Failover Suppression

## 1. Background & Incident Summary

On 2026-12-18, a scheduled run (`08:00`, ~5 min normally) remained in `running` state for 90+ minutes on TideHand Desktop v0.1.23 (which had not yet been updated to PR #430's Electron CDP deadlock fix). Forensic log analysis revealed two additional bugs still present on `main` (`7a391bcb`) that compound any slow or hung local tool execution:

1. **Waiter timeout/abort wipes the active holder's browser lane lock (`src/main/browser/lanes.ts`)**:
   - `BrowserLaneManager.runInLane()` chained callers onto a single per-profile promise tail (`this.tails.set(laneKey, nextTail)`) and deleted `laneKey` from `this.tails` in `finally` whenever `this.tails.get(laneKey) === nextTail`.
   - When `taskA` is still executing in the lane and a queued `taskB` times out waiting (`BROWSER_LANE_BUSY` after `DEFAULT_QUEUE_WAIT_MS = 30s`) or aborts (`RUN_CANCELLED`) inside `waitForPrior`, `taskB` never acquired the lane — yet its `finally` block deleted `this.tails.get(laneKey)`.
   - The very next caller (`taskC`) then observed an empty lane and ran **concurrently** with the still-active `taskA`, breaking the per-profile FIFO serialization invariant. Even with PR #430 merged, `NAV_TOOL_EXECUTION_TIMEOUT_MS` (`35s`) and `browser_run_script` (`>30s`) exceed `DEFAULT_QUEUE_WAIT_MS` (`30s`), so any slow navigation or script can still trigger concurrent CDP interleaving after a waiter times out.
2. **Active-tool `MODEL_TURN_STALL_TIMEOUT` triggers automatic model failover (`src/main/models/dispatch.ts`, `src/main/models/dispatch-diagnostics.ts`, `src/main/models/dispatch-handoff.ts`)**:
   - When `TurnStallWatchdog` (45 min) tripped on `activeTools: ["browser_open"]`, all prior tools in Attempt 1 were classified as `readonly` and no visible text had been emitted (`output === false`).
   - Because `isDeterministicReadOnlySafeCutoffCode('MODEL_TURN_STALL_TIMEOUT')` returned `true` without inspecting `activeTools`, `dispatch.ts` automatically executed `midTurnFallback` (and could also fall through to `stepRelay`) to the secondary model candidate on the route (`DeepSeek`), re-running the same local tool hang under a fresh 45-minute watchdog budget (90+ minutes total) and emitting a misleading model-switch offer when automatic failover was unavailable.

## 2. Requirements & Design Contracts

### 2.1 Explicit Per-Lane FIFO Queue in `BrowserLaneManager` (`src/main/browser/lanes.ts`)

- Replace the fragile `tails: Map<string, Promise<void>>` chain with an explicit per-lane state (`LaneState`: `{ active: boolean; waiters: LaneWaiter[] }`).
- **Acquisition & strict FIFO ordering**:
  - When `laneKey` has no active state, mark `active = true` synchronously and execute `fn()` immediately.
  - When `laneKey` is active, enqueue a `LaneWaiter` in `state.waiters` and wait up to `queueWaitMs` or `signal` abort.
  - Only the task that actually acquired ownership (immediate acquisition or waiter grant) releases the lane in `finally` via an idempotent guard.
- **Waiter timeout/abort safety**:
  - If a queued waiter times out (`HostError('BROWSER_LANE_BUSY', { timeoutMs })`) or aborts (`HostError('RUN_CANCELLED')`), mark it settled, remove it from `state.waiters`, clear its timer/listener, and reject **without** modifying `state.active` or deleting `laneKey` from the lane map.
  - Subsequent callers continue to queue behind the active holder in strict FIFO order, and `isBusy(laneKey)` remains `true` for the entire lifetime of the active holder and any remaining waiters.
- **Atomic ownership handoff on release**:
  - When the active holder settles (normal completion, error, `executionTimeoutMs`, or `signal` abort), pop the next unsettled waiter from `state.waiters`:
    - If a waiter exists, keep `state.active = true` and grant ownership to that waiter immediately (preventing any newcomer from barging in ahead of the granted waiter). If the granted waiter's `signal` aborted before its task starts, its own `finally` releases and hands off to the next waiter cleanly.
    - If no unsettled waiters remain, set `state.active = false` and delete `laneKey` from the lane map.

### 2.2 Active-Tool Stall Failover Suppression (`src/main/models/dispatch-diagnostics.ts`, `src/main/models/dispatch-handoff.ts`, `src/main/models/dispatch.ts`)

- Add a pure helper `isActiveToolStallCutoff(code: string, details: Data | undefined): boolean` in `src/main/models/dispatch-diagnostics.ts`:
  - Returns `true` strictly when `code === 'MODEL_TURN_STALL_TIMEOUT'` and `details?.activeTools` is a non-empty string array containing at least one non-empty tool name.
  - Also preserve `error.details.activeTools` defensively in `extractDispatchCutoffDetails(...)`.
- In `evaluateMidTurnAutoFallbackDecision` and `evaluateStepRelayFallbackDecision` (`src/main/models/dispatch-handoff.ts`), accept `activeToolStall?: boolean` and return `{ kind: 'none' }` / `false` whenever `activeToolStall === true`.
- In `src/main/models/dispatch.ts`:
  - Compute `const activeToolStall = isActiveToolStallCutoff(effectiveCode, extraDetails);`.
  - Pass `activeToolStall` into both `evaluateMidTurnAutoFallbackDecision` and `evaluateStepRelayFallbackDecision` so neither `midTurnFallback` nor `stepRelay` runs when a local/in-flight tool caused the stall.
  - Suppress `switchOffer` when `activeToolStall === true` so the UI does not falsely suggest switching AI models for a hung tool execution.
- **Unchanged behavior**:
  - Genuine model-side stalls (`MODEL_TURN_STALL_TIMEOUT` with `activeTools` empty or absent) retain full automatic `midTurnFallback`, `stepRelay`, and `switchOffer` behavior.
  - Runs with prior confirmed external mutations (`requiresVerification === true`) still fail closed with `EXECUTION_UNKNOWN` (and no longer attempt `stepRelay` when `activeToolStall === true`).

## 3. Impact & Failure Handling

- **Zero breaking API or schema changes**: `BrowserLaneManager.runInLane` preserves its exact public signature; persisted `Run`, `RunAttempt`, and `SwitchOffer` schemas are unchanged.
- **Bounded failure latency**: A hung local tool never triggers redundant backup-model retries or a second 45-minute stall cycle.
- **Strict browser profile isolation**: Concurrent BOT chats and scheduled runs sharing a profile can no longer bypass serialization when an earlier waiter times out or cancels.

## 4. Acceptance Criteria

1. **AC-1 (Waiter timeout preserves active holder lock)**: While `taskA` holds a lane, `taskB` times out with `BROWSER_LANE_BUSY`; `isBusy(laneKey)` remains `true`, and `taskC` arriving afterward still waits behind `taskA` (never runs concurrently with `taskA`), running only after `taskA` finishes.
2. **AC-2 (Waiter abort preserves active holder lock & FIFO order)**: While `taskA` holds a lane and `taskB` + `taskC` are queued behind it, aborting `taskB` rejects `taskB` with `RUN_CANCELLED`, keeps `taskA`'s lock intact, and grants `taskC` strictly after `taskA` completes.
3. **AC-3 (Atomic handoff prevents barging)**: When `taskA` finishes and grants queued `taskB`, a synchronous newcomer `taskC` arriving before `taskB`'s microtask resumes queues behind `taskB` rather than overtaking it; if `taskB` was aborted just before execution, ownership cleanly passes to `taskC` and `isBusy(laneKey)` becomes `false` once all complete.
4. **AC-4 (Active-tool stall suppresses `midTurnFallback`, `stepRelay`, and `switchOffer`)**: When a route with multiple eligible candidates hits `MODEL_TURN_STALL_TIMEOUT` with non-empty `activeTools` (even when all prior tools were `readonly` and `output === false`), `dispatch` executes only 1 attempt, throws `MODEL_TURN_STALL_TIMEOUT` with `activeTools` preserved and no `switchOffer`, and never switches to candidate 2.
5. **AC-5 (Model-side stall preserves automatic failover)**: When `MODEL_TURN_STALL_TIMEOUT` fires with empty/absent `activeTools` on a read-only zero-output turn, `dispatch` continues to perform automatic `midTurnFallback` (or `stepRelay` when eligible) to candidate 2 as before.
