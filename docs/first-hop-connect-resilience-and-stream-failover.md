# First-Hop Pre-Header Connect Resilience & Stream-Interrupted Route Failover

## Background & Production Forensics

Production failure forensics on desktop `v0.1.16` (a scheduled `pi`-harness run configured on a two-candidate custom route with `autoFallback: true`) uncovered a resilience gap in first-hop upstream connection handling:

1. **Zero pre-header retry on initial request (`pi-proxy.ts`)**:
   - The scheduled turn fired on time and sent its very first upstream model request (`stage: "upstream_connect"`, `accepted: false`, zero bytes received, zero tools dispatched).
   - Before HTTP response headers arrived, the remote gateway/proxy closed the socket (`TypeError: fetch failed — UND_ERR_SOCKET: other side closed`, `UPSTREAM_CONNECT_FAILED (UND_ERR_SOCKET)`).
   - Although `UND_ERR_SOCKET` is already in `TRANSIENT_ERROR_CODES` and `dispatchPiProxyUpstreamWithRetry()` implements bounded pre-header connect retries, `pi-proxy.ts` gated `canRetry` on `accepted && ...`. As a result, continuation hops (`accepted: true`) received up to 2 automatic connect retries, whereas the zero-side-effect initial hop (`accepted: false`) received **0** retries.

2. **False `EXECUTION_UNKNOWN` lockout blocking route auto-fallback (`stream-resilience.ts`, `pi.ts`, `dispatch.ts`)**:
   - `classifyPiProxyStreamFailure()` gated `isTransientAcceptedConnectBreak` on `params.accepted` and set `rejectionProven` only for `localProxyUnreachable && !params.accepted`.
   - Because `accepted` was `false`, the transient pre-header socket drop fell through to `providerError = 'EXECUTION_UNKNOWN'` (`rejectionProven = false`).
   - `pi.ts` therefore threw `HostError('EXECUTION_UNKNOWN')` instead of an unexecuted `RunError`, causing `dispatch.ts` to skip automatic failover to the second eligible candidate in the route and surface a misleading verification warning (_"One or more external actions could not be verified before this turn ended"_) even though zero bytes, zero output, and zero tool calls occurred.

3. **Missing zero-effect mid-turn auto-fallback for `MODEL_STREAM_INTERRUPTED` (`dispatch-diagnostics.ts`, `dispatch.ts`)**:
   - When an accepted step (`accepted: true`) suffers a mid-stream disconnect before any visible text or tool execution (e.g., during initial reasoning with an empty `StepRelaySnapshot`), `piProxy` exhausts its in-place retries and settles with `MODEL_STREAM_INTERRUPTED`.
   - Because `MODEL_STREAM_INTERRUPTED` was absent from `isMidTurnAutoFallbackEligibleCode()` and `dispatch.ts`'s zero-effect mid-turn fallback branch, the turn could neither auto-failover to the next route candidate nor surface a `switchOffer` when `relaySnapshot` was empty.

## Architecture & Reference Pattern Evaluation

