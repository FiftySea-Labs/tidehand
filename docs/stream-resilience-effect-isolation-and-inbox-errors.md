# Stream Interruption Recovery, Pre-Execution Effect Isolation, `http_request` Ergonomics & Localized Inbox Failures

## Background

Production failure forensics on desktop `v0.1.12` (two scheduled MiniMax CN `MiniMax-M3.1-Flash` runs under the `pi` harness) uncovered four interacting reliability and UX defects:

1. **False side-effect lockouts and unretried stream idle timeouts (`pi-proxy.ts`, `pi-proxy-usage-tap.ts`, `stream-resilience.ts`, `pi.ts`)**:
   - During a 9-minute backup run, upstream stopped emitting SSE chunks mid-`tool_use` block for 120s, tripping `network.ts`'s `wrapStreamWithIdleWatchdog` (`DOMException('Stream idle timeout', 'TimeoutError')`).
   - `pi-proxy-usage-tap.ts` flipped `emittedToolCall = true` as soon as Anthropic SSE emitted `content_block_start` (`type: "tool_use"`), even though the tool JSON had not finished streaming and **zero** tools were invoked on `/tool` (`inFlightToolCalls: 0`). `classifyPiProxyStreamFailure()` treated `emittedToolCall` as `hasUnconfirmedSideEffect`, blocking bounded single-step retry and misclassifying the step as `EXECUTION_UNKNOWN`.
   - `isTransientUpstreamStreamError()` recognized `ECONNRESET`, `ETIMEDOUT`, and `UND_ERR_BODY_TIMEOUT`, but omitted `Stream idle timeout` (`TimeoutError`) thrown by TideHand's own idle watchdog.
   - When `piProxy` tore down the stalled upstream stream and closed the loopback response, the Bun-based `pi` child process threw `ECONNRESET: The socket connection was closed unexpectedly. For more information, pass \`verbose: true\` in the second argument to fetch()`, and `mergePiErrorDetails()`appended that redundant loopback reaction after`|`into`protocolMessage`.

2. **Premature `completedExternalMutation` on pre-execution tool rejections (`runtime-events.ts`, `attempt-guards.ts`, `dispatch.ts`)**:
   - `EffectTracker.start()` set `completedExternalMutation = true` immediately upon seeing `http_request` (`method: "POST"`), before argument validation or `intent()` ran.
   - When all 7 `http_request` calls failed synchronously at Zod schema validation (`INVALID_TOOL_ARGUMENTS`) with zero network traffic and zero external mutations, `ToolLoopGuard` correctly stopped the 3-turn contract loop with `MODEL_TOOL_LOOP_DETECTED`, but `dispatch.ts` saw `effectSummary.completedExternalMutation === true`, masked the cutoff as `EXECUTION_UNKNOWN` (`needsVerification: true`), and suppressed `switchOffer` to the fallback model.

3. **`http_request` `body` / `json` contract friction (`http-request-tool.ts`)**:
   - Models frequently pass plain JSON objects to `http_request.body`, especially when `json`'s description (_"Optional JSON body serialized as UTF-8"_) is misread as requiring a pre-serialized string.
   - `httpRequestSchema` strictly rejected object values in `body` with a generic Zod message (`body: Invalid input: expected string, received object`) that gave no guidance toward `json`.

4. **Raw technical errors exposed in Unified Inbox triage cards (`inbox-sources.ts`, `inbox-group-and-flow-failures.ts`, `InboxItemBody.tsx`, `MobileInboxTriageCard.tsx`)**:
   - `failed_bot_turn`, `failed_flow_run`, and `switch_offer` inbox items populated `title` and `summary` directly from raw `run.errorDetail?.protocolMessage || run.errorDetail?.reason || run.error`, bypassing `formatHostError()` and displaying raw English protocol dumps (including Bun debug hints) or enum constants such as `MODEL_TOOL_LOOP_DETECTED` directly in the card headline across Desktop and Mobile.

