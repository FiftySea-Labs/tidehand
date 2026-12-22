# P1-5: Group Chat Controlled Sequential Handoff

## Overview

This document specifies controlled sequential handoff for TideHand's native Multi-BOT Group Chats, combining two complementary, strictly bounded collaboration modes without introducing any breaking remote protocol changes:

1. **Mode A — Deterministic Sequential Pipeline (`dispatchMode: 'sequential'`)**:
   - Multi-member group triggers (`@all`, `@A @B @C`, per-message `dispatchMode: 'sequential'`, or Project `dispatch_group` quick actions with `dispatchMode: 'sequential'`) execute members one by one in deterministic order rather than in parallel.
   - Each subsequent hop receives both the original user request and all settled prior-hop BOT replies from the same `roundId` so later specialists build on, critique, or synthesize earlier members' perspectives.
2. **Mode B — Bounded `group_handoff` Tool (`allowHandoff: true`)**:
   - When a group enables `allowHandoff`, member BOTs inside an active `group_message` run receive the `L0_auto` builtin tool `group_handoff({ targetBotId, note? })` (only when `hopCount < maxHops` and unvisited eligible members remain).
   - Free-text `@Name` mentions in assistant output are never auto-parsed for handoffs, preventing accidental ping-pong loops and prompt-injection bounce chains.

## Data Contracts (Backward-Compatible)

- **`GroupChat`**:
  - `allowHandoff: boolean` (existing; controls Mode B `group_handoff` tool availability).
  - `dispatchMode?: 'parallel' | 'sequential'` (default `'parallel'`).
  - `maxHops?: number` (clamped integer `1..5`, default `4`).
- **`GroupRound`**:
  - `dispatchMode?: 'parallel' | 'sequential'`
  - `pendingBotIds?: string[]`
  - `visitedBotIds?: string[]`
  - `maxHops?: number`
  - `cancelled?: boolean`
  - `handoffNote?: string`
- **`GroupMessage.routingMeta`**:
  - Extends existing `{ reason: GroupRoutingReason, fromBotId?: string, confidence?: number }` with optional `hopIndex?: number`, `maxHops?: number`, `handoffNote?: string`.
- **RPC Inputs (Zero New Remote Actions)**:
  - `groupChats.save` and `groupChats.createFromBot` accept optional `dispatchMode`, `allowHandoff`, `maxHops`.
  - `groupChats.send` accepts optional per-message `dispatchMode?: 'parallel' | 'sequential'` override.
  - Project `ProjectQuickAction` (`kind: 'dispatch_group'`) accepts optional `dispatchMode?: 'parallel' | 'sequential'`.

## Safety Bounds & Audited Invariants

1. **Prior-Hop Visibility**: `selectGroupDeltaWindow` and `buildGroupHistoryTurns` support `includePriorRoundHops?: boolean`. Sequential hops set `triggerMessageId = prevHopMessage.id` with `includePriorRoundHops: true` while preserving the original user request text and attachments so Hop `k` reads both the user prompt and Hop `1..k-1` replies in the same `roundId`.
2. **No `systemEvent: 'handoff'` Collision**: `systemEvent: 'handoff'` remains strictly reserved for Project Auto-Rollover summaries. BOT-to-BOT handoffs attach `routingMeta: { reason: 'handoff', fromBotId, hopIndex, maxHops, handoffNote? }` to the BOT message, and reaching `maxHops` or quota exhaustion emits `systemEvent: 'round_capped'`.
3. **Transaction Safety in `settle()`**: Hop `k-1` commits its BOT reply and delivery cursor first; next-hop dispatch executes post-commit (`store.afterCommit`) inside strict `try/catch` error isolation so any next-hop dispatch error (archived/busy/ACL/quota) never rolls back Hop `k-1`'s persisted reply.
4. **Atomic Cancellation Race Guard**: `groupChats.cancelRound` atomically sets `round.cancelled = true` and `round.pendingBotIds = []` before cancelling active runs. `settle()` never dispatches a next hop unless `run.status === 'succeeded' && !silent && !round.cancelled`.
5. **Five-Point Security Validation for `group_handoff`**:
   - Group has `allowHandoff === true` and at most one handoff may be staged per hop.
   - `round.hopCount < maxHops` with hard ceiling `5`.
   - Strictly acyclic: `targetBotId !== currentBotId` and `!round.visitedBotIds.includes(targetBotId)`.
   - Per-hop Confused-Deputy ACL re-verification via `eligibleMembersForPrincipal(groupChat, callerPolicy, true)`.
   - Per-hop non-owner daily/monthly quota re-verification before dispatching the next hop; exceeding quota caps the round cleanly with `systemEvent: 'round_capped'`.
6. **Context Cache Stability**: Concise handoff guidance is placed in the `context` tier of `assembleGroupSystemContext` (never mutating `stable` identity/rules), and `groupChats.save` calls `bumpSessionEpochs` whenever `allowHandoff`, `dispatchMode`, or `maxHops` changes.
7. **Single-Hop Retry**: `groupChats.retry` on a failed Hop `k` preserves `fromBotId`, `hopIndex`, `maxHops`, `handoffNote`, `originalUserMessageId`, and `includePriorRoundHops`, retrying only that failed BOT without re-running Hop `1..k-1`.

## Calm UI (Desktop & Mobile)

- **Settings & Creation**: Desktop `GroupCreateModal` / `GroupInspector` and Mobile `GroupChatModals` expose a single compact Turn Order control (`Parallel` | `Sequential handoff`), a `Max hops` selector (`2..5`, using `SelectMenu` / chips, zero native `<select>`), and an `Allow BOT handoff` toggle.
- **Message Attribution**: Desktop `GroupTranscriptRow` and Mobile `GroupChatMessageRow` render single-line L1 dot-separated handoff attribution inside the author header (e.g., `Handed off from @BotA · Step 2/3`).
- **Live Sequential Progress**: While a sequential round is active, Desktop (`GroupChatPage` / `EmbeddedGroupChatPane`) and Mobile (`GroupLiveStreamFooter`) render a single frameless L1 step trail (`Bot A ✓ → Bot B … → Bot C` + `Stop` calling `groupChats.cancelRound`) with zero nested card boxes.

## Acceptance Criteria

- 3-BOT sequential pipeline (`@all`) runs Hop 1 → Hop 2 (sees Hop 1) → Hop 3 (sees Hop 1 & 2) with populated `routingMeta` and zero misuse of `systemEvent: 'handoff'`.
- `group_handoff` succeeds for authorized unvisited members, rejects self/cycles, caps at `maxHops` with `round_capped`, and rejects unauthorized non-owner target BOTs (`ACL_FORBIDDEN`) and over-quota non-owner principals.
- `cancelRound` mid-hop prevents Hop `k+1` dispatch cleanly.
- Next-hop dispatch failure never rolls back Hop `k-1`'s committed message.
- Single-hop retry preserves trigger context and re-runs only the failed hop.
- All repo gates (`typecheck`, `check:i18n`, `check:code-health`, `check:system-skills`, `check:test-hygiene`, Mobile `typecheck`, and targeted `tsx --test` suites) pass.
