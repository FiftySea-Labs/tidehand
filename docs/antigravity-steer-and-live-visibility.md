# Antigravity ACP Mid-Turn Steering & Live Steer Visibility

## Overview

This document specifies the end-to-end fix for mid-turn steering (`runs.steerActive` and `runs.promoteQueuedToSteer`) across ACP runtimes (including Google Antigravity `1.5.0+`), Desktop, and Mobile:

1. **Version-gated ACP concurrent-prompt steering (`steerByPromptSince`)**:
   - `parseAcpAgentCapabilities` (`src/main/models/acp/protocol.ts`) now supports profile-provided `steerByPromptSince` semver gating (and optional `steerByPromptCapability` metadata keys) in addition to explicit `_meta.steering` / `_meta.steerByPrompt` flags.
   - The Antigravity ACP runtime (`src/main/models/antigravity.ts`) sets `steerByPromptSince: '1.5.0'`, enabling native mid-turn steering via concurrent `session/prompt` on Antigravity `1.5.0+` sessions (preserved across warm session-pool hits).
2. **Sequential ACP steer-prompt settlement (`src/main/models/acp/driver.ts`)**:
   - Accepted concurrent steer prompts are tracked in a FIFO drain queue (`pendingSteerEntries`) inside `executeAcpTurn`, with each steer chaining onto its direct predecessor prompt's completion signal (`getTailPromptDone`). When the preceding `session/prompt` completes or is superseded by the runtime taking the steer, the driver drains every non-cancelled steer prompt in order before settling the run (while checking `activeClient.isAlive()` on both fulfilled and rejected drain branches).
   - Pre-ack rejections and aborts synchronously mark the entry `cancelled` and splice it from `pendingSteerEntries` so microtask races between prompt-1 settling and prompt-2 rejecting can never abort a healthy turn, letting Host steer handlers fall back safely to prioritized queueing without losing the message.
3. **Consistent Host, Desktop, and Mobile steer feedback & L1 live visibility**:
   - `runs.promoteQueuedToSteer` includes `messageId` in successful `'steered'` results for exact client-side deduplication.
   - Desktop `BotComposer` treats `supported === true` (`'native'` and `'reported'`) uniformly when rendering the Steer control, and `EmbeddedBotChatPane` / `useBotConversationCommands` align fallback notices and scroll pinning.
   - Mobile `promoteQueuedToSteer` inspects the normalized `delivery` result: `'steered'` removes the item from the queue and optimistically projects both the `steered: true` user message and live `steeredInputs`; `'queued'` fallback keeps the item prioritized at the head of the queue and surfaces the accurate fallback notice instead of removing the row or showing a false steer toast.
   - Mobile `steerOrQueueBotMessage` sets `steered: true` on live steered optimistic messages, populates `activeRuns[runId].steeredInputs` immediately, and propagates `reason` so `STEER_UNSUPPORTED` fallbacks display an accurate notice.
   - Both Desktop (`MessageItem.tsx`) and Mobile (`BotChatMessageRow.tsx`) render a frameless L1 left-rail live-steer indicator at the bottom of an actively streaming assistant reply whenever `run.steeredInputs` is non-empty, giving immediate bottom-of-viewport confirmation during long replies while preserving stable anchor ordering (`[U1, U_steer, A1]`) and auto-hiding on settlement.
   - Mobile `BotChatUserMessageRow` renders a subtle `"Steered"` tag matching Desktop.

## Verification

- ACP protocol & driver unit tests covering `compareSemver`, `steerByPromptSince: '1.5.0'`, sequential prompt-1 → prompt-2 drain, paragraph separation, warm-pool capability retention, and pre-ack rejection fallback.
- Host steer handler tests asserting `messageId` propagation on `runs.promoteQueuedToSteer`.
- Desktop Vitest & Mobile unit tests covering `BotComposer` `'reported'` steer mode, `MessageItem` L1 live-steer rail, Mobile `promoteQueuedToSteer` fallback retention vs live projection, `appendOptimisticSteeredMessage({ steered: true })`, and `recordOptimisticSteeredInput`.
- Full repository quality gates (`typecheck`, `lint`, `check:i18n`, `check:theme`, `check:terminology`, `check:code-health`, `check:test-hygiene`, `check:system-skills`, `check:unused`) and production builds.
