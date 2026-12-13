# Route Resilience, MiniMax Compatibility Hardening, Guardrail Attribution & Mobile Chat Chrome Fixes

## Background & Production Forensics

Production forensics on desktop TideHand (`v0.1.12`, commit `cb68629`) and iOS companion screenshots on `2026-12-13` surfaced four coupled reliability and UX defects across scheduled BOT execution, model routing, Inbox guardrails, and mobile transcript reading:

1. **Module A — Conflicting cross-provider handoff policy, missing single-step HTTP `5xx` retry, and lack of mid-turn step-relay failover (`routes.ts`, `dispatch.ts`, `dispatch-handoff.ts`, `pi-proxy.ts`, `stream-resilience.ts`, `ModelDefaults.tsx`)**:
   - A user-configured multi-provider route `M+D` (`[MiniMax-M3.1-Flash, deepseek-flash]`) explicitly enabled `autoFallback: true`, yet every run marked `deepseek-flash` as `status: "needs_handoff" (MODEL_HANDOFF_REQUIRED)` because the separate global default `handoffPolicy = 'ask_on_cross_provider'` silently vetoed automatic switching inside the user's own route. Unattended scheduled runs cannot show an approval dialog, leaving the route's `autoFallback` toggle effectively inert.
   - Scheduled run `76f2d5c8` (`采采交易员`, `02:00`–`02:06`) completed 68 confirmed `Notion · notion-update-page` mutations and then hit a transient upstream HTTP `500` (`Internal server error. Please retry your request. (500)`). `runWithPreHeaderTransientRetry` in `pi-proxy.ts` only retries transport/connect exceptions (`connectErr`), never HTTP `500/502/503/529` responses or pre-output SSE `api_error` frames, failing the entire 6-minute run on its final inference step even though that step had dispatched zero tools.
   - Scheduled run `32535632` (`采采新闻官`, `08:00`–`08:06`) wrote Batch 1 (6 Notion pages, `confirmed`), then tripped `MODEL_TOOL_LOOP_DETECTED` on Batch 2 (3 consecutive `INVALID_TOOL_ARGUMENTS` failures). Because existing mid-turn failover replays the entire attempt from turn 0, `EffectTracker` (`completedExternalMutation = true`) correctly blocked whole-turn replay to avoid duplicate Notion writes—leaving no way to hand off the already-completed tool trajectory to the backup model (`deepseek-flash`) to finish only the remaining steps.

2. **Module B — MiniMax-M3.1-Flash XML tool-call parser breakage & raw markup leakage (`presets.json`, `model-compat.ts`, `pi-proxy.ts`, `tool-registry.ts`, `run-lifecycle.ts`)**:
   - All four failures on `2026-12-13` shared the same upstream model/protocol pair (`MiniMax-M3.1-Flash` via `https://api.minimaxi.com/anthropic`):
     - `采采新闻官` (`08:06`): nested `pages[].properties` keys and XML array wrapper tag `"item"` spilled into top-level `tool_call` keys (`Unrecognized keys: "来源", "date:发布时间:start", ..., "item"`).
     - `我的世界助手` (`04:15`): numeric fields inside union-typed Notion `properties` (`string | number | null`) were emitted as strings (`"34608887"`, `"10"`), rejected by Notion MCP (`Number values must be JavaScript numbers`).
     - `阿斗爱阅读` (`03:07`): XML tag `<date:统计周期:end>` was split at the first colon into `"date": ["统计周期:end>2026-12-13", ...]`.
     - `我的世界助手` (`04:15`): malformed `<invoke name="render_interactive_card">]<]minimax[>[<title>...]</tool_call>` escaped MiniMax's gateway parser as plain text deltas, polluting the persisted assistant message and dropping the intended A2UI decision card.

