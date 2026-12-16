# Read-Only MCP Unknown Exemption, Full-History In-Doubt Attribution & ACP/Claude Turn-Scoped Loop Batching

## Background

Production forensics on Desktop `v0.1.18` (`d5f476f`) uncovered two distinct runtime reliability bugs surfaced in Mobile Inbox ("Pending -> Needs Fix"):

1. **Completed 272-step BOT schedule run falsely settled as `EXECUTION_UNKNOWN` with opaque diagnostics**:
   - During a 6-minute scheduled run (`DeepSeek-Flash` / `pi`, 272 tool receipts), two parallel read-only `Notion · notion-fetch` calls (`annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }`) failed 26 seconds into the run with `MCP_RESULT_UNKNOWN` (`needsVerification: true`).
   - Unlike Computer Use (`src/main/integrations/computer-use.ts`), which explicitly downgrades `MCP_RESULT_UNKNOWN` on read-only desktop inspection tools so read-only failures cannot taint the run, `executeMcpTool()` (`src/main/domains/tools/mcp-runner.ts`) passed `MCP_RESULT_UNKNOWN` with `needsVerification: true` straight through to `tools.ts`, permanently setting `attempt.unknown = true`.
   - The model recovered 1.6 seconds later, executed 250+ subsequent steps, verified all writes, and emitted a complete final report (`attempt.phase = 'terminal'`). Yet `runs.ts` saw `thisRunInDoubt(run.id) === true` and overwrote the succeeded run with `interrupted / EXECUTION_UNKNOWN`.
   - Furthermore, because `run.steps` keeps a 120-step rolling window (`existing.slice(-119)`), the two early `status: 'unknown'` steps were evicted before settlement. `buildInDoubtSettlementPatch()` (`src/main/runtime/run-recovery.ts`) only inspected `run.steps`, found zero unknown steps, and fell back to the opaque generic reason `"Execution attempt ended in an unverified state; verify external side effects before retrying."`.

2. **Single-turn parallel invalid `tool_call` failures on ACP (Antigravity) miscounted as 3 consecutive turns**:
   - On `Google · Antigravity` (`gemini-4-neon`, `harness: antigravity`), the model emitted an empty `tool_call` payload (`{"arguments": null}`, missing required `name`) once on Turn N (`04:02:49`), then emitted 3 parallel `tool_call` invocations with `{"arguments": null}` on Turn N+1 (`04:03:10.138`, `.161`, `.184`, spaced 18–19 ms apart; each failed Zod validation in 3–5 ms).
   - `docs/runtime-reliability-guards.md` introduced `assistant_turn_start` to prevent same-turn sequential/fast-failing contract errors from tripping `contract ×3` before the model receives error feedback, but only `pi.ts` emitted it. Neither ACP (`AcpUpdateTranslator`) nor `claude` emitted turn boundaries.
   - Because `activeCallIds.size` dropped to `0` after every 4 ms validation failure, `AttemptGuards` incremented `waveBatchSeq` for each call in Turn N+1, tripping `MODEL_TOOL_LOOP_DETECTED (contract ×3 · tool_call)` mid-batch after only 2 model turns.
   - Additionally, because `tool_call` had no `name` to unwrap and was absent from `BUILTIN_TOOL_LABELS` (`packages/i18n/src/execution-format.ts`), user-facing Chinese error copy rendered the raw internal wrapper name `「tool_call」` instead of a localized label.

## Reference Assessment

