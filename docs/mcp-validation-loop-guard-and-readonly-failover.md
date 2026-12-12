# Multi-Violation MCP Schema Diagnostics, Progress-Aware Contract Loop Guard & Zero-Side-Effect Mid-Turn Auto-Failover

## Background & Production Forensics

Production forensics on a scheduled BOT run executing on `MiniMax-M3.1-Flash` under a user-configured multi-provider route (`autoFallback: true`) with a cross-provider backup exposed three interacting reliability and UX gaps:

1. **Single-error short-circuiting & root-only hints in MCP argument validation (`mcp-argument-validator.ts`, `tool-result-cache.ts`)**:
   - Calling `tool_describe` with three Notion MCP tools produced `36,339` bytes (`> TOOL_RESULT_OVERFLOW_BYTES = 24,576`), spilling the response and showing only the first `6,000` characters (`notion-fetch`), leaving `notion-query-data-sources` truncated out of the inline preview.
   - When the model guessed three Notion REST-style field names inside `data` (`data_source_id`, `page_size`, `sorts` instead of `data_source_url`, `limit`, `sort`), `validateNode()` short-circuited on the very first violation and `validateToolArguments()` emitted `allowedKeys` only for the root object (`["data"]`), forcing three separate error rounds to discover three mistakes on the same nested object.
2. **Progress-blind contract loop termination (`tool-loop-guard.ts`, `tool-loop-monitor.ts`)**:
   - `ToolLoopGuard` keyed contract streaks solely on `${toolName}\n${contractCategory}` with `DEFAULT_CONTRACT_CONSECUTIVE_LIMIT = 3` and marked `repeatedInvalidArgs = true`.
   - Even though the model actively fixed each reported field on every turn (`data_source_id` -> `data_source_url`, then removed `page_size`, leaving only `sorts` -> `sort`), the third distinct error immediately tripped `MODEL_TOOL_LOOP_DETECTED` (and stopped immediately when no `auxiliary` reviewer was configured), aborting one turn before success.
3. **Overly rigid pre-acceptance boundary for route `autoFallback` (`dispatch.ts`, `switch-offer.ts`, `SwitchOfferBanner.tsx`, `@tidehand/i18n`)**:
   - All 11 steps in the run were strictly read-only (`tool_search`, `read_skill`, `tool_describe`, `notion-fetch`, `Longbridge MCP · now`, and three pre-execution `MCP_INVALID_TOOL_INPUT` rejections) with zero external mutations (`requiresVerification === false`) and zero visible assistant output (`output === false`).
   - However, `dispatch.ts` only allowed the `while` failover loop to `continue` when `!sent || (outcome === 'unexecuted' && !accepted && !output && !effect)`. Once any thinking stream or read-only tool call began, `autoFallback` never intervened—even for deterministic read-only zero-output failures—and `SwitchOfferBanner` always displayed the generic mid-turn message without distinguishing whether auto-fallback was blocked by cross-provider handoff policy (`ask_on_cross_provider`) vs. partial assistant output.

## Comparative Architecture Evaluation

- **Narrow built-in loop guards**: Some agent runtimes limit deterministic contract-error matching to a small fixed set of built-in file tools (`Edit`/`Write`/`Read`) and only force immediate hard stops on repeated identical `(toolName, input, output)` fingerprints (`consecutiveStreak >= 4`), relying on upstream MCP servers (Zod/JSON Schema) to return structured multi-issue validation arrays.
- **Server-delegated MCP bridges**: Forwarding raw MCP arguments directly to upstream servers avoids single-error local short-circuiting, but sacrifices local pre-approval validation and cannot prevent invalid tool calls from triggering user approval dialogs or locking Flow steps.
- **TideHand Architecture Decision**:
  - Retain TideHand's local pre-execution MCP validation (essential for approval gating, Flow contract safety, and preventing spurious side-effect prompts), but upgrade it to **single-pass multi-violation collection with nested object / winning-union-branch `allowedKeys` and `requiredKeys` hints**, plus a compact `describedTools` summary on `tool_describe` overflow.
  - Retain TideHand's `invalid_tool_arguments` protection in `ToolLoopGuard`, but make it **progress-aware**: still trip at 3 consecutive turns on repeated identical input or recurring error signatures (including A<->B error oscillation), while allowing genuine step-by-step convergence up to a bounded progress cap (`max(contractConsecutiveLimit * 2, 6)`).
  - Leverage TideHand's existing `EffectTracker` (`!requiresVerification`) together with `!output` and `handoffPolicy` so routes with `autoFallback: true` automatically recover from mid-turn read-only zero-output failures whenever the next candidate can execute without crossing an unauthorized provider data boundary, and surface exact attribution when cross-provider handoff policy or partial output prevents silent failover.

