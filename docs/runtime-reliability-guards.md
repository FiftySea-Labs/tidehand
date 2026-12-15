# Runtime Reliability Guards: Schema Bounds, Turn-Scoped Loop Batching, Read-Only Classification & Content-Filter Recovery

## Background

Production failure forensics on desktop `v0.1.8` identified four interacting runtime reliability gaps across tool schema exposure, tool-loop detection, side-effect classification, and provider content-safety failures:

1. **Stripped numeric schema bounds (`tool-registry.ts`, `browser-tools.ts`)**: `advertisedJsonSchema()` stripped `minimum`, `maximum`, `exclusiveMinimum`, and `exclusiveMaximum` from exported Draft-7 JSON Schemas. Models calling `tool_describe` could not see numeric range constraints (for example `browser_read.maxChars` requiring `>= 500` or `tool_search.limit` requiring `<= 10`), causing avoidable `INVALID_TOOL_ARGUMENTS` failures on reasonable inputs such as `maxChars: 400` for short pages.
2. **Same-turn tool calls split across synthetic waves (`attempt-guards.ts`, `pi.ts`)**: `AttemptGuards` advanced `waveBatchSeq` whenever `activeCallIds.size === 0`. When a harness executes multiple tool calls from a single assistant turn sequentially—or when synchronous schema validation rejects calls in a few milliseconds—each call in the same assistant response received a new `waveBatchSeq`, immediately tripping `ToolLoopGuard`'s `contractConsecutiveLimit = 3` and aborting the run before the model received any error feedback to self-correct.
3. **Manual read-only tool allowlist drift (`tool-effect.ts`)**: `BUILTIN_READONLY_TOOLS` manually listed 25 tool names (including legacy aliases) and omitted 30+ built-in read-only tools such as `session_history_search`, `list_bots`, `list_flows`, `get_flow_run`, `schedule_get`, and `memory_list`. Calling any omitted read-only tool marked `completedExternalMutation = true`, causing `dispatch.ts` to mask deterministic cutoffs (`MODEL_TOOL_LOOP_DETECTED`, `MODEL_TURN_STALL_TIMEOUT`, `MODEL_PROTOCOL_TIMEOUT`) as `EXECUTION_UNKNOWN` (`needsVerification: true`) and suppressing `SwitchOfferBanner`.
4. **Opaque provider content-safety rejections (`types.ts`, `pi.ts`, `pi-proxy.ts`, `dispatch.ts`, `i18n`)**: Upstream content-safety blocks (such as MiniMax CN's `output new_sensitive (1027)` / `input new_sensitive (1026)`, OpenAI/Anthropic `content_filter` / `content_policy_violation`, or Gemini `PROHIBITED_CONTENT`) fell through to generic `MODEL_PROVIDER_FAILED` with no dedicated localized copy and no `SwitchOfferBanner` even when zero external writes had occurred.

## Requirements & Contracts

### 1. Preserve Numeric Bounds in Exported Tool Schemas & Relax `browser_read.maxChars`

- `advertisedJsonSchema()` MUST retain `minimum`, `maximum`, `exclusiveMinimum`, and `exclusiveMaximum` so `spec.inputSchema` (returned by `tool_describe` for all deferred and built-in tools) and `tool_search` expose exact numeric bounds, while continuing to strip verbose validation bloat (`$schema`, `pattern`, `minLength`, `maxLength`, `minItems`, `maxItems`, `uniqueItems`, `multipleOf`, `minProperties`, `maxProperties`, `propertyNames`).
- `compactEagerSchema()` preserves tight numeric caps (`maximum <= 100`, such as `list_files.maxDepth` / `limit` and `search_files.limit`) while trimming wide bounds (`> 100`) on eager direct-tool definitions so total eager tool schema payloads remain strictly under the existing 12 KB budget.
- `browserReadSchema.maxChars` lowers its minimum from `500` to `100` (range `100–32000`, default `16000`) and documents the range explicitly in `.describe(...)`.

### 2. Model-Turn-Scoped Contract Error Batching

- `RuntimeObservationEvent` adds `{ readonly kind: 'assistant_turn_start'; readonly authoritative?: boolean }`.
- `pi` and `claude` emit authoritative `{ kind: 'assistant_turn_start' }` on each assistant `message_start`; ACP (`AcpUpdateTranslator`) emits soft `{ kind: 'assistant_turn_start', authoritative: false }` on non-empty thought/message transitions paired with bounded fast-burst wave coalescing (see `docs/readonly-mcp-unknown-and-acp-turn-boundary-fix.md`).
- In `AttemptGuards`:
  - Once a pinned root scope observes `assistant_turn_start`, `createAttemptGuards` records `rootTurnBoundaryDriven` and `rootModelTurnSeq` (inherited by lazily created `NATIVE_ROOT_SCOPE_ID` as well) and uses `turn:${modelTurnSeq}` instead of `wave:${waveBatchSeq}` so sequential or fast-failing tool calls emitted inside the same assistant response deduplicate to at most 1 contract strike per model turn.
  - Across 3 consecutive distinct assistant turns repeating the same contract error without correction, `ToolLoopGuard` MUST still trip `MODEL_TOOL_LOOP_DETECTED` (`kind: 'contract', count: 3`).
  - Callers and harnesses that do not emit `assistant_turn_start` retain existing `wave:${waveBatchSeq}` fallback behavior for full backward compatibility.

### 3. Annotation-Driven Built-in Read-Only Tool Classification

- `resolveToolEffectClass()` in `src/main/models/tool-effect.ts` MUST preserve strict fail-closed semantics for:
  - All MCP tools (`mcp_*`): governed exclusively by `readOnlySafeMcpTools` / `isReadOnlySafeMcpTool`.
  - All dynamic computer-use daemon tools (`cua_*`): excluded from `readOnlyHint` auto-trust so action-sensitive tools such as `cua_page` / `cua_browser_dialog` never bypass fail-closed verification.
  - Dynamic or special built-ins: `http_request` (read-only only for `GET`/`HEAD`/`OPTIONS`), `browser_evaluate` (`ephemeral_ui`), `tool_call` (unwrapped recursively), and explicit persistent-state overrides (`proactive_stay_silent`).
- For host-registered built-in tools (non-MCP, non-`cua_*`, non-`__`-namespaced):
  - Synchronize `BUILTIN_READONLY_TOOLS` with all canonical read-only built-in tool names (retaining legacy aliases for backward compatibility) so name-only lookups remain accurate even when `tool` definition metadata is absent.
  - Honor `tool?.annotations?.readOnlyHint === true && tool?.annotations?.destructiveHint !== true` automatically (outside explicit dynamic/non-read-only overrides) so newly added read-only built-in tools never drift out of sync.

### 4. Content-Filter Classification (`MODEL_CONTENT_FILTERED`) & Read-Only Switch Offer

- Add `isContentFilteredErrorMessage(raw?: string): boolean` in `src/main/models/types.ts` recognizing compound provider content-safety error signatures (MiniMax `output new_sensitive` / `input new_sensitive` / codes `1026` & `1027` with sensitive context, OpenAI/Azure/Anthropic `content_filter` / `content_policy_violation` / `output blocked by content filtering policy`, Gemini `PROHIBITED_CONTENT` / `SAFETY` block phrases) without false positives on ordinary domain text or validation errors.
- Map content-safety rejections to `MODEL_CONTENT_FILTERED` (with `reason: 'CONTENT_FILTERED'`) in:
  - `pi-proxy.ts` / `pi-proxy-helpers.ts` (HTTP 400/422/451 upstream error bodies)
  - `pi.ts` (mid-stream SSE error events, `stopReason === 'refusal' | 'content_filter'`, content-filtered `aborted` streams, and direct SDK errors)
  - `claude.ts` (`stopReason === 'refusal'` or content-filter error message)
  - `codex.ts` / `codex-item-events.ts` (`errDetail` or `codexErrorInfo` matching content-filter signatures) and `opencode.ts`
- In `dispatch.ts`, `switch-offer.ts`, `inbox.ts`, `schedules/index.ts`, and `SwitchOfferBanner.tsx`:
  - `canRetryWithSwitchOffer(run)` gates `computeSwitchOffer()` so `switchOffer` is only emitted for runs with an executable retry path (`bot_message` with `sessionId`, `flow_manual`, and `schedule`/`schedule_trial` carrying `origin.scheduleId`), preventing dead retry links on `proactive`, `group_message`, `object_call`, or `memory_curation`.
  - `schedules.runNow` accepts an optional one-time `modelOverride` (stamping `origin.switchOnce: true` and gated by `canSelectBotModel` on remote ACL), and `runs.respondSwitchOffer` routes schedule/trial offers to `schedules.runNow` (also supporting `candidateIndex` for alternative buttons). Desktop `SwitchOfferBanner` invokes `runs.respondSwitchOffer` directly so Desktop and Mobile share one authoritative retry path.
  - When `effectiveCode === 'MODEL_CONTENT_FILTERED'` and `!requiresVerification` (zero external writes), compute and attach `switchOffer` with `autoFallbackEnabled: true` when the route enables `autoFallback`, and display accurate mid-turn copy in `SwitchOfferBanner`.
  - Pre-execution prompt-scoped rejections (`MODEL_CONTENT_FILTERED`, `MODEL_CONTEXT_OVERFLOW`) do NOT call `recordCandidateFailure()`, avoiding a 15-minute cooldown against unrelated BOTs on the same route.
  - When `requiresVerification === true`, preserve fail-closed behavior and do not attach `switchOffer`.
- Add EN and `zh-CN` copy for `errors.host.MODEL_CONTENT_FILTERED` in `@tidehand/i18n`, and register `MODEL_CONTENT_FILTERED` in `src/main/channels/offline-error-helpers.ts` (`PROVIDER_FAILED_CODES`).

## Failure Handling & Impact

- **Zero breaking changes**: Existing APIs, error details, and tool contracts remain backward-compatible.
- **No weakening of safety floors**: Untrusted/MCP tools remain strictly fail-closed; `proactive_stay_silent` remains `external_mutation`; genuine cross-turn contract loops still abort after 3 turns; runs with actual external writes never get automatic silent switch offers.

## Acceptance Criteria

1. `advertisedJsonSchema()` preserves `minimum` and `maximum` (e.g., `browser_read.maxChars`, `tool_search.limit`) while stripping `maxLength`/`pattern`/etc., and eager tool schemas remain under 12 KB.
2. `browser_read` accepts `maxChars: 400` (and rejects `< 100` or `> 32000`).
3. Emitting 10 sequential `INVALID_TOOL_ARGUMENTS` calls for the same tool within a single `assistant_turn_start` turn does NOT abort the run; repeating the same contract error across 3 distinct `assistant_turn_start` turns DOES trigger `MODEL_TOOL_LOOP_DETECTED` (`count: 3`).
4. `resolveToolEffectClass()` classifies `session_history_search`, `list_bots`, `list_flows`, `schedule_get`, and other read-only built-in tools as `'readonly'`, while keeping `proactive_stay_silent`, write tools, mutating HTTP requests, and unverified MCP tools as `'external_mutation'`.
5. MiniMax `{"type":"error","error":{"type":"invalid_request_error","message":"output new_sensitive (1027)"}}` classifies as `MODEL_CONTENT_FILTERED`, formats cleanly in both EN and `zh-CN`, and attaches `switchOffer` in `dispatch.ts` when no external write occurred.
6. All targeted and existing model/domain/i18n unit tests, `pnpm typecheck`, `pnpm lint`, `pnpm check:i18n`, and `pnpm check:system-skills` pass.
