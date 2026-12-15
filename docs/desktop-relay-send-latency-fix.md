# Desktop Relay Send Latency Fix & Optimistic Message Delivery

## Background

After upgrading TideHand Host and Desktop to `v0.1.17` (`68560c8`), users sending messages from a remote Desktop client over Relay experienced a ~1 second pause before the submitted user bubble appeared in the conversation transcript (with the typed text sitting frozen in the 1:1 BOT composer during the entire wait).

End-to-end tracing across the Desktop renderer, IPC router, Relay transport, and Host main process identified three compounding root causes:

1. **Host synchronous `runs` full-table scan regression inside `conversations.send` (~515–569 ms)**:
   - `src/main/domains/bots.ts` (`submit()`) synchronously invokes `extras?.onSessionChanged?.(botId, committed.sessionId)` before returning the `conversations.send` RPC result.
   - `src/main/core/host.ts` wires `onSessionChanged` to an **unscoped** `onChange()`, which invokes `notifyRenderer()` in `src/main/index.ts`.
   - Because `scopes` is omitted, `notifyRenderer()` treats the notification as tray-relevant and synchronously calls both `syncTrayState(false)` and `workbench.syncOverlayStatus()` — both of which invoke `host.getTrayStatus()` → `buildOverlayStatusProjection(store)` (`src/main/core/overlay-status.ts`).
   - `buildOverlayStatusProjection(store)` calls `store.list('runs')` and `store.list('attention_requests')`, scanning and `JSON.parse`-ing every historical run record in `workspace.sqlite` (tens of megabytes of serialized steps and payloads, taking ~190–370 ms per call × 2 = **515–569 ms** synchronously inside `conversations.send`).
   - Fifty milliseconds later, SQLite's batched `updateTimer` fires `onChange({ scopes: ['runs', ...] })`, invoking `buildOverlayStatusProjection(store)` again right as the remote client's follow-up `conversations.page` RPC arrives.