3. **Module C — Misleading browser-auth Inbox escalation & failed schedule turn attribution (`object-calls.ts`, `run-guardrails.ts`, `BotChatStreamView.tsx`, `ChatTurnErrorCard.tsx`, `@tidehand/i18n`)**:
   - In `我的世界助手` (`45f70e8b`), Notion MCP OAuth was healthy (`signed_in`) and succeeded on page creation, file upload, and content updates. Only after hitting MiniMax's stringified-number rejection did the BOT and its delegated child `阿斗` (`3385c646`) speculatively open Notion web pages (`app.notion.com/p/...`, `notion.so/my-integrations`) and hit a login wall. `object-calls.ts` propagated the child login wall with `{ explicitHandoff: true }`, preventing settlement suppression and surfacing `app.notion.com requires sign-in (Default)` as the top Inbox `fix` card even though Notion MCP auth was fine.
   - In the mobile transcript screenshot of `采采新闻官` (`32535632`), `ChatTurnErrorCard` rendered immediately beneath yesterday's `已自动压缩上下文 · 192K → 14.5K` divider with **no** `BotChatTriggerBoundary` header (hiding trigger kind, schedule label, and `08:00` timestamp). In addition, the card body warned `"重试前请先核对是否已生效"` ("verify before retrying") while hiding the Retry button for scheduled turns (showing only `"查看定时任务"`).

4. **Module D — Mobile chat top chrome occlusion, translucent header bleed, and duplicated title prefix (`mobileChatNavigationModel.ts`, `TideHandGlassModule.swift`, `apps/mobile/app/bots/[botId]/index.tsx`, `SessionPopover.tsx`)**:
   - **Floating outline pill occlusion at bottom**: `MobileChatNavPill.tsx` documents `at bottom / keyboard open: completely hidden (0 obstruction)`, yet `computeMobileChatNavState()` only checked `awayFromBottom` for Layer 2 (`turn-index`), omitting it from Layer 1 (`reply-outline` / `reply-top`). When scrolled to the bottom error card, `↑ | 四、仍待核实 ⌄` stayed permanently pinned over the left side of the first visible lines.
   - **Header scrim text bleed**: `TideHandProgressiveBlurView` (`CAGradientLayer`) used stops `[0.0, 0.58, 0.84, 1.0]` with alphas `[0.98, 0.86, 0.36, 0.0]`. Because the floating `<`, avatar pill, and `···` controls sit at `50%–80%` of scrim height, bold scrolled headings bled directly behind `<` and the BOT avatar at up to `64%` visibility.
   - **Duplicated BOT name in title pill**: Scheduled session titles already include the BOT prefix (`采采新闻官 · 投资社区每日推荐`). Mobile (`index.tsx`) unconditionally rendered `${bot.name} · ${activeConversation.title}` (`采采新闻官 · 采采新闻官 · 投...`), and Desktop (`SessionPopover.tsx`) only suppressed exact equality (`title === bot.name`), not prefixed titles.

---

## Architecture Design Trade-offs & Industry Patterns

Before finalizing TideHand's changes, we evaluated established architecture patterns across modern AI desktop/mobile clients and agent runtimes:

| Area                                         | Evaluated Industry Patterns                                                                                                                                                                                                                                                                                                                                               | TideHand Architecture Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **MiniMax protocol & compat**                | Routing API-Key MiniMax endpoints through OpenAI Chat Completions (`/v1`) with reasoning-split continuity while reserving `/anthropic` for OAuth device-code tokens (which bind to the Anthropic endpoint); using streaming `Transform` response guards for malformed XML tag stripping; exposing deferred MCP tool schemas natively to reduce untyped argument wrapping. | **Adopt the best-fit design**: (1) Default MiniMax API-Key connections to OpenAI Chat (`/v1`, `openai-completions`) while keeping OAuth on `/anthropic`; (2) Add a streaming + settlement **leaked tool-markup sanitizer** with safe read-only `render_interactive_card` recovery; (3) Keep TideHand's unified host tool core, improve `tool_call` overflow-key diagnostics, and scope native dynamic schema promotion for described MCP tools as a clean Phase-2 follow-up.                                                                        |
| **Upstream `5xx` retry & mid-turn failover** | Performing bounded pre-header retries in compatibility proxies while delegating cross-provider failover to higher-level orchestration, and surfacing retry waits transparently rather than failing silently.                                                                                                                                                              | **Leverage TideHand's `pi-proxy` ownership**: (1) Add bounded single-step HTTP `500/502/503/529` & pre-output SSE `api_error` retries directly inside `pi-proxy` (zero side-effect duplication); (2) Add **Pi-to-Pi Step-Relay Failover** using a verified closed-step transcript snapshot so a backup model continues from the failed step without re-executing earlier confirmed mutations; (3) Collapse the redundant external `crossProviderHandoff` dropdown so a user-configured route's `autoFallback` toggle is the single source of truth. |
| **Browser auth guardrails**                  | Scoping browser auth handoffs strictly to explicit interactive sessions and separating MCP OAuth alerts from browser sign-in prompts by capability domain.                                                                                                                                                                                                                | Distinguish genuine child `browser_handoff` attempts from speculative child `login_wall` encounters in `object-calls.ts`, and suppress speculative same-ecosystem web login walls when the run already succeeded via an authenticated MCP server and completed without requesting `browser_handoff`.                                                                                                                                                                                                                                                |
| **Mobile top chrome & reading navigation**   | Using native iOS soft top scroll-edge effects so scrolled headlines fade cleanly behind floating chrome, and hiding floating reading overlays when resting at the bottom of a conversation.                                                                                                                                                                               | Keep TideHand's GPU-native `CAGradientLayer` (`TideHandProgressiveBlurView`, zero per-frame offscreen blur cost) and retune gradient stops/alphas to stay opaque across the entire safe-area + button band before fading cleanly below; enforce `awayFromBottom` for Layer 1 `MobileChatNavPill`; centralize duplicate-prefix subtitle stripping across Mobile & Desktop.                                                                                                                                                                           |

