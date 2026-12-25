# Group Chat Simplified Routing & BOT-to-BOT `@Mention` Relay

## Overview

TideHand's native Multi-BOT Group Chats use a single calm, predictable routing model with zero redundant dispatch toggles:

1. **Always-Answered Default Routing & Parallel Replies**:
   - Messages without an explicit `@mention` (and not replying to a specific BOT message) always route deterministically to the **Lead BOT** (falling back to the first eligible active member when Lead is archived or unauthorized).
   - Multi-member triggers (`@A @B`, `@all`) always dispatch **in parallel** so members produce independent answers quickly.
2. **Default-On BOT-to-BOT `@Mention` Relay (`allowHandoff: true`, `maxHops: 4`)**:
   - Enabled by default on new groups (and smoothly upgraded once for existing legacy groups via `host_migrations` key `group-bot-mentions-v1`, while preserving subsequent explicit user opt-outs).
   - When a BOT mentions another eligible group member via `@Teammate` in its settled reply text, TideHand automatically wakes the mentioned teammate(s) in parallel (bounded by `maxHops`, configurable `2..5`, default `4`, hard ceiling `5`).
   - **Same-round return synthesis (`A → B → A`)** is supported so a specialist can return results to the requesting BOT for final synthesis, guarded by both the round `maxHops` cap and a per-BOT limit of **2 turns per round** plus active-run deduplication.

## Anti-False-Positive & Safety Invariants

1. **Markdown & URL Noise Stripping (`parseBotReplyMentions`)**:
   - Before scanning a BOT's reply for `@Name` or `@[Name](bot:<id>)`, the parser strips fenced code blocks (` ``` ` / `~~~`, including list-indented fences), inline code spans (`` `...` ``), Markdown blockquote lines (`> ...`), Markdown link destinations (including titled links `](url "title")`), bare/autolinked HTTP(S) URLs, path/escaped prefixes (`/@`, `\@`), scoped package names (`@Scope/pkg`), and email prefixes (`foo@bar`).
   - `@all` / `@everyone` / `@所有人` / `@全体` in assistant replies are ignored (reserved strictly for human messages).
   - Self-mentions and ambiguous colliding member names are ignored rather than guessing.
2. **Prior-Hop Visibility & Prompt Cache Stability**:
   - Woken BOTs run with `includePriorRoundHops: true`, receiving both the original user request and all settled prior-hop BOT replies from the same `roundId` in `<group_transcript>`.
   - Concise `@mention` collaboration guidance lives in the `context` tier of `assembleGroupSystemContext`, and `groupChats.save` bumps session epochs whenever `allowHandoff` or `maxHops` changes.
3. **Transaction Safety & Atomic Cancellation**:
   - Settled BOT replies and delivery cursors commit before next-hop wakeup runs post-commit (`store.afterCommit`) inside strict per-target and outer `try/catch` isolation so partial multi-target start failures still commit all started runs onto `GroupRound` and never leave uncancellable orphan runs.
   - `groupChats.cancelRound` atomically sets `round.cancelled = true` before cancelling active runs; failed, cancelled, or `NO_REPLY` turns never wake next hops.
4. **Per-Hop ACL & Quota Re-Verification**:
   - Every BOT-to-BOT wakeup re-verifies Confused-Deputy ACL (`eligibleMembersForPrincipal(groupChat, callerPolicy, true)`) so non-owners can never indirectly wake unauthorized private BOTs.
   - Non-owner daily token / monthly USD quotas (including unsettled usage from the settled hop) are re-verified before dispatching next hops; exceeding quota or `maxHops` emits `systemEvent: 'round_capped'` once (never colliding with Project Auto-Rollover's `systemEvent: 'handoff'`).
5. **Backward-Compatible Data & RPC Contracts**:
   - Existing `GroupChat` fields (`defaultResponder`, `dispatchMode`, `allowHandoff`, `maxHops`) and `GroupMessage.routingMeta` (`reason: 'handoff'`, `fromBotId`, `hopIndex`, `maxHops`) remain wire-compatible with zero breaking remote protocol changes; `GroupRound` adds `botTurnCounts?: Record<string, number>` and preserves chronological `visitedBotIds` for live step trails.

## Calm UI (Desktop & Mobile)

- **Settings & Creation**: Desktop `GroupCreateModal` / `GroupInspector` and Mobile `GroupCreateModal` / `GroupInspectorModal` remove the legacy "When nobody is `@mentioned`" and "Turn order" controls, exposing only a single compact **Allow BOTs to `@mention` each other** toggle (default ON) paired with a **Max steps** selector (`2..5`, default `4`).
- **Message Attribution & Live Progress**: Settled relayed replies show a single-line L1 attribution (`Mentioned by @BotA · Step 2/4`), and active multi-step relays show a frameless L1 step trail (`Bot A ✓ → Bot B ✓ → Bot A …` + `Stop`).

## Acceptance Criteria

- Unmentioned user messages always route to Lead; multi-member `@mentions` always dispatch in parallel.
- BOT reply `@BotB` wakes `BotB` with prior-hop context; `@BotB @BotC` wakes both in parallel within step budget; `A → B → A` return synthesis works once while blocking a 3rd turn for `A` in the same round.
- Code blocks, inline code, blockquotes, link URLs, emails, `@all`, self-mentions, and ambiguous names in BOT replies never trigger wakeups.
- Legacy group migration runs once via `host_migrations` (`group-bot-mentions-v1`) and preserves subsequent manual `allowHandoff: false` opt-outs.
- Per-hop ACL, non-owner quota, atomic `cancelRound`, post-commit error isolation, and single-hop retry invariants all hold.
- All repo checks (`pnpm check`, `pnpm test:mobile`, `pnpm build:desktop`) pass.
