# Reliable Bottom-Anchored Chat Opening & Session Switching (Desktop & Mobile)

## Background

Both TideHand Desktop and TideHand Mobile open already-read conversations (and switch between read sessions) cleanly at the bottom (latest message), unless the session has unread replies (see `docs/unread-anchor-and-remove-automated-collapse.md`, which anchors to the top of the first unread message with an L1 unread divider), the user explicitly navigates to a target message (Library, Search, FindBar, TurnNavRail), or the user manually scrolls upward.

In practice, conversations occasionally opened partway up the transcript instead of at the bottom due to a combination of one Desktop auto-scroll override and several cross-platform timing/virtualization boundaries:

1. **Desktop**:
   - **Automatic `turn-top-anchor` jump-up**: When opening a 1:1 BOT conversation that was actively streaming a reply taller than 92% of the viewport, `createChatScrollState` intentionally scrolled upward to the originating user prompt and unpinned bottom-follow on the next streaming delta.
   - **180ms initial settle cutoff + streaming-only `ResizeObserver`**: `createChatScrollController` only retried bottom settlement up to `180ms`, and its `ResizeObserver` immediately returned when `Date.now() > streamingActiveUntil`. Static history conversations whose height expanded after `180ms` (async image attachment decoding, Mermaid SVG rendering, `turnChanges` / `controlActions` / `liveAttentions` / `ChatTurnErrorCard` hydration, `content-visibility: auto` settling, or `@tanstack/virtual-core` post-mount row measurement above `estimateChatMessageHeight`) were never re-pinned to the bottom.
   - **Cold-start banner child mismatch**: `ResizeObserver` observed only `next.firstElementChild`, which points to `.cold-start-banner` instead of `.transcript` whenever the setup banner is visible.
   - **Over-aggressive `pointerdown` interruption**: Any click inside the scroll container — even on empty space before messages finished loading — triggered `onUserInterrupt()` and permanently cleared `pendingInitial`.
   - **Split-view scroll element swap**: Toggling split panes attached `scrollController` to a newly mounted DOM scroll container (`scrollTop = 0`) without re-settling to the bottom because `sessionKey` had not changed.
   - **Embedded `sessionKey` string interpolation**: `EmbeddedBotChatPane` and `EmbeddedGroupChatPane` passed `${id}:${sessionId ?? ''}` instead of `undefined` while `sessionId` was unresolved.

2. **Mobile**:
   - **`useEffect` cleanup cancelling settle timers on cache-to-live sync**: Both 1:1 BOT (`useEmbeddedBotChatNavigation.ts`) and Group Chat (`EmbeddedGroupChatView.tsx`) included `messages.length` in the initial-scroll `useEffect` dependency array. When cached messages triggered `onMessagesChange` at `t = 0` and fresh Relay messages arrived within `180ms`, React's effect cleanup cancelled the scheduled `60ms`/`180ms` `scrollToEnd` timers while `pendingInitial` was already `false`, dropping bottom settlement entirely.
   - **Flat `estimatedItemSize={96}` undershoot + `LegendList` `maintainScrollAtEnd` threshold**: `LegendList` computes `initialScrollIndex` and `scrollToEnd` targets from estimated positions (`96px`/row). Long AI Markdown/code/table/media replies routinely measure `400–1500px`, causing initial jumps to undershoot well beyond `maintainScrollAtEndThreshold={0.2}` and leaving `state.isAtEnd = false` while `maintainVisibleContentPosition` anchored the mid-list row in place.
   - **450ms blind settle window with no landing verification**: Async attachment previews, Markdown images, footer cards (`ChatTurnErrorCard` / `InlineAttentionCard` / queued items), or composer clearance changes arriving after `450ms` never re-pinned, and late Relay tail updates after cache hydration did not trigger `scrollToEnd` if `LegendList` had lost `isAtEnd`.
   - **Reused `LegendList` instance across session/entity switches**: Neither BOT nor Group `<LegendList>` reset its instance key when switching from one concrete session/entity to another, leaving stale scroll offsets and cached row sizes while `initialScrollIndex` (evaluated only on mount) had no effect.
   - **Live streaming rows excluded from initial scroll calculation**: `initialScrollIndex` and `onMessagesChange` tracked persisted `messages.length` instead of `displayMessages.length`, pointing above an active streaming reply (or failing to trigger when `messages.length === 0` with an active stream).