---

## Requirements & Contracts

### Module A — Route Simplification, Single-Step `5xx` Retry & Step-Relay Failover

#### A1. Single Source of Truth for Custom-Route Auto-Fallback

- **Routing semantics (`src/main/models/routes.ts`, `src/main/models/dispatch.ts`, `src/main/models/dispatch-handoff.ts`)**:
  - For **user-configured routes** (`selection.kind === 'modelRoute'` and `route && !route.automatic`):
    - When `route.autoFallback === true` and stored `handoffPolicy !== 'strict_always_ask'`, treat all enabled candidates within that route as explicitly authorized for automatic cross-provider switching and bounded history handoff (`routeTrustedFallback = true`).
    - When `route.autoFallback === false`, keep manual confirmation / `switchOffer` behavior unchanged.
  - For **system automatic routes / pools** (`route.automatic === true`) or ad-hoc switches outside a user route: preserve `ask_on_cross_provider` protection by default.
  - **Backward compatibility**: retain `readCrossProviderHandoffPolicy()` / `model_settings` RPC contract so legacy installations that explicitly persisted `strict_always_ask` continue honoring strict isolation; update the default fallback behavior when unset or `'ask_on_cross_provider'` so custom routes with `autoFallback: true` work out of the box.
- **Settings UI cleanup (`src/renderer/features/settings/ModelDefaults.tsx`, `src/renderer/features/settings/search/catalog/ai.search.ts`)**:
  - Remove the standalone `跨供应商模型交接` (`routes.handoff`) dropdown row from `ModelDefaults.tsx` and its search catalog entry so users are never confused by two contradictory switches (`RouteEditorView` `autoFallback` vs. external `handoffPolicy`).
  - Keep `RouteEditorView.tsx`'s `出问题时自动切换来源` (`autoFallback`) as the single visible control for automatic route switching.

#### A2. Bounded Single-Step Upstream `5xx` & Pre-Output SSE `api_error` Retry

- **Classification helpers (`src/main/models/stream-resilience.ts`)**:
  - Export `isTransientUpstreamHttpStatus(status: number): boolean` returning `true` for `500`, `502`, `503`, `529` (explicitly excluding `4xx` client/auth/payload errors; `429` remains handled by route quota/failover unless explicitly transient with short `Retry-After`).
  - Export `isTransientSseApiError(payload: unknown): boolean` recognizing Anthropic-style `{"type":"error","error":{"type":"api_error"|"overloaded_error"}}` and OpenAI-style `{"error":{"type":"server_error"|"api_error"}}` frames carrying transient server error signals.
  - Export `parseBoundedRetryAfterMs(header: string | null, maxMs = 5_000): number | undefined`.
