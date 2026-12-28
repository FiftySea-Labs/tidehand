# P1-1: Cross-Platform Streaming Render Optimization, Desktop Scoped Refresh, and Project SWR

## Summary

This design addresses five hot-path rendering and RPC amplification bottlenecks identified across Desktop and Mobile:

1. **Desktop `createStreamingReveal` observer & timer churn**: Every mounted `<MarkdownContent>` row allocated its own `MutationObserver` on `document.documentElement` (`data-app-hidden`) and `document` `visibilitychange` listener — even for settled historical messages — and maintained an unread `trail()` signal with per-frame array allocations and `setTimeout` prune timers.
2. **Desktop streaming delta fan-out in `BotPage` / `BotTranscriptBody`**: Ephemeral streaming text/reasoning deltas recreated `runsById` and `unifiedItems`, re-evaluating `automatedGrouping` and `sessionA2uiBlocks` across all $N$ transcript messages on every token frame, alongside unmemoized `queuedRuns` and inline `collectA2uiBlocksFromMessages(transcript())` in `BotPage.tsx`.
3. **Desktop redundant queries & unscoped `refreshHostViews()` storms**: `BotPage` re-fetched `bots.list` and `botGroups.list` already owned by `DesktopContent`, `createHostAction().execute()` defaulted to unscoped `refreshHostViews()` (often firing twice alongside manual `refreshHostViews()` callbacks in `BotPage` and `InboxPage`), and read-only actions (`showOlder`, `exportSession`) triggered full-app refreshes.
4. **Desktop Project SWR misses & 2-RTT file open waterfall**: `projects.*`, `inbox.snapshot`, `settings.get`, and `skills.listForExecutor` lacked SWR caching in `query-cache.ts`, and `ProjectFileStage` waited for `projects.files.read` to resolve before starting `projects.files.backlinks` or `projects.files.preview`.
5. **Mobile streaming LRU cache eviction & `copiedKey` prop fan-out**: Active streaming in `RichMessageContent` wrote every intermediate prefix into the global `richBlocksCache` (160 cap) and `inlineSpansCache` (320 cap), evicting settled historical messages, while passing string `copiedKey` to every `RichBlockItem` re-rendered every block in a message on Copy.

## Detailed Design

### 1. Desktop `createStreamingReveal.ts` — Shared Ref-Counted Hidden Observer & Lazy `trail()`

- **Ref-counted singleton observer**: Hoist `visibilitychange` and `MutationObserver(document.documentElement, { attributes: true, attributeFilter: ['data-app-hidden'] })` into a module-level subscriber registry (`subscribeDocumentHidden`).
- **Active-backlog lifecycle**: Only subscribe while `buffer.pending` is true (attaching on `scheduleFrame()`, detaching on `flushImmediately()`, frame settle when `!buffer.pending`, and `onCleanup()`).
  - Settled historical `<MarkdownContent streaming={false}>` rows create **0** `MutationObserver`s and **0** `visibilitychange` listeners.
  - Multiple concurrent streaming rows share **1** `MutationObserver` and **1** `visibilitychange` listener, tearing down cleanly when the last pending stream settles or unmounts.
- **Dead `trail()` elimination**: `reveal.trail()` has zero consumers across `src/` and `tests/` (`MarkdownContent` tracks visible HTML units independently inside `MarkdownProseBlockItem`). Preserve the `DesktopStreamingRevealResult` contract by gating `trail` tracking behind an opt-in `trackTrail?: boolean` flag (default `false`), returning a constant empty accessor `() => EMPTY_TRAIL` with zero signal writes, array allocations, or `pruneTimer` churn on the default path.

### 2. Desktop `BotPage.tsx` & `BotTranscriptBody.tsx` — Streaming Delta Isolation

- **Structural run metadata separation in `BotTranscriptBody.tsx`**:
  - Derive a structurally-shared `runUiBlocksById` memo over `props.runsById` (bounded to ≤ 30 runs) that returns `prev` whenever `(runId -> run.uiBlocks)` references are unchanged. Point `sessionA2uiBlocks` at `props.transcript` + `runUiBlocksById()` so streaming text/reasoning/step deltas never re-scan all $N$ transcript messages.
  - Derive structurally-shared `runGroupingMetaById` and `streamOverlayGroupingMeta` memos capturing only `(request/trigger, failedError, active/held id & createdAt)` while ignoring `text`, `reasoning`, `steps`, and `stepNotes`. Compute `automatedGrouping` from `props.transcript`, `runGroupingMetaById()`, `streamOverlayGroupingMeta()`, and `expandedAutomatedGroups()` so streaming deltas skip $O(N)$ `groupConsecutiveAutomatedMessages` work and avoid invalidating per-row `groupMeta` / `isHiddenInCollapsedGroup` reads. _(Note: consecutive automated-turn auto-collapsing and these grouping memos were subsequently removed from `BotTranscriptBody.tsx` in `docs/unread-anchor-and-remove-automated-collapse.md`.)_
