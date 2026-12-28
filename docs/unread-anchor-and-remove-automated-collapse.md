# Unread-Start Conversation Anchoring & Linear Automated Reports (Desktop & Mobile)

## Background

Production usage with recurring scheduled BOT reports surfaced three related chat presentation and navigation issues:

1. **Large blank gap below collapsed automated turns on Desktop**: In virtualized 1:1 BOT transcripts (`> 36` messages), hidden rows inside consecutive automated groups remained in the virtualizer item list while rendering `0 px` DOM wrappers. Because `createChatVirtualizer.ts` ignores `0 px` measurements to guard against hidden-tab layout callbacks, each hidden row fell back to its full estimated height (`~500–720 px` + `14 px` gap), producing thousands of pixels of empty whitespace below the collapse button.
2. **Unwanted auto-collapsing of consecutive automated turns**: Automatically collapsing `>= 2` consecutive settled automated replies in `BotTranscriptBody.tsx` did not distinguish read vs. unread messages, hid substantive daily briefings alongside short check-ins, existed only on Desktop, and kept stale "collapsed" copy after expansion.
3. **Unread conversations opened at the bottom instead of the first unread message**: Both Desktop and Mobile previously opened every conversation at the bottom edge. When catching up on multiple unread replies or a long unread report, readers landed on the tail and had to scroll upward manually to find the beginning.

## Requirements & Expected Behavior

1. **Render consecutive automated turns linearly**: Remove automatic consecutive-turn collapsing from Desktop `BotTranscriptBody.tsx`. Automated turns continue to display their existing L1 trigger attribution boundary and per-message long-reply fold controls, eliminating the virtualization blank-space defect and any conflict with unread navigation.
2. **Anchor unread conversations to the first unread message on Desktop & Mobile**:
   - Applies across Desktop (`BotPage`, `EmbeddedBotChatPane`, `SecondarySessionPane`, `GroupChatPage`, `EmbeddedGroupChatPane`) and Mobile (`EmbeddedBotChatView` / `BotChatStreamView`, `EmbeddedGroupChatView` / `GroupChatMessageList`, including iPad split views and Project-embedded chats).
   - Snapshot each session visit's persisted read cursor (`lastReadAt` / `readByPrincipal`) synchronously **before** foreground auto-`markRead` advances it.
   - When entering with unread replies (`hasUnreadMessage`), automatically align the viewport to the **top of the first unread assistant/bot message** (excluding `system` and `compaction` markers) and display a quiet L1 hairline divider (`Unread messages` / `以下为未读消息`) directly above that message.
   - When entering an already-read conversation (or an error-only session with zero unread replies), keep the existing bottom-anchored opening behavior with no unread divider.
   - Keep the unread divider visible for the current visit until the user navigates away or sends a new message in that conversation.
   - Explicit jumps (Library, Search, FindBar, TurnNavRail, Mobile Chat Navigation) and any manual user scroll/drag immediately cancel initial settlement.
   - When unread messages extend below the viewport, surface the Jump-to-Bottom control so users can jump straight to the latest reply at any time.

## Architecture & Contracts

### 1. Shared Unread-Anchor Logic (`packages/composer-kit/src/unread-anchor.ts`)

- `resolveClientSessionReadCursor(session)`: resolves the caller's persisted read cursor, preferring host-computed caller-scoped `runtimeSummary.readCursorAt` (with `conversations.list` and `groupChats.sessions.list` sanitizing read fields per principal via `sanitizeSessionReadFieldsForPrincipal`), and falling back on legacy hosts without mixing sibling principals' `readByPrincipal` entries.
- `hasClientSessionUnreadMessages(session, latestReplyAt)`: evaluates whether a session has unread replies (`runtimeSummary.hasUnreadMessage` when boolean, otherwise `latestReplyAt > readCursor`).
- `createSessionUnreadEntryTracker()`: latches `{ hadUnread, readCursor }` per `sessionKey` visit upon first loaded `session` observation (before `markRead` mutates it), promoting a stale cached `hadUnread: false` snapshot to `hadUnread: true` if a fresher server sync arrives before user interaction (`clearForActiveSession()`), with `clearForActiveSession()` called when the user sends a reply. When the first unread row is an automated or consecutive assistant turn, both Desktop and Mobile suppress the redundant top hairline on the trigger boundary so only the single unread divider rule renders above it.
- `findFirstUnreadMessageId(messages, entrySnapshot)`: locates the first chronological assistant/bot message (`createdAt > (readCursor ?? 0)`, excluding `system` and `compaction` rows), returning `undefined` when none qualifies.