## Requirements & Expected Behavior

1. **Always open & switch to the bottom by default** across Desktop (1:1 `BotPage`, `GroupChatPage`, `EmbeddedBotChatPane`, `EmbeddedGroupChatPane`, `SecondarySessionPane`) and Mobile (1:1 `EmbeddedBotChatView` / `BotChatStreamView`, `EmbeddedGroupChatView`, including Tablet split view and Project-embedded chats).
2. **No automatic jump-up on tall streaming replies**: Remove automatic `turn-top-anchor` hijacking on Desktop so opening or following a live streaming turn stays calmly pinned at the bottom until the user scrolls up.
3. **Preserve explicit navigation jumps and user control**:
   - Explicit jumps (Desktop Library / `⌘K` search / `BotFindBar` / `SpeechTtsBar` / `TurnNavRail`; Mobile `ChatNavigationSheet` / `MobileChatNavPill`) must still cancel initial bottom settlement and land accurately on their target.
   - Prepending older history (`Load older messages`) must never yank the viewport back to the bottom.
   - Any real manual upward scroll/drag (`wheel` up, touch drag, scrollbar drag, `ArrowUp`/`PageUp`/`Home` on Desktop; `onScrollBeginDrag` on Mobile) must immediately cancel pending initial settlement and unpin bottom-follow so the app never fights the reader.
4. **Survive async height growth and cache-to-live hydration**:
   - Async images, Mermaid diagrams, Markdown/table/code measurement, virtualizer row measurements, `turnChanges` / `controlActions` / error cards / inline attention cards, and cache-to-Relay tail updates must converge smoothly to the bottom while pinned.
   - Switching from `undefined -> firstSessionId` (first message in a fresh draft conversation) on Mobile must **not** remount `LegendList` (zero flash), while switching from one concrete session/entity to another concrete session/entity must cleanly reset `LegendList`.

## Design & Contracts

### 1. Desktop (`src/renderer/shared/execution/chat-scroll.ts` & Chat Views)

- **State Machine (`createChatScrollState`)**:
  - Remove automatic `turn-top-anchor` switching in `onUpdate`: when `pinnedToBottom` is `true` and `tailChanged` is `true`, always return `'follow-tail'` even when `streaming && replyExceedsViewport`.
  - Keep `isTurnTopAnchored()` returning `false` and `getTurnAnchorId()` returning `undefined` for API compatibility across consumers.
- **Controller (`createChatScrollController`)**:
  - **Initial-settle & viewport-shrink `ResizeObserver`**: Introduce `INITIAL_SETTLE_RESIZE_WINDOW_MS = 2000`. When `initial-settle` runs, set `initialSettleUntil = Date.now() + INITIAL_SETTLE_RESIZE_WINDOW_MS`, observe both the scroll container itself and all direct element children (covering `.transcript` even when `.cold-start-banner` is mounted as `firstElementChild`, and catching viewport height shrinks when `.entity-footer` grows with inline approval cards or composer height), and snap immediately via `scrollToBottomNow` whenever height grows during `initialSettleUntil` or the viewport shrinks while `isPinned()` (preserving smooth rAF `follow-tail` when `now <= streamingActiveUntil`).
  - **Extended bounded settle checks**: Keep sync + `2×rAF` + `[80, 180, 400]` ms checks during `initial-settle`, guarded by `token === settleToken && element === target && state.isPinned()`.
  - **Safe `pointerdown` interruption**: Ignore `pointerdown` clicks on transcript content or empty whitespace while loading; only treat `pointerdown` as a scroll interruption when the pointer hits the container's scrollbar gutter (`event.target === next && next.scrollHeight > next.clientHeight && event.clientX >= rect.right - 20`). Clear `initialSettleUntil = 0` immediately on manual upward `wheel`, `touchstart`, upward `keydown`, scrollbar `pointerdown`, `unpinForNavigation()`, or non-programmatic `scroll` beyond `thresholdPx`.
  - **Split-view scroll-element re-attach**: Inside `attach(next)`, if `pendingDecision === 'none'`, `hadPreviousElement`, `!state.isPendingInitial()`, and `state.isPinned()`, trigger `runDecision('initial-settle')` unconditionally (without gating on `scrollHeight > clientHeight`, since SolidJS `ref` callbacks run before children mount) so swapping between primary and split scroll containers stays anchored at the bottom.