## Reference Architecture Assessment

- **Pi / Anthropic / OpenAI SDK streaming lifecycle**: Client-side tool declarations (`tool_use`, `tool_calls`, `function_call`, `functionCall`) in an SSE stream are buffered until stream completion and only executed by the agent loop after a non-error terminal sentinel (`message_stop`, `[DONE]`, `response.completed`). Inside TideHand's `piProxy`, every client tool invocation must enter `POST /<token>/tool`; only server-side tool execution (`server_tool_use`) runs remotely without crossing `/tool`. Therefore, guarding side effects on `(emittedServerToolUse || stepToolDispatched || inFlightToolCalls > 0)` is strictly faithful to actual execution boundaries while remaining fail-closed.
- **Two-phase tool receipt invariant (`tools.ts`)**: TideHand's receipt ledger already separates pre-execution checks (`waiting`) from execution commitment (`intent()`). Only tools that fail with proven pre-execution error codes (schema validation, input bounds, availability/policy/ACL/URL/Vault preflight, approval denial) before `intent()` are guaranteed side-effect-free; runtime failures after `intent()` and all CLI-native tool errors remain strictly fail-closed.
- **Unified Inbox localization architecture**: Both Desktop (`@tidehand/i18n` via `usePreferences().formatError`) and Mobile (`formatMobileError` -> `formatHostError`) already share the canonical error mapper and localized EN/`zh-CN` catalogs (including `MODEL_TOOL_LOOP_DETECTED_CONTRACT` and `MODEL_STREAM_INTERRUPTED`). Formatting at both Host (clean fallback for legacy clients) and Client (active UI locale) guarantees consistent UX across mixed desktop/mobile locales and versions.

## Requirements & Contracts

### 1. Stream Idle Watchdog Retry, Accurate Tool-Dispatch Side-Effect Detection & Loopback Error Deduplication

- **`isTransientUpstreamStreamError()` (`src/main/models/stream-resilience.ts`)**:
  - Match TideHand's mid-stream idle watchdog error (`Stream idle timeout`, case-insensitive, including `DOMException('Stream idle timeout', 'TimeoutError')`) as a transient upstream stream error.
  - Keep pre-header `Request timeout` (300s headers timeout) and `AbortError` / `ECONNREFUSED` / TLS / proxy-auth errors non-retryable.
- **Client-side `tool_use` vs actual tool dispatch (`src/main/models/pi-proxy-usage-tap.ts`, `src/main/models/pi-proxy.ts`, `src/main/models/stream-resilience.ts`)**:
  - Distinguish remote server-side tool execution (`server_tool_use` and `mcp_tool_use` in Anthropic SSE) from client-side tool declarations (`tool_use`, `tool_calls`, `function_call`, `functionCall`).
  - Track `stepToolDispatched` per upstream request in `piProxy` (set `true` if any `POST /<token>/tool` arrives while the request is in flight).
  - Unconditionally revoke `transientRetryPending` and `transientRetryExpectedContinuationSig` whenever any `POST /<token>/tool` arrives (even after `inFlight` flips `false`), and require `inFlightToolCalls === 0` in `isAuthorizedTransientRetry` so a late/in-flight or `EXECUTION_UNKNOWN` `/tool` call can never be cleared and replayed by a subsequent model retry.
  - In `classifyPiProxyStreamFailure()`, set `hasUnconfirmedSideEffect` when `emittedServerToolUse`, `stepToolDispatched`, legacy `emittedToolCall` (when neither `emittedServerToolUse` nor `stepToolDispatched` is provided by a legacy caller), `inFlightToolCalls > 0`, or `faultSource === 'loopback_client_closed'`.
  - When a mid-stream `ECONNRESET` or `Stream idle timeout` interrupts an SSE response that only streamed thinking and/or an incomplete client-side `tool_use` block (zero `/tool` dispatches, `inFlightToolCalls === 0`, `!emittedVisibleText`, `!emittedServerToolUse`), classify as `MODEL_STREAM_INTERRUPTED` and authorize bounded single-step retry (`MAX_TRANSIENT_STEP_RETRIES = 2`, `MAX_TRANSIENT_RUN_RETRIES = 3`).
  - When `server_tool_use` / `mcp_tool_use` was emitted or a `/tool` call was dispatched / is in flight, continue to fail closed as `EXECUTION_UNKNOWN` with zero retry.
