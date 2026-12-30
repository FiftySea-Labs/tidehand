# Protocol Error Classification Hardening (Codex Timeout & ACP Setup Auth)

## Background & Production Forensics

Production forensics on desktop `v0.1.42` (`2026-12-30`) uncovered two cases where actionable upstream/authentication failures surfaced as generic `MODEL_PROTOCOL_ERROR` (_"The model provider returned a protocol error. Retry or check provider logs."_ / _"模型服务端返回协议错误，请重试或查看诊断日志。"_):

1. **Codex `account/read` upstream timeout (`runId: 1e8d899a-...`)**:
   - During a 3-hour local proxy outage, `codex app-server` failed its `account/read` pre-flight check after 15 seconds with JSON-RPC error `-32603` (`"workspace routing discovery timed out"`).
   - `ProtocolClient` wrapped every JSON-RPC error response in `ProtocolError` (whose `HostError.code` is `MODEL_PROTOCOL_ERROR`).
   - `codex.ts` (`accountDetails()`) only mapped `protocolCode === -32600` to `MODEL_AUTH_REQUIRED`, allowing `-32603` timeout responses to escape as `MODEL_PROTOCOL_ERROR`.
   - `dispatch-diagnostics.ts` (`classifyDispatchFailure()`) reclassified `protocolMessage` for context overflow and refused sessions, but did not reclassify timeout messages (`timed out` / `timeout`).

2. **ACP setup-phase `ProtocolError` bypassing `profile.classifyError` (`runId: 06aa40f8-...`)**:
   - On `Google · Antigravity`, `agy acp` rejected `session/new` with JSON-RPC error `-32000` (`"Authentication required"`).
   - Although `antigravity.ts` already defined `classifyAntigravityError()` (mapping `-32000` and `"Authentication required"` to `MODEL_AUTH_REQUIRED`) and wired it into `profile.classifyError`, `executeAcpTurn()` in `src/main/models/acp/driver.ts` only invoked `profile.classifyError()` for `session/set_config_option` and `session/prompt`, omitting `initialize` and `session/new`.
   - As a result, `ProtocolError` escaped `executeAcpTurn()` unclassified as `MODEL_PROTOCOL_ERROR`, hiding the auth-recovery CTA (`Model settings`) and preventing `dispatch.ts` from treating the connection as auth-rejected (`CONNECTION_REJECTING_ERROR_CODES`).

## Requirements & Contracts

### 1. Shared Protocol Timeout Matcher (`src/main/models/types.ts`)

- Export `isProtocolTimeoutErrorMessage(raw?: string): boolean` alongside `isContextOverflowErrorMessage`, `isContentFilteredErrorMessage`, `isQuotaExhaustedErrorMessage`, and `isRefusedSessionMessage`.
- Match structured timeout signals (`timed out`, `time out`, `time-out`, `ETIMEDOUT`, `ESOCKETTIMEDOUT`, `deadline exceeded` / `DEADLINE_EXCEEDED`, `UND_ERR_CONNECT_TIMEOUT`, `UND_ERR_HEADERS_TIMEOUT`, `UND_ERR_BODY_TIMEOUT`, `<request|connect|connection|header(s)|body|read|write|socket|gateway|proxy|discovery|network|upstream|rpc|idle>[ _-]timeout`, and `timeout <exceeded|expired|after|of N|waiting>`) while rejecting bare parameter names such as `"Invalid params: 'timeout' must be a positive integer"`.

### 2. Codex `account/read` Timeout Classification (`src/main/models/codex.ts`)

- In `accountDetails()`, when `client.call('account/read', ...)` rejects with a `ProtocolError`:
  - Keep `protocolCode === -32600` mapped to `HostError('MODEL_AUTH_REQUIRED')`.
  - When `isProtocolTimeoutErrorMessage(error.protocolMessage ?? error.message)` matches (e.g., `-32603` `"workspace routing discovery timed out"`), throw `RunError('MODEL_PROTOCOL_TIMEOUT', 'unexecuted', true, { method, protocolCode, protocolMessage })`.
  - Preserve redacted diagnostic details (`method`, `protocolCode`, `protocolMessage`) for logs and Technical Details.
  - Because `outcome` is `'unexecuted'` and `retryable` is `true`, multi-candidate routes with `autoFallback: true` can cleanly fail over without `EXECUTION_UNKNOWN`, while direct selections immediately surface `MODEL_PROTOCOL_TIMEOUT` without doubling the 15s timeout latency.

### 3. ACP Setup-Phase Error Classification (`src/main/models/acp/driver.ts`, `src/main/models/antigravity.ts`, `src/main/models/opencode.ts`)

- In `src/main/models/acp/driver.ts`:
  - Classify `ProtocolError` thrown during ACP setup calls (`initialize`, `session/new`, `session/set_config_option`, and `discoverAcpCatalog()`) through `profile.classifyError` when provided, matching `session/prompt`.
  - When `profile.classifyError` is omitted, classify setup `ProtocolError`s with a focused fallback:
    - Timeout messages (`isProtocolTimeoutErrorMessage`) -> `RunError('MODEL_PROTOCOL_TIMEOUT', 'unexecuted', true, preservedDetails)`.
    - Auth-required responses (`protocolCode === -32000` or `/\bauth(?:entication)? required\b|\bnot signed in\b|\bUNAUTHENTICATED\b/iu`) -> `RunError('MODEL_AUTH_REQUIRED', 'unexecuted', false, preservedDetails)`.
    - All other setup `ProtocolError`s rethrow unchanged as `ProtocolError` (`MODEL_PROTOCOL_ERROR`).
  - Keep non-`ProtocolError` guards (`protocolVersion !== 1`, missing `sessionId`, `MODEL_PERMISSION_GATE_UNSUPPORTED`, `MODEL_PROTOCOL_TIMEOUT`) unchanged.
  - Also recognize `isProtocolTimeoutErrorMessage` inside `defaultClassifyPromptError()`.