- **Computer Use read-only parity (`src/main/integrations/computer-use.ts`)**: `computer-use.ts` already enforces the exact invariant we need for general MCP tools: when a provably read-only tool encounters `MCP_RESULT_UNKNOWN`, strip `needsVerification` and rethrow a deterministic `MCP_TOOL_ERROR` (for JSON-RPC / HTTP status failures) or `MCP_TIMEOUT` (for transport/timeout failures) so the model can retry cleanly without poisoning the attempt.
- **Fail-closed MCP read-only classification (`src/main/policy/tool-risk.ts`, `src/main/domains/tools/register-tools.ts`)**: `isReadOnlySafeMcpTool(tool.name, tool.annotations)` requires `annotations?.readOnlyHint === true` AND `!isDestructiveMcpTool(tool.name, tool.annotations)`. Pairing it with a fresh `mcp.find(name)` check and `riskEscalated !== true` ensures live schema drift to a mutating/risk-escalated tool never bypasses fail-closed verification.
- **Full step history (`src/main/runtime/run-steps-history.ts`)**: TideHand already persists complete `tool_start`/`tool_end` history in `run_events` beyond the 120-step inline window on `run.steps`. `buildInDoubtSettlementPatch()` should fall back to `run_events` when `run.steps` contains no `status === 'unknown'` rows.
- **Authoritative vs. soft turn boundaries (`src/main/models/attempt-guards.ts`, `pi.ts`, `claude.ts`, `acp/translator.ts`)**:
  - `pi` and `claude` both receive exact SDK `message_start` events for every assistant response (including tool-only turns with zero text/thought), so authoritative `assistant_turn_start` is exact for both.
  - ACP v1 has no dedicated `message_start` frame; assistant turns emit `agent_thought_chunk`/`agent_message_chunk` before tool calls, or may silently retry tool calls without prose/thought. A non-authoritative (`authoritative: false`) turn boundary combined with bounded fast-burst wave coalescing (`250 ms` gap threshold without intervening prose/thought) deduplicates same-turn parallel/sequential validation bursts while still advancing waves on both explicit thought/text turns and silent LLM round-trips (`>= 250 ms`).

## Requirements & Contracts

### 1. Read-Only MCP `MCP_RESULT_UNKNOWN` Downgrade (`src/main/domains/tools/mcp-runner.ts`)

- In `executeMcpTool()`'s `catch` block around `mcp.invoke(...)`:
  - If `error instanceof HostError && error.code === 'MCP_RESULT_UNKNOWN'`:
    - Re-read `const latestFound = mcp.find(name)` (never fall back to the pre-call `found` snapshot if the server/tool was concurrently removed or disabled).
    - Compute `const readOnlySafeNow = isReadOnlyMcp && latestFound !== undefined && latestFound.server.id === found.server.id && latestFound.server.environmentIdentity === found.server.environmentIdentity && isReadOnlySafeMcpTool(latestFound.tool.name, latestFound.tool.annotations) && latestFound.tool.riskEscalated !== true`.
    - When `readOnlySafeNow` is `true`:
      - Strip `needsVerification` from `error.details`.
      - Map to `'MCP_TOOL_ERROR'` when `safeDetails.rpcCode !== undefined || typeof safeDetails.status === 'number'`, otherwise `'MCP_TIMEOUT'`.
      - Rethrow `new HostError(mappedCode, { toolName: latestFound.tool.name, serverName: latestFound.server.name, ...safeDetails })`.
    - When `readOnlySafeNow` is `false` (mutating, unannotated, destructive-verb, concurrently removed/replaced server, or risk-escalated/drifted tool): rethrow `MCP_RESULT_UNKNOWN` with `needsVerification: true` unchanged.

### 2. Full-History Unknown Step Attribution (`src/main/runtime/run-steps-history.ts`, `src/main/runtime/run-recovery.ts`, `src/main/runtime/runs.ts`)

- Extract shared `reconstructAllRunSteps(store, run)` in `src/main/runtime/run-steps-history.ts` (reused by both `listAllRunSteps` and `buildInDoubtSettlementPatch`) so `run_events` step reconstruction has a single source of truth.
- Extend `buildInDoubtSettlementPatch(run, endedAt, buildTiming, options?: { store?: WorkspaceStore })`:
  - First collect `status === 'unknown'` steps from `run?.steps`.
  - When `run && options?.store?.db` is present and either `inlineUnknown.length === 0` or `(run.totalStepCount ?? 0) > (run.steps?.length ?? 0)` (meaning earlier steps were evicted from the 120-step rolling window), reconstruct the full chronological step history via `reconstructAllRunSteps(store, run)` and collect all `status === 'unknown'` steps so early evicted unverified writes are never silently omitted even when a later unknown step is also present inline.
  - Fall back to the generic `'Execution attempt ended in an unverified state; verify external side effects before retrying.'` only when genuinely zero unknown tool steps exist.
