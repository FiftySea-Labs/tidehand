# Mobile Streaming Default Queue & Explicit Steer

## Problem Statement

When a 1:1 BOT conversation is actively streaming a response on Mobile (`apps/mobile`, covering both standalone BOT chat and Project-embedded `EmbeddedBotChatView`), sending a plain-text follow-up previously bypassed `conversations.send` (queueing) and always routed through `steerOrQueueBotMessage` (`runs.steerActive`). Because mainstream engines (`codex`, `claude`, `pi`, `antigravity`, and `sameTurnSteer`-capable ACP plugins) advertise native/reported steer support, almost every plain-text message sent mid-response interrupted/steered the active turn in place, leaving users with no way to intentionally queue a plain-text follow-up — even though Desktop defaults to **Queue** with an explicit **Steer** button and Mobile already renders full queued-message controls (edit, pause/resume, merge, reorder, split, promote-to-steer, cancel) in `BotChatStreamView`.

## Goals & Design Requirements

1. **Cross-Platform Parity (Default Queue + Explicit Steer)**:
   - Align Mobile 1:1 BOT composer streaming semantics with Desktop (`BotComposer.tsx` + `resolveBotComposerPrimaryMode`):
     - **Idle + empty / draft**: primary button is **Send** (`arrowUp` icon).
     - **Streaming + empty**: primary button is **Stop** (`stop` icon) and cancels the active run immediately.
     - **Streaming + pending eligible `ask_user` direct reply** (owner, plain text, no attachments, no location, no `@` context refs, no reply quote, not editing): primary button stays **Send** (`arrowUp` icon), no Steer pill is shown, and tapping Send resolves the `ask_user` card directly without creating a queued run (skipping optimistic queue insertion).
     - **Streaming + non-empty payload** (and not editing, not direct `ask_user` reply):
       - Primary button becomes **Queue** (`clock` icon, accent fill, accessibility label `Queue message` / `排队发送`) and invokes `sendBotMessage` (`conversations.send`), projecting optimistically into the session's queued strip and flashing a calm toast (`Queued for next turn` / `已排入下一轮队列`) when queued (or the offline outbox notice if queued offline).
       - Hardware keyboard `send` (`Cmd+Enter` on iPad) uses the same default-queue handler, matching Desktop `Enter`.
       - When the draft is eligible for live steer (plain text present, not a slash command, no attachments, no location, no `@` or project focus `extraContextRefs`, not editing, not direct `ask_user` reply), a compact secondary **Steer** (`插话`) pill button (`34pt` height, hairline border, `theme.colors.surface` fill + `theme.colors.border` matching `composerStatusPill` above the capsule) appears immediately to the left of the primary Queue button. Tapping it explicitly invokes `steerOrQueueBotMessage` (`runs.steerActive`) and flashes `Steered active run` (or `Queued for next turn` only when the fallback was actually queued with `queued !== false`).
     - **Queued strip promotion**: Messages already queued remain promotable to Steer in one tap inside `BotChatStreamView` (`onPromoteQueuedToSteer`), alongside edit, pause/resume, merge, split-to-new-conversation, reorder, and cancel.

2. **Responsive Single-Line / Stacked Composer Layout Integrity**:
   - Extend `composerMultilineLayout.ts` and `useMobileComposerLayout.ts` with `extraTrailingWidth` fed from the `Steer` pill's measured `onLayout` width (`(measuredSteerWidth || 64) + 8` gap) so single-line capsule horizontal insets and single-line text width measurement reserve exact space across locales and dynamic `fontScale` (`<= 1.15x`) whenever the pill is visible.
   - Text never overlaps the `Steer` pill in single-line mode and smoothly transitions to the full-width two-row stacked card with hysteresis once the draft exceeds the single-line width.
   - Keep `<TextInput>` mounted permanently so keyboard focus and CJK IME composition never drop when `isStreaming` or `showSteerButton` changes.

3. **EAS OTA Compatibility**:
   - All changes stay strictly within JS/TS (`apps/mobile/src`, `packages/i18n`, docs/catalog/system-skills) with zero native Swift/Kotlin changes, preserving the EAS OTA native fingerprint.
   - To keep the native fingerprint unchanged for OTA updates, an independent iPad hardware keyboard `Tab` shortcut for Steer is intentionally deferred to the next native binary release (`tidehand-key-commands`); existing `Cmd+Enter` (`send`) aligns with Desktop's default Queue behavior while streaming.

## Contracts & Failure Handling

- **`botComposerSendMode.ts`** (pure domain helper):
  - `hasMobilePendingAskUser(inlineAttentions, ownerAccess)` mirrors Desktop `hasScopedPendingAskUser` (excluding security/secret/non-blocking/approval-blocked cards).
  - `isMobileDirectAskUserReplyReady(...)` determines direct `ask_user` reply eligibility.
  - `resolveMobileComposerPrimaryMode(...)` returns `'stop' | 'queue' | 'send'`.
  - `shouldShowMobileSteerButton(...)` returns `boolean`.
- **`useBotConversationActions.ts` (`sendBotMessage`)**:
  - Returns `BotSendResolutionMeta` extended with `queued?: boolean`, `queuedOffline?: boolean`, and `resolvedAttentionId?: string`.
  - Accepts optional `directAskUserReply?: boolean` to suppress optimistic queue projection when answering a bubbled child `ask_user` card while the parent stream status is still `running`.
- **Failure & Rollback**:
  - Both default Queue (`handleSend`) and explicit Steer (`handleSteer`) share the single `submitComposerMessage(intent)` pipeline with `SendSubmissionGate`, `PostSendClearGuard`, haptics, voice dictation stop, and full draft/attachment/location/quote rollback on deterministic errors.
  - Transient network errors while streaming enqueue cleanly into `durableOutbox` and surface the appropriate offline/retry toast.

## Acceptance Criteria

1. While a 1:1 BOT is streaming on Mobile (standalone or inside Projects), typing plain text shows the primary button with a `clock` icon (Queue) and an adjacent `Steer` (`插话`) pill button; tapping the primary button queues the message into `queuedBySession` via `conversations.send` and shows the queued toast.
2. Tapping the `Steer` pill button explicitly invokes `steerOrQueueBotMessage` (`runs.steerActive`) and shows the steered toast (or queued fallback toast on `queue-only` engines).
3. When attachments, location, or `@` context refs are staged during streaming, the `Steer` pill hides and the primary `clock` button queues the rich message via `conversations.send`.
4. When an eligible owner `ask_user` card is pending and the user types plain text without attachments/location/mentions/quote, the primary button shows `arrowUp` (Send), hides the `Steer` pill, and sends directly without optimistic queuing.
5. Single-line capsule text insets reserve `extraTrailingWidth` while the `Steer` pill is visible, preventing text/button collision on compact phones (`375pt`) and transitioning cleanly to two-row stacked mode.
6. All unit tests, typechecks, i18n checks, system-skills checks, and code-health gates pass.