- **Proxy execution (`src/main/models/pi-proxy.ts`)**:
  - Extend the single-step pre-header dispatch loop so both transport `connectErr` AND `!upstream.ok && isTransientUpstreamHttpStatus(upstream.status)` retry in-place when:
    - `!closed && !upstreamSignal.aborted && inFlightToolCalls === 0`
    - `transientStepRetries < MAX_TRANSIENT_STEP_RETRIES` (`2`) and `transientRunRetries < MAX_TRANSIENT_RUN_RETRIES` (`3`).
    - Consume/cancel the failed error response body cleanly before sleeping (`parseBoundedRetryAfterMs` if present, else `computeTransientRetryDelayMs`), and call `options.onActivity?.()` so watchdog timers do not trip during backoff.
  - **Pre-output SSE error guard**: when `upstream.ok` returns `text/event-stream`, buffer only until the first substantive SSE event (`message_start` followed by first `content_block_start` / `delta` / `tool_use`, or `choices[0].delta`) before committing `response.writeHead(200)` to the local Pi process. If the upstream stream emits a terminal `api_error` / `overloaded_error` event **before** any visible text, reasoning delta, or tool call has been emitted (`bytesForwarded` contains zero semantic output and `stepToolDispatched === false`), close the upstream stream and retry the same step cleanly within budget. Once `writeHead(200)` commits, streaming remains strictly zero-buffering pass-through.
  - **Observability**: log structured `Retrying transient upstream HTTP/SSE server error` warnings with `status`, `stepRetryAttempt`, `runRetryAttempt`, `delayMs`, and `modelId`.

#### A3. Pi-to-Pi Mid-Turn Step-Relay Failover (`dispatch.ts`, `pi-proxy.ts`, `dispatch-handoff.ts`)

- **Problem solved**: When a Pi attempt has already completed confirmed external mutations in earlier steps (e.g., Batch 1 wrote 6 Notion pages), and a _subsequent_ step fails with `MODEL_TOOL_LOOP_DETECTED`, `MODEL_PROVIDER_FAILED` (after A2 single-step retries are exhausted), `MODEL_PROTOCOL_TIMEOUT`, or `MODEL_TURN_STALL_TIMEOUT`, safely hand off the turn to the next eligible Pi candidate in the route **without re-running earlier confirmed tool calls**.
- **Strict eligibility invariants (fail-closed)**:
  1. `snapshot.autoFallback === true` and `selection.kind !== 'direct'`.
  2. Current candidate and next eligible candidate both execute on the `pi` harness, and next candidate requires no interactive handoff approval (per A1).
  3. **Zero unconfirmed side effects in the failing step**: `effectSummary.inFlightNonReadOnlyCount === 0`, `stepToolDispatched === false` (or every tool call in the failing step was rejected pre-execution / failed deterministically before side effects), and `emittedServerToolUse === false`.
  4. **Zero committed user-facing final output** (`!output`, excluding archivable pre-tool `step_note` entries).
  5. `stepRelayCount < MAX_STEP_RELAY_FALLBACKS` (`1` per run).
  6. A valid non-empty closed-step `StepRelayTranscript` exists from the failed Pi proxy session.
- **Relay transcript contract (`src/main/models/step-relay.ts`)**:
  - Maintained incrementally inside `pi-proxy.ts` whenever a full tool round-trip closes (`assistant` tool call(s) + matching verified `tool_result`s):

    ```ts
    export interface StepRelayExchange {
      readonly assistantText?: string;
      readonly toolCalls: ReadonlyArray<{ id: string; name: string; arguments: Data }>;
      readonly toolResults: ReadonlyArray<{
        toolCallId: string;
        name: string;
        content: string;
        isError: boolean;
        mutatingConfirmed?: boolean;
      }>;
    }
    ```
  - Strips vendor-specific thinking signatures / encrypted reasoning blobs; redacts secrets via existing `redactHandoffText()`; bounds total relay payload to target model context budget (`computeHandoffCharBudget`), preserving the most recent tool exchanges verbatim and compacting older read-only tool outputs into concise summaries while **always preserving the exact list of confirmed mutating tool calls** (e.g., `Notion · notion-create-pages (confirmed)`).
  - Appends a deterministic system/user continuation boundary instructing the backup model: _"The previous model stopped mid-turn due to `<reason>`. All confirmed tool executions above have already taken effect—do NOT repeat them; continue directly with the remaining work."_
  - **Audit & Attempt Telemetry**: records `decision: 'step_relay'`, `fromConnection`, `fallbackReason`, and `relayedExchangeCount` on the new `run_attempts` record. If any invariant fails (e.g., an in-flight mutating tool was aborted mid-flight), fail closed with `EXECUTION_UNKNOWN` exactly as before.