## Requirements & Contracts

### 1. Multi-Violation MCP Validation & `tool_describe` Overflow Summaries

- **`src/main/domains/mcp-argument-validator.ts`**:
  - Use two-pass union validation for `anyOf`/`oneOf`: Pass 1 evaluates branches with `tracker = undefined` (fast short-circuiting so non-matching branches cannot exhaust `MAX_VALIDATION_STEPS = 10_000` and fail open); Pass 2 runs only when matching fails, scoring candidate branches and executing multi-issue collection on the winning branch(es) with an independent diagnostic step budget.
  - Extend `validateNode()` to collect up to `MAX_COLLECTED_VIOLATIONS = 8` distinct field violations per validation pass across sibling fields and `allOf`/`anyOf`/`oneOf` combinators (guarding union diagnostics on `(tracker.issues?.length ?? 0) < MAX_COLLECTED_VIOLATIONS` rather than `!tracker.reason`).
  - Track the primary failing object scope (`scopePath`, `requiredKeys`, `missingRequired` computed against the full un-truncated input object, `allowedKeys`, `receivedKeys`) aligned to the parent object of the primary error `tracker.path` (including the winning `anyOf`/`oneOf` variant).
  - Keep `HostError('MCP_INVALID_TOOL_INPUT', details)` backward-compatible and update `formatToolErrorText()` (`src/shared/tool-errors.ts`) to fit `issues` progressively within `MAX_SERIALIZED_ERROR_CHARS = 1200` without ever dropping `field`, `reason`, or `hint` (`Allowed keys`) back to a bare error code.
    - `field`: primary (first) failing path (e.g., `data.data_source_url`), or `'arguments'` at root.
    - `reason`: primary violation reason (e.g., `Missing required property "data_source_url"`).
    - `issues`: optional bounded list of structured `ToolErrorIssue` (`{ path, message }`) entries when more than one violation is detected (preserved end-to-end by `formatToolErrorPayload` / `formatToolErrorText`).
    - `requiredKeys` / `allowedKeys`: scoped to the failing object/branch when the violation occurs inside a nested object (falling back to root keys when failing at root).
    - `hint`: prioritizes scoped missing required keys and scoped allowed keys (e.g., `Missing required field(s) at "data": data_source_url. Allowed keys at "data": data_source_url, filter, filter_properties, limit, mode, sort, start_cursor.`), followed by concise additional issue summaries, capped cleanly so `formatToolErrorPayload` never drops the allowed-keys list.
  - Preserve all existing coercion guarantees in `coerceToolArguments()` / `normalizeAndValidateToolArguments()` and strict fail-closed semantics on ambiguous `oneOf`, invalid scalars, and shared discriminator typos.
- **`src/main/domains/tool-result-cache.ts`**:
  - When `toolName === 'tool_describe'` overflows `TOOL_RESULT_OVERFLOW_BYTES`, extract a compact `describedTools` array from `result.tools` (each entry containing `name`, top-level `required` / `properties`, and up to 4 union-branch property lists for wrapper fields like `data.anyOf`) and include it in the spilled response object alongside `resultId` and `preview`, keeping total overhead bounded (`<= 2,500` chars).

### 2. Progress-Aware Contract Loop Detection (`src/main/models/tool-loop-guard.ts`)

- Add deterministic error signature extraction (`extractContractErrorSignature(output: string): string`) that normalizes contract error outputs into a stable key:
  - Recognizes structured field paths (such as `at "data.page_size"`, `data.sorts:`, `field "path"`) and pairs them with a normalized short reason; falls back to normalized lowercase text when no explicit field path is present.
- Track per-`(toolName, contractCategory)` streak state (`ContractStreakState`):
  - `broadStreak`: consecutive turns (or sequential calls when `toolResultBatchId` is omitted) hitting the same `(toolName, contractCategory)`.
  - `stalledStreak`: consecutive non-progressing turns where the model either repeated an already-seen `callFingerprint` OR hit an already-seen `errorSignature` within the current streak.
  - `seenCallFingerprints` and `seenErrorSignatures` (bounded sets for the active streak).
