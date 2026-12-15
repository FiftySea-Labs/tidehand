# Live Thinking Indicator Mutual Exclusion Across Desktop & Mobile

## Background

Users running GPT models (most noticeably GPT-5 / Codex CLI and OpenAI Responses API) on TideHand Desktop observed **two simultaneous "Thinking…" (`正在思考…`) indicators** stacked vertically inside a single running assistant turn:

1. Row 1 (collapsible execution rail, `MessageSteps`): `> ••• Thinking…` with trailing `Run details`.
2. Row 2 (body waiting placeholder, `.message-streaming-wait` / `StreamingIndicator`): `••• Thinking…`.

### Root Cause

1. **Predicate drift between `MessageSteps` and `showStreamingWait` on Desktop**:
   - `MessageSteps` (`src/renderer/shared/execution/MessageSteps.tsx`) renders whenever `hasContent()` is true:
     `reasoning.trim().length > 0 || steps.length > 0 || stepNotes.length > 0 || declaredSteps.length > 0`.
   - When `reasoning` is empty and `steps` is empty, a non-empty `stepNotes` array makes `MessageSteps` active and sets its summary label to `desktop.execution.thinking` (`Thinking…` / `正在思考…`).
   - Meanwhile, `showStreamingWait()` in both Desktop 1:1 BOT / split-pane (`src/renderer/features/bots/MessageItem.tsx`) and Desktop Group Chat (`src/renderer/features/groups/GroupChatPage.tsx`) only checked `!run?.reasoning?.trim() && !(run?.steps?.length ?? 0)` and **omitted `run?.stepNotes`**.
   - Whenever an active streaming turn entered `{ text: '', reasoning: '', steps: [], stepNotes: [note] }`, both `MessageSteps` and `.message-streaming-wait` evaluated to `true` simultaneously.
2. **Why GPT / Codex triggers this most frequently and persistently**:
   - GPT-5 / Codex models regularly emit brief pre-tool narration (`item/agentMessage/delta`) before invoking native tools (`commandExecution`, `fileChange`, `webSearch`, external `mcpToolCall`).
   - In `src/main/models/codex.ts`, native tool starts emit `native_tool_start` to `attemptGuards` (watchdog/loop protection) without calling `execution.recordStep()`, so `run.steps` remains empty while `archiveCodexInterim()` archives the pre-tool narration into `run.stepNotes` and resets `run.text` to `''`.
   - Because GPT / OpenAI Responses API reasoning is often encrypted (`reasoning.encrypted_content`) or has not streamed plain-text summary deltas yet, `run.reasoning` is also empty for the entire duration of the native tool execution.
   - The same state also occurs with Claude Code CLI native tools (`src/main/models/claude.ts`), brief Pi / ACP tool-start windows (`src/main/models/pi.ts`, `src/main/models/acp/driver.ts`), and auto-continuation turns (`src/main/runtime/runs.ts`).
3. **Related drift & edge cases discovered in the audit**:
   - Desktop virtualizer height estimation (`BotTranscriptBody.tsx`) and scroll follow-tail markers (`BotPage.tsx`, `SecondarySessionPane.tsx`) omitted `stepNotes`.
   - Desktop `showStreamingWait()` did not suppress the thinking placeholder while `run.status` is `waiting_approval` or `waiting_input` (unlike Mobile 1:1 chat).
   - Mobile `BotChatMessageRow.tsx` and `GroupChatMessageRow.tsx` already included `stepNotes` in `hasActivity` (preventing double indicators), but checked raw `activitySource.reasoningText` without `.trim()` whereas `RunActivityPanel.tsx` trimmed it—leaving a reverse edge case where whitespace-only `reasoningText` hides both indicators (blank row).
   - When a live turn only has `stepNotes` (no `reasoning` and no active `runningStep`), the collapsed `MessageSteps` / `RunActivityPanel` inline ticker stayed empty even though the latest archived narration is available.

## Reference Architecture Assessment

- **Single-slot live status ownership**: Mature desktop and mobile agent UIs enforce a strict single-owner rule for live turn progress—either a dedicated live status indicator owns the waiting state when no execution trace exists yet, or the collapsible work/activity rail owns the active state once reasoning, tool steps, or archived step notes appear—using explicit suppression predicates so two thinking indicators never stack vertically.

## Requirements & Contracts

### 1. Single Source of Truth in `@tidehand/composer-kit`

Add `packages/composer-kit/src/live-turn-indicator.ts` (re-exported from `packages/composer-kit/src/index.ts`) providing pure, zero-dependency predicates shared by Desktop and Mobile:

- `countNonEmptyStepNotes(stepNotes)`: counts step notes containing non-whitespace text.
- `hasNonEmptyStepNotes(stepNotes)`: returns `true` iff at least one step note contains non-whitespace text.
- `getLatestStepNoteText(stepNotes)`: returns the latest non-empty trimmed step-note text (or `''`).
- `hasVisibleRunActivity({ reasoning, steps, stepNotes, declaredSteps })`: returns `true` iff any of:
  - `reasoning?.trim().length > 0`
  - `(steps?.length ?? 0) > 0`
  - `hasNonEmptyStepNotes(stepNotes)`
  - `(declaredSteps?.length ?? 0) > 0`
- `isRunWaitingForUser(runStatus)`: returns `true` for `'waiting_approval'` and `'waiting_input'`.
- `shouldShowStreamingWait({ streaming, runStatus, hasVisibleBodyText, hasBlockingUiBlock, hasInlineAttentions, reasoning, steps, stepNotes, declaredSteps })`:
  - Returns `true` **only** when `streaming` is `true`, `!isRunWaitingForUser(runStatus)`, `!hasInlineAttentions`, `!hasVisibleBodyText`, `!hasBlockingUiBlock`, and `!hasVisibleRunActivity(...)`.

