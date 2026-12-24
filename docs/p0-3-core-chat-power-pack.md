# P0-3: Core Chat Power-User Pack

## Overview

This document specifies the design, contracts, invariants, failure handling, and acceptance criteria for TideHand's **Core Chat Power-User Pack (P0-3)** across Host, Desktop, and Mobile:

1. **Background Silent Pre-Compaction** (opt-in, default OFF) with bounded streaming history reads.
2. **Idle Session Soft-Cap Auto-Archive** (default ON, configurable) with strict non-destructive protection invariants.
3. **Queued Message Single-Item Pause/Resume & Multi-Item Merge** across Host, Desktop, and Mobile.
4. **Cross-Model / Cross-Engine Rewind & Edit-and-Resend** across Host, Desktop, and Mobile.
5. **Unsent Question / A2UI Form Draft Preservation** on Desktop with strict secret exclusion and bounded LRU memory.

---

## 1. Background Silent Pre-Compaction (Default OFF, Opt-in)

### Requirements

- **Setting**: `behavior.backgroundPreCompaction` (`boolean`, default `false`) stored in `settings:desktop.behavior`.
  - Exposed in Desktop `Settings → General` (`data-setting-target="general.backgroundPreCompaction"`), Desktop `ContextGauge` popover (for local / manage-capable owners), and `settings-tools` (`desktop_behavior`).
- **Trigger conditions**:
  - Setting `backgroundPreCompaction === true`.
  - BOT session transitions to idle (`sessionIdle(botId, sessionId)`).
  - Session remains idle for at least **20 seconds** (`BACKGROUND_PRE_COMPACTION_IDLE_MS = 20_000`) with an unref'd timer.
  - When the timer fires, re-verify:
    - Setting is still enabled.
    - Session is not archived, BOT is not archived.
    - Session has no active/non-terminal run, no in-flight compaction, and no pending `attention` item (approval, `ask_user`, browser takeover, or wait).
    - Context utilization is `>= 65%` (`BACKGROUND_PRE_COMPACTION_WATERMARK = 0.65`) of the effective auto-compaction window (`resolveEffectiveAutoCompactWindow(windowTokens, bot.allowExtendedContextWindow)`).
    - At least 2 eligible uncompacted messages exist (keeping the trailing `keepRecent = 2` messages live).
- **Mandatory Streaming History Reader (`src/main/domains/bots/streaming-history-reader.ts`)**:
  - Never loads unbounded history files or massive message sets into a single monolithic string.
  - Provides:
    1. `streamSessionHistoryRecords(...)`: reads persisted SQLite session messages in bounded pages of **256 records** (`STREAMING_HISTORY_YIELD_INTERVAL = 256`), yielding to the Node.js event loop (`setImmediate`) after every 256 records, tracking exact `cutpointMessageId`, `cutpointSeq`, and bounded transcript output (`<= 48 KiB`).
    2. `streamJsonlHistoryRecords(...)`: reads line-by-line JSONL history files via `fs.createReadStream` + `readline`, tracking exact byte offset (`cutpointByteOffset`), yielding every 256 lines, and supporting incremental tail-only reads starting from a saved `startByteOffset` without re-reading earlier bytes.
- **Model Selection**:
  - Uses the first configured `role-defaults.auxiliary` lightweight model when available, falling back automatically to the active session model (`session.modelOverride ?? bot.selection`).
- **Prepared Summary Cache & Invalidation**:
  - Bounded in-memory LRU cache (`MAX_PREPARED_PRE_COMPACTIONS = 32`) keyed by `(sessionId, cutpointMessageId, modelScope)` with `beforeCompactionId`, `beforeHistoryEpoch`, `beforeSessionHistoryEpoch`, `cutpointSeq`, and `summary`.
  - Invalidated immediately on:
    - Committed compaction (`commitAutoCompaction` / `runManualCompact`).
    - Rewind, edit-and-resend, message deletion, or session reset (`onSessionReset`, `invalidateSessionWarmPrefix`, `resetSessionFailures`).
    - Session archive/delete or BOT archive/delete.
    - Disabling `backgroundPreCompaction`.
  - When `beginTurn(sessionId)` runs, any pending 20s idle timer is cancelled, while an already-prepared summary remains valid for instant consumption if history up to `cutpointSeq` has not been mutated.
