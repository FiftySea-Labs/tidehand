# Async/Sync Delegation Error Propagation & Wrapped Deterministic Cutoff Attribution

## Background & Production Forensics

Production forensics on a background BOT delegation (`task_fa71b115` -> child run `9678b343`, running `MiniMax-M3.1-Flash` under the `pi` harness) uncovered two interacting observability and UX defects that remain unaddressed on `main` (`06a943da`) even after pre-execution effect isolation (`392727e1` / `664433b8`) and progress-aware contract loop guarding (`06a943da`):

1. **Deterministic local cutoffs masked behind opaque `EXECUTION_UNKNOWN` copy (`packages/i18n/src/error-mapper.ts`, `src/main/runtime/run-error-detail.ts`, `src/main/runtime/runs.ts`)**:
   - Earlier in run `9678b343`, the child BOT legitimately executed mutating `run_shell` commands (creating a backup archive and split parts), so `effectSummary.completedExternalMutation` was genuinely `true`.
   - Minutes later, `MiniMax-M3.1-Flash` emitted the exact same malformed JSON tool payload (`{"content_type":"application/zip","filenameminecraft-auto-2026-12-11.tar.gz.part01.zip.filename":""}`) to `Notion · notion-create-file-upload` (`mcp_6e842e3215eb1f4ffcbd8767444ff85a`) on three consecutive turns. Local MCP validation rejected all three with `MCP_INVALID_TOOL_INPUT`, tripping `ToolLoopGuard` (`stalledStreak = 3`) -> `MODEL_TOOL_LOOP_DETECTED`.
   - `dispatch.ts` correctly preserved TideHand's fail-closed anti-duplicate boundary (`requiresVerification === true` -> `EXECUTION_UNKNOWN`, `status: 'interrupted'`, `needsVerification: true`, no `switchOffer`, no auto-failover), and persisted `errorDetail: { errRef: 'runtime/EXECUTION_UNKNOWN', reason: 'MODEL_TOOL_LOOP_DETECTED', toolLoop: { kind: 'contract', count: 3, toolName: 'mcp_6e842e3215eb1f4ffcbd8767444ff85a' } }`.
   - However, two presentation gaps remained:
     - `run-error-detail.ts` persisted only the opaque MCP hash `mcp_6e842e3215eb1f4ffcbd8767444ff85a` in `toolLoop.toolName` without resolving the human-readable `toolLabel` (`Notion · notion-create-file-upload`) already captured on `run.steps`.
     - `formatHostError('EXECUTION_UNKNOWN', locale, details)` ignored `details.reason` and `details.toolLoop`, falling back to generic `errors.host.EXECUTION_UNKNOWN` copy across Chat Error Cards, Run Details, Unified Inbox, and Mobile—hiding the deterministic cutoff cause (`MODEL_TOOL_LOOP_DETECTED`, `MODEL_PROTOCOL_TIMEOUT`, or `MODEL_TURN_STALL_TIMEOUT`).

2. **Async & sync BOT delegation settlement drops `errorDetail` (`src/main/domains/bot-collab-tools.ts`, `src/main/domains/bots.ts`, `src/main/domains/object-calls.ts`, Desktop & Mobile delegation cards)**:
   - In `createBotTasksDomain().settleRun()`, `async_bot_tasks`, `bots.appendDelegationResult()`, and `wakeupInstruction` only forwarded `run.error` (`"EXECUTION_UNKNOWN"`), dropping `run.errorDetail`, `run.needsVerification`, and the child run's latest failed step context.
   - As a result, the parent BOT received only `[我的世界助手 · interrupted] EXECUTION_UNKNOWN`, forcing it to guess the failure mode blindly, while `get_bot_task`, `botTasks.list`, Desktop `MessageItem`, and Mobile `BotDelegationResultCard` also lacked structured failure context and localized rendering.
   - Similarly, synchronous `object-calls.ts` threw `CHILD_RESULT_UNKNOWN` with only `{ childRunId, needsVerification: true }`, omitting the child run's sanitized `errorDetail`, and returned bare `error: childRun.error` on non-verification failures.

## Reference Architecture Assessment

- **Multi-agent supervisor-worker failure handoffs**:
  - Supervisor agents need two orthogonal facts when a worker aborts: (a) **causal attribution** (why the worker stopped—e.g. repeated invalid arguments on a named tool, protocol timeout, stall) so the supervisor can adapt its retry strategy instead of repeating the same mistake, and (b) **side-effect safety posture** (`needsVerification: true`) so the supervisor still checks external state before re-running mutating work.
  - Exposing raw upstream stack traces or unredacted tool payloads across agent boundaries risks leaking secrets or bloated prompts; bounded, redacted structured diagnostics (`errorDetail` + single concise last-failed-step summary) provide exact diagnostic value within a tight token budget.