- Trigger rules:
  - **Non-progressing / repeated error**: if `stalledStreak >= this.contractConsecutiveLimit` (default `3`), emit `{ kind: 'hard', reason: 'contract', count: stalledStreak, toolName, contractCategory, repeatedInvalidArgs: true (when invalid_tool_arguments), final: false }`.
  - **Bounded convergence cap**: if `broadStreak >= this.contractProgressLimit` (default `Math.max(this.contractConsecutiveLimit * 2, 6)`), emit the same hard verdict with `count: broadStreak` so endless field mutation cannot spin indefinitely.
  - **Turn-scoped batch deduplication**: when `toolResultBatchId` is provided, multiple calls to the same `(toolName, contractCategory)` within the same assistant turn advance the streak at most once, while recording all `callFingerprint` / `errorSignature` values seen in that turn. A turn is marked non-progressing if ANY error in the batch repeats a prior turn's `callFingerprint` or `errorSignature`, and progressing only if ALL errors in the batch are genuinely new compared to previous turns.
  - Any tool result in a turn without that `(toolName, contractCategory)` (or a new turn that does not hit it) clears the streak cleanly.
  - Pass `formatToolErrorText(toolErr)` (rather than bare `toolErr.message`) into `attemptGuards.onToolFinish()` in `dispatch.ts` so `ToolLoopGuard` receives structured `field`/`reason`/`issues` JSON on host-bridged `HostError` tool failures.

### 3. Zero-Side-Effect Mid-Turn Route Auto-Failover & Switch-Offer Attribution

