# Scheduled `silentByDefault` Settlement & Non-Archiving Presentation UI Tools

## Background

Production forensics on desktop `v0.1.10` uncovered two compounding execution-delivery defects affecting scheduled BOT runs and rich interactive reports:

1. **Scheduled BOT runs with `silentByDefault: true` unconditionally swallowed full reports and cards (`settlement.ts`, `run-lifecycle.ts`, `assemblers.ts`, `schedule-tools.ts`, Desktop & Mobile schedule editors)**:
   - `settleProactiveRun()` in `src/main/domains/proactive/settlement.ts` shared a single suppression gate (`if (noUpdate || (silentByDefault && !staged))`) across `heartbeat`, `watcher`, `webhook`, and `schedule` runs.
   - While heartbeats (`proactive/helpers.ts`) and watchers (`watchers.ts`) explicitly instruct the model to call `proactive_emit_feedback` to reach out, scheduled BOT runs (`run-lifecycle.ts` + `assembleBotSystemContext()`) never passed `silentByDefault` into the system prompt and instead injected `BOT_SCHEDULE_RICH_OUTPUT_PROMPT` plus `schedule_report_no_update`.
   - Consequently, any scheduled BOT rule created with `silentByDefault: true` (a natural choice given `schedule_create`'s description _"When true, stay silent if nothing meaningful changed instead of posting noise"_) wrote a full Markdown report and/or called `render_interactive_card`, did not call `proactive_emit_feedback`, and had its entire output silently dropped as `result.noUpdate = true` with zero chat messages and zero notifications—whereas manual `schedule_trial` runs bypassed `settleProactiveRun()` and delivered normally.
   - Compounding the issue, `schedule_update`, `schedule_list`/`schedule_get`, and the Desktop/Mobile schedule editors neither displayed nor allowed toggling `silentByDefault`.

2. **Presentation UI tools, companion sidecar tools, and substantive delivery prose folded into `stepNotes` (`step-narration-policy.ts`, `runs.ts`, `pi.ts`, `codex.ts`, `claude-native-client.ts`, `claude.ts`, `acp/translator.ts`)**:
   - TideHand archives pre-tool working narration into collapsible `stepNotes` (capped at `MAX_STEP_NOTE_CHARS = 4,000`) whenever a working tool call begins so the main response body presents only the clean final answer.
   - However, when a BOT writes a complete final Markdown report and then calls an inline presentation/attachment tool (`render_interactive_card`, `render_html_preview`, `open_settings_link`, `offer_mobile_actions`, `attach_file`), a turn-closing bookkeeping/delivery sidecar (`schedule_set_open_item`, `propose_memory`, `review_propose_memory`, `propose_skill_learning`, `proactive_emit_feedback`, `proactive_queue_briefing`, `schedule_report_no_update`, `schedule_report_failure`, `flow_report_no_update`, `proactive_stay_silent`), or even a regular tool after already writing substantial structured delivery prose, treating that boundary like short transitional chatter cleared `run.text` and hid the entire main answer inside the collapsed execution rail (truncating anything beyond 4,000 chars). If the model then emitted a brief closing footnote (e.g., a `**Pending verification**` paragraph or _"Selection card attached above."_), `run.text` remained non-empty and persisted only that trailing fragment while the main answer vanished from the chat canvas.
   - Additionally, on Claude native streaming (`claude-native-client.ts`), emitting a `tool_boundary` at `content_block_start` before `tool_call` wrapper arguments arrive lacked `input.name`, prematurely archiving prose when calling deferred non-archiving tools through `tool_call`.

## Requirements & Contracts

### 1. Scheduled `silentByDefault` Settlement, Prompting & Cross-Platform Manageability

- **Settlement semantics (`src/main/domains/proactive/settlement.ts`, `src/main/domains/bots/run-lifecycle.ts`)**:
  - Explicit silence (`run.result?.noUpdate === true` from `schedule_report_no_update`, `proactive_stay_silent`, or bare `[[no-update]]`) continues to unconditionally suppress chat delivery and notifications for all triggers.
  - Extend `settleProactiveRun(deps, run, options?)` and `onProactiveSettle(run, options?)` with an optional `{ hasDeliverableAttachments?: boolean }` hint supplied by `run-lifecycle.ts` from `consumeRunDeliverableAttachments()`.
  - For `trigger === 'schedule'` with `silentByDefault === true` and no staged `proactive_emit_feedback`:
    - Check whether the run produced substantive user-facing output (`Boolean(run.text?.trim()) || Boolean(run.uiBlocks?.length) || options?.hasDeliverableAttachments === true`).
    - When substantive output IS present, do **not** suppress delivery: record `outcome: 'emitted'` in `proactive_audit_logs` and let `run-lifecycle.ts` persist the assistant message, UI blocks, attachments, unread state, and notifications normally.
    - When NO substantive output is present (e.g., empty text, zero UI blocks, zero deliverable attachments), suppress cleanly (`outcome: 'silent'`, `suppressChatMessage: true` -> `result.noUpdate = true`).
  - Keep strict `silentByDefault && !staged` suppression unchanged for `heartbeat`, `watcher`, and `webhook` triggers so background proactive reflections and watchers never leak unprompted status chatter.
- **Prompt guidance (`src/main/domains/bots/run-lifecycle.ts`, `src/main/context/assemblers.ts`)**:
  - Pass `scheduleSilentByDefault: run.request.trigger === 'schedule' && run.request.input?.silentByDefault === true` into `assembleBotSystemContext()`.
  - When `scheduleSilentByDefault` is `true`, include a concise `cap:schedule_silent` capability block instructing the BOT to stay quiet by calling `schedule_report_no_update` (or `proactive_stay_silent`) whenever nothing meaningful changed, and otherwise write its normal report / interactive card directly.
- **Schedule tools (`src/main/domains/schedule-tool-specs.ts`, `src/main/domains/schedule-tools.ts`, `src/main/domains/schedule-tool-helpers.ts`)**:
  - Clarify `schedule_create.silentByDefault` description to explicitly reflect quiet-when-unchanged semantics (`schedule_report_no_update` / `proactive_stay_silent` when nothing changed; normal reports still deliver).
  - Add optional `silentByDefault: z.boolean().optional()` to `scheduleUpdateSchema`, updating the rule when provided (clearing the flag when `false`) and preserving `latest.silentByDefault` when omitted.
  - Surface `silentByDefault: true` in `optionalTimingFields()` (used by `summarizeRule()` and `schedule_get`) so BOTs and users can inspect whether quiet-when-unchanged mode is enabled.
- **Desktop, Mobile, Remote Protocol & i18n Parity**:
  - Add `silentByDefault?: boolean` to Desktop `Schedule` (`src/renderer/features/operations/live-types.ts`), Mobile `MobileScheduleSummary` (`apps/mobile/src/features/flows/flowStore.ts`), and `CachedScheduleSkeleton` (`packages/remote-protocol/src/workspace-cache.ts`).
  - Add localized copy (`desktop.operations.silentWhenNoUpdate`, `mobile.flows.scheduleSilentWhenNoUpdate`, `mobile.flows.scheduleSilentWhenNoUpdateDesc`) in `@tidehand/i18n` (`en` and `zh-CN`).
  - Render a quiet-when-unchanged toggle for `mode === 'bot'` schedules in Desktop `ScheduleEditor.tsx` and Mobile `ScheduleEditorModal.tsx`, hydrated from existing rules and forwarded on save (`schedules.save` / `remote.scheduleSave`).

### 2. Non-Archiving Tools, Delivery-Prose Content Guard & Claude Wrapper Boundary Across Runtime & Harnesses

- **Dedicated shared policy module (`src/main/policy/step-narration-policy.ts`, re-exported from `src/main/policy/rich-output-prompt.ts`)**:
  - Keep `BUILTIN_UI_TOOL_NAMES` (`render_html_preview`, `render_interactive_card`) dedicated to rich-output prompt fallback checks (`applyNoUiToolsFallback`).
  - Export `NON_ARCHIVING_TOOL_NAMES`, `collectExposedNonArchivingToolNames()`, `collectNonArchivingToolContext()`, `isNonArchivingToolName()`, `isDeliveryProseText()`, and the unified decision predicate `shouldPreserveProseBeforeTool()` (keeping `isPresentationUiToolName` and `collectPresentationToolContext` as compatible exports).
  - **Layer 1 — Non-archiving tool classification**:
    - Inline presentation & attachment tools: `render_html_preview`, `render_interactive_card`, `open_settings_link`, `offer_mobile_actions`, `attach_file`.
    - Turn-closing bookkeeping, memory, proactive delivery & settlement sidecar tools: `schedule_set_open_item`, `propose_memory`, `review_propose_memory`, `propose_skill_learning`, `proactive_emit_feedback`, `proactive_queue_briefing`, `schedule_report_no_update`, `schedule_report_failure`, `flow_report_no_update`, `proactive_stay_silent`.
    - Recognizes canonical names, domain-prefixed forms (`meta.*`, `presentation.*`, `settings.*`, `schedule.*`, `schedules.*`, `memory.*`, `memory_history.*`, `proactive.*`, `skills.*`, `flow.*`, `flows.*`, `flow_bot.*`), compound prefixes stripped iteratively (e.g., `mcp__tidehand__settings.open_settings_link`), deferred wrapper invocations (`tool_call` / `invoke_flow_tool` / `tidehand_run_tool` with `input.name`, `input.toolName`, or `input.tool`), and harness-bridged exposed names (`mcp__tidehand__<name>`, `mcp_tidehand_<name>`, `mcp_tidehand.<name>`, `tidehand:<name>`, `tidehand__<name>`, `tidehand/<name>`, `tidehand.<name>`, or exact exposed aliases like `tidehand_N` resolved via `bridge.exposedNameFor(...)`).
  - **Layer 2 — Substantive delivery-prose content guard (`isDeliveryProseText(text)`)**:
    - Protects already-written user-facing answers from being folded into `stepNotes` even when followed by a regular working tool.
    - Strips fenced Markdown code blocks (` ``` ` / `~~~`) before structural checks (so `# comments` in code blocks never trigger heading detection) and additionally strips inline backtick spans before raw-tool-markup leak detection (so technical reports quoting `` `<tool_call>` `` / `` `<invoke>` `` are never misclassified as leaks).
    - Returns `false` for empty strings and unquoted raw tool-call markup (`<invoke`, `<tool_call`, `<minimax:tool_call`, `]<]minimax[>[`, etc.).
    - Returns `true` when the trimmed accumulated text matches any formal delivery signal:
      - Length `>= 600` characters; OR
      - Contains an outside-fence Markdown heading (`^[ \t]{0,3}#{1,6}[ \t]+\S`); OR
      - Contains an outside-fence embedded Markdown or HTML image (`![...](...)` / `<img src=...>`); OR
      - Length `>= 500` characters and contains an outside-fence Markdown table divider; OR
      - Length `>= 250` characters and contains `>= 3` outside-fence Markdown/CJK list items (`- `, `* `, `+ `, `• `, `1. `, `1) `, `1、`).
- **Runtime gating (`src/main/runtime/runs.ts`)**:
  - In `recordStep(step)` (`step.status === 'running'`) and `callTool(attemptId, callId, name, input, options)`, evaluate `shouldPreserveProseBeforeTool({ toolName, input, text: currentTextWithBuffer() })`; skip `archiveInterimText()` whenever `true`.
  - Keep explicit `continueUntilDone` turn-boundary archiving (`archiveInterimText(answerText)`) unchanged.
- **Cross-harness parity (`pi.ts`, `codex.ts`, `claude-native-client.ts`, `claude.ts`, `acp/translator.ts`, `acp/driver.ts`)**:
  - **Pi (`src/main/models/pi.ts`)**: On `tool_execution_start`, evaluate `shouldPreserveProseBeforeTool({ toolName: startedToolName, input: startedToolArgs, text })`; when `true`, keep `text` intact and set `needsParagraphBreak = text.trim().length > 0` instead of clearing `text` and calling `input.archiveInterimText?.()`.
  - **Codex (`src/main/models/codex.ts`, `src/main/models/codex-item-events.ts`)**: On `item/tool/call` and `item/started`, evaluate `shouldPreserveProseBeforeTool({ toolName: mappedName, input: toolArgs, text: finalizeText() })`; skip `item/started` archiving for `dynamicToolCall` / `dynamic_tool_call` (handled with full args in `item/tool/call`) and `contextCompaction` items, and align `finalizeText()` paragraph-break checks (`!endsWith('\n')`) with live streaming so trailing spaces never drop `\n\n`.
  - **Claude (`src/main/models/claude-native-client.ts`, `src/main/models/claude.ts`)**: Carry `partial: true` on `content_block_start` `tool_boundary` events. When a partial boundary contains only deferred `tool_call` wrapper(s) without `input` yet, defer archiving until the complete `assistant` `tool_boundary` arrives with full `toolUses` (including `input.name`). Evaluate `shouldPreserveProseBeforeTool` across all boundary tool uses with current `text`; when preserved, set `needsParagraphBreakAfterUiTool = text.trim().length > 0` instead of archiving.
  - **ACP (`src/main/models/acp/translator.ts`)**: Use `collectNonArchivingToolContext(bridge)` and evaluate `shouldPreserveProseBeforeTool` with `this.text` across resolved `tool_call` names (unwrapping nested `rawInput.Arguments` / `rawInput.arguments` for structured `call_mcp_tool` invocations); skip clearing `this.text` and `onToolCallStart` while inserting `\n\n` before subsequent `agent_message_chunk` text.
- **Unchanged behavior for brief pre-tool working narration**: Short working chatter (e.g., `"Checking workspace files..."`, `"先核查配置和价格。"`) before regular tools (`web_fetch`, `read_file`, `write_file`, `run_shell`, `browser_*`, MCP tools) continues to archive into `stepNotes` identically.

## Failure Handling & Impact

- **Backward compatible**: Existing scheduled rules already persisted with `silentByDefault: true` immediately begin delivering substantive reports and interactive cards without requiring manual migration, while explicit `schedule_report_no_update` / `proactive_stay_silent` / `[[no-update]]` and empty runs remain silent.
- **Proactive safety preserved**: Heartbeats, watchers, and webhooks keep strict `silentByDefault && !staged` gating so background check-ins do not regress into noisy chat posts.
- **No mid-reply vanishing or truncation of full reports**: Reports and answers written before non-archiving tools (`open_settings_link`, `render_interactive_card`, `render_html_preview`, `offer_mobile_actions`, `attach_file`, `schedule_set_open_item`, memory/proactive sidecars) — or substantive delivery prose before any tool — remain intact in `run.text` (never wiped mid-stream, sliced to `MAX_STEP_NOTE_CHARS = 4,000`, or hidden inside `stepNotes`).

## Acceptance Criteria

1. A scheduled BOT run (`trigger: 'schedule'`) with `silentByDefault: true` that produces Markdown prose, an interactive card (`uiBlocks`), or a deliverable attachment—without calling `proactive_emit_feedback` or `schedule_report_no_update`—delivers the message to the bound conversation, records `outcome: 'emitted'`, and does NOT set `result.noUpdate = true`.
2. The same scheduled BOT run (`silentByDefault: true`) still settles silently (`result.noUpdate = true`, `outcome: 'silent'`, zero chat messages) when it explicitly calls `schedule_report_no_update` / `proactive_stay_silent`, outputs bare `[[no-update]]`, or emits no substantive output at all.
3. Heartbeat (`proactive`) and watcher runs with `silentByDefault: true` continue to suppress plain prose unless `proactive_emit_feedback` is called.
4. `assembleBotSystemContext()` injects explicit quiet-when-unchanged schedule guidance when `trigger === 'schedule' && scheduleSilentByDefault === true`.
5. `schedule_update` supports updating/clearing `silentByDefault` (preserving existing value when omitted), `schedule_list`/`schedule_get` surface `silentByDefault: true`, and Desktop `ScheduleEditor` / Mobile `ScheduleEditorModal` / `@tidehand/i18n` expose the toggle for BOT schedules.
6. Invoking non-archiving inline UI/attachment/bookkeeping tools (`render_interactive_card`, `render_html_preview`, `open_settings_link`, `offer_mobile_actions`, `attach_file`, `schedule_set_open_item`, `propose_memory`, etc.) — directly or via `tool_call` wrappers / bridged aliases — after writing prose preserves the prose in `run.text` (zero spurious `stepNotes` entry, no 4,000-char truncation) and cleanly paragraph-separates (`\n\n`) any trailing text across `runs.ts`, Pi, Codex, Claude, and ACP.
7. Writing substantive delivery prose (`>= 600` chars, Markdown heading, embedded image, `>= 500`-char table, or `>= 250`-char `>= 3`-item list; excluding raw leaked tool markup) before any regular tool preserves that prose in `run.text` instead of collapsing it into `stepNotes`, while short pre-tool working chatter continues to archive into `stepNotes` identically.
8. On Claude native streaming, a partial `content_block_start` `tool_boundary` for a deferred `tool_call` wrapper waits for the complete `assistant` `tool_boundary` with `input.name` before deciding whether to archive.
9. System Skills (`resources/system-skills/` + monotonic `_versions/*.md`), `src/main/capabilities/product-catalog.ts`, targeted unit tests, `pnpm typecheck`, `pnpm lint`, `pnpm check:i18n`, and `pnpm check:system-skills` all pass.