- **TideHand Architecture Decision**:
  - **Preserve every fail-closed / anti-duplicate invariant unchanged**: `dispatch.ts` and `runs.ts` continue to settle mutated runs interrupted by deterministic cutoffs as `status: 'interrupted'`, `error: 'EXECUTION_UNKNOWN'`, `needsVerification: true`, `switchOffer: undefined`, with zero silent retry or auto-failover.
  - **Resolve human-readable `toolLabel` at run-error settlement** from the run's recorded steps so `RunToolLoopDetail` carries both machine `toolName` and readable `toolLabel`.
  - **Upgrade `@tidehand/i18n` `formatHostError()` as the single source of truth** so `EXECUTION_UNKNOWN` paired with a deterministic cutoff `reason`/`toolLoop` renders localized copy that names **both** the exact cutoff cause (and readable tool name when available) **and** the external-side-effect verification warning—automatically benefiting Desktop, Mobile, Unified Inbox, and Delegation Cards.
  - **Propagate sanitized `errorDetail` and `needsVerification` across async and sync delegations** (`async_bot_tasks`, `DelegationResultMeta`, parent wakeup instructions, `get_bot_task`, `botTasks.list`, `object-calls.ts`, Desktop `MessageItem`, and Mobile `BotDelegationResultCard`).

## Requirements & Contracts

### 1. Friendly `toolLabel` Resolution on `RunToolLoopDetail`

- **`src/shared/host.ts` & `packages/i18n/src/error-mapper.ts`**:
  - Extend `RunToolLoopDetail` and `HostErrorDetails['toolLoop']` with optional `toolLabel?: string` (fully backward-compatible).
- **`src/main/runtime/run-error-detail.ts` & `src/main/runtime/runs.ts`**:
  - Extend `buildRunErrorDetail(error, code, diag, options?: { steps?: readonly RunStep[] })`.
  - In `runs.ts` error settlement, obtain `currentRun = get(run.id)` before calling `buildRunErrorDetail(error, code, diag, { steps: currentRun?.steps })`.
  - When `toolLoop` is constructed with `toolName` and no explicit `toolLabel`, scan `options?.steps` in reverse for the latest step matching `step.name === toolLoop.toolName` whose trimmed `step.label` is non-empty; redact and cap it to 120 characters as `toolLoop.toolLabel`.
  - Also preserve explicit `rawToolLoop.toolLabel` if already provided on `error.details.toolLoop` (redacted, capped to 120 chars).

### 2. Root-Cause-Preserving Localized Copy for Wrapped Deterministic Cutoffs

- **`packages/i18n/src/error-mapper.ts` & `packages/i18n/src/catalogs/{en,zh-CN}/errors.ts`**:
  - Add a shared helper `resolveReadableToolLoopLabel(toolLoop)` (and export `formatToolLoopSummary(toolLoop)` for technical diagnostic views) that prefers `toolLabel` and falls back to `toolName` only when `toolName` is not an opaque `mcp_<32-hex>` identifier (`!/^mcp_[0-9a-f]{16,}$/iu`).
  - When `formatHostError('EXECUTION_UNKNOWN', locale, details)` is called:
    - Detect underlying deterministic cutoff code from `details.reason` (e.g. `'MODEL_TOOL_LOOP_DETECTED'`, prefix `'MODEL_PROTOCOL_TIMEOUT'`, prefix `'MODEL_TURN_STALL_TIMEOUT'`) or `details.code` (when invoked directly on a `HostError`) or presence of `details.toolLoop`:
      - **`MODEL_TOOL_LOOP_DETECTED`**:
        - `kind === 'contract'` with `count > 0`: use named catalog key (`errors.host.EXECUTION_UNKNOWN_TOOL_LOOP_CONTRACT_NAMED` with `{ tool, count }`) when a readable tool label exists, otherwise `errors.host.EXECUTION_UNKNOWN_TOOL_LOOP_CONTRACT` (`{ count }`). Both EN and `zh-CN` copy state that the run stopped automatically due to repeated invalid tool arguments AND warn that earlier external actions may have already taken effect and must be verified before retrying.
        - `kind === 'consecutive'` with `count > 0`: named (`{ tool, count }`) or unnamed (`{ count }`) variant with verification warning.
        - `kind === 'pingpong'` / `kind === 'rotation'` with `count > 0`: loop variant (`{ count }`) with verification warning.
        - Generic `MODEL_TOOL_LOOP_DETECTED` fallback: `errors.host.EXECUTION_UNKNOWN_TOOL_LOOP` with verification warning.
      - **`MODEL_PROTOCOL_TIMEOUT`**: `errors.host.EXECUTION_UNKNOWN_PROTOCOL_TIMEOUT` stating model response timeout + verification warning.
      - **`MODEL_TURN_STALL_TIMEOUT`**: `errors.host.EXECUTION_UNKNOWN_TURN_STALL_TIMEOUT` stating prolonged inactivity abort + verification warning.
    - For all other `EXECUTION_UNKNOWN` calls (no deterministic cutoff metadata), keep exact `errors.host.EXECUTION_UNKNOWN` output unchanged.
  - Enhance direct `MODEL_TOOL_LOOP_DETECTED` formatting in `formatHostError()`: when `toolLoop.toolLabel` is explicitly present on `contract` or `consecutive`, use named variants (`errors.host.MODEL_TOOL_LOOP_DETECTED_CONTRACT_NAMED` / `errors.host.MODEL_TOOL_LOOP_DETECTED_CONSECUTIVE_NAMED`) so users immediately see which tool looped, while keeping existing unnamed variants intact when only legacy/raw `toolName` is present (preserving all existing assertions).
