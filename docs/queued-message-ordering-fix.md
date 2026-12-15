# Queued Follow-Up Message Ordering Fix (1:1 BOT Conversations)

## Problem Statement

When a user sends a follow-up message (`U2`) in a 1:1 BOT conversation while an earlier turn (`R1`, answering `U1`) is still generating — locally or over Relay, on Desktop (primary pane or split pane) or Mobile — `U2` is visually inserted **above** the currently streaming assistant reply `A1` (`U1 → U2 → A1(streaming)`), and remains permanently interleaved in persisted conversation history (`U1(1) → U2(2) → A1(3) → A2(4)`) even after both turns settle and across app restarts.

### Root Causes

1. **Eager user-message persistence on queued submission (`src/main/domains/bots.ts`)**:
   - `conversations.send` (`submit()`) calls `runs.start(...)` to create `R2` (which enters `status: 'queued'` behind active run `R1`) and immediately calls `writeMessage(session, 'user', ...)` inside the same transaction, consuming `session.nextSeq` (`seq = 2`).
   - `R1` does not write its assistant message `A1` until `settle()` (`src/main/domains/bots/run-lifecycle.ts`), where `A1` receives `seq = 3`.
   - Side effects:
     - `U2` is permanently persisted ahead of `A1` in SQLite.
     - `U2` appears simultaneously in `ComposerQueueCollar` / Mobile queued box and in the live transcript.
     - Reordering queued turns (`runs.reorderQueued`) does not reorder already-written `messages.seq`.
     - Cancelling a queued run (`runs.cancel`) leaves an orphaned user bubble stuck between `U1` and `A1`.
2. **Tail-only streaming projection & frame-0 optimistic transcript append**:
   - Desktop `createBotOptimisticSend.ts` appends `U2` directly into `optimisticMessages` on Frame 0 even while `activeRun` is in progress, and `projectBotTranscriptWithStream` (`transcript-stream-projection.ts`) always appends `heldRun` and `activeRun` after the entire `transcript` array.
   - Mobile `steerOrQueueBotMessage` (`useBotConversationActions.ts`) calls `appendOptimisticSteeredMessage` and refreshes `conversations.page` even when `res.delivery === 'queued'`, and `buildDisplayBotMessages` (`streamSettleProjection.ts`) always appends the streaming row after `messages`.

## Goals & Non-Goals

### Goals

- Ensure queued follow-up messages (`U2`, `U3`, ...) in 1:1 BOT conversations stay in the queue UI until their turn actually starts executing, and are materialized into `messages` with monotonic `seq` **strictly after** the preceding assistant reply settles (`U1(1) → A1(2) → U2(3) → A2(4)`).
- Keep Frame-0 zero-latency UX over Relay by projecting optimistic queued sends directly into the queue collar (`ComposerQueueCollar` on Desktop; `queuedBySession` on Mobile) instead of prematurely inserting a transcript bubble above the active streaming reply.
- Preserve full parity for queue editing (`runs.updateQueued`), reordering (`runs.reorderQueued`), promotion to mid-turn steer (`runs.promoteQueuedToSteer`), cancellation (`runs.cancel`), idempotency (`conversation_requests`), attachments, private mobile locations, A2UI card actions, reply quotes, and boot recovery (`restorePaused`).
- Provide a render-layer turn-anchor ordering fallback on Desktop and Mobile so historical conversations already persisted as `U1(1) → U2(2) → A1(3)` render in true chronological turn order `[U1, A1, U2]`, and active streaming turns stay anchored to their originating user turn even against legacy Hosts.

### Non-Goals

- Do **not** alter Group Chat multi-party timeline semantics (`groupChats.send` remains an immediate shared timeline across concurrent member bots).
- Do **not** change mid-turn live `steer` (`delivery: 'steered'`) semantics: steered inputs belong to the active run `R1` (`steered: true`, `runId: R1.id`) and logically precede `R1`'s final settled reply `A1`.
- Do **not** run destructive SQLite migrations rewriting historical `messages.seq` values (render-layer anchor projection handles legacy data non-destructively).

