# Run Retry Routing, Failed-Step Attribution, Message Retry Parity & MCP Schema Hardening

## Background

Production forensics on desktop `v0.1.9` uncovered four related execution reliability and UX defects:

1. **Run Detail Retry misrouted non-chat triggers (`RunDetailCanvas.tsx`, `i18n`)**:
   - `canRetryDirectly()` only checked `props.run.request.target.sessionId && !props.bot?.archived` without inspecting `props.run.request.trigger`.
   - `handleRetry()` unconditionally invoked `conversations.retry` for any non-Flow run carrying `target.sessionId`, even for `schedule` and `schedule_trial` runs, which `bots.ts` strictly rejects with `RUN_NOT_RETRYABLE`.
   - `RunDetailCanvas` did not clear `action.error()` when switching between runs, and `RUN_NOT_RETRYABLE`, `SCHEDULE_NOT_FOUND`, and `APP_INTERRUPTED` lacked dedicated localized copy in `@tidehand/i18n`, falling back to the generic `Operation could not be completed.` message.
   - `handleConfirmUpgradeBlockedExecutor()` similarly fell back to `conversations.retry` for non-`bot_message` runs without checking `trigger === 'bot_message'`.

2. **Message-level Retry / Regenerate parity gaps (Desktop & Mobile)**:
   - Desktop `MessageItem.tsx` rendered the hover Retry action for any assistant message with `runId`, including automated (`schedule`, `schedule_trial`, `proactive`, `follow_up`, `object_call`) replies that `conversations.retry` rejects.
   - Mobile `BotMessageActionSheet.tsx` rendered Regenerate for every assistant message (including automated replies and messages without `runId`), and `BotChatScreenModals.tsx` invoked `retryBotMessage(botId, resolvedSessionId, mid)` without passing `runId`, failing `conversations.retry`'s required `runId` validation.

3. **Misleading failed-step attribution on `APP_INTERRUPTED` and self-recovered tool calls (`run-detail-utils.ts`)**:
   - `findFailedStepAnchor()` selected the first runtime step with `status === 'failed' || status === 'unknown'`.
   - When an early tool call failed (e.g., `Notion · notion-query-data-sources` failing schema validation twice, then succeeding on the third attempt and proceeding through 13 more successful steps) and the app later closed/restarted (`APP_INTERRUPTED`), the diagnosis banner falsely blamed the early recovered Notion step as the failure cause.

4. **Opaque MCP `anyOf`/`oneOf` schema errors and numeric-string tool arguments (`mcp-schema.ts`, `mcp.ts`)**:
   - Models such as `MiniMax-M3.1-Flash` frequently serialize integer/numeric tool arguments as JSON strings (e.g., `"limit": "60"`).
   - Compared with server-delegated MCP bridges (which forward raw args to the upstream server so models receive field-level Zod/JSON Schema errors and self-correct on the next turn), TideHand intentionally validates locally before approval/execution to avoid spurious approvals or locked flow steps. However, `validateNode()` in `mcp-schema.ts` omitted `tracker` when checking `anyOf`/`oneOf` branches—collapsing `data.limit: Expected integer (received string)` into the opaque `data: Value did not match any allowed schema variant` and causing repeated blind retries.

## Requirements & Contracts

### 1. Trigger-Aware Run Detail Retry Routing (`run-detail-utils.ts`, `RunDetailCanvas.tsx`, `@tidehand/i18n`)

- Extract a pure `resolveRunRetryStrategy(params)` helper in `src/renderer/shared/execution/run-detail/run-detail-utils.ts`:
  - Returns `undefined` when the run is active.
  - Returns `{ kind: 'custom' }` when `hasCustomRerun` is true (preserving embedded `FlowRunViewport` rerun modals).
  - For `trigger === 'schedule' || trigger === 'schedule_trial'`:
    - If `origin.scheduleId` is a non-empty string and the target executor (`flow` or `bot`) is not archived, returns `{ kind: 'schedule', scheduleId }`.
    - Otherwise, falls back to `{ kind: 'flow' }` only for non-archived Flow runs; returns `undefined` for BOT runs missing `scheduleId`.
  - For Flow runs without a schedule (`executor.kind === 'flow'`): returns `{ kind: 'flow' }` when `!flow?.archived`.
  - For BOT runs: returns `{ kind: 'conversation', botId, sessionId }` **strictly** when `trigger === 'bot_message'`, `origin?.delegationWakeup !== true`, `target.sessionId` is present, and `!bot?.archived`.
  - All other triggers (`proactive`, `follow_up`, `object_call`, `group_message`, `memory_review`, `memory_curation`, `flow_retrospective`, and `delegationWakeup`) return `undefined` so no non-functional Retry button is shown.