- **Loopback secondary error filtering (`src/main/models/pi.ts`)**:
  - In `mergePiErrorDetails()`, when `proxyDetail?.protocolMessage` already describes an upstream failure (`Upstream stream interrupted...` / `Upstream model request failed...` / `Model stream closed...`) and `assistantErrorMessage` is a loopback disconnect echo (optionally prefixed with `Error:` / `TypeError:` / `APIError:` / `ConnectionError:`, such as `ECONNRESET`, `socket connection was closed`, `socket hang up`, `other side closed`, `terminated`, `fetch failed`), do NOT concatenate `| ${assistantErrorMessage}`.
  - When `assistantErrorMessage` is retained on its own (e.g. direct SDK mode), strip Bun's internal `For more information, pass \`verbose: true\` in the second argument to fetch()` hint.

### 2. Pre-Execution Tool Error Isolation in `EffectTracker`

- **`EffectTracker` (`src/main/models/runtime-events.ts`)**:
  - Track active non-read-only calls with their `ToolEffectClass` in `inFlightNonReadOnly: Map<string, ToolEffectClass>`.
  - Support `start(callId, effectClass, { deferCommitUntilFinish?: boolean })`:
    - CLI-native tools (`native_tool_start`, default `deferCommitUntilFinish = false`) continue to set `completedExternalMutation = true` immediately on `start()` because the CLI runtime executes them without host pre-validation.
    - Host-bridged tools (`onToolStart`, `deferCommitUntilFinish: true`) defer setting `completedExternalMutation = true` until `finish()`; while in flight, `inFlightNonReadOnlyCount > 0` already forces `requiresVerification = true` in `dispatch.ts`.
  - On `finish(callId, options?: { unexecuted?: boolean })`: remove `callId` from `inFlightNonReadOnly`; if its recorded effect class is `'external_mutation'` and `options?.unexecuted !== true`, set `completedExternalMutation = true`.
- **Two-phase `intent()` stamp + proven pre-execution error allowlist (`src/shared/tool-errors.ts`, `src/main/domains/tools.ts`, `src/main/models/attempt-guards.ts`, `src/main/models/dispatch.ts`)**:
  - Add an unforgeable in-process `WeakSet<object>` stamp (`markPostIntentToolError` / `isPostIntentToolError`) in `src/shared/tool-errors.ts`.
  - In `src/main/domains/tools.ts`, track `let intentMarked = false` inside the tool execution closure (`() => { intentMarked = true; receipt.markIntent(); }`); whenever `intentMarked === true` and execution enters `catch`, stamp the final thrown `HostError` with `markPostIntentToolError(error)` so errors thrown **after** side-effect commitment (such as `http_request` post-redirect `WEB_URL_BLOCKED` / `WEB_URL_INVALID` or post-`intent()` browser driver `INVALID_TOOL_ARGUMENTS` / `SENSITIVE_PATH_BLOCKED` / `VAULT_ACCESS_DENIED`) can NEVER be misclassified as unexecuted.
  - Export `isProvenPreExecutionToolError(error: unknown): boolean` returning `false` immediately if `isPostIntentToolError(error)` is true, and otherwise matching strictly pre-`intent()` `HostError` codes:
    - `INVALID_TOOL_ARGUMENTS`
    - `MCP_INVALID_TOOL_INPUT`
    - `INVALID_TOOL_INPUT`
    - `TOOL_NOT_AVAILABLE`
    - `MODEL_TOOL_DENIED`
    - `PLAN_MODE_READ_ONLY`
    - `PROACTIVE_READ_ONLY_BLOCKED`
    - `SENSITIVE_PATH_BLOCKED`
    - `VAULT_ACCESS_DENIED`
    - `WEB_URL_INVALID`
    - `WEB_URL_BLOCKED`
    - `SETTINGS_SECRET_FIELD_FORBIDDEN`
    - `TOOL_APPROVAL_DENIED`
    - `TOOL_GRANT_CHANGED`
  - Pass `{ unexecuted: isProvenPreExecutionToolError(toolErr) }` from `dispatch.ts` to `attemptGuards.onToolFinish(...)`.
  - Any runtime error after `intent()` (even if its error code is in the allowlist), any non-allowlisted runtime error (`MCP_TOOL_ERROR`, `HTTP_REQUEST_FAILED`, `SHELL_FAILED`, network errors, unknown errors), and all CLI-native tool finishes keep `unexecuted: false` (fail-closed).
  - As a result, a run whose only mutating tool attempts failed validation before `intent()` preserves deterministic cutoffs (`MODEL_TOOL_LOOP_DETECTED`, `MODEL_PROTOCOL_TIMEOUT`, `MODEL_TURN_STALL_TIMEOUT`) without masking them as `EXECUTION_UNKNOWN`, and surfaces `switchOffer` when eligible.