## Design

### Layer 1: Host Deferred Persistence on Queued Submission

#### 1.1 Indexed Busy Detection (`src/main/domains/bots/conversation-ops.ts`)

Add `hasBlockingRunForBotSession(store, botId, sessionId)`:

- Checks whether any non-terminal BOT run already targets `(botId, sessionId)` and is **not** a `restorePaused` queued run (`status !== 'queued' || restorePaused !== true`).
- Uses `queryActiveRuns(store)` (`idx_records_runs_status_created`) for `O(log N)` active-run lookup with zero full-table scans on both SQLite and in-memory test stores.

#### 1.2 Deferred User Message on Queued `submit()` & `submitChannelMessage()` (`src/main/domains/bots.ts`)

Inside the `submit()` transaction (before `runs.start`):

- Compute `deferUserMessage = !retry && hasBlockingRunForBotSession(store, botId, session.id)`.
- When `deferUserMessage === true`:
  - Include `deferredUserMessage: true` and (for private 1:1 sessions only, where `persistedLocation` is already stripped on shared sessions) `location: persistedLocation` in `run.request.input`.
  - Keep `text`, `messageId`, `contextRefs`, `cardAction`, `replyToMessageId`, `replyPreview`, and `inputRefs` on `run.request` as before (attachments are still bound to `(botId, session.id)` and tagged with `messageId` so they remain valid across queue lifetime and restarts).
  - Skip `writeMessage(...)` at submit time.
  - Record `queued: true` on the `conversation_requests` idempotency receipt and return `{ sessionId, messageId, runId, queued: true }` (optional backward-compatible field).
- When `deferUserMessage === false` (idle session, or only `restorePaused` runs exist, or direct `ask_user` reply):
  - Persist `U` immediately via `writeMessage(...)` exactly as before, preserving zero-latency behavior for idle turns and paused-runtime tests.
- Apply the same `deferUserMessage` behavior to `submitChannelMessage()` when the channel session already has a blocking run.

#### 1.3 Materialization on Dequeue (`src/main/domains/bots/run-lifecycle.ts`)

At the start of `prepare(run)` (before pre-turn auto-compaction and before reading `sessionMessages()`):

- Call idempotent `materializeDeferredUserMessageIfNeeded(run)`:
  - Guards: `run.request.trigger === 'bot_message'`, `typeof run.request.input?.messageId === 'string'`, `run.request.input?.deferredUserMessage === true`, and `!store.get('messages', messageId)`.
  - Inside `store.transaction(...)`:
    - Re-verify `!store.get('messages', messageId)` (safe across crash/requeue of a `preparing` run).
    - Read fresh `session = getSession(bot.id, sessionId, true)`.
    - Resolve `messageText` from `run.request.input.text` (picking up any `runs.updateQueued` edits).
    - Resolve `boundAttachments` from `run.request.inputRefs` via `store.get('attachments', attId)` scoped to `(bot.id, session.id)`.
    - Resolve `persistedLocation` (only when `session.visibility !== 'shared'`), `cardAction`, `replyToMessageId`, `replyPreview` from `run.request.input`.
    - Call `writeMessage(session, 'user', messageText, { id: messageId, runId: run.id, ... })`.
  - After commit, invoke `onSessionChanged?.(bot.id, session.id)` so Local Desktop and Remote Desktop/Mobile clients immediately receive the newly materialized user turn.

#### 1.4 Queue Lifecycle Interactions