- In `src/main/domains/bots.ts`:
  - `conversations.retry` also explicitly rejects `original.request.origin?.delegationWakeup === true` with `HostError('RUN_NOT_RETRYABLE')` instead of failing later with `INVALID_FIELD`.
- In `RunDetailCanvas.tsx`:
  - Drive `canRetryDirectly()`, `canAutoRerunAfterTrust()`, `handleRetry()`, and `handleConfirmUpgradeBlockedExecutor()` from the same `retryStrategy()` contract (sharing `runScheduleRetry(scheduleId)` and honoring `target.canRetry`).
  - For `{ kind: 'schedule', scheduleId }`, fetch the rule via `schedules.list`, throw `HostFailure('SCHEDULE_NOT_FOUND')` if deleted/missing, invoke `schedules.runNow` with `expectedVersion` and a fresh `requestId()`, and navigate to the returned run (`res.runId ?? res.id`).
  - Call `action.clearError()` inside the `runId` reset effect so switching runs clears prior action errors.
- In `@tidehand/i18n` (`en/errors.ts` and `zh-CN/errors.ts`), add explicit localized messages for `RUN_NOT_RETRYABLE`, `SCHEDULE_NOT_FOUND`, and `APP_INTERRUPTED`.

### 2. Message-Level Retry / Regenerate Parity (Desktop & Mobile)

- **Desktop**: Add a pure helper `isDesktopBotMessageRetryable(message, run)` used by `MessageItem.tsx`:
  - Returns `true` only when `message.runId` is non-empty, `normalizeMessageTriggerMeta(message.trigger)` is `undefined`, and (when `run` is present) `run.request.trigger === 'bot_message' && run.request.origin?.delegationWakeup !== true`.
  - Hide the hover Retry button for automated assistant turns (`schedule`, `schedule_trial`, `proactive_*`, `follow_up`, `delegation_wakeup`).
- **Mobile**: Add a pure helper `canRegenerateMobileAssistantMessage(message)` used by `BotMessageActionSheet.tsx`:
  - Returns `true` only when `message.role === 'assistant'`, `message.runId` is non-empty, and `!message.trigger`.
  - Update `onRegenerate` to pass `(messageId, runId)` (or the message object) so `BotChatScreenModals.tsx` calls `retryBotMessage(botId, resolvedSessionId, message.id, message.runId)` with the required `runId`.

### 3. Accurate Failed-Step Attribution (`run-detail-utils.ts`)

- Update `findFailedStepAnchor(run, declaredSteps, stepResults)`:
  - Keep declared Flow DAG step failures highest priority.
  - For run-level interruptions (`run.error === 'APP_INTERRUPTED' || run.error === 'RUN_CANCELLED' || run.status === 'cancelled'`), only anchor to the **last** runtime step with `status === 'unknown'` (actively in-flight at interruption); never attribute app-exit/cancellation to an earlier `failed` step.
  - For other failed/interrupted runs, scan runtime steps from the **end** (`steps.length - 1` down to `0`) to pick the latest `failed` / `unknown` step, and ignore an earlier `failed` step if a subsequent step for the same tool (`step.name`) succeeded (`confirmed`).

### 4. MCP Schema Safe Scalar Coercion & Exact `anyOf`/`oneOf` Diagnostics (`mcp-argument-validator.ts`, `mcp-schema.ts`, `mcp.ts`)

