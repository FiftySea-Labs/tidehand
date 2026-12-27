# Conversation Error Auto-Read and 6-State Status Indicator Polish

## Background & Problem

In conversation lists across Mobile (`SessionSwitcherModal`, `GroupInspectorModal`, `MobileProjectConversationsSheet`) and Desktop (`SessionPopover`, `GroupSessionPopover`, `ProjectConversationRow`), each conversation displays a single highest-priority state from the shared 6-state model (`awaiting > error > running > unread_done > draft > idle`).

Two UX defects occurred together when a conversation's latest turn failed or was interrupted:

1. **Stuck red indicator after opening the conversation**:
   - The host computes `hasRecentError` by comparing the failed/interrupted run's end timestamp against the caller's read cursor (`latestRun.endedAt > principalLastReadAt`).
   - Because a failed turn produces no new assistant reply message, `lastAssistantMessageAt` does not advance, so `hasUnreadMessage` and `unreadDone` remain `false`.
   - Both Mobile (`shouldAutoMarkSessionRead`) and Desktop (`resolveSessionUnreadFlag`) checked only `hasUnreadMessage` / `unreadDone` when deciding whether to invoke `conversations.markRead` / `groupChats.sessions.markRead` on view. Opening the failed conversation therefore never advanced `lastReadAt`, leaving the session permanently stuck in `state: 'error'` and under the `Needs you` filter until a later turn succeeded.
   - Mobile's optimistic `markRead` reducer also only transitioned `unread_done -> idle` and left `error` unchanged.
2. **Visual collision between `running` and `error`**:
   - Under TideHand's default Coral accent (`#c23e28`), `running` (`accent`) and `error` (`danger: #c52d28`) both rendered as nearly identical solid red dots (static on Mobile), making active runs and failed turns indistinguishable from one another and from unread notification dots.

## Expected Behavior

### 1. Automatic Read Acknowledgment for Viewed `error` Sessions

- Opening and viewing a focused conversation whose `runtimeSummary.state === 'error'` automatically calls `conversations.markRead` (1:1 BOT) or `groupChats.sessions.markRead` (Group Chat) on both Mobile (when foreground active and unlocked) and Desktop (when window visible and focused), advancing the caller's read cursor past the failed run and clearing the `error` state.
- Host session list projections emit optional `lastErrorAt` (`endedAt ?? createdAt`) whenever `hasRecentError` is true so offline/optimistic local watermarks advance past the error timestamp without relying on client wall-clock `Date.now()`.
- Mobile optimistic read updates use the shared `clearSessionRuntimeSummaryOnRead` helper to clear both `unread_done` and `error` (preserving `awaiting`, and downgrading `error -> running` if an active run is still executing in a Group Chat round).
- Entity unread reply counters (`bot.unreadCount`, `groupChat.unreadCount`) continue counting only unread assistant/bot replies (`hasUnreadSessionReply`), never `error`-only sessions.
- Manual "Mark as unread" suppression on Desktop remains unaffected.
- `awaiting` (pending approvals/inputs) is never cleared by reading; Unified Inbox `failed_bot_turn` triage items remain independently actionable.

### 2. Distinct, Accessible 6-State Visual Indicators

Across all 6 conversation list surfaces (Mobile BOT, Mobile Group, Mobile Project; Desktop BOT, Desktop Group, Desktop Project):

- **`error`**: Renders a semantic danger `alertCircle` icon (`14px` on Mobile, `xs` on Desktop) instead of a plain solid circle so failures are immediately distinct by shape and never mistaken for an unread red dot.
- **`running`**: Renders an `accent` dot centered inside a soft translucent halo ring (`accentWash`) with a calm breathing pulse animation (Reanimated on Mobile, CSS keyframes on Desktop; static dot-in-halo under Reduce Motion / ambient pause) so live runs remain unmistakably distinct from static dots even in screenshots or Coral theme.
- **`awaiting`**: Renders a `warning` dot paired with the compact `Needs you` badge.
- **`unread_done`**: Renders a `success` (emerald) dot.
- **`draft`**: Renders a muted edit/pencil icon.
- **`idle`**: Renders no status indicator.

## Acceptance Criteria

1. Opening a 1:1 BOT or Group Chat conversation whose latest run failed/interrupted (with no unread assistant reply) automatically triggers `markRead`, removes it from the `Needs you` filter, and clears its `error` indicator on both Mobile and Desktop.
2. Leaving a failed conversation unopened preserves its `error` indicator and `Needs you` count until viewed.
3. Optimistic local read on Mobile immediately clears `state: 'error'` and `lastError` / `lastErrorAt` without inflating `bot.unreadCount` or `groupChat.unreadCount`.
4. `error` rows render an `alertCircle` danger icon and `running` rows render a haloed pulsing accent dot (static under Reduce Motion) across BOT, Group Chat, and Project conversation lists on both platforms.
5. Unit tests cover `@tidehand/composer-kit`, host session list `lastErrorAt` + `markRead` clearing, Mobile `unreadSyncHelpers`, and Desktop `unread-suppression`.