- **`BotPage.tsx` memoization**:
  - Memoize `activeRun` with `createMemo`.
  - Memoize `queuedRuns` with `createMemo` + shallow element equality so an unchanged (usually empty) queue retains exact array reference across streaming deltas.
  - Memoize `composerSurfaceBlocks = createMemo(() => collectA2uiBlocksFromMessages(transcript()))` and pass `surfaceBlocks={composerSurfaceBlocks()}` to `<BotComposer />`.

### 3. Desktop Query Deduplication, Scoped Refreshes, Project SWR & Parallel File Stage

- **Deduplicate `bots.list` & `botGroups.list`**:
  - Extend `BotPageProps` with optional `allBots?: readonly Bot[]` and `botGroups?: readonly BotGroup[]`, passed from `DesktopContent.tsx` (matching `GroupChatPage` and `ProjectPage`), and forward `botsById` to `BotComposer` (`BotComposerProps.botsById`). When provided, `BotPage` and `BotComposer` suppress their internal `bots.list` / `botGroups.list` queries; when omitted (e.g., standalone unit tests), they fall back cleanly.
  - Extend `DesktopAttention` / `InboxPage` with optional `bots?: readonly Bot[]` passed from `DesktopContent.tsx`, falling back to `bots.list` only when omitted.
- **Scoped refresh migration (`refreshHostScopes`)**:
  - Audit every `createHostAction().execute(...)` call in `BotPage.tsx`, `BotTranscriptBody.tsx`, `useBotQuickNewSession.ts`, `dismissFailedBotTurn.ts`, `BotPageModals.tsx`, and `InboxPage.tsx`:
    - Pass explicit `{ refreshScopes: [...] }` (or `{ refreshScopes: false }` when the caller triggers `refreshHostScopes` itself or the action is read-only like `showOlder` / `exportSession`) so `createHostAction` never falls back to unscoped `refreshHostViews()` or double-fires refreshes.
    - Verify every mutated domain scope matches `inferWatchedScopes` in `src/renderer/app/query-stabilizer.ts` so no UI surface (transcript, sessions, runs, attention cards, sidebar badges, Inbox, flows, skills, memory, or models) can ever go stale.
- **Project & core SWR additions (`src/renderer/app/query-cache.ts`)**:
  - Add `projects.list`, `projects.get`, `projects.files.listDir`, `projects.conversations.list`, `inbox.snapshot`, `settings.get`, and `skills.listForExecutor` to `SWR_CACHEABLE_ACTIONS`.
  - Intentionally exclude `projects.files.read` from `SWR_CACHEABLE_ACTIONS` to avoid stale-version `editDraft` `FILE_CONFLICT` races on line-number/anchor jumps and unbounded base64 image heap retention.
  - Add `FILE_NOT_FOUND`, `PROJECT_NOT_FOUND`, and `FORBIDDEN` to `CACHE_PURGE_ERROR_CODES` in `src/renderer/app/host.ts` so deleted projects/files and ACL-excluded paths are evicted from SWR cache immediately on error.
  - All `projects.*` actions already watch `projects`, `project_files`, `project_file_index`, `project_memory_proposals`, `bots`, `group_chats`, `flows`, `schedules`, `bot_sessions`, `group_sessions`, `messages`, `group_messages`, `turn_change_sets`, and `runs` in `inferWatchedScopes`, ensuring file edits and project mutations revalidate SWR entries immediately.
- **Parallel `backlinks` & `preview` in `ProjectFileStage.tsx`**:
  - Add pure helper `extractRelPathExt(relPath)` in `project-file-utils.ts` and compute `selectionExt` synchronously from `props.selection.relPath` (upgraded to `fileQuery.data().ext` once loaded for the same path).
  - Pass `selectionExt` to `useProjectSpreadsheetStage` so `.xlsx`/`.xls` files on `projects-v9` hosts synchronously identify as spreadsheet editor targets (preventing spurious `projects.files.preview` calls).
  - Drive `backlinksQuery` (`.md`/`.markdown`) and `richPreviewQuery` (non-audio `RICH_PREVIEW_EXTS`, deferring only ambiguous `.webm` until `mimeType` arrives) from `selectionExt` so both RPCs fire in parallel with `projects.files.read` instead of waiting for a 2nd RTT.

### 4. Mobile Streaming Markdown LRU Isolation & Boolean `isCopied`

- **LRU isolation (`apps/mobile/src/features/bots/richContentCache.ts` & `RichMessageContent.tsx`)**:
  - Add optional `{ cache?: boolean }` parameter (default `true`) to `parseRichBlocksCached` and `parseInlineSpansCached`. When `cache: false`, existing cache hits are served read-only, while misses parse without calling `lruSet` or mutating eviction order.
  - In `RichMessageContent.tsx`: call `parseRichBlocksCached(effectiveMarkdown, { cache: !isStreaming })` so streaming prefixes never evict settled messages from `richBlocksCache`, while settled messages remain 100% cached.
  - For inline spans inside `RichBlockItem` / `InlineMarkdownText` (including `MarkdownTableBlock` headers and cells): disable cache writes only on the actively mutating streaming tail block (`cacheInlineSpans={!(streaming && isTailBlock)}`), keeping completed frozen leading blocks and settled messages cached.