### 2. Desktop Scroll & Transcript Integration

- Extend `ChatScrollSnapshot` (`initialAnchorMessageId?: string`, `initialReady?: boolean`), `ChatScrollDecision` (`'initial-anchor'`), and `createChatScrollController({ anchorToMessage })` in `src/renderer/shared/execution/chat-scroll.ts`.
- On `'initial-anchor'` (including SWR stale-cache revisit promotion when fresh unread replies arrive before any manual user scroll), align the target unread row to the top of the scroll container inside the programmatic scroll guard (with `16 px` clearance below the top scroll fade mask), running bounded settle checkpoints (`2×rAF` + `[80, 180, 400]` ms + `ResizeObserver` within the initial settle window) and syncing `pinnedToBottom` from actual scroll distance after landing.
- Keep `unreadDividerMessageId` pinned in virtualizer `keptIndexes` and render the quiet `.unread-divider` L1 hairline separator inside the target message's row above the message content (`role="separator"`, `user-select: none`).
- Remove `automatedGrouping` / `expandedAutomatedGroups` / `.automated-group-rail` from `BotTranscriptBody.tsx` and unused `desktop.operations.scheduleQuietGroupSummary` i18n keys.

### 3. Mobile Scroll & Stream Integration

- Extend `useMobileInitialBottomScroll` (`apps/mobile/src/features/chat/useMobileInitialBottomScroll.ts`) with optional `initialAnchorIndex` and `initialAnchorViewOffset` (positive `computeJumpToRowViewOffset(topChromeHeight)` = `topChromeHeight + 12`, matching `LegendList`'s `offset -= viewOffset` formula):
  - When `initialAnchorIndex !== undefined`, pass it as `initialScrollIndex` to `<LegendList>` (honored by both `BotChatStreamView` and `GroupChatMessageList`), disable `maintainScrollAtEnd` while anchored above the bottom, and settle cleanly to the unread row's top via bounded `scrollToIndex({ index, viewPosition: 0, viewOffset, animated: false })` checkpoints (also covering late-arriving session metadata and cancelling cleanly on Jump-to-Bottom tap via `onBeforeJumpToBottom`).
  - When `initialAnchorIndex === undefined`, retain the existing bottom-anchored settlement path unchanged.
- Render `<MobileUnreadDivider>` directly above the first unread message inside its `LegendList` item wrapper so row indexes and `useMobileChatNavigation` remain unchanged.

### 4. Localization & Catalog Sync

- Add `common.chat.unreadDivider` (`Unread messages` / `以下为未读消息`) in `@tidehand/i18n`.
- Update `docs/chat-initial-scroll-bottom-reliability.md`, `docs/wave2b-schedules-end-time-approval-quiet.md`, `AGENTS.md`, `apps/mobile/AGENTS.md`, `src/main/capabilities/product-catalog.ts`, and `resources/system-skills/`.

## Failure Handling

- **Read-cursor / message-page race**: Entry latch waits for the first non-null `session` snapshot and resolves the first unread message reactively once `messages` hydrate; scroll settlement waits until `count > 0`.
- **Pagination boundary (`hasOlder`)**: If all loaded messages are newer than `readCursor`, anchor lands cleanly on the earliest loaded unread message with `Load older messages` directly above.
- **No matching unread row**: Falls back cleanly to bottom anchoring without stalling.
- **Single short unread reply**: Top alignment clamps cleanly at `maxScrollTop`, preserving bottom pinning and avoiding extra bottom whitespace.

## Acceptance Criteria

1. Virtualized Desktop 1:1 BOT sessions with consecutive automated replies render all replies linearly with zero auto-collapse rail and zero blank whitespace.
2. Opening an unread 1:1 BOT, Group Chat, or Project-embedded conversation on Desktop or Mobile lands on the top of the first unread message with the L1 unread divider directly above it.
3. Opening an already-read conversation lands at the bottom with no unread divider.
4. Sending a reply clears the unread divider for the active visit and restores bottom-following; explicit jumps and manual scroll/drag immediately cancel initial settlement.
5. All unit tests, renderer tests, mobile tests, quality gates (`check:i18n`, `check:theme`, `check:terminology`, `check:system-skills`, `typecheck`, `lint`), and builds pass.