### 2. Mutual Exclusion State Matrix

| Turn Stage                                                                | `hasVisibleRunActivity` | `hasVisibleBodyText` |         `MessageSteps` / `RunActivityPanel`         | Body `StreamingIndicator` (`showStreamingWait`) | Total Thinking Indicators |
| :------------------------------------------------------------------------ | :---------------------: | :------------------: | :-------------------------------------------------: | :---------------------------------------------: | :-----------------------: |
| Preparing / waiting for first token (no trace)                            |         `false`         |       `false`        |                       Hidden                        |                   **Visible**                   |           **1**           |
| Reasoning / tool steps / `stepNotes` only (no body text)                  |         `true`          |       `false`        |                **Visible** (active)                 |                     Hidden                      |           **1**           |
| Waiting for approval or user input (`waiting_approval` / `waiting_input`) |           any           |       `false`        |         Visible iff `hasVisibleRunActivity`         |                     Hidden                      |  **0 or 1** (rail only)   |
| Streaming body text (including T-282 reveal)                              |           any           |        `true`        |         Visible iff `hasVisibleRunActivity`         |         Hidden (body renders Markdown)          |  **0 or 1** (rail only)   |
| Settled (`streaming = false`)                                             |           any           |         any          | Visible iff `hasVisibleRunActivity` (settled label) |                     Hidden                      |           **0**           |

### 3. Desktop & Mobile Integration

- **Desktop**:
  - `src/renderer/shared/execution/MessageSteps.tsx`: use `hasVisibleRunActivity(...)` for `hasContent()`, `hasNonEmptyStepNotes(...)` for `summaryLabel()`, and fall back to `getLatestStepNoteText(stepNotes())` in `liveTickerCandidate` when `reasoning()` and `runningStep()` are both empty.
  - `src/renderer/features/bots/MessageItem.tsx` (1:1 BOT & split pane) and `src/renderer/features/groups/GroupChatPage.tsx` (Group Chat): compute `showStreamingWait()` via `shouldShowStreamingWait(...)`.
  - `src/renderer/shared/execution/ChatTurnErrorCard.tsx`: reuse `hasVisibleRunActivity(...)` for `hasPriorActivity()`.
  - `src/renderer/features/bots/page/BotTranscriptBody.tsx`, `src/renderer/features/bots/BotPage.tsx`, `src/renderer/features/bots/SecondarySessionPane.tsx`, and `src/renderer/features/groups/GroupChatPage.tsx`: include `stepNotes` in `hasSteps` estimation and streaming scroll tail markers (`streamingMarker` / `streamSig`).
- **Mobile**:
  - `apps/mobile/src/components/RunActivityPanel.tsx`: use `hasVisibleRunActivity(...)` for visibility, a stable module-level `EMPTY_STEP_NOTES` fallback for `useMemo` stability, and `getLatestStepNoteText(stepNotes)` for the collapsed inline ticker when `trimmedReasoning` and `runningStep` are empty.
  - `apps/mobile/src/components/bot-chat/BotChatMessageRow.tsx` and `apps/mobile/src/components/group-chat/GroupChatMessageRow.tsx`: use `hasVisibleRunActivity(...)`, `shouldShowStreamingWait(...)`, and `.trim()`-aligned body rendering so Mobile shares identical whitespace trimming, `stepNotes` handling, and `waiting_approval` / `waiting_input` guards.
  - `apps/mobile/src/components/RunDetailScreenContent.tsx`, `apps/mobile/src/components/bot-inspector/RunDetailInspectModal.tsx`, and `apps/mobile/src/components/ChatTurnErrorCard.tsx`: reuse `hasVisibleRunActivity(...)` for both outer section and inner `RunActivityPanel` gates so `stepNotes`-only GPT runs always render cleanly in Run Detail views.

## Failure Handling & Impact

- **Zero protocol or runtime changes**: Pure presentation-layer convergence; no changes to model harnesses, run persistence, Relay protocol, permissions, or System Skills.
- **Compatible with T-282 streaming text reveal**: Mutual exclusion depends strictly on run activity and raw/trimmed body text presence, independent of character/line reveal pacing.
- **Safe fallback for malformed/whitespace records**: Whitespace-only `reasoning` or `stepNotes` entries never suppress the body indicator while leaving the activity panel hidden.

## Acceptance Criteria

1. Unit tests in `packages/composer-kit/src/live-turn-indicator.test.ts` verify all state matrix combinations, including GPT/Codex `stepNotes`-only runs, whitespace-only `reasoning`/`stepNotes`, `waiting_approval`/`waiting_input`, image-generation UI blocks, and settled turns.
2. Desktop Vitest renderer tests verify that an active streaming `MessageItem` with `text: ''`, `reasoning: undefined`, `steps: []`, and non-empty `stepNotes` renders `<MessageSteps>` once (with the archived note ticker) and renders **zero** `.message-streaming-wait` elements—confirming at most one `StreamingIndicator` in the DOM across every stage of a live turn.
3. Desktop Group Chat (`GroupChatPage.tsx`) and Mobile (`BotChatMessageRow.tsx`, `GroupChatMessageRow.tsx`, `RunActivityPanel.tsx`) all consume the shared `@tidehand/composer-kit` predicates with zero condition drift.
4. `pnpm check` and `pnpm test:mobile` pass with zero errors.