---

### Module B — MiniMax Compatibility & Leaked Tool-Markup Protection

#### B1. Leaked Raw Tool-Markup Sanitizer & Safe `render_interactive_card` Recovery

- **Dedicated domain module (`src/main/models/leaked-tool-markup.ts`)**:
  - Recognizes vendor raw XML tool-call leaks **outside Markdown fenced code blocks (` ``` ` / `~~~`) and inline code spans**:
    1. MiniMax protocol tags: `<minimax:tool_call>[\s\S]*?</minimax:tool_call>` and malformed MiniMax invoke blocks containing `]<]minimax[>[` delimiters (e.g., `<invoke name="...">]<]minimax[>[... </invoke>` with optional trailing `]<]minimax[>[</tool_call>`).
    2. Naked `<invoke name="<registeredTool>">[\s\S]*?</invoke>` or `<tool_call>[\s\S]*?</tool_call>` blocks **only when** the parsed tool name matches a tool actually exposed in the current run (`exposedToolNames`), ensuring tutorials or user-requested XML snippets are never stripped.
  - **Streaming filter (`createLeakedToolMarkupStreamFilter`)**:
    - Attached to assistant text delta emission in `pi.ts` / `bots/run-lifecycle.ts` (covers streaming UI and persisted `messages.text` identically).
    - Holds back a short lookahead tail buffer only when a chunk ends with a potential leak prefix (`<invoke`, `<minimax:`, `<tool_call`, `]<]minimax`); flushes normal prose immediately with zero perceptible latency.
    - When a leaked block closes (or hits stream end while inside an unclosed leaked `<invoke name="render_interactive_card">]<]minimax[>[...` block), strips the raw markup from visible text and emits a diagnostic log (`leaked_tool_markup_stripped` with `toolName`, `bytesStripped`, `recoveredCard: boolean`).
  - **Read-only A2UI card recovery (strictly allowlisted)**:
    - **NEVER** executes side-effecting tools from leaked text (security invariant against prompt injection / malformed args).
    - **ONLY** when the stripped block targets `render_interactive_card`: parse the XML-like `<title>`, `<description>`, `<fields><item>...</item></fields>`, `<actions><item>...</item></actions>` structure (stripping `]<]minimax[>[` noise), validate strictly against the existing `interactiveCardInputSchema` (Zod schema + field count cap + no-secret checks), and if valid, emit the exact same `uiBlock` that `render_interactive_card` produces. If parsing or validation fails, drop the leaked markup cleanly without polluting the transcript.

#### B2. MiniMax Protocol Alignment & `tool_call` Diagnostics

- **Preset & connection protocol alignment (`src/shared/provider-catalog/presets.json`, `src/main/models/oauth.ts`, `src/main/models/model-compat.ts`)**:
  - Apply a clean endpoint split by auth mode:
    - **API Key connections** for `minimax-cn` / `minimax-global`: default new API-Key connections to OpenAI Chat Completions (`https://api.minimaxi.com/v1` / `https://api.minimax.io/v1`, `protocol: 'openai-completions'`), preserving `minimax_reasoning_split` and reasoning-content continuity in `model-compat.ts`.
    - **OAuth connections** (`minimax-cn` / `minimax-global` device-code flow): remain on `https://api.minimaxi.com/anthropic` / `https://api.minimax.io/anthropic` (`protocol: 'anthropic-messages'`) because MiniMax OAuth tokens require the Anthropic endpoint.
    - **Existing API-Key connections**: remain functional with zero forced migration breakage and preserve full preset metadata via `storedPreset()` compatibility on `/anthropic`; a dedicated settings UI migration prompt for legacy API-Key connections is tracked as a clean follow-up.
- **Actionable `tool_call` serialization-spill diagnostics (`src/main/domains/tool-registry.ts`)**:
  - When `parseToolArguments('tool_call', toolCallSchema, ...)` fails with `unrecognized_keys` while `arguments` is already an object, detect spilled nested/XML keys (such as `"item"` or keys belonging to the target tool's nested schema) and include a targeted self-correction `hint` advising the model to keep all payload keys strictly inside `arguments` and reduce batch size (e.g., 1–2 items per call) instead of retrying the same oversized batch.
- **No unsafe blind string-to-number coercion**:
  - Keep `coerceToolArguments()` fail-safe: never coerce strings to numbers on schema nodes that allow `string`. Rely on **OpenAI Chat protocol (for API Key)** + **A3 Pi-to-Pi Step-Relay Failover** + **B2 `tool_call` diagnostics** as the principled fix rather than fragile Notion-specific string-guessing hacks.
- **Future Phase-2 note (recorded for continuity)**: evaluate dynamic schema promotion of `tool_describe`-d MCP tools onto top-level typed tool declarations for `pi` turns.

---

### Module C — Guardrail Noise Convergence & Failed Automated-Turn Attribution

#### C1. Eliminate False `browserAuthRequired` Alerts from Speculative/Delegated Web Bypasses

- **Distinguish explicit handoff vs. speculative login wall (`src/main/policy/run-guardrails.ts`, `src/main/domains/object-calls.ts`)**:
  - Add optional `source?: 'browser_handoff' | 'login_wall'` to `RunBrowserAuthRequiredRecord`.
  - In `browser-runner.ts`, set `source: 'browser_handoff'` when an unattended run invokes `browser_handoff`, and `source: 'login_wall'` when passive page signals detect `signals.loginWall`.
  - In `object-calls.ts`, when propagating `childRun.result?.browserAuthRequired` to the parent run, pass `{ explicitHandoff: childBrowserAuthRequired.source === 'browser_handoff' }` instead of unconditionally forcing `explicitHandoff: true`.
- **Authenticated MCP primary-path suppression (`src/main/policy/run-guardrails.ts`, `src/main/domains/mcp.ts`, `src/main/domains/bots/run-lifecycle.ts`)**:
  - Stage `succeededMcpDomains?: string[]` (transient stage-only field on `RunGuardrailStageRow`) whenever an authenticated HTTP MCP server completes a tool call during the run (extracting the registrable domain of the MCP server endpoint / known service host, e.g., `notion.com` / `notion.so`).
  - Extend `shouldSuppressRecoveredBrowserAuth()` with an explicit, narrow MCP-primary-path rule:
    - If `status === 'succeeded'`, `!hasNoUpdateSignal`, `!explicitHandoff`, the blocked browser domain shares an ecosystem/registrable domain with a `succeededMcpDomains` entry (e.g., `app.notion.com` ↔ Notion MCP), AND the run produced substantive non-empty output, suppress `browserAuthRequired` from Inbox `fix` escalation while retaining the browser step in Run Details.
    - Pure web-browsing runs (no matching authenticated MCP activity) and explicit `browser_handoff` attempts remain 100% fail-closed and continue surfacing in Inbox.

#### C2. Automated-Turn Attribution Header & Schedule-Aware Copy on Failed Turns

- **Protocol & DTO enrichment (`packages/remote-protocol`, `src/main/domains/bots/run-lifecycle.ts`, `apps/mobile/src/features/bots/botChatStore.ts`)**:
  - Ensure `failedRun` summaries returned by `conversations.openBot` and live failure stream events include `triggerKind`, `triggerLabel` (e.g., schedule name), `scheduleId`, and `startedAt` / `endedAt` timestamps.
- **Mobile & Desktop UI rendering (`apps/mobile/src/components/BotChatStreamView.tsx`, `src/renderer/features/bots/ChatTurnErrorCard.tsx`)**:
  - On Mobile: when `showFailedCard && failedRun` has an automated `triggerKind` (`schedule`, `schedule_trial`, `proactive`, `webhook`, `delegation`), render `<BotChatTriggerBoundary>` directly above `<ChatTurnErrorCard>` (matching settled automated messages: extra top breathing space, hairline divider, 14px Reicon, trigger kind + source label, `tabular-nums` time, tap-to-inspect schedule/run).
  - On Desktop: mirror the same quiet automated-turn attribution line above the inline L2 error card when consecutive after an earlier turn or compaction divider.
- **Schedule-aware error copy (`packages/i18n/src/error-mapper.ts`, `packages/i18n/src/catalogs/{en,zh-CN}/errors.ts`)**:
  - Add an optional context flag (`actionMode?: 'retry' | 'schedule'`, defaulted to `'retry'`) to `formatHostError()` / `formatMobileError()`.
  - When `actionMode === 'schedule'` on `EXECUTION_UNKNOWN*` codes (where the Retry button is intentionally hidden in favor of `View schedule`), replace `"before retrying"` / `"重试前请先核对是否已生效"` with `"before running this schedule again"` / `"手动补跑前请先核对是否已生效"` so card copy and card buttons match 100%.

---

### Module D — Mobile Chat Top Chrome, Gradient Scrim & Cross-Platform Title Deduplication

#### D1. Hide Floating Outline Pill at Bottom (`apps/mobile/src/features/bots/mobileChatNavigationModel.ts`)

- Compute `effectiveContentHeight`, `distanceFromBottom`, and `awayFromBottom` **before** evaluating Layer 1 (`activeReply`).
- When `!awayFromBottom` (`distanceFromBottom <= MOBILE_NAV_BOTTOM_THRESHOLD`), set `pillMode: 'hidden'` while still computing and returning `activeMessageId`, `activeOutline`, and `activeSectionIndex` (so keyboard shortcuts / menu outline sheets still work).
- Result: whenever the user lands at or scrolls to the bottom of a conversation (including viewing a trailing compaction divider or `ChatTurnErrorCard`), `MobileChatNavPill` cleanly disappears with **zero text occlusion**. Both BOT chats and Group chats inherit this fix automatically.

#### D2. Retune iOS Top Scrim Opacity Curve (`apps/mobile/modules/tidehand-glass/ios/TideHandGlassModule.swift`, `apps/mobile/app/bots/[botId]/index.tsx`, `apps/mobile/app/groups/[groupId]/index.tsx`)

- Keep the GPU-native `CAGradientLayer` implementation (zero per-frame offscreen blur overhead) and adjust stops so the entire safe-area + floating button band (`0%`–`70%` of scrim height) is effectively opaque and fades cleanly only _below_ the controls:
  - `gradientLayer.locations = [0.0, 0.68, 0.86, 1.0]`
  - `gradientLayer.colors` alpha stops: `[1.0, 0.98, 0.72, 0.0]`
- Align scrim height across BOT and Group screens to `topChromeHeight + 22` (`topChromeHeight + 18` → `+22`, Group `+10` → `+22`) so the fade transition below the glass buttons is smooth without exposing bold text behind `<` or the avatar.
- Non-iOS fallback view opacity aligned cleanly (`0.96`).

#### D3. Deduplicate Prefixed Entity Names in Header Title Pills (Mobile & Desktop)

- Export pure helper `formatEntitySessionSubtitle(entityName: string | undefined, sessionTitle: string | undefined): string` in `@tidehand/remote-protocol` (or `@tidehand/composer-kit`):
  - Trims both inputs; returns `''` if `sessionTitle` is empty or matches `entityName` case-insensitively.
  - Strips a leading `${entityName}` followed by standard separators (`·`, `•`, `-`, `—`, `:`, `：`, `/`, with optional surrounding whitespace), returning the remaining subtitle (e.g., `("采采新闻官", "采采新闻官 · 投资社区每日推荐") -> "投资社区每日推荐"`).
- Adopt in:
  - Mobile: `apps/mobile/app/bots/[botId]/index.tsx` and `apps/mobile/app/groups/[groupId]/index.tsx`
  - Desktop: `src/renderer/features/bots/SessionPopover.tsx` and `src/renderer/features/groups/GroupSessionPopover.tsx`

---

## Documentation, System Skills & Product Catalog Updates

Per `AGENTS.md`, the implementation batches will keep built-in System Skills and help catalog synchronized and verified via `pnpm check:system-skills`:

- `resources/system-skills/tidehand-browser-automation/SKILL.md`: clarify that speculative web login walls encountered as a fallback when an authenticated MCP server already serves the same ecosystem do not require interactive browser sign-in if MCP handles the primary path.
- `resources/system-skills/_versions/<date>-route-resilience-and-compat.md`: add monotonic version record covering the removal of the redundant cross-provider handoff setting (custom route `autoFallback` as single source of truth), single-step `5xx` retry / step-relay failover, and MiniMax API-Key protocol alignment.
- `src/main/capabilities/product-catalog.ts`: update Model Routing & Resilience description to reflect single-toggle route `autoFallback`, single-step `5xx` resilience, and step-relay failover.
- `AGENTS.md`: verify no frontend design principles are contradicted; document the mobile top-scrim opacity coverage and bottom-hidden `MobileChatNavPill` invariant if appropriate.

---

## Implementation Plan & Acceptance Criteria

Recommended execution in **two focused PR/commit batches** (isolated in `.worktree/` branches, reviewed by `TideHand-CR 助手` before merging, built locally without GitHub Actions):

### Batch 1 — Mobile Top Chrome, Title Deduplication & Failed-Turn Attribution (Modules D + C2)

1. **D1**: Update `mobileChatNavigationModel.ts` (`awayFromBottom` applied to Layer 1) + unit tests in `mobile-conversation-nav.test.ts`.
2. **D2**: Update `TideHandGlassModule.swift` gradient stops/alphas and `topHeaderScrim` heights in BOT & Group screens.
3. **D3**: Add `formatEntitySessionSubtitle()` + unit tests; wire into Mobile BOT/Group headers and Desktop `SessionPopover` / `GroupSessionPopover`.
4. **C2**: Forward `triggerKind` / `triggerLabel` / `startedAt` on `failedRun`, render `BotChatTriggerBoundary` above `ChatTurnErrorCard` on Mobile & Desktop, and add schedule-aware `EXECUTION_UNKNOWN*` copy (`actionMode: 'schedule'`) in `@tidehand/i18n` (EN + ZH).
5. **Acceptance**:
   - Unit tests pass across `apps/mobile`, `packages/i18n`, `packages/remote-protocol`, and Desktop renderer.
   - Visual verification on iOS Simulator / rendered build confirms: (a) `MobileChatNavPill` is hidden at bottom with zero overlap on text; (b) scrolled bold headings never bleed behind `<` or avatar; (c) title pill renders `采采新闻官 · 投资社区每日推荐` without double BOT name; (d) failed schedule turn displays trigger boundary (`定时任务 · ... · 08:00`) and schedule-accurate copy.

### Batch 2 — Route Simplification, Single-Step `5xx` Retry, Step-Relay Failover, MiniMax Hardening & Browser-Auth Guardrail Convergence (Modules A + B + C1)

1. **A1**: Make custom-route `autoFallback` authorize cross-provider switching & bounded history handoff; remove external `routes.handoff` dropdown from `ModelDefaults.tsx` & settings search; update route/handoff unit tests.
2. **A2**: Add `isTransientUpstreamHttpStatus` / `isTransientSseApiError` in `stream-resilience.ts` and wire pre-header HTTP `5xx` + pre-output SSE `api_error` single-step retries in `pi-proxy.ts` with unit tests.
3. **A3**: Implement `step-relay.ts` closed-step transcript capture in `pi-proxy.ts` and Pi-to-Pi step-relay failover in `dispatch.ts` with strict zero-unconfirmed-side-effect guards and comprehensive unit tests (including confirmed-mutation preservation without duplicate execution).
4. **B1**: Implement `leaked-tool-markup.ts` streaming + settlement sanitizer and strictly allowlisted Zod-validated `render_interactive_card` recovery, tested against the exact `2026-12-13` MiniMax leaked payload and negative code-fence cases.
5. **B2**: Update MiniMax API-Key preset/default protocol to OpenAI Chat Completions (keeping OAuth on `/anthropic`) and enhance `tool_call` overflow-key diagnostics.
6. **C1**: Track `source: 'browser_handoff' | 'login_wall'` and `succeededMcpDomains` in `run-guardrails.ts` + `object-calls.ts` + `mcp.ts` so speculative same-ecosystem web login walls do not hijack Inbox when authenticated MCP already succeeded.
7. **Sync**: Update System Skills (`_versions` record) + `product-catalog.ts` and verify `pnpm check:system-skills`, `pnpm typecheck`, and full test suite pass.