- **Technical Diagnostic Views (`ChatTurnErrorCard.tsx` on Desktop & Mobile, `RunFailureDiagnosis.tsx`, `InboxItemBody.tsx`)**:
  - When `errorDetail.toolLoop` is present, append a concise structured diagnostic line (e.g. `contract ×3 · Notion · notion-create-file-upload`) in collapsible technical details alongside `reason` and `errRef`.

### 3. End-to-End Delegation Error Propagation (Host, Desktop & Mobile)

- **New focused helper module `src/main/domains/delegation-error-format.ts`**:
  - `extractLastFailedStepSummary(run)`: inspects `run.steps` in reverse for the latest failed step and returns `{ label, error, errorDetail }` (redacted via `redactText`, bounded to 200 chars), or `undefined` if none.
  - `formatDelegationSystemErrorSummary(error, errorDetail)`: formats a concise human-readable error line for persisted `delegation_result` system message text (combining `formatHostError(error, 'en', errorDetail).message` with concise technical tags such as `[EXECUTION_UNKNOWN · MODEL_TOOL_LOOP_DETECTED]`), bounded and redacted.
  - `formatChildRunFailureForWakeup(run)`: builds a structured, concise, secret-redacted diagnostic block for parent BOT wakeup instructions when `run.status !== 'succeeded'`, including:
    - `Error`: canonical `run.error`
    - `Summary`: `formatHostError(error, 'en', run.errorDetail).message`
    - `Underlying reason`: `errorDetail.reason` (when distinct from `run.error`)
    - `Tool loop`: `${kind} (${count}x${displayTool ? `, tool: ${displayTool}` : ''})`
    - `Timeout`: `${timeoutKind}` + seconds when present
    - `Protocol detail`: `errorDetail.protocolMessage` when present
    - `Last failed step`: concise latest failed step label + error + redacted errorDetail when present
    - `Side-effect warning`: explicit verification reminder when `run.needsVerification === true`
    - Preserves any partial child `run.text` (capped) below the failure block so partial progress is never lost.
  - `buildDelegationErrorFields(run, task)`: shared helper returning `{ error, errorDetail, needsVerification }` consistently for `settleRun()`, `get_bot_task`, and `botTasks.list`.
- **Persistence & RPC Contracts (`src/main/domains/bot-collab-tools.ts`, `src/main/domains/bots/types.ts`, `src/main/domains/bots.ts`, `src/main/domains/object-calls.ts`)**:
  - Add optional `errorDetail?: RunErrorDetail` and `needsVerification?: boolean` to `AsyncBotTaskRecord` and `DelegationResultMeta`.
  - In `createBotTasksDomain().settleRun()`:
    - Persist `errorDetail` and `needsVerification` onto `async_bot_tasks`.
    - Pass `errorDetail` and `needsVerification` into `bots.appendDelegationResult(...)`.
    - Use `formatChildRunFailureForWakeup(run)` for `outcomeBody` in `wakeupInstruction` when `run.status !== 'succeeded'`.
  - In `bots.appendDelegationResult()`:
    - When `payload.error && !payload.resultExcerpt`, use `formatDelegationSystemErrorSummary(payload.error, payload.errorDetail)` for the persisted system message `body` instead of raw `payload.error`.
  - In `get_bot_task` (both single-task and list responses) and `botTasks.list` RPC:
    - Return `errorDetail` and `needsVerification` (and on single-task lookup for failed/interrupted runs, also `errorSummary` and `lastFailedStep`).
  - In `object-calls.ts`:
    - When `childRun.needsVerification` is true, include sanitized child failure metadata (`childError`, `reason`, `toolLoop`, `protocolMessage`, `errRef`) inside `HostError('CHILD_RESULT_UNKNOWN', ...)` details so synchronous parent callers and diagnostics also know why the child stopped.
    - When returning a failed/interrupted child result without `needsVerification`, include `errorDetail` when present; expose `errorDetail` on `runs.children` as well.