- **Boolean `isCopied` in `RichMessageContent.tsx`**:
  - Replace the message-wide `copiedKey: string | null` prop on `RichBlockItem` with `isCopied: boolean` (exact card block match `${block.kind}-${bIdx}`) plus block-scoped `copiedLinkKey: string | null` (non-null only when an inline path-copy link inside that specific block was copied).
  - Tapping Copy on any code block, table, diagram, or inline link re-renders strictly that 1 block instead of every block in the message.
- **Safe `recycleItems` posture**:
  - Keep `recycleItems={false}` in `BotChatStreamView.tsx` and `GroupChatMessageList.tsx` because rows host stateful local hooks (`RichMessageContent` `prevBlocksRef`/`initialBlockCountRef`, collapse state, inline native selection runs, and streaming tail animations) and existing LegendList height/initial-scroll contracts depend on non-recycled row state.

## Regression Risks & Controls

| Risk                                                                                                                                                                        | Mitigation                                                                                                                                                                                       |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Over-narrow `refreshHostScopes` leaving a view stale (e.g., sidebar unread badge, Inbox counts, or model overrides)                                                         | Cross-check every scope list against `inferWatchedScopes` in `query-stabilizer.ts` and include all dependent domain tables (`inbox_triage`, `attention_requests`, `bot_sessions`, `runs`, etc.). |
| `ProjectFileStage` firing `projects.files.preview` for `.xlsx` on `projects-v9` hosts or audio `.webm` files                                                                | Evaluate `useProjectSpreadsheetStage` against `selectionExt` synchronously; keep `.webm` gated on loaded `mimeType` check.                                                                       |
| Monolith file-size ratchet (`check:code-health`) on near-threshold files (`BotPage.tsx` ≤ 1465, `InboxPage.tsx` / `ProjectFileStage.tsx` / `RichMessageContent.tsx` ≤ 1200) | Place pure helpers and scope constant maps in companion modules (`inbox-helpers.ts`, `project-file-utils.ts`) and keep all touched files strictly within baseline ceilings.                      |
| Streaming settle transition losing final cached AST on Mobile                                                                                                               | When `streaming` flips `true -> false`, `effectiveMarkdown` re-runs `parseRichBlocksCached(text, { cache: true })`, seeding the final settled AST into LRU.                                      |

## Acceptance Criteria

1. Mounting 50 `<MarkdownContent streaming={false}>` instances creates **0** `MutationObserver` instances on `document.documentElement`; mounting multiple `<MarkdownContent streaming={true}>` instances with pending reveal backlog shares **at most 1** `MutationObserver`, which disconnects cleanly on settle/unmount.
2. `createStreamingReveal` default path allocates zero `trail` chunk arrays and schedules zero `pruneTimer` timeouts.
3. Streaming text/reasoning deltas in `BotPage` / `BotTranscriptBody` do not re-evaluate `automatedGrouping` or `sessionA2uiBlocks` across persisted messages; `queuedRuns` and `BotComposer` `surfaceBlocks` are memoized.
4. `BotPage` mounted from `DesktopContent` fires zero duplicate `bots.list` / `botGroups.list` queries; chat & Inbox mutations dispatch targeted `refreshHostScopes(...)` without double-refreshing or triggering unrelated queries (`flows.list`, `models.list`).
5. `SWR_CACHEABLE_ACTIONS` includes all 7 target actions (`projects.list`, `projects.get`, `projects.files.listDir`, `projects.conversations.list`, `inbox.snapshot`, `settings.get`, `skills.listForExecutor`) and explicitly excludes `projects.files.read`; `CACHE_PURGE_ERROR_CODES` evicts SWR cache on `FILE_NOT_FOUND`, `PROJECT_NOT_FOUND`, and `FORBIDDEN`.
6. Opening a Markdown or rich-preview file in `ProjectFileStage` dispatches `projects.files.backlinks` / `projects.files.preview` in parallel with `projects.files.read` before `read` resolves.
7. Mobile streaming parses (`{ cache: false }`) never evict settled historical messages from `richBlocksCache` or `inlineSpansCache`, and `RichBlockItem` receives boolean `isCopied` + block-scoped `copiedLinkKey`.
8. All gates pass cleanly: `pnpm lint`, `pnpm typecheck`, `pnpm check:code-health`, `pnpm check:test-hygiene`, `pnpm check:i18n`, `pnpm check:theme`, `pnpm test:ui`, `pnpm test:mobile`, and `pnpm build:desktop`.