### 3. `http_request` `body` / `json` Ergonomics & Safe Normalization

- **`src/main/domains/http-request-tool.ts`**:
  - Clarify `json` schema description so models know to pass a native JSON object/array/value directly (not a pre-stringified string), and clarify `body` as raw UTF-8 string (recommending `json` for structured payloads).
  - Before Zod validation inside `executeHttpRequest()`, if `rawInput` is a plain record where `body` is strictly a plain object (`Object.getPrototypeOf(body) === Object.prototype || null`) or an array (`Array.isArray(body)`) and `json === undefined`, safely normalize it to `{ ...rest, json: body }` so models passing `{ body: { ... } }` succeed cleanly (preserving mutual-exclusivity rejection if both `body` and `json` are present, GET/HEAD body rejection, byte-size limit checks, default `Content-Type: application/json`, SSRF, Vault, and approval rules, while still rejecting non-plain objects such as `Date`/`Map`/`Set`/`RegExp`/`Buffer`).
  - Pass an explicit self-correction hint to `parseToolArguments()` explaining `body` (UTF-8 string) vs `json` (structured JSON object/array).

### 4. Localized Unified Inbox Failure Cards (Host, Desktop & Mobile)

- **Shared failure formatting (`packages/i18n/src/error-mapper.ts`, `src/main/domains/inbox-types.ts`, `src/main/domains/inbox-sources.ts`, `src/main/domains/inbox-group-and-flow-failures.ts`, `src/main/domains/inbox.ts`)**:
  - Export `formatInboxRunFailureMessage(item, locale)` from `@tidehand/i18n` as the single shared pure formatter for `failed_bot_turn`, `failed_flow_run`, and `switch_offer` items across Host, Desktop, and Mobile (bypassing `browserAuthRequired` / `unattendedBlocked` guardrails, resolving canonical `HOST_ERROR_CODE_RE` codes from `payload.error` with fallback to `payload.switchOffer.reason` on `switch_offer`, and attributing Group Chat `botName` from `payload.botName` or legacy host `"Name: ..."` prefixes).
  - Use `formatInboxRunFailureText(run, fallback, extraCode)` consistently across `inbox-sources.ts`, `inbox-group-and-flow-failures.ts`, and `inbox.ts` (`inbox.dismiss` fallback path for archived/non-chat sessions so Handled rows never expose raw `protocolMessage` or enum codes), aligning non-enum `run.error` fallback to `extraCode` across all three layers.
  - For Group Chat `failed_bot_turn` and `switch_offer`, include `botName` in `payload` so clients can attribute `${botName}: ${localizedError}` cleanly.