- Pass `{ store }` from `runs.ts` when calling `buildInDoubtSettlementPatch(get(run.id), now(), buildTiming, { store })`.

### 3. Cross-Harness Turn Boundaries & Bounded Coalescing (`runtime-events.ts`, `attempt-guards.ts`, `tool-loop-guard.ts`, `acp/translator.ts`, `acp/driver.ts`, `claude-native-client.ts`, `claude-sdk-worker.mjs`, `claude.ts`)

- Extend `RuntimeObservationEvent`:
  - `{ readonly kind: 'assistant_turn_start'; readonly authoritative?: boolean }` (defaulting to `true`).
- **Claude**:
  - `src/main/models/claude-native-client.ts` and `src/main/models/shims/claude-sdk-worker.mjs` emit `{ type: 'assistant_turn_start' }` when receiving `stream_event` with `event.type === 'message_start'` (root scope, `!message.parent_tool_use_id`).
  - `src/main/models/claude.ts` forwards `event.type === 'assistant_turn_start'` to `input.onEvent?.({ kind: 'assistant_turn_start' })`.
- **ACP (`AcpUpdateTranslator` & `executeAcpTurn`)**:
  - Track `turnPhase: 'idle' | 'generating' | 'tooling'` in `src/main/models/acp/translator.ts`.
  - On non-empty `agent_thought_chunk` or `agent_message_chunk`: if `turnPhase !== 'generating'`, set `turnPhase = 'generating'` and emit `onEvent?.({ kind: 'assistant_turn_start', authoritative: false })`.
  - On `tool_call` (and bridged `noteToolActivity()`): set `turnPhase = 'tooling'`. Clear `activeTranslator = undefined` in `executeAcpTurn`'s `finally` block so warm pooled sessions do not retain stale translator references.
- **`AttemptGuards` (`src/main/models/attempt-guards.ts`)**:
  - Authoritative `assistant_turn_start` (`event.authoritative !== false`) retains exact `turnBoundaryDriven = true` / `turn:${modelTurnSeq}` behavior.
  - Default `rootSoftTurnBoundaryDriven = harnessKind === 'acp'` so even Turn 1 tool-only ACP responses (with zero thought/prose) coalesce same-turn parallel validation bursts cleanly. Non-authoritative `assistant_turn_start` (`event.authoritative === false`) also enables `softTurnBoundaryDriven = true` and sets `pendingWaveAdvance = true` on pinned root scopes.
  - Bound soft-wave coalescing strictly: only coalesce a sequential burst into the current wave when `state.waveBatchSeq > 0`, `state.softTurnBoundaryDriven`, `!state.pendingWaveAdvance`, `now() - state.lastWaveEndedAt < SAME_TURN_WAVE_COALESCE_MS` (`250 ms`), `now() - state.waveFirstEndedAt < MAX_SOFT_WAVE_SPAN_MS` (`1_500 ms`), and `state.waveCoalescedBursts < MAX_SOFT_WAVE_BURSTS` (`8`). Whenever any bound is exceeded, advance `waveBatchSeq` and reset `waveFirstEndedAt` / `waveCoalescedBursts` so rapid silent retry loops (`< 250 ms`) cannot slide the window indefinitely.