2. **Desktop composers lack optimistic message rendering (~2 serial Relay RTTs before first paint)**:
   - `BotPage.tsx`, `SecondarySessionPane.tsx`, `GroupChatPage.tsx`, and `OverlayMiniDock.tsx` wait for `conversations.send` / `groupChats.send` to complete (RTT #1), then wait for `refreshHostViews()` → `conversations.page` / `groupChats.messages.page` to return (RTT #2) before rendering the user's sent message.
   - In 1:1 BOT conversations, `draft` is not cleared until `conversations.send` resolves, leaving the prompt frozen in the composer box while waiting.
3. **Unscoped `refreshHostViews()` RPC storm & cross-host tray sync**:
   - `createHostAction()` and `BotPage.tsx` / `GroupChatPage.tsx` trigger an unscoped `refreshHostViews()`, bypassing SWR `freshUntil` windows and firing 15–20 concurrent RPCs over Relay on every sent message — including `flows.list`, whose `enrichFlowsList()` (`src/main/domains/entity-list-enrichment.ts`) performs yet another `store.list('runs')` full-table scan on the Host.
   - On remote Desktop clients, incoming remote `run.status` / `run.settled` topic events trigger `notifyRenderer({ scopes: ['runs'] })`, which unnecessarily calls `syncTrayState(false)` against the client's local Host store.

## Design & Contracts

### Layer 1: Eliminate Host Synchronous Blocking & Full-Table `runs` Scans

1. **SQLite partial expression indexes for `switchOffer` & group-chat runs (`src/main/storage/sqlite.ts`, Migration 15)**:
   - Add `idx_records_runs_switch_offer` on `records(json_type(body, '$.switchOffer'), json_extract(body, '$.createdAt')) WHERE scope = 'runs'`, matching SQLite's partial-index equality-seek planner rules (`WHERE scope = 'runs' AND json_type(body, '$.switchOffer') = 'object' ORDER BY json_extract(body, '$.createdAt') DESC`).
   - Add `idx_records_runs_group_created` on `records(json_extract(body, '$.request.trigger'), json_extract(body, '$.request.target.groupChatId'), json_extract(body, '$.createdAt')) WHERE scope = 'runs'` so group-chat `switchOffer` latest-in-scope verification never falls back to a full `runs` scan or `TEMP B-TREE`.
2. **Indexed query helpers (`src/main/storage/indexed-queries.ts`)**:
   - Add `querySwitchOfferRuns(store)` using `idx_records_runs_switch_offer` (with in-memory fallback when `store.db` is unavailable).
   - Add `queryLatestRunForExecutor(store, executorKind, executorId)` using `idx_records_runs_executor_created` (`ORDER BY createdAt DESC LIMIT 5`, resolving same-millisecond ties deterministically by `id DESC` in JS so SQLite stays on the index scan without `TEMP B-TREE`).
   - Add `queryLatestRunForScope(store, run)` to verify whether a candidate `switchOffer` run is still the latest run in its exact scope (`bot:botId:sessionId`, `bot:botId:` for sessionless runs excluding chat/group runs, `flow:flowId`, or `group:groupChatId:groupSessionId`) via `idx_records_runs_session_created`, `idx_records_runs_executor_created`, and `idx_records_runs_group_created`.
3. **Zero full-table scans in `buildOverlayStatusProjection` & `enrichFlowsList`**:
   - Update `buildOverlayStatusProjection(store)` (`src/main/core/overlay-status.ts`) to read only `queryActiveRuns(store)`, `querySwitchOfferRuns(store)` (pre-filtered to displayable statuses and deduplicated by `scopeKey` before indexed latest-in-scope checks), `queryPendingAttentionRecords(store)`, and targeted `store.get('runs', att.runId)` lookups for pending attentions whose run is not already loaded.
   - Update `enrichFlowsList(store, flows)` (`src/main/domains/entity-list-enrichment.ts`) to use `queryActiveRuns(store)` (filtered to `executor.kind === 'flow'`) and per-flow `queryLatestRunForExecutor(store, 'flow', flow.id)` instead of `store.list('runs')`.
4. **Scoped `onSessionChanged` & Remote-Only Topic Isolation**:
   - Change `onSessionChanged` in `src/main/core/host.ts` to emit `onChange({ scopes: ['bot_sessions', 'messages'] })` instead of unscoped `onChange()`, so `conversations.send` never synchronously triggers tray/overlay projection rebuilds or full-app renderer invalidation before returning its RPC result.
   - In `src/main/index.ts`, distinguish remote-only topic notifications (`remoteOnly: true`) from local host state mutations so remote `runs` events never trigger local `syncTrayState(false)` against the client's local Host store.

### Layer 2: Desktop Optimistic Message Rendering, Deduplication & Safe Rollback

1. **Shared optimistic send state helper (`src/renderer/features/bots/page/optimistic-send.ts`)**:
   - Manages pending and acknowledged optimistic user messages for 1:1 BOT conversations (`OptimisticBotMessage`) and Group Chats (`OptimisticGroupMessage`), keyed by client `requestId` (`localId = optimistic:<requestId>`).
   - **Immediate render & composer reset**:
     - Upon send (after any optional image annotation burn-in completes), immediately append the optimistic user message (preserving `text`, staged `attachments`, `replyToMessageId` / `replyPreview`, and `cardAction`) into the rendered transcript, pin scroll to bottom, and clear composer draft/attachments/reply while capturing a rollback snapshot.
   - **Acknowledgment, deduplication & zero-flicker transition**:
     - On `conversations.send` resolution (`{ sessionId, messageId, runId }`) or `groupChats.send` resolution (`{ groupSessionId, messageId, roundId, runIds }`), bind `serverMessageId` (and `sessionId` for newly created conversations) to the optimistic entry.
     - Reconcile optimistic entries against authoritative transcript pages: drop any optimistic entry once `transcript` contains `msg.id === entry.serverMessageId` (or a persisted user message matching `entry.serverRunId`), and expire unconfirmed acknowledged entries safely after a bounded TTL (`15s`) so rewound/deleted sessions never leak ghost rows.
     - Preserve stable DOM presentation across optimistic → authoritative replacement by suppressing `.is-fresh` entrance animation replay on persisted user rows that replace an already-rendered optimistic message (`settledFromOptimistic`).
     - In remote mode, seed an optimistic `preparing` / `queued` run stub for the returned `runId` (cleared as soon as authoritative `runs.list` includes `runId` or after a bounded grace window) so the assistant thinking wave appears immediately after send ack without waiting for a `runs.list` round-trip.
   - **New-session serialization & view-switch safety**:
     - When multiple messages are submitted back-to-back in an uncreated session (`sessionId === undefined`), all bubbles render on frame 0 while subsequent sends await the first send's newly created `sessionId` before invoking `conversations.send` / `groupChats.send`, preventing duplicate sessions.
     - Track component disposal (`onCleanup`) and original `(entityId, sessionId)` so late RPC acks never hijack navigation (`go(...)`) when the user has already switched to another BOT, session, or page.
   - **Failure rollback**:
     - On deterministic or network failure, remove the failed optimistic message immediately, surface the error via the existing in-page `<ErrorNotice>`, and atomically restore the captured draft, attachments, annotations, collapsed pastes, tracked mentions, tray refs, and reply quote — strictly guarded on session match AND complete composer cleanliness (`draft`, `stagedAttachments`, `pastes`, `trackedMentions`, `trayContextRefs`) so rollback never contaminates a newly typed draft or a different session.
2. **Surface coverage**:
   - Wire optimistic send + rollback + deduplication into `BotPage.tsx` (primary 1:1 BOT pane), `SecondarySessionPane.tsx` (split-pane 1:1 BOT), `GroupChatPage.tsx` (with `GroupComposer.tsx` rollback support), and `OverlayMiniDock.tsx`.

### Layer 3: Scoped `refreshHostScopes(scopes)`

- Add `refreshHostScopes(scopes: readonly string[])` alongside zero-argument `refreshHostViews()` in `src/renderer/app/host.ts` to carry invalidation scopes via `CustomEvent` so `createHostQuery` only refreshes queries whose `watchedScopes` match `shouldRefreshForScopes(watchedScopes, { scopes })`. Keeping `refreshHostViews()` zero-argument preserves 100% callback-signature safety for existing callers.
- Extend `createHostAction().execute(work, onSuccess, options?: { refreshScopes?: readonly string[] | false })` so message sends perform a single scoped refresh (`['messages', 'bot_sessions', 'runs']` for 1:1 BOTs; `['group_messages', 'group_sessions', 'group_rounds', 'runs']` for Group Chats) instead of triggering two unscoped app-wide refetch storms across Relay.

## Impact & Failure Handling

- **Backwards compatibility**: Zero breaking RPC contract changes; SQLite Migration 15 adds a single non-destructive partial index (`CREATE INDEX IF NOT EXISTS`). Legacy hosts that omit `messageId` in `conversations.send` fall back cleanly to `runId` / TTL reconciliation.
- **Idempotency & double-send safety**: Reuses `requestId` (`crypto.randomUUID()`) for host-side `conversation_requests` deduplication; guards against synchronous double-submit while keeping the composer responsive for consecutive turns.
- **No System Skills / Product Catalog changes required**: Pure latency and optimistic-UI reliability fix with no changes to user-facing tools, settings, permissions, or workflow schemas.

## Acceptance Criteria

1. **Host performance & regression tests**:
   - `buildOverlayStatusProjection(store)` produces identical active runs, pending attentions, and latest-per-scope `switchOffer` projections while executing zero `store.list('runs')` calls when backed by SQLite (verified via query spy / SQLite index test).
   - `enrichFlowsList(store, flows)` produces identical `latestRunStatus` / `activeRunStatus` / `activeStepProgress` without calling `store.list('runs')` when backed by SQLite.
   - `conversations.send` emits scoped `onChange({ scopes: ['bot_sessions', 'messages'] })` rather than unscoped `onChange()`.
2. **Scoped invalidation unit tests**:
   - `refreshHostScopes(['messages', 'bot_sessions', 'runs'])` refreshes matching queries (including `conversations.page`, `conversations.list`, `runs.list`, and sidebar/inbox queries watching `bot_sessions`/`runs`) and skips unrelated queries (`flows.list`, `models.list`, `skills.*`, `schedules.list`).
   - `refreshHostViews()` with no arguments preserves existing full-refresh behavior.
3. **Desktop optimistic UI & rollback tests**:
   - Unit tests for `optimistic-send.ts`: immediate optimistic projection, new-session binding, deduplication by `messageId` and `runId`, TTL expiry, and guarded rollback (restores when untouched; skips when user typed a new draft or switched sessions).
   - Renderer UI tests verifying that clicking Send in 1:1 BOT and Group Chat renders the user message immediately before the RPC resolves, deduplicates cleanly once authoritative messages arrive without duplicate bubbles, and rolls back cleanly on RPC failure.
4. **Full verification**: `pnpm check` and `pnpm build:desktop` pass with zero errors.