- In `src/main/models/antigravity.ts`:
  - Preserve redacted `{ protocolCode, protocolMessage }` across all `ProtocolError` branches of `classifyError()`, and pass `error.protocolMessage ?? error.message` to `classifyAntigravityError()` in API-key `catalog()`.
  - Report `outcome: hadSideEffect ? 'failed' : 'unexecuted'` and `retryable: !hadSideEffect` for pre-effect failures (`MODEL_AUTH_REQUIRED` including `VALIDATION_REQUIRED`, `MODEL_QUOTA_EXHAUSTED`, `MODEL_RATE_LIMITED`, `MODEL_PROTOCOL_TIMEOUT`, `MODEL_NOT_FOUND`), so both cold-start setup errors and warm-pool `session/prompt` failures can cleanly reject the failing connection and fail over on `autoFallback: true` routes while direct selections and `autoFallback: false` routes stop immediately.
  - In `classifyAntigravityError()`, keep existing `ETIMEDOUT` -> `MODEL_UPSTREAM_TEMPORARY` compatibility, and map remaining `isProtocolTimeoutErrorMessage(message)` strings to `MODEL_PROTOCOL_TIMEOUT`.
- In `src/main/models/opencode.ts`:
  - Map `isProtocolTimeoutErrorMessage(combined)` inside `classifyOpenCodePromptError()` to `RunError('MODEL_PROTOCOL_TIMEOUT', 'unexecuted', true, preservedDetails)`.

### 4. Dispatch Fallback Guard & Diagnostics (`src/main/models/dispatch-diagnostics.ts`)

- In `pickDispatchDiagnosticDetails()`, preserve `method` alongside `protocolCode` and `protocolMessage` so RPC-level diagnostics retain which setup method (`account/read`, `session/new`, etc.) failed.
- In `classifyDispatchFailure()`, when `code === 'MODEL_PROTOCOL_ERROR'` (after context-overflow and refused-session checks) and `diagDetails?.protocolMessage` matches `isProtocolTimeoutErrorMessage()`, reclassify `effectiveCode` to `'MODEL_PROTOCOL_TIMEOUT'` while preserving `diagDetails`.

## Failure Handling & Safety Invariants

- Non-timeout, non-auth `ProtocolError`s (for example malformed JSON-RPC schemas or unexpected protocol error codes) continue surfacing as `MODEL_PROTOCOL_ERROR` on Codex, OpenCode, and generic ACP profiles (while Antigravity follows its existing `classifyAntigravityError()` fallback to `MODEL_PROVIDER_FAILED` across `inspectAccount`, setup, and `session/prompt`), with full redacted `protocolCode` and `protocolMessage`.
- Existing `ETIMEDOUT` classification in `classifyAntigravityError()` (`MODEL_UPSTREAM_TEMPORARY`) remains unchanged.
- Fail-closed `EXECUTION_UNKNOWN` semantics when external mutations already occurred remain untouched.
- No user-facing tools, permissions, settings, or workflows change; built-in System Skills and product catalog remain synchronized (`pnpm check:system-skills`).

## Acceptance Criteria

1. Codex `account/read` returning JSON-RPC `-32603` `"workspace routing discovery timed out"` throws `RunError('MODEL_PROTOCOL_TIMEOUT', 'unexecuted', true)` preserving `protocolCode: -32603` and `protocolMessage`, surfaces `MODEL_PROTOCOL_TIMEOUT` on direct selection, and fails over cleanly on multi-candidate routes with `autoFallback: true`.
2. Antigravity `session/new` (and `initialize`) returning JSON-RPC `-32000` `"Authentication required"` classifies as `MODEL_AUTH_REQUIRED` (`outcome: 'unexecuted'`) preserving `protocolCode` and `protocolMessage`, rejects the unauthenticated connection in `dispatch()`, and surfaces `MODEL_AUTH_REQUIRED` rather than `MODEL_PROTOCOL_ERROR`.
3. Generic ACP profiles without custom `classifyError` classify setup-phase `-32000` auth errors as `MODEL_AUTH_REQUIRED` and setup-phase timeout `ProtocolError`s as `MODEL_PROTOCOL_TIMEOUT`, while preserving `MODEL_PROTOCOL_ERROR` for unrelated protocol errors.
4. `classifyDispatchFailure()` reclassifies `MODEL_PROTOCOL_ERROR` with timeout `protocolMessage` to `MODEL_PROTOCOL_TIMEOUT` while leaving non-timeout `MODEL_PROTOCOL_ERROR` unchanged.
5. Targeted tests, `pnpm lint`, `pnpm typecheck`, `pnpm check:system-skills`, and the test suite pass.