- **Instant Consumption**:
  - When real compaction triggers (auto-compaction at threshold, pre-expiry compaction, or manual `conversations.compact` without custom user instructions), the compactor checks for a valid prepared summary matching `(sessionId, cutpointMessageId, modelScope, beforeCompactionId, beforeHistoryEpoch, beforeSessionHistoryEpoch)`.
  - On hit, compaction avoids re-reading or re-summarizing anything at or before `cutpointSeq`, appends only a bounded digest of any post-cutpoint eligible tail messages (`seq > cutpointSeq`), commits immediately, and evicts the cache entry.
- **Visibility**:
  - `conversations.context` includes `preCompactionReady?: boolean` so Desktop `ContextGauge` can render a subtle status indicator when a prepared summary is cached.

### Failure Handling

- Background pre-compaction failures are silent, never mutate persisted messages or compaction guard failure counters, and simply leave normal compaction intact.
- If the session becomes busy or mutated while summarizing, the stale result is discarded before caching.

---

## 2. Idle Session Soft-Cap Auto-Archive (Default ON, Configurable)

### Requirements

- **Setting**: `behavior.idleSessionAutoArchive` (`boolean`, default `true`) stored in `settings:desktop.behavior`.
  - Exposed in Desktop `Settings → General` (`data-setting-target="general.idleSessionAutoArchive"`) and `settings-tools` (`desktop_behavior`).
- **Thresholds**:
  - **14-day idle archive**: `IDLE_SESSION_ARCHIVE_AFTER_MS = 14 * 24 * 60 * 60 * 1000`. Activity timestamp is `Math.max(session.updatedAt, session.lastAssistantMessageAt ?? 0, session.createdAt)`. Turn start, turn completion, message write, and `conversations.restore` update `updatedAt`, resetting the idle clock.
  - **50 active conversations soft cap**: `BOT_ACTIVE_SESSION_SOFT_CAP = 50`. When a BOT (or Project-scoped BOT slice) exceeds 50 non-archived chat conversations, the oldest settled unprotected conversations are automatically archived rather than blocking new conversation creation.