- Add `coerceToolArguments(value, shape): Data` and `normalizeAndValidateToolArguments(value, shape): Data` in `src/main/domains/mcp-argument-validator.ts` (re-exported from `src/main/domains/mcp-schema.ts`):
  - Pure, non-mutating copy bounded by `MAX_TOOL_SCHEMA_DEPTH`, `MAX_ARRAY_VALIDATION_ITEMS`, and a shared traversal step budget (`MAX_VALIDATION_STEPS`).
  - Never coerces any value that already validates against the schema node.
  - Never coerces a string when `'string'` is among the schema node's allowed types (including `anyOf`/`oneOf` unions containing a string branch).
  - Only performs unambiguous scalar coercions when `'string'` is NOT allowed:
    - `integer`: strict RFC 8259 integer `/^-?(?:0|[1-9]\d*)$/` parsed via `Number(s)` where `Number.isSafeInteger(n)` (preventing leading-zero codes, phone numbers, or 64-bit ID corruption).
    - `number`: strict RFC 8259 finite decimal/scientific string `/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/` where `Number.isFinite(n)`.
    - `boolean`: exact `'true'` -> `true` or `'false'` -> `false`.
  - Respects `enum` / `const` (only keeps coerced value if it satisfies `enum` / `const`).
  - Handles `$ref`, `allOf`, `anyOf`, `oneOf` (collecting all single-match coerced outcomes and accepting only when a unique candidate exists so ambiguous `oneOf` inputs remain fail-closed), objects (using `Object.defineProperty` to guard against prototype pollution), and arrays recursively.
- Enhance `validateNode()` in `src/main/domains/mcp-argument-validator.ts` for failed `anyOf` and 0-match `oneOf` combinators:
  - Collect per-branch `ValidationFailure` diagnostics in a single pass (bounded by the shared step budget) and score object-branch affinity recursively through `allOf` and `$ref` (prioritizing matching `const` / single-value `enum` discriminators such as `mode: "rows"`, overlapping declared properties, and deeper failure path specificity).
  - If all branches mismatch on a shared discriminator property (e.g., typo `mode: "row"`), report that discriminator field directly instead of blaming a negative-score branch's required fields; if `best.score < 0` with no shared discriminator mismatch, fall back cleanly to the union-level error.
  - Propagate the winning branch's exact `path` and `reason` (e.g., `data.limit: Expected integer (received string)`) only when `best.score > 0` (or `best.score >= 0` with a deeper child path).
- Wire `normalizeAndValidateToolArguments()` into `src/main/domains/mcp.ts` (`isArgumentsInvalidForCachedMatch`, `reconcileDiscoveredTool`, and both `stdio` and HTTP `tools/call` dispatch) so coerced arguments are what actually get sent to the MCP server without mutating caller inputs.

## Failure Handling & Impact

- **Backward compatible**: `validateToolArguments()` remains exported and unchanged in signature; existing callers and tests continue to work while gaining exact `anyOf`/`oneOf` diagnostics.
- **Fail-closed safety preserved**: Invalid non-numeric strings (e.g., `"abc"`), out-of-range numbers (e.g., `"999"` for `maximum: 100`), unsafe integers, and ambiguous `oneOf` inputs still fail cleanly with `MCP_INVALID_TOOL_INPUT` and now include the exact offending field path.
- **No accidental retries on unsupported triggers**: Non-retryable triggers hide Retry controls across Run Detail and chat message menus, and even direct RPC errors surface clear localized explanations.

## Acceptance Criteria

1. Desktop Run Detail shows Retry for `schedule` / `schedule_trial` runs with `origin.scheduleId` and dispatches `schedules.runNow` (navigating to the new run), shows `SCHEDULE_NOT_FOUND` cleanly if the rule was deleted, hides Retry for `proactive` / `follow_up` / `object_call` / `group_message` / `memory_*` runs, and clears stale `action.error()` on run switch.
2. `@tidehand/i18n` provides EN and `zh-CN` copy for `RUN_NOT_RETRYABLE`, `SCHEDULE_NOT_FOUND`, and `APP_INTERRUPTED`.
3. Desktop `MessageItem` and Mobile `BotMessageActionSheet` hide Retry/Regenerate for automated (`schedule`, `schedule_trial`, `proactive`, `follow_up`, `object_call`) assistant messages, and Mobile Regenerate passes `runId` to `retryBotMessage`.
4. `findFailedStepAnchor()` returns `undefined` for `APP_INTERRUPTED` runs whose only failed steps are earlier completed tool calls (and for runs where a failed tool step was later recovered by the same tool), while still anchoring to an in-flight `unknown` step or an unrecovered final failed step.
5. `normalizeAndValidateToolArguments()` safely coerces `"limit": "60"` inside Notion's `data.anyOf` (`mode: "rows"`) to `60` and forwards `limit: 60` in `mcp.ts` `tools/call`, while keeping string-allowed unions untouched and reporting exact `data.limit` field diagnostics when an invalid value cannot be coerced.
6. Targeted unit tests, `pnpm typecheck`, `pnpm lint`, `pnpm check:i18n`, and `pnpm check:system-skills` all pass cleanly.