- **Desktop & Mobile Delegation Result Cards (`src/renderer/features/bots/live-types.ts`, `src/renderer/features/bots/MessageItem.tsx`, `apps/mobile/src/features/bots/botChatStore.ts`, `apps/mobile/src/components/bot-chat/BotDelegationResultCard.tsx`)**:
  - Add optional `errorDetail?: RunErrorDetail` / `MobileRunErrorDetail` and `needsVerification?: boolean` to Desktop and Mobile delegation types (`DelegationResultMeta`, `AsyncBotTaskItem`, `MobileDelegationResultMeta`, `MobileAsyncBotTask`).
  - In Desktop `MessageItem.tsx` and Mobile `BotDelegationResultCard.tsx`:
    - When `d.error && !d.resultExcerpt` and `HOST_ERROR_CODE_PATTERN.test(d.error.trim())`, render the localized `formatError(d.error, d.errorDetail).message` / `formatMobileError(language, d.error, d.errorDetail).message` instead of raw `EXECUTION_UNKNOWN`.
    - In Mobile `BotDelegationResultCard.tsx`, localize `d.status === 'interrupted'` via `domain.status.interrupted`.

## Failure Handling & Impact

- **Zero weakening of fail-closed / anti-duplicate invariants**:
  - `dispatch.ts` and `runs.ts` keep `status: 'interrupted'`, `error: 'EXECUTION_UNKNOWN'`, `needsVerification: true`, and `switchOffer: undefined` whenever `requiresVerification === true`.
  - No automatic retry or silent failover is introduced for runs with prior external mutations.
- **Secret redaction & bounded payloads**:
  - `toolLabel`, `lastFailedStep.errorDetail`, and wakeup diagnostic summaries pass through `redactText` and strict length caps so credentials/tokens never leak across BOT boundaries or into persisted system messages.
- **Backward compatibility**:
  - All new fields (`toolLabel`, `errorDetail`, `needsVerification`) are optional; legacy database rows and older Mobile/Desktop clients degrade gracefully.
- **System Skills / Product Catalog impact**:
  - No tool names, permission tiers, settings, or user-facing workflows change; `pnpm check:system-skills` must remain green.

## Acceptance Criteria

1. When a run hits `MODEL_TOOL_LOOP_DETECTED` after a real external mutation (`run_shell`), `runs.ts` settles `status: 'interrupted'`, `error: 'EXECUTION_UNKNOWN'`, `needsVerification: true`, `switchOffer: undefined`, and `errorDetail.toolLoop.toolLabel` resolves to the friendly step label (e.g. `Notion · notion-create-file-upload`) from `currentRun.steps`.
2. `formatHostError('EXECUTION_UNKNOWN', locale, detail)` in both `en` and `zh-CN`:
   - Preserves the exact generic `errors.host.EXECUTION_UNKNOWN` message when `detail` has no deterministic cutoff reason;
   - Renders root-cause-specific copy naming BOTH the cutoff cause (plus friendly tool label when available, never exposing opaque `mcp_<32-hex>` hashes in headlines) AND the side-effect verification warning for `MODEL_TOOL_LOOP_DETECTED` (`contract` / `consecutive` / `pingpong` / `rotation`), `MODEL_PROTOCOL_TIMEOUT`, and `MODEL_TURN_STALL_TIMEOUT`.
3. `createBotTasksDomain().settleRun()` persists `errorDetail` and `needsVerification` on `async_bot_tasks`, passes them to `bots.appendDelegationResult()`, formats a readable system message body instead of bare `EXECUTION_UNKNOWN`, and injects structured root-cause + last-failed-step + side-effect warning into the parent BOT's `wakeupInstruction` (with secrets redacted).
4. `get_bot_task` (single and list), `botTasks.list`, and synchronous `object-calls.ts` (`CHILD_RESULT_UNKNOWN` and failed returns) propagate `errorDetail` / `needsVerification` cleanly.
5. Desktop (`MessageItem`, `ChatTurnErrorCard`, `RunFailureDiagnosis`, `InboxItemBody`) and Mobile (`BotDelegationResultCard`, `ChatTurnErrorCard`, `MobileInboxTriageCard`) render the localized root-cause-preserving message for wrapped deterministic cutoffs and show `toolLoop` details inside collapsible diagnostics.
6. Targeted unit tests (Host runtime, bot-collab-tools, i18n, Desktop renderer, Mobile), `pnpm typecheck`, `pnpm lint`, `pnpm check:i18n`, and `pnpm check:system-skills` all pass cleanly.