Before designing the fix, we evaluated established transport-retry and route-failover patterns across agent runtimes and LLM gateways (including official Anthropic/OpenAI SDK retry semantics, gateway proxies such as LiteLLM / OpenRouter, and TideHand's existing two-phase side-effect isolation architecture):

| Layer                                                | Established Pattern                                                                                                                                                                                                                                                       | TideHand Design Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **First-hop pre-header transport reset**             | Retry idempotent connection/socket drops (`ECONNRESET`, `UND_ERR_SOCKET`, `ETIMEDOUT`, etc.) before response headers with bounded backoff, while keeping hard connection refusal (`ECONNREFUSED`), TLS/cert errors, proxy auth errors, and explicit aborts non-retryable. | Keep HTTP `5xx` and pre-output SSE retry policy on `accepted` hops (so initial HTTP `502` continues fast `dispatch`-level retry & route failover), while adding a dedicated `canRetryConnect` gate allowing **1** in-place pre-header retry (`MAX_FIRST_HOP_CONNECT_RETRIES = 1`) on first-hop transient socket errors and `MAX_TRANSIENT_STEP_RETRIES = 2` on accepted continuation hops.                                                                                                                                                                                                     |
| **Pre-header classification & side-effect boundary** | Distinguish "request failed before any response headers or side effects" from "in-flight side effect in unknown state" so upstream blips never trigger false verification lockouts.                                                                                       | In `classifyPiProxyStreamFailure()`, classify transient `upstream_connect_error` (with zero unconfirmed side effects and not local-proxy-unreachable) as `MODEL_STREAM_INTERRUPTED` regardless of `params.accepted`, and set `rejectionProven` to `true` when `!params.accepted` and either `localProxyUnreachable` or `isTransientConnectBreak` holds, so `pi.ts` surfaces `RunError('MODEL_STREAM_INTERRUPTED', 'unexecuted', true, ...)` for immediate route failover while `dispatch.ts` still enforces fail-closed `EXECUTION_UNKNOWN` whenever `priorConfirmedExternalMutation` is true. |
| **Zero-effect mid-turn stream interruption**         | Fall back to the next route candidate when a stream breaks before emitting user-visible output or performing external mutations; relay closed steps when confirmed mutations already exist.                                                                               | Evaluate `tryScheduleStepRelay()` before the zero-effect mid-turn fallback branch in `dispatch.ts` (preserving completed read-only tool steps on `step_relay` and preventing stale `switchOffer` leakage when `step_relay` runs), then fall through to `MODEL_STREAM_INTERRUPTED` in `isMidTurnAutoFallbackEligibleCode()` when no relay snapshot is eligible, while keeping strict `EXECUTION_UNKNOWN` when `inFlightNonReadOnlyCount > 0` or `priorConfirmedExternalMutation` is true.                                                                                                       |

## Requirements & Contracts

### 1. Bounded First-Hop Pre-Header Connect Retry (`stream-resilience.ts`, `pi-proxy-outbound.ts`, `pi-proxy.ts`)

- Export `MAX_FIRST_HOP_CONNECT_RETRIES = 1` from `src/main/models/stream-resilience.ts`.
- Extend `dispatchPiProxyUpstreamWithRetry()` in `src/main/models/pi-proxy-outbound.ts` with an optional `canRetryConnect?: () => boolean` callback (defaulting to `params.canRetry` for backward compatibility) used exclusively by `runWithPreHeaderTransientRetry()` for pre-header transport exceptions.
- Keep HTTP `500/502/503/529` and pre-output SSE `api_error` retries bound to `canRetry` (`accepted && ...`) so initial-hop HTTP `502` continues immediate `unexecuted` handling in `dispatch.ts` without extra local sleep latency.
- In `src/main/models/pi-proxy.ts`, pass `canRetryConnect` allowing pre-header connect retry when:
  - `!closed && !upstreamSignal.aborted && inFlightToolCalls === 0`
  - `transientStepRetries < (accepted ? MAX_TRANSIENT_STEP_RETRIES : MAX_FIRST_HOP_CONNECT_RETRIES)`
  - `transientRunRetries < MAX_TRANSIENT_RUN_RETRIES`
- Include `accepted` in `onRetryLog` metadata for connect/http/sse retry warnings so runtime logs clearly distinguish first-hop vs. continuation retries.

### 2. Accurate First-Hop Pre-Header Classification (`stream-resilience.ts`)

- In `classifyPiProxyStreamFailure()`:
  - Generalize `isTransientAcceptedConnectBreak` to `isTransientConnectBreak`:

    ```ts
    const isTransientConnectBreak =
      faultSource === 'upstream_connect_error' &&
      !localProxyUnreachable &&
      !hasUnconfirmedSideEffect &&
      isTransientUpstreamStreamError(primaryError);
    ```
  - Map `isPureTransientStreamBreak || isTransientConnectBreak` to `providerError = 'MODEL_STREAM_INTERRUPTED'`.
  - Set `rejectionProven = !params.accepted && (localProxyUnreachable || isTransientConnectBreak)`.
  - Preserve `retryTag` (`after N retry/retries`) on `UPSTREAM_CONNECT_FAILED` whenever `isTransientConnectBreak && params.transientRunRetries > 0`.
  - Keep `grantTransientRetry` strictly scoped to `isPureTransientStreamBreak` (mid-stream breaks), because pre-header connect retries already execute synchronously inside `dispatchPiProxyUpstreamWithRetry()`.

### 3. Zero-Effect Mid-Turn Auto-Fallback & SwitchOffer for `MODEL_STREAM_INTERRUPTED` (`dispatch-diagnostics.ts`, `dispatch.ts`)

- Include `'MODEL_STREAM_INTERRUPTED'` in `isMidTurnAutoFallbackEligibleCode()` (`src/main/models/dispatch-diagnostics.ts`).
- In `src/main/models/dispatch.ts`:
  - Evaluate the `!snapshot.autoFallback` break guards **before** inserting the next untried candidate into `attempted`, so breaking on `autoFallback: false` never falsely marks Candidate 2 as already attempted and prevents `buildDispatchExhaustedError` from computing a `switchOffer` for it.
  - Evaluate `if (tryScheduleStepRelay()) continue;` **before** the zero-effect (`!requiresVerification`) mid-turn fallback / `switchOffer` block so that:
    - Multi-step read-only `MODEL_STREAM_INTERRUPTED` runs carrying a valid `StepRelaySnapshot` continue via `step_relay` without discarding completed read-only tool steps.
    - When Candidate 1 emitted pre-tool interim text (subsequently archived) and `step_relay` takes over for Candidate 2, no stale `switchOffer` pointing to Candidate 2 is written to outer state prior to `continue`.
  - When `tryScheduleStepRelay()` does not apply (empty `StepRelaySnapshot`, non-Pi backup, `autoFallback: false`, etc.), include `effectiveCode === 'MODEL_STREAM_INTERRUPTED'` in the zero-effect (`!requiresVerification`) mid-turn fallback check alongside `MODEL_OUTPUT_TRUNCATED` and `MODEL_CONTENT_FILTERED`:
  - When `!requiresVerification && !output && autoFallback` and the next route candidate is eligible without interactive handoff, automatically retry on the next candidate.
  - When blocked (`autoFallback: false`, `output: true`, `handoff_policy`, or `fallback_limit`), generate a structured `switchOffer`.
  - When earlier steps already completed confirmed external mutations (`requiresVerification === true`), fall through to `tryScheduleStepRelay()` (which already allows `MODEL_STREAM_INTERRUPTED`) without re-executing earlier mutations.

## Failure Handling & Safety Invariants

- **Strict fail-closed boundaries remain unchanged**:
  - `ECONNREFUSED`, `DOMException('Request timeout', 'TimeoutError')` (300s headers timeout), `AbortError`, TLS/certificate errors, and proxy `403`/`407`/SOCKS5 auth errors are rejected by `isTransientUpstreamStreamError()` and continue returning `EXECUTION_UNKNOWN` with zero retries and `rejectionProven: false`.
  - Any `emittedServerToolUse`, `stepToolDispatched`, `inFlightToolCalls > 0`, or `loopback_client_closed` forces `hasUnconfirmedSideEffect = true` -> `EXECUTION_UNKNOWN` with zero retries.
  - A `step_relay` backup attempt (`priorConfirmedExternalMutation === true`) that fails even with `outcome === 'unexecuted'` still fails closed as `EXECUTION_UNKNOWN` at `dispatch.ts:990-992` and never launches a third attempt from scratch.
- **No user-facing capability, permission, tool, or settings surface change**:
  - Built-in System Skills and product catalog remain aligned (`pnpm check:system-skills`).

## Acceptance Criteria

1. On a first-hop (`accepted: false`) transient pre-header connect error (`UND_ERR_SOCKET: other side closed` / `ECONNRESET`), `piProxy` automatically retries once (`MAX_FIRST_HOP_CONNECT_RETRIES = 1`); if the retry succeeds, the turn completes normally without failing over or surfacing errors.
2. When the first-hop transient connect retry also fails, `piProxy` classifies the failure as `MODEL_STREAM_INTERRUPTED` with `rejectedBeforeExecution() === true`, `retryAttempts === 1`, and `reason` matching `UPSTREAM_CONNECT_FAILED (UND_ERR_SOCKET, after 1 retry)` — never `EXECUTION_UNKNOWN`.
3. End-to-end `dispatch()` on a two-candidate custom route (`autoFallback: true`) automatically fails over to Candidate 2 when Candidate 1 exhausts first-hop transient connect retries, and completes the turn successfully; when `autoFallback: false`, it surfaces `MODEL_STREAM_INTERRUPTED` with a `switchOffer` to Candidate 2.
4. Non-transient first-hop connect failures (`ECONNREFUSED`, `DOMException('Request timeout', 'TimeoutError')`, TLS errors, proxy auth errors) still perform 0 retries and remain fail-closed (`EXECUTION_UNKNOWN`, `rejectedBeforeExecution() === false`); initial-hop HTTP `502` still fails fast as `MODEL_UPSTREAM_TEMPORARY` without extra local sleep.
5. An accepted mid-turn `MODEL_STREAM_INTERRUPTED` with zero external mutations and zero visible text auto-fails over to Candidate 2 when `autoFallback: true` (and surfaces `switchOffer` when blocked), while an attempt with `priorConfirmedExternalMutation === true` still fails closed as `EXECUTION_UNKNOWN`.
6. All targeted model/resilience tests, `pnpm lint`, `pnpm typecheck`, `pnpm check:code-health`, `pnpm check:system-skills`, and `pnpm test` pass.
