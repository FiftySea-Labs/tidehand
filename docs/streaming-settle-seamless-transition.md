# Seamless Streaming-to-Settled Message Transition (Desktop & Mobile)

## Background

Both TideHand Desktop and TideHand Mobile exhibited a visible whole-message refresh/flash at the moment an assistant reply finished streaming:

- **Desktop (SolidJS 2.0)**: Live streaming replies were rendered outside the persisted transcript `<For>` loop (`BotStreamingTurn`, inline streaming `<article>` in `SecondarySessionPane` and `GroupChatPage`). When a run settled, the streaming DOM subtree unmounted and a brand-new `MessageItem` mounted inside the transcript list—replaying the `.is-fresh` (`messageEnter`) fade/slide animation, suffering a blank-frame race whenever `runs.list` settled before `conversations.page` returned, resetting `MessageSteps` / `CodeBlockView` / `HtmlArtifactFrame` / `McpAppFrame` / `ImageGenerationBlock` state, abruptly collapsing long code blocks or ultra-long replies, and toggling `content-visibility: auto` on the active bottom message.
- **Mobile (React Native + `@legendapp/list`)**: Live streaming replies lived inside `LegendList`'s `ListFooterComponent` (`BotLiveStreamFooter`, `GroupLiveStreamFooter`). On `run.settled`, `handleSettledRunTargetRefresh` synchronously cleared the active run target _before_ the asynchronous `conversations.page` / `groupChats.messages.page` fetch resolved, collapsing footer height to zero and causing the reply to vanish for 50–300ms+ before remounting from scratch as a new list item (re-measuring Markdown tables from `containerWidth = 0`, reloading WebViews/images, dropping `RunActivityPanel`, and switching group chat layout from a bordered card to frameless flow).

## Design Goals & Contracts

The host already persists every delivered 1:1 BOT and Group Chat assistant reply under a deterministic message ID `run:${run.id}` (`src/main/domains/bots/run-lifecycle.ts`, `src/main/domains/group-chats.ts`). Both clients reuse this deterministic ID to transition every assistant turn in place without unmounting or remounting—requiring zero backend protocol or database changes.

### 1. Desktop (1:1 Main Session, Split Secondary Session, and Group Chat)

- **Unified transcript projection & turn-end hold (`src/renderer/features/bots/page/transcript-stream-projection.ts`)**:
  - Project active runs directly into the transcript array under `id: 'run:' + run.id` with `streaming: true` whenever the persisted message for that run is not yet in `transcript`.
  - Maintain a session-scoped hold window (`createDesktopRunStreamHold`) so if `runs.list` transitions a deliverable run to `succeeded`/`partial` before `conversations.page` / `groupChats.messages.page` returns the persisted row, the row stays projected under the same `id: 'run:' + run.id` (`streaming: false`, `settledFromStream: true`) until the persisted message arrives (or clears cleanly on failure, silent no-reply/no-update, session change, or safety timeout).
- **Keyed `<For>` & unified `MessageItem` (`BotTranscriptBody.tsx`, `SecondarySessionPane.tsx`, `MessageItem.tsx`, `GroupChatPage.tsx`)**:
  - Render the unified list via SolidJS 2.0 `<For each={...} keyed={(item) => item.id}>` so streaming and finalized states share the exact same DOM node and component instance.
  - Suppress `.is-fresh` (`messageEnter`) when a message mounted as streaming or transitioned via `settledFromStream`.
  - Exclude `.is-latest-assistant` from `content-visibility: auto` in `transcript.css` so the active bottom reply never toggles Blink paint containment upon completion.
  - Key `uiBlocks` by `block.id` and keep `MessageSteps` and `MarkdownContent` (with `workspaceOwner` and `scopeKey`) mounted continuously across `streaming: true -> false`.
- **`MarkdownContent.tsx` micro-flicker fixes**:
  - Read `codeHighlightCache` synchronously on initial render / memo path in `CodeBlockView` so cached code blocks never flash unhighlighted.
  - Keep code blocks (`> LONG_CODE_LINES`) and ultra-long replies (`> 20,000` chars) expanded after streaming completes rather than snapping shut automatically (manual collapse remains available).
  - Memoize per-segment prose HTML so balanced Markdown produces zero redundant `innerHTML` writes when `streaming` turns `false`.

### 2. Mobile (1:1 BOT & Group Chat)