- **Chat View Callers**:
  - `BotPage.tsx` & `EmbeddedBotChatPane.tsx`: include tail chrome markers (active failed-turn card ID, pending inline ask-user/attention state) in `tailKey` so late-arriving footer cards follow-tail while pinned; pass `undefined` for `sessionKey` when session ID is unresolved (`EmbeddedBotChatPane.tsx`, `EmbeddedGroupChatPane.tsx`).
  - Update `src/main/capabilities/product-catalog.ts` wording from `turn-top anchoring` to `bottom anchoring` (no capability/tool/permission schema change).

### 2. Mobile (`initialScrollBottom.ts`, `BotChatStreamView.tsx`, `EmbeddedBotChatView.tsx`, `useEmbeddedBotChatNavigation.ts`, `EmbeddedGroupChatView.tsx`)

- **Upgraded Initial Bottom Tracker (`apps/mobile/src/features/bots/initialScrollBottom.ts`)**:
  - Extend default settle window to `DEFAULT_SETTLE_WINDOW_MS = 1800` ms with early convergence once real scroll metrics show `distanceFromBottom <= 24px` and content height has been stable for `260ms`.
  - Add pure helper `estimateMobileMessageHeight(item)` to provide per-item size estimates to `LegendList`'s `getEstimatedItemSize` (factoring in role, text length, image/file attachments, A2UI blocks, and streaming rows) so initial `initialScrollIndex` and `scrollToEnd` land close to the real bottom on frame 0 instead of undershooting by 5–10x.
  - Add pure helper `createMobileChatListResetKeyTracker()` (or `resolveNextMobileChatListKey`) that returns a stable React `key` for `<LegendList>`:
    - Keeps the same key across `entityId:undefined -> entityId:firstSessionId` (zero flash on first send in a draft conversation);
    - Advances the key whenever `entityId` changes or a concrete `sessionId` switches to a different concrete `sessionId`, cleanly resetting `LegendList` scroll offset, `sizesKnown`, and `initialScrollIndex`.
  - Track real scroll metrics (`onScrollMetrics({ offsetY, contentHeight, viewportHeight }, nowMs)`), content-size changes (never stealing `pendingInitial` from `onTailUpdate` and ignoring content shrinks once landed), and tail updates (`onTailUpdate(sessionKey, displayCount, tailKey, { isNearBottom, nowMs })`):
    - Returns `'initial'` on first non-empty hydration of a session (opening the settle window);
    - Converges early (`settleUntilMs = 0`) once `distanceFromBottom <= 24px`, at least `550ms` (`MIN_INITIAL_SETTLE_CONVERGE_MS`, clearing `LegendList`'s internal 500ms `initialScroll` clamp) has elapsed since settle start, and content height has remained stable for `260ms`; cancels immediately on decisive upward iPad trackpad/wheel scroll (`offsetY` decreasing >40px and `distanceFromBottom > 72px` after the 550ms floor while content height is unchanged);
    - Uses `LegendList.scrollToEnd` on initial mount frames (`rAF`/`60ms`) to allocate tail containers, then uses the underlying native `ScrollView.scrollToEnd` on post-mount verify checkpoints and `onContentSizeChange` so ultra-tall single messages (> viewport height on narrow phone screens) land at exact native `contentSize` bottom without `LegendList`'s `scrollingTo` MVCP clamping them back upward;
    - Includes `initialSessionId` in `EmbeddedGroupChatView`'s `beginRouteInit(routeKey)` so route/deep-link switching between sessions of the same group chat always updates `sessionId` and resets the list cleanly;
    - Returns `'tail-append'` when `tailKey` changes on the same session (e.g., cache -> Relay sync returning newer messages, or live streaming row appending — **never** on older-history prepend where `tailKey` stays unchanged) while settling OR whenever `isNearBottom` is `true` (recovering cleanly even after an earlier drag in the same session), re-arming a short settle pulse (`600ms`) so newly synced tail messages always land cleanly at the bottom;
    - `needsCorrection(nowMs)` returns `true` during an active settle window when `distanceFromBottom > 24px` (or scroll metrics have not yet been reported), driving bounded retry checks without blind scrolling after true landing.
- **Decoupled Settle Timer Management (BOT & Group Chat)**:
  - Keep settle timers (`rafId` + `timeoutIds`) in a dedicated ref helper instead of returning their cleanup from a `useEffect` that depends on `messages.length`. Cancel timers **only** on `sessionScrollKey` change, `onUserDrag()`, `onLoadOlder()`, `onBeforeNavigate()`, or component unmount.
  - Wire `displayCount` and `tailKey` (including live streaming row identity, active failed run ID, and inline attention IDs) into both `initialScrollIndex` and the initial bottom tracker across `EmbeddedBotChatView` / `BotChatStreamView` and `EmbeddedGroupChatView`.
  - Pass `key={listInstanceKey}` and `getEstimatedItemSize` to `<LegendList>` in both `BotChatStreamView.tsx` and `EmbeddedGroupChatView.tsx`.

## Failure Handling & Safety Invariants

- **No infinite scroll loops**: Every settle pulse has a hard wall-clock deadline (`1800ms` initial, `600ms` tail-append) and stops immediately on early convergence (`distanceFromBottom <= 24px`) or any user drag/scroll interruption.
- **No false jumps when loading older history**: Prepending older pages changes `count` without changing `tailKey` and explicitly calls `onLoadOlder()`, cancelling any remaining settle window.
- **No remount flash on first message**: `LegendList` `key` stays stable across `undefined -> sessionId` binding during first-message creation.
- **No protocol or storage changes**: Purely client-side scroll/layout orchestration; fully compatible with local and remote hosts.

## Acceptance Criteria

1. **Desktop unit & renderer tests**:
   - Opening/switching sessions settles to bottom across empty -> populated hydration and survives post-`180ms` height growth via `ResizeObserver` during the initial settle window (including when `.cold-start-banner` precedes `.transcript`).
   - Tall streaming replies stay calmly pinned via `'follow-tail'` instead of jumping up to `'turn-top-anchor'`, and still yield immediately when the user scrolls up.
   - Clicking inside transcript content (`pointerdown` outside scrollbar gutter) does not cancel `pendingInitial`, while scrollbar drag, upward `wheel`, `touchstart`, and `ArrowUp`/`PageUp`/`Home` immediately cancel settlement.
   - Re-attaching `scrollController` to a fresh DOM container (split-pane toggle) while pinned re-settles to the bottom.
2. **Mobile unit & wiring tests**:
   - Cache-to-Relay tail updates within `180ms` or after `450ms` never cancel pending settle timers and re-pin cleanly to the new tail, while prepending older history (`tailKey` unchanged) never jumps.
   - `estimateMobileMessageHeight` produces realistic bounded heights for short/long text, attachments, and A2UI cards.
   - `resolveNextMobileChatListKey` preserves key across `undefined -> firstSession` and rotates key on concrete session switch or entity switch.
   - Both `BotChatStreamView` and `EmbeddedGroupChatView` wire `listInstanceKey`, `displayMessages`-based `initialScrollIndex`, `getEstimatedItemSize`, and non-cancelling settle timers.
3. **Repository checks**:
   - `pnpm check` (lint, typecheck, system-skills, unit tests, renderer UI tests) and `pnpm test:mobile` pass with zero errors.