- **`src/main/models/dispatch-diagnostics.ts` & `src/main/models/dispatch.ts`**:
  - Define `isMidTurnAutoFallbackEligibleCode(code: string): boolean` returning `true` for:
    - `MODEL_TOOL_LOOP_DETECTED`
    - `MODEL_PROTOCOL_TIMEOUT`
    - `MODEL_TURN_STALL_TIMEOUT`
    - `MODEL_CONTENT_FILTERED`
    - `MODEL_OUTPUT_TRUNCATED`
  - Add a bounded mid-turn fallback counter `midTurnFallbackCount` capped at `MAX_MID_TURN_FALLBACKS = 2`.
  - When an attempt fails after `sent` / `accepted` with an eligible code (`isMidTurnAutoFallbackEligibleCode(effectiveCode)`) and `!requiresVerification`:
    - Check whether silent mid-turn auto-failover is permitted:
      1. `snapshot.autoFallback === true` and `selection.kind !== 'direct'`
      2. `!output` (zero visible assistant text or UI blocks emitted in this attempt)
      3. `midTurnFallbackCount < MAX_MID_TURN_FALLBACKS`
      4. Neither interactive user prompts (`ask_user` / `request_user_location` / interactive `ask` / `askApproval`), run-scoped asset staging (`attach_file` / `stageGeneratedImage`), nor completed `ephemeral_ui` tools (`browser_evaluate`) occurred in the failed attempt (`!nonReplayableActivity`).
      5. Peek the next candidate via read-only `resolve(..., { ..., reservedDestination, reservations: false })` (preserving the current attempt's `reservedDestination` so `concurrency: 1` same-connection backups remain eligible):
         - Find `peekCandidate = peek.candidates.find((c) => c.key === peek.picked)`.
         - Verify `peekCandidate?.connection && peekCandidate.model` AND `peekCandidate.status === 'eligible'` (not `'needs_handoff'`) AND it does not require cross-provider handoff approval (`peekCandidate.connection.id === connection.id || approved.has(destination(peekCandidate.connection)) || sameProviderFallback || routeTrustedFallback`).
      6. Record `pendingMidTurnFallback` as a fail-closed double guard: if concurrent routing drift causes the next main-loop iteration to land on a candidate requiring handoff approval, never call `execution.ask('approval')`—surface the original failure with `autoFallbackBlockedReason: 'handoff_policy'` instead.
    - **When all four conditions pass**:
      - Emit `execution.phase(attemptId, 'terminal', { code: effectiveCode, accepted, output, effect, midTurnFallback: true, ...extraDetails })`.
      - Update `terminalCode = effectiveCode`, `lastErrorDetails = effectiveDiagDetails ?? extraDetails`, `lastFailedCandidate = candidate`, increment `midTurnFallbackCount`, and `continue` the dispatch loop so the next route candidate executes seamlessly within the same run!
      - Do **not** call `recordCandidateFailure()` for prompt/content/loop/truncation failures (`MODEL_CONTENT_FILTERED`, `MODEL_TOOL_LOOP_DETECTED`, `MODEL_OUTPUT_TRUNCATED`, `MODEL_CONTEXT_OVERFLOW`), preserving global model health for unrelated BOTs.
    - **When mid-turn auto-failover cannot run** (for example: next candidate requires cross-provider handoff approval under `ask_on_cross_provider` / `strict_always_ask`, or `output === true`, or `midTurnFallbackCount >= MAX_MID_TURN_FALLBACKS`):
      - Classify `autoFallbackBlockedReason`:
        - `'handoff_policy'` when `snapshot.autoFallback && !output && midTurnFallbackCount < MAX_MID_TURN_FALLBACKS` and a usable fallback candidate exists but requires cross-provider handoff confirmation.
        - `'mid_turn_output'` when `snapshot.autoFallback && output`.
        - `'fallback_limit'` when `snapshot.autoFallback && !output && midTurnFallbackCount >= MAX_MID_TURN_FALLBACKS`.
      - Attach `switchOffer` via `makeSwitchOffer(..., { allowWhenAutoFallback: true, autoFallbackBlockedReason })` and throw the deterministic error (`MODEL_TOOL_LOOP_DETECTED`, `MODEL_CONTENT_FILTERED`, etc.) cleanly.
- **`src/shared/host.ts`, `src/main/models/switch-offer.ts`, `src/renderer/features/operations/SwitchOfferBanner.tsx`, `@tidehand/i18n`**:
  - Add optional `autoFallbackBlockedReason?: 'handoff_policy' | 'mid_turn_output' | 'fallback_limit'` to `SwitchOffer` (backward-compatible optional field).
  - Render distinct, accurate localized lead copy in `SwitchOfferBanner.tsx`:
    - `handoff_policy`: explains that cross-provider switching requires data-transfer confirmation (and can be automated via **Trust configured routes** in Model Defaults).
    - `mid_turn_output`: explains that partial output was already emitted in this turn, so auto-fallback did not restart silently.
    - `fallback_limit` / legacy fallback: existing `midTurnAutoFallbackNext` copy.

## Failure Handling & Impact

- **Zero weakening of anti-duplicate / data-authorization safety floors**:
  - Runs with any completed external mutation or in-flight non-read-only tool (`requiresVerification === true`) NEVER auto-fallback and NEVER receive a `switchOffer`.
  - Runs that already streamed visible assistant text or UI blocks (`output === true`) NEVER silently restart mid-turn.
  - Cross-provider handoff policy (`ask_on_cross_provider` / `strict_always_ask`) is strictly enforced: TideHand never sends data to another provider without explicit consent or `trust_configured_routes`, and unattended runs (`schedule` / `proactive` / `webhook`) never park indefinitely in `waiting_approval`.
- **Backward compatibility**:
  - `validateToolArguments()` preserves its signature and primary `field`/`reason` payload fields.
  - `ToolLoopGuard` retains `contractConsecutiveLimit = 3` for repeated/stalled contract errors.
  - `SwitchOffer.autoFallbackBlockedReason` is optional so older Mobile/Desktop clients degrade gracefully to `midTurnAutoFallbackNext`.

## Acceptance Criteria

1. `validateToolArguments()` on Notion `rows`-mode input `{ data: { mode: "rows", data_source_id: "...", page_size: "40", sorts: [...] } }` reports all four schema violations (`data.data_source_url` missing, `data.data_source_id`, `data.page_size`, `data.sorts` disallowed) in one pass and includes the `mode: "rows"` allowed keys (`data_source_url`, `filter`, `filter_properties`, `limit`, `mode`, `sort`, `start_cursor`) in `allowedKeys` and `hint`.
2. Oversized batched `tool_describe` spillover in `tool-result-cache.ts` preserves a compact `describedTools` index listing each requested tool's name and key schema properties.
3. In `ToolLoopGuard`, three consecutive turns fixing distinct schema errors on the same tool (`data.data_source_url` -> `data.page_size` -> `data.sorts`) do NOT trip `MODEL_TOOL_LOOP_DETECTED`, whereas:
   - repeating the same failing field/input across 3 turns DOES trip at turn 3 (`count: 3`);
   - oscillating between two previously seen errors (`errA -> errB -> errA -> errB`) trips at `stalledStreak = 3`;
   - mutating into 6 consecutive distinct contract errors trips at the convergence cap (`count: 6`).
4. In `dispatch()`, a mid-turn read-only zero-output `MODEL_TOOL_LOOP_DETECTED` or `MODEL_CONTENT_FILTERED` failure under a route with `autoFallback: true`:
   - **automatically switches** to the next candidate and succeeds in the same run when the next candidate is same-provider OR `handoffPolicy === 'trust_configured_routes'`;
   - **does NOT silently cross providers** under default `ask_on_cross_provider`, instead returning `switchOffer` with `autoFallbackEnabled: true` and `autoFallbackBlockedReason: 'handoff_policy'`;
   - **does NOT auto-switch** when visible assistant text was already streamed (`output === true`), returning `switchOffer` with `autoFallbackBlockedReason: 'mid_turn_output'`;
   - **fails closed without `switchOffer`** when an external write occurred (`requiresVerification === true`).
5. Desktop `SwitchOfferBanner` and `@tidehand/i18n` render accurate EN and `zh-CN` copy for `handoff_policy`, `mid_turn_output`, and `fallback_limit` states.
6. Targeted unit tests, `pnpm typecheck`, `pnpm lint`, `pnpm check:i18n`, and `pnpm check:system-skills` all pass cleanly.