- **`runs.updateQueued`**: Already updates `run.request.input.text` and conditionally updates `messages` if present. Deferred queued runs materialize with the edited text when started.
- **`runs.reorderQueued`**: Reorders `queueOrder` on queued runs; each deferred user message is materialized in the exact final execution order.
- **`runs.cancel` (while queued)**: Run settles directly to `cancelled` without calling `prepare()`; no orphaned user bubble is ever written to `messages`.
- **`runs.promoteQueuedToSteer`**: When steering succeeds (`outcome === 'steered'`) and `store.get('messages', msgId)` does not yet exist (deferred queued run), call `domains.appendSteeredMessage(botId, sessionId, targetActiveRunId, queuedText, attachmentIds, msgId)` inside the promotion transaction so the message is materialized immediately with `{ id: msgId, runId: targetActiveRunId, steered: true }`, and emit `onSessionChanged`.
- **Boot recovery (`restorePaused`)**: Deferred payload metadata lives durably inside `run.request.input` / `inputRefs` in SQLite (and is still redacted by `redactDeletedSessionRuns` on session delete). Resuming a `restorePaused` run materializes the message cleanly in `prepare()`.

### Layer 2: Desktop Optimistic Queueing & Anchor-Aware Projection

1. **Optimistic Queue Stubs (`src/renderer/features/bots/page/optimistic-send.ts`, `createBotOptimisticSend.ts`, `BotPage.tsx`, `SecondarySessionPane.tsx`)**:
   - Pass `isDirectAskUserReply?: () => boolean` into `createBotOptimisticSend`.
   - When `send()` runs while `Boolean(options.activeRun()) && !options.isDirectAskUserReply?.()`:
     - Do **not** append an optimistic user bubble to `optimisticMessages` on Frame 0.
     - Instead, seed a Frame-0 optimistic queued `Run` stub (`id: optimistic:run:<clientReqId>`, `status: 'queued'`) into `optimisticRuns` so it renders immediately in `ComposerQueueCollar` with zero RTT lag.
     - Clear composer draft/extras on Frame 0; roll back both the queued stub and draft if the RPC fails.
   - Reconcile both race directions on `conversations.send` ack:
     - **`result.queued === true`**: drop any Frame-0 optimistic user bubble (if client thought session was idle while another device started a run) and replace the synthetic `optimistic:run:<clientReqId>` stub with an authoritative-ID `queued` stub (`id: result.runId`) until `runs.list` catches up.
     - **`result.queued !== true`**: drop the synthetic `optimistic:run:<clientReqId>` stub; if `optimisticMessages` does not yet hold this send (e.g., `R1` settled during the RTT), insert an accepted optimistic user entry (`serverMessageId: result.messageId`, `serverRunId: result.runId`) until `conversations.page` confirms it; seed a `preparing` remote run stub when applicable.
   - In `ComposerQueueCollar.tsx`, disable mutating row controls (`edit`, `promote`, `cancel`, `drag`) while `isOptimisticMessageId(qRun.id)` (brief in-flight RTT before `result.runId` arrives).