- **Execution Cadence**:
  - **Periodic sweep**: Runs on host startup (after run recovery) and hourly (`IDLE_SESSION_SWEEP_INTERVAL_MS = 60 * 60 * 1000`, unref'd timer, stopped cleanly on host shutdown).
  - **Opportunistic soft-cap enforcement**: Runs automatically during `conversations.create`, `conversations.fork` (explicitly excluding `sourceSessionId`), and `conversations.restore` (explicitly excluding the restored `sessionId`).
- **Strict Protection Invariants (NEVER auto-archived)**:
  1. Already archived (`session.archived === true`).
  2. Pinned (`session.pinned === true`).
  3. Currently focused/active in any connected client (tracked in-memory via lightweight `conversations.setFocused` RPC and explicit `excludeSessionId`).
  4. Has any non-terminal run (`queued`, `preparing`, `dispatching`, `running`, `waiting_input`, `waiting_approval`, `cancelling`), including restart-paused or user-paused queued runs.
  5. Has any pending `attention` item (`pending` / `waiting`: approval, `ask_user`, browser takeover, secret handoff, or wait).
  6. Has an active wait/follow-up (`follow_ups` in `pending`, `queued`, or `awaiting`) or active background child run whose `origin.sourceSessionId === session.id`.
  7. Is an active fork source: another non-archived session has `forkedFromSessionId === session.id`.
  8. Is bound to an enabled recurring schedule (`schedules` with `enabled: true && !deleted && sessionId === session.id`).
- **Non-Destructive & Reversible**:
  - Auto-archive ONLY sets `archived: true`, `autoArchivedAt: now`, `autoArchiveReason: 'idle_14d' | 'soft_cap_50'`, and increments `version`. Messages, memories, compactions, and attachments are never deleted.
  - `conversations.restore` clears `autoArchivedAt` and `autoArchiveReason` and refreshes `updatedAt = now`.
  - If every active session is protected when the 50-session soft cap is reached, creation still succeeds without error or violating invariants.

---

## 3. Queued Message Single-Item Pause/Resume & Multi-Item Merge (Host + Desktop + Mobile)

### Data Model & Semantics

- Extend `Run` (and `RunSummaryDto` in `@tidehand/remote-protocol`) with:
  - `userPaused?: boolean`
  - `userPausedAt?: number`
- **Deterministic Skip-Paused Dispatch Semantics**:
  - In `runs.ts` `pump()`, queued runs are sorted by `(runPriority, queueOrder, createdAt)`.
  - Any queued run with `restorePaused === true` OR `userPaused === true` is **skipped** without blocking non-paused queued runs behind it, and remains in the session queue collar with its `queueOrder` preserved until resumed.
  - `hasBlockingRunForBotSession` excludes both `restorePaused` and `userPaused` queued runs so newly submitted user turns dispatch immediately when only paused items remain in the queue.
  - `selectActiveSessionRun` (Desktop & Mobile) excludes `userPaused === true` runs so paused queued turns stay in the queue collar instead of rendering as live running turns.
  - Editing a paused queued run (`runs.updateQueued`) preserves `userPaused: true`.
  - Steering a paused queued run (`runs.promoteQueuedToSteer`) throws `HostError('QUEUED_RUN_PAUSED')` so paused turns are never accidentally dispatched without resuming.
- **Host RPC Contracts**:
  - `runs.queue.pause`: `{ runId: string }` → validates queued, not active, not promoting, caller ownership; sets `userPaused: true, userPausedAt: now()`; emits `queue_paused` event; returns updated `Run`.
  - `runs.queue.resume`: `{ runId: string }` → validates queued, not active, not promoting, caller ownership; clears `userPaused`, `userPausedAt`, `restorePaused`, `restorePauseReason`; emits `queue_resumed` event; triggers `publish()`; returns updated `Run`.
  - `runs.queue.merge`: `{ botId: string, sessionId: string, runIds: string[] }` →
    - Requires 2+ distinct queued `bot_message` runs in the same `(botId, sessionId)` owned by caller, none active/edit-locked/promoting.
    - Sorts selected runs by `(queueOrder, createdAt, id)`.
    - Keeps the earliest run as the survivor (retaining its `id`, `queueOrder`, and `createdAt`).
    - Joins non-empty texts with `\n\n` (enforcing `MAX_CONVERSATION_MESSAGE_CHARS`).
    - Safely deduplicates and preserves `inputRefs` (attachments) and `input.contextRefs` (structured `@` mentions), first non-empty `replyToMessageId`/`replyPreview`, and `voiceDictation: true` if any source had it.
    - Sets `userPaused: true` on the survivor only if **every** merged run was paused (`userPaused` or `restorePaused`); otherwise clears pause flags so the merged turn dispatches normally.
    - Cancels absorbed runs cleanly (`status: 'cancelled'`, event `queue_merged` with `{ mergedIntoRunId: survivor.id }`), removes any duplicate materialized deferred user messages for absorbed runs, updates the survivor's materialized user message if present, calls `publish()`, and returns `{ run, mergedRunIds }`.
  - Backward compatibility: `runs.resumePausedQueue` also resumes `userPaused` items in addition to `restorePaused`.
  - All three RPCs are registered in `packages/remote-protocol` (`action-contracts.ts`, `core-host-action-contracts.ts`), `src/main/remote/acl/rpc-policies.ts`, and `src/main/remote/gateway.ts`.

### UI (Desktop & Mobile)

- **Desktop (`ComposerQueueCollar.tsx`)**:
  - Per-item Pause (`pause` icon) / Resume (`play` icon) button; paused rows show a calm muted dot + `Paused` indicator (matching Editorial grammar).
  - When `>= 2` non-optimistic queued items exist: a calm bare-at-rest `Merge` control in the collar header (direct 1-click merge when 2 items; selectable row toggles + `Merge selected` / `Merge all` when 3+ items).
- **Mobile (`BotChatStreamView.tsx`)**:
  - Per-item Pause / Resume control in the queued strip row.
  - Compact `Merge` action in the queued strip header when `>= 2` non-optimistic queued items exist.

---

## 4. Cross-Model / Cross-Engine Rewind (Host + Desktop + Mobile)

### Problem & Solution

When a user switches a BOT or conversation between engines/models (e.g., Claude ↔ Codex ↔ Pi) and later invokes **Rewind** (`conversations.rewindPreview` / `conversations.rewindCommit`) or **Edit & Resend** (`conversations.editAndResend`) on a turn prior to the switch boundary:

- Native CLI session handles belong to the post-switch engine/timeline and cannot safely resume an earlier point from another engine.
- **Detection (`src/main/domains/bots/rewind-handoff.ts`)**:
  - Inspects the active effective harness/model (`session.modelOverride ?? bot.selection`) against the stored `harness_sessions` connection and the `actualModel` metadata recorded on runs for the target turn, removed turns, and remaining prior turns.
  - Identifies `crossEngineRewind: { crossed: boolean; previousHarness?: string; activeHarness?: string; priorTurnCount: number }`.
- **Clean Reset & Bounded Handoff**:
  - Drops both canonical (`computeHarnessSessionKey(botId, sessionId)`) and legacy (`sessionId`) `harness_sessions` records and clears `clearSessionHandoffApprovals`.
  - When crossing a model/engine switch boundary (or resetting across a native CLI boundary) with remaining prior turns (`seq < target.seq`), constructs a clean bounded, secret-redacted `<rewind_handoff>` summary of surviving turns prior to the rewind point (incorporating any still-valid compaction summary before `target.seq` plus bounded redacted prior user/assistant turns, capped at `MAX_REWIND_HANDOFF_CHARS = 12_000`) and stores it on `session.pendingRewindHandoff` (scoped to `historyEpoch`).
  - Consecutive rewinds cleanly overwrite `session.pendingRewindHandoff` from only the currently surviving turns `< target.seq` so no removed turns ever leak.
- **Seamless Dispatch on Active Engine**:
  - `run-lifecycle.ts` attaches `session.pendingRewindHandoff` into system context for the next turn, marks `metadata.rewindCrossEngineHandoff = true`, and clears `session.pendingRewindHandoff` on turn settlement.
  - `dispatch.ts` treats `metadata.rewindCrossEngineHandoff === true` as an explicit fresh-session rebuild (`forceFreshSession`), never reusing an incompatible native handle and never failing or blocking on stale cross-provider session state.
- **UI**:
  - `RewindPreview` and `RewindCommitResult` include optional `crossEngineRewind` metadata (forwarded through remote protocol and ACL filters).
  - Desktop and Mobile `RewindPreviewModal` display a quiet L1 informational line when rewinding across an engine/model switch boundary explaining that the active model will continue cleanly from a summary of earlier turns.

---

## 5. Unsent Question / A2UI Form Draft Preservation (Desktop)

### Requirements

- **Store (`src/renderer/shared/execution/unsent-form-draft-store.ts`)**:
  - Lives at module/app scope above chat view unmount so switching BOTs, sessions, Projects, or Settings never loses drafts until app reload.
  - Keyed by `(sessionId, turnId, requestId)`.
  - Bounded LRU capacity: **max 50 cards** (`MAX_UNSENT_FORM_DRAFT_CARDS = 50`); inserting a 51st card evicts the least-recently-updated card.
  - **Strict Secret Exclusion**:
    - Never retains entries for `secret_handoff` or `mcp_setup` attention cards.
    - Never retains `ask_user` cards marked `secretHandoff`, `ephemeralPrivacy`, or individual questions marked `isSecret: true`.
    - Never retains A2UI `TextField` components with `textFieldType: 'password' | 'obscured' | 'secret'`, `isSecret: true`, `secret: true`, `sensitive: true`, or field id/path/label matching secret/password/passphrase/vault/token/api-key/credential patterns.
    - Only retains non-empty user-typed text answers (not unselected/clicked-only choices).
- **Retention vs. Clear Rules**:
  - **Retained** when a card closes unsent due to: Stop/cancel, a new user message superseding the card, a newer card, failed turn, session archive, or host disconnect.
  - **Cleared (NOT retained)** when:
    - The user explicitly submits the form/question successfully.
    - The user explicitly dismisses/closes the card (A2UI close `×` button, or Attention card explicit Deny/Cancel/`Esc`).
- **Rendering**:
  - **A2UI Card (`A2uiCard.tsx`)**: Hydrates open card text fields from the store on remount; when closed unsent (`disabled && !submitted && !dismissed`) with retained answers, renders a calm read-only `Unsent answers` block directly below the card with per-answer and copy-all Copy buttons.
  - **Structured Question Card (`AttentionStructuredInput.tsx` + `InlineAttentionCard.tsx`)**: Syncs non-secret `ask_user` text/other answers live to the store and hydrates on remount; when a scoped `ask_user` card transitions to `cancelled` or `expired` (without explicit user Deny) and has retained answers, `InlineAttentionCard` renders a calm read-only closed card (`Questions cancelled`) displaying each question's retained text answer with Copy buttons and a clear `×` button.

---

## Acceptance Criteria

1. **Background Pre-Compaction**:
   - Default OFF; enabling it arms a 20s idle timer at `>= 65%` context usage (skipping busy or attention-blocked sessions).
   - Streaming reader processes large histories in 256-record chunks yielding to the event loop and tracking exact cutpoint offset/messageId.
   - Prepared summary uses auxiliary model (with session-model fallback), invalidates on rewind/delete/compaction/clear, and is consumed instantaneously by real compaction with only post-cutpoint tail appended.
2. **Idle Session Auto-Archive**:
   - Default ON; hourly + startup sweep archives unprotected idle sessions >14 days; soft-cap archives oldest settled unprotected sessions when active count >50 without blocking new conversation creation.
   - Protection invariants hold for pinned, focused, running, queued, pending-attention, active-followup, active-fork-source, and active-schedule sessions.
   - All archived sessions remain 100% restorable with refreshed activity timestamps.
3. **Queue Pause/Resume & Merge**:
   - Pausing a queued item skips it cleanly without blocking other queued items or losing it; resuming dispatches it in order.
   - Merging 2+ queued items combines texts, attachments, and `@` context refs safely into the earliest run and cancels absorbed runs cleanly.
   - Wired end-to-end across Host, Remote Protocol/ACL, Desktop `ComposerQueueCollar`, and Mobile `BotChatStreamView`.
4. **Cross-Model / Cross-Engine Rewind**:
   - Rewinding or editing-and-resending earlier than a model/engine switch boundary drops incompatible native handles, synthesizes a bounded redacted handoff of surviving prior turns, and dispatches cleanly on the active engine (including consecutive rewinds).
   - Desktop and Mobile `RewindPreviewModal` surface cross-engine rewind metadata calmly.
5. **Unsent Form Draft Preservation**:
   - Switching chats preserves typed text for both open and closed-unsent A2UI / `ask_user` cards.
   - Explicit Dismiss/X and successful submit clear drafts; Stop/disconnect/new-message/newer-card closures display retained non-secret text read-only with Copy.
   - Password/secret/Vault fields are strictly excluded, and store capacity never exceeds 50 cards.
6. **Governance & Quality Gates**:
   - System Skills (`resources/system-skills/` + monotonic `_versions/2026-12-23-p0-3-core-chat-power-pack.md`), `product-catalog.ts`, and `en` + `zh-CN` i18n catalogs updated in sync.
   - All checks and test suites pass (`lint`, `typecheck`, `check:theme`, `check:i18n`, `check:terminology`, `check:test-hygiene`, `check:code-health`, `check:agent-context`, `check:system-skills`, `test`, `test:ui`, `test:mobile`).