- **Optimistic in-place settlement & settled activity retention (`apps/mobile/src/features/bots/streamSettleProjection.ts`, `remoteStores.ts`, `hostTopicHandlers.ts`)**:
  - Snapshot non-empty `reasoningText`, `steps`, `stepNotes`, `startedAt`, and `endedAt` into a bounded `settledRunActivityByRunId` map (max 30 entries) in `useRunStreamStore` when a run settles so `RunActivityPanel` transitions `active: true -> false` in place without disappearing.
  - On `run.settled` with deliverable non-silent content, synchronously upsert an optimistic settled message (`id: 'run:' + runId`, `runId`, `streaming: false`) into `messagesBySession` / `groupMessagesBySession` _before_ calling `clearRunTarget(runId)`. When `loadPage` / `groupChats.messages.page` resolves, `projectStreamMessages` / `projectGroupMessages` reconciles in place under the same `id`.
  - Skip optimistic materialization for failed, interrupted, empty, or `NO_REPLY` turns; defer target cleanup cleanly on non-deliverable settles.
- **Unified `LegendList` row with leaf-level Zustand subscription (`BotChatStreamView.tsx`, `BotChatMessageRow.tsx`, `apps/mobile/app/groups/[groupId]/index.tsx`, `GroupChatMessageRow.tsx`, `GroupLiveStreamFooter.tsx`)**:
  - Subscribe in list containers (`BotChatMessageList` / `GroupChatScreen`) via `useShallow` only to active run identity metadata (never per-token `text`/`reasoningText`/`steps`), appending one stable `id: 'run:' + runId` row when a run starts.
  - Subscribe inside `BotChatMessageRow` / `GroupChatMessageRow` only when `msg.streaming === true` so high-frequency token deltas re-render exclusively the single active tail row and zero historical rows.
  - Keep `messageItemType` stable (`'assistant'`) across streaming and settled states so `LegendList` never tears down native views.
  - Unify group chat live rendering into the same frameless `styles.botFlow` layout used by settled rows (retaining an inline "Skip" control while streaming).
  - Restrict `BotLiveStreamFooter` and `GroupLiveStreamFooter` to non-message tail chrome (failed-turn error card, inline attention cards, queued messages).

## Impact & Failure Handling

- **No protocol/storage migrations**: Fully backwards-compatible with existing local and remote hosts.
- **No user-facing capability or permission changes**: Existing actions, sharing, copying, folding, approvals, and System Skills remain unchanged.
- **Race & failure safety**: If authoritative messages arrive via `sessions.changed` before `run.settled`, projection deduplicates by `id` / `runId` and never overwrites authoritative `seq` or `attachments`.

## Hardening Invariants (CR Follow-Up)

- **O(1) historical row stability on Desktop**: `projectBotTranscriptWithStream` and `projectGroupTranscriptWithStreams` accept `previous` and reuse unchanged historical wrapper objects (`===`), so streaming token deltas never trigger `O(N)` re-evaluations across historical `<For keyed>` rows.
- **Queued follow-up handoff on Desktop**: `createDesktopBotRunStreamHold` promotes a settled run synchronously inside `createMemo` both when transitioning to idle and when transitioning directly into a queued follow-up run, emitting `[...persisted, held, active]` so the just-settled reply stays mounted during the async query gap.
- **Silent-settle ghost rollback & attachment-only deferral on Mobile**: When `conversations.page` responds with `unchanged: true`, any unconfirmed optimistic message (`seq === undefined`) for that run is purged so host-suppressed silent runs (`noUpdate` / `deferredToBriefing`) never linger; non-materialized deliverable runs (such as attachment-only replies with empty text) defer `clearRunTarget(runId)` until `loadPage` / `groupChats.messages.page` finishes.
- **Same-length `uiBlocks` / `attachments` change detection & stable Mobile wrappers**: `projectStreamMessages` and `projectGroupMessages` compare item signatures rather than lengths alone, `BotChatMessageRow` subscribes strictly by `activeRuns[msg.runId]`, `GroupLiveStreamFooter` subscribes only to sorted active run IDs, `RichMessageContent` always renders headings inside `<View>` to prevent `<Fragment> <-> <View>` remounts, and Desktop `uiBlocks` use index-fallback keys (`block.id || \`${block.kind}:${idx}\``).

## Acceptance Criteria

1. Desktop unit and renderer tests confirm DOM `<article>` and `.md-content` node identity (`===`) stays preserved across `streaming -> held -> persisted` (including queued follow-up handoff), historical wrappers preserve `===` identity across streaming token updates, `.is-fresh` does not replay, `MessageSteps` disclosure state persists, long code blocks / ultra-long replies do not snap shut, and cached highlights render synchronously.
2. Mobile unit tests confirm optimistic in-place settlement eliminates the pre-fetch blank gap, rolls back unconfirmed optimistic ghosts on `unchanged: true`, defers `clearRunTarget` for empty-text attachment-only runs, detects same-length `uiBlocks` transitions, preserves historical row references, and keeps `mobile-list-perf.test.ts` green.
3. `pnpm check`, `pnpm test:mobile`, and `pnpm build:desktop` pass with zero errors.