2. **Anchor-Aware Transcript Projection (`src/renderer/features/bots/page/transcript-stream-projection.ts`)**:
   - Add `orderBotTranscriptByTurnAnchor(transcript)`:
     - Fast-path returns the original array reference unchanged when all rows are already in anchor order (`O(N)`, zero allocations on clean sessions).
     - For legacy interleaved sessions (`U1(1) → U2(2) → A1(3, userMessageId=U1.id)`), stably orders messages by `(anchorSeq, groupOrder, seq)` where:
       - Primary user message: `groupOrder = 0`, `anchorSeq = msg.seq`.
       - Mid-turn steered user message (`steered: true` matching an answered/known run's primary user): `groupOrder = 1`, `anchorSeq = primaryUser.seq`.
       - Assistant reply anchored via `userMessageId` (or same `runId` matching a primary user): `groupOrder = 2`, `anchorSeq = primaryUser.seq`.
       - Unanchored system/automated/compaction messages: `anchorSeq = msg.seq`, `groupOrder = 0`.
   - In `projectBotTranscriptWithStream`:
     - Anchor `heldRun` and `activeRun` after their turn's last user/steered message (`run.request.input?.messageId` or `msg.runId === run.id`) when unrelated later user messages exist (e.g., against a legacy Host), preserving append-to-tail fast-path when no later messages exist.

### Layer 3: Mobile Optimistic Queueing & Anchor-Aware Projection

1. **Mobile Send & Queue Actions (`apps/mobile/src/context/remote-app/useBotConversationActions.ts`, `apps/mobile/src/features/bots/botChatStore.ts`)**:
   - Add optional `userMessageId?: string` and `steered?: boolean` fields to `MobileChatMessage` and optional `queued?: boolean` to `sendMessage` ack handling.
   - In `steerOrQueueBotMessage`: when `res.delivery === 'queued'`, add to `queuedBySession` (deduped by `runId`) and **do not** call `projectDeliveredUserTurn` / `appendOptimisticSteeredMessage`.
   - In `sendBotMessage`: when the session already has an active streaming run (`isRunStatusActive(activeRunsBySession[sessionId]?.status)`), do **not** append a pending user bubble into `messagesBySession` above the streaming row; instead project into `queuedBySession` on Frame 0 (or reconcile on ack: if `res.queued === true`, keep in `queuedBySession` and remove any optimistic bubble; if `res.queued !== true`, keep/refresh in `messagesBySession`).
2. **Mobile Anchor-Aware Display Projection (`apps/mobile/src/features/bots/streamSettleProjection.ts`, `BotChatStreamView.tsx`)**:
   - Mirror the fast-path `orderMobileBotMessagesByTurnAnchor(messages)` helper inside `buildDisplayBotMessages` (preserving input array reference when already ordered so `LegendList` avoids spurious re-renders).
   - Anchor the synthetic live streaming row (`liveMeta`) after its matching user turn when `liveMeta.runId` matches a persisted user message that has later unrelated messages after it.

## Failure Handling & Backward Compatibility

- **Legacy Hosts (before this fix)**: Still return `{ sessionId, messageId, runId }` without `queued`. Desktop and Mobile anchor-aware projection keeps `activeRun` visually positioned right after `U1` (above `U2`) and reorders settled `U1(1), U2(2), A1(3)` to `[U1, A1, U2]`.
- **Legacy Clients (connected to updated Host)**: Receive `queued` runs in `runs.list` and receive `U2` via `sessions.changed` (`onSessionChanged`) as soon as `R2` enters `preparing`, so even un-upgraded clients get chronological `U1 → A1 → U2 → A2` automatically!
- **Network failure during optimistic queued send**: Desktop rolls back the synthetic `optimistic:run:<reqId>` stub and restores composer draft/attachments/replyTo via `shouldRollbackComposerDraft`; Mobile rolls back the synthetic queued row or falls back to durable outbox on transient disconnect.
- **Crash / restart mid-prepare**: Double-checked `store.get('messages', messageId)` guarantees `U2` is materialized at most once.

## Acceptance Criteria

1. Sending `U2` while `R1` is streaming (both local and Relay, Desktop primary/split pane and Mobile):
   - `U2` immediately appears in the queue collar/box and **never** appears above `A1` in the transcript.
   - When `R1` finishes, `A1` is persisted with `seq = 2`, then `R2` starts and materializes `U2` with `seq = 3`, then `R2` finishes and writes `A2` with `seq = 4`.
   - Reloading or restarting displays `U1 → A1 → U2 → A2`.
2. Editing (`runs.updateQueued`), reordering (`runs.reorderQueued`), promoting (`runs.promoteQueuedToSteer`), and cancelling (`runs.cancel`) deferred queued runs all maintain exact transcript consistency with zero orphaned user bubbles.
3. Private mobile location, attachments, A2UI cardAction, reply quotes, and `restorePaused` recovery on deferred queued runs all materialize faithfully when executed.
4. Historical sessions already persisted in SQLite as `U1(1) → U2(2) → A1(3, userMessageId=U1.id)` render cleanly as `U1 → A1 → U2` on both Desktop and Mobile.