- **`ToolLoopGuard` (`src/main/models/tool-loop-guard.ts`)**:
  - When a duplicate contract error arrives inside the same `toolResultBatchId` (`sameBatchContractDuplicate === true`), pass `counted = false` to `observeStreak()` and skip `callWindow` insertion so multiple identical invalid calls emitted in one assistant turn do not prematurely trip `consecutive ×4`.
  - Track `unpacedStreakResults` for all non-`paced` repeats and enforce `unpacedStreakResults >= finalConsecutiveLimit` (`30`) inside `finalVerdict()` so single-turn explosions or rapid retries across any harness still hit the hard circuit breaker without affecting legitimate `paced` (`>= 30 s`) polling.

### 4. Localized `tool_call` Label (`packages/i18n/src/execution-format.ts`)

- Add `tool_call: { zh: '调用延迟工具', en: 'Run deferred tool' }` to `BUILTIN_TOOL_LABELS` alongside `tool_search`, `tool_describe`, and `read_tool_result`.
- `resolveReadableToolLoopLabel()` automatically resolves `toolLoop.toolName === 'tool_call'` (when no `toolLabel` is set) to `调用延迟工具` (`zh-CN`) / `Run deferred tool` (`en`), while `formatToolLoopSummary()` continues displaying `contract ×3 · tool_call` in collapsible technical diagnostics.

## Failure Handling & Impact

- **Zero weakening of side-effect safety**: Mutating, unannotated, destructive-verb, and risk-escalated MCP tools continue failing closed with `MCP_RESULT_UNKNOWN` + `needsVerification: true`.
- **No silent-loop blind spot on ACP**: Genuine cross-turn contract loops on ACP still trip `MODEL_TOOL_LOOP_DETECTED` (`contract ×3`), whether turns include reasoning/prose (`pendingWaveAdvance = true`) or perform silent LLM retries (`>= 250 ms` gap).
- **Backward compatibility**: Callers and unit tests that do not emit `assistant_turn_start` keep exact legacy `wave:${waveBatchSeq}` behavior; `buildInDoubtSettlementPatch` keeps `options` optional.

## Acceptance Criteria

1. A read-only MCP tool (`readOnlyHint: true`, non-destructive, not `riskEscalated`) encountering `MCP_RESULT_UNKNOWN` throws `MCP_TOOL_ERROR` (when `rpcCode` or HTTP `status` is present) or `MCP_TIMEOUT` without `needsVerification`, never marks the attempt `unknown`, and allows a subsequent recovered run to settle as `succeeded`.
2. A mutating, unannotated, destructive-verb, or `riskEscalated` MCP tool encountering `MCP_RESULT_UNKNOWN` still preserves `MCP_RESULT_UNKNOWN` with `needsVerification: true` and settles the run as `interrupted / EXECUTION_UNKNOWN`.
3. When a run has > 120 steps and an early step ended with `status: 'unknown'` (evicted from `run.steps`), `buildInDoubtSettlementPatch(..., { store })` reconstructs the evicted unknown step from `run_events` and formats `Unverified tool step(s): ...` instead of the generic fallback string.
4. On ACP (`AcpUpdateTranslator` + `AttemptGuards`), emitting `agent_thought_chunk` followed by 3 rapid sequential `INVALID_TOOL_ARGUMENTS` failures on `tool_call` (spaced < 250 ms) deduplicates to 1 contract strike; repeating across 3 distinct turns (either with `agent_thought_chunk` or silent `>= 250 ms` gaps) still triggers `MODEL_TOOL_LOOP_DETECTED` (`kind: 'contract', count: 3`).
5. `claude-sdk-worker.mjs` + `claude.ts` emit authoritative `assistant_turn_start` on `message_start`.
6. `formatHostError('EXECUTION_UNKNOWN', 'zh-CN', { reason: 'MODEL_TOOL_LOOP_DETECTED', toolLoop: { kind: 'contract', count: 3, toolName: 'tool_call' } })` renders `「调用延迟工具」` in `zh-CN` and `"Run deferred tool"` in `en`, while `formatToolLoopSummary` still returns `'contract ×3 · tool_call'`.
7. Targeted tests, `pnpm typecheck`, `pnpm lint`, `pnpm check:i18n`, `pnpm check:system-skills`, and `pnpm check:code-health` pass.