- **Desktop (`InboxItemBody.tsx`, `InboxTriageCard.tsx`) & Mobile (`MobileInboxTriageCard.tsx`)**:
  - Consume `formatInboxRunFailureMessage(item, locale)` in Desktop (`InboxItemBody.tsx` title/summary and `InboxTriageCard.tsx` checkbox `aria-label`) and Mobile (`MobileInboxTriageCard.tsx` title/summary).
  - Keep raw `error`, `reason`, `protocolMessage`, and `errRef` exclusively inside the collapsible **Diagnostic details / 诊断详情** section on Desktop (and Run Details / Chat Error Card on Mobile).

## Failure Handling & Impact

- **Zero weakening of fail-closed guarantees**:
  - Server-side tool execution (`server_tool_use`), actual `/tool` dispatches (`stepToolDispatched` / `inFlightToolCalls > 0`), visible-text-already-streamed breaks, and post-`intent()` tool errors all remain strictly fail-closed.
  - Genuine 3-turn contract loops still abort cleanly with `MODEL_TOOL_LOOP_DETECTED`.
- **Backward compatibility**:
  - Wire contracts (`UnifiedInboxItem`) remain backward-compatible: existing `payload.error` / `payload.errorDetail` fields are unchanged, and host-side `title`/`summary` remain non-empty human-readable strings for older clients.
- **No user-facing capability/permission surface change**:
  - `http_request` keeps the same name, approval tier (`L2_confirm`), Vault/HTTPS/SSRF constraints, and schema properties; verify `pnpm check:system-skills` stays green.

## Acceptance Criteria

1. `isTransientUpstreamStreamError(new DOMException('Stream idle timeout', 'TimeoutError'))` returns `true`, while `new DOMException('Request timeout', 'TimeoutError')` and `AbortError` return `false`.
2. In `piProxy`, an upstream SSE break (`ECONNRESET` or `Stream idle timeout`) during an incomplete client-side `tool_use` block with zero `/tool` calls classifies as `MODEL_STREAM_INTERRUPTED` and authorizes bounded single-step retry; emitting `server_tool_use` or having an active/dispatched `/tool` call still fails closed as `EXECUTION_UNKNOWN` with zero retry.
3. `mergePiErrorDetails()` drops redundant loopback `ECONNRESET` / Bun `verbose: true` suffixes when `proxyDetail.protocolMessage` already describes the upstream failure, and strips the Bun `verbose: true` hint in standalone messages.
4. `EffectTracker` does NOT set `completedExternalMutation = true` when a mutating tool (e.g., `http_request` POST or MCP tool) fails with a proven pre-execution error (`INVALID_TOOL_ARGUMENTS`, `MCP_INVALID_TOOL_INPUT`, etc.), while still marking `inFlightNonReadOnlyCount > 0` while in flight and `completedExternalMutation = true` on execution completion or post-execution failure.
5. End-to-end `dispatch()` preserves `MODEL_TOOL_LOOP_DETECTED` + `switchOffer` (instead of masking as `EXECUTION_UNKNOWN`) when a model hits a 3-turn `INVALID_TOOL_ARGUMENTS` loop on `http_request` POST with zero actual writes.
6. `http_request` accepts a plain JSON object/array passed in `body` (when `json` is omitted) by normalizing it to JSON serialization with `Content-Type: application/json`, while still rejecting `{ body, json }` mutual exclusivity, `GET` with body, oversized payloads, and non-object invalid `body` types with a clear hint.
7. Unified Inbox `failed_bot_turn`, `failed_flow_run`, and `switch_offer` items never expose raw `protocolMessage` or raw `MODEL_TOOL_LOOP_DETECTED` enum strings as primary card titles on Host, Desktop, or Mobile, and render localized EN / `zh-CN` messages while preserving raw diagnostics in `payload`.
8. Targeted test suites, `pnpm typecheck`, `pnpm lint`, `pnpm check:i18n`, and `pnpm check:system-skills` all pass.
