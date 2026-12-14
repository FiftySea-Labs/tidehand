# Unanswered Turn Context Retention, Native-Session Recovery & Cross-Route Switch Handoff

## Background

Production forensics on desktop (`v0.1.13`) for a long-running 1:1 BOT conversation uncovered a high-impact UI-vs-context split alongside two closely coupled recovery and model-switching edge cases:

1. **Unanswered failed/cancelled user turns are silently dropped from BOT prompt history (`src/main/domains/bots/run-lifecycle.ts`)**:
   - In the incident session, a scheduled run (`seq=10`, `assistant`, `pi` harness) presented pending decisions to the user.
   - The user then submitted an interactive A2UI card (`seq=11`, `user`) and asked a new follow-up question (`seq=12`, `user`). Both turns ran on a direct ACP model selection and failed with `MODEL_TOOL_DENIED` (`output: false`), so neither wrote an `assistant` message to `messages`.
   - The user then switched the BOT back to the default model route (`pi` harness) and sent `"Continue"` (`seq=13`, `user`).
   - `run-lifecycle.ts` built `prior` using `message.role === 'assistant' || answered.has(message.id) || isAnsweredRunUser`. Because neither `seq=11` nor `seq=12` had a paired `assistant` reply, both persisted user messages were silently filtered out even though both remained visibly rendered in the chat transcript immediately above `"Continue"`.
   - `normalizeLeadingAssistantHistory()` then folded the remaining post-compaction assistant turns (`seq=6, 7, 10`) into `<prior_assistant_message>` ahead of `"Continue"` (`context.messages = 2`). The model saw only the earlier scheduled prompt followed by `"Continue"`, completely missed the latest user question, and silently overrode the user's card choice with its own default.

2. **Native-session warm resume drops trailing failed/cancelled turns (`src/main/models/dispatch.ts`, `claude.ts`, `codex.ts`, `antigravity.ts`, `opencode.ts`, `pi.ts`)**:
   - Stateful CLI harnesses (`claude`, `codex`, `antigravity`, `opencode`) and `pi` direct-SDK mode send only the latest user delta (`nonSystemMessages.slice(-1)` / post-last-assistant slice) when `wantOwned === true`.
   - If a prior turn failed before being committed to the native CLI session (e.g., network/auth/rate-limit/tool denial, or a failed one-shot `modelOverride` that never bumped `bot.version`), resuming the stale `OwnedSession` handle on the next `"继续"` turn would STILL omit the failed user turn even after `prepared.messages` retains it.

3. **Explicit owner switches from `direct` to `modelRoute` (or `route A → route B`) lose bounded history under `ask_on_cross_provider` (`src/main/domains/bots/run-lifecycle.ts`, `src/main/models/dispatch.ts`, `src/main/models/routes.ts`)**:
   - `run-lifecycle.ts` sets `explicitModelSwitch: true` only when `explicitSelection?.kind === 'direct'`, and `dispatch.ts` restricts `allowMetadataExplicitSwitch` to `selection.kind === 'direct'` so mid-route automatic fallbacks cannot bypass cross-provider handoff policy.
   - However, when an owner explicitly switches a BOT from a previously succeeded `direct` connection (e.g., `antigravity`) to a configured `modelRoute` (or back to the workspace default route) under `handoffPolicy === 'ask_on_cross_provider'` with `route.autoFallback === false`, `explicitSwitch` is `false` and `routeTrustedFallback` is `false`, making `preserveBoundedHistory = false`.
   - `assembleDispatchAttemptMessages()` then falls back to `buildHandoffMessages()` (`[system, latestInput]`), discarding prior conversation history on an intentional user-initiated model switch.

## Reference Architecture Assessment

- **Stateful multi-engine agent session recovery conventions**:
  - Mature multi-harness desktop agents persist user prompts and terminal failure outcomes in a single chronological host timeline and avoid silently omitting visible user turns when assembling recovery context.
  - When switching engines or recovering a potentially divergent native CLI session after a failed turn, starting a fresh native session and replaying bounded recent host history—while instructing the assistant to verify workspace/external state rather than assuming prior actions completed—eliminates native-session drift without mutating the durable UI transcript.
- **Open-Source Harness & Wire-Protocol Conventions (Pi / Claude Agent SDK / Anthropic & OpenAI APIs)**:
  - Host conversation transcripts record every persisted user turn in chronological order so the model's view matches the visible conversation stream.
  - Strict alternating-role APIs (Anthropic Messages, MiniMax Anthropic, Gemini) reject or mis-scope adjacent `user` turns unless separated or coalesced; pairing each terminal unanswered (`failed` / `interrupted` / `cancelled`) user turn with a concise, factual, non-fabricated runtime status bridge preserves both chronological clarity and strict `user`/`assistant` alternation across every protocol while preserving structured multimodal attachments and prompt-cache prefix stability.
- **TideHand Group Chats (`src/main/domains/group-chat-history.ts`)**:
  - Group chats already preserve unanswered user turns across failed BOT executions because each BOT's delivery cursor (`lastDeliveredSeq`) advances only on settled replies. Bringing 1:1 BOT sessions to parity eliminates the inconsistency between 1:1 and Group conversations.

## Requirements, Module Boundaries & Contracts

### 1. Retain Terminal Unanswered (`failed` / `cancelled`) User Turns with Factual Status Bridges

Extract a focused, pure domain helper module `src/main/domains/bots/unanswered-history.ts` consumed by `src/main/domains/bots/run-lifecycle.ts`.

- **Inclusion criteria for `prior` (`run-lifecycle.ts`)**:
  - Continue including all `assistant` messages and all answered `user` messages (`answered.has(message.id) || isAnsweredRunUser`) strictly before `ownMessage.seq` (or `<= attemptTime` when `ownMessage` is absent).
  - Additionally include an unanswered prior `user` message (`!sameRunCompanionIds.has(message.id)`, `!answered.has(message.id)`, `!isAnsweredRunUser`) **if and only if**:
    1. `message.runId` is a non-empty string that resolves via `store.get<Run>(STORE_TABLES.runs, message.runId)` to a **terminal unanswered run** whose `status` is `'failed'`, `'interrupted'`, or `'cancelled'`;
    2. It does not violate principal isolation: for `nonOwnerRun` or `isExternalGroupChannel`, require the prior run's resolved principal (`resolveRunPrincipalId(priorRun)`) to match the current run's principal (`resolveRunPrincipalId(run)`) so failed turns from another principal or owner never leak into a non-owner/channel run;
    3. It falls within the **bounded retention cap** of at most `MAX_RETAINED_UNANSWERED_RUNS = 5` most recent distinct terminal unanswered `runId`s (ordered by latest message `seq` after the active compaction boundary). Older unanswered runs beyond the 5 most recent are excluded automatically so repeated error loops (e.g., expired auth or transient network retries) cannot bloat context or drown out normal conversation.
  - **Explicitly excluded**:
    - Messages whose run is still non-terminal (`queued`, `preparing`, `dispatching`, `running`, `waiting_approval`, `waiting_input`) — prevents queued/concurrent overlapping turns from leaking into each other.
    - Orphaned user messages without a `runId` or with no corresponding record in `STORE_TABLES.runs` — preserves backward compatibility with unit tests and legacy fixtures that seed synthetic unlinked rows.
    - Messages in `sameRunCompanionIds` — preserves exact `conversations.retry` and `conversations.editAndResend` deduplication (since retried/edited turns reuse `messageId` and bind companion steers to the active `run.id`, `position.seq >= ownMessage.seq` and `sameRunCompanionIds` exclude them from `prior` automatically).

- **Logical ordering & retry re-binding (`unanswered-history.ts`, `bots.ts`)**:
  - Order `prior` stably by `(anchorSeq, roleOrder, message.seq)` (where answered `assistant` replies anchor to their `userMessageId` user turn) so a user message queued while an earlier turn was still running (`U1(1), U2_queued(2), A1(3)`) is emitted in true logical conversation order `[U1, A1, U2]` instead of mis-merging `U2` into `U1` or leaking `U1` across `buildHistorySince(floor = U2.seq)`.
  - In `buildCoalescedBotHistory()`, never coalesce an unanswered user message into an answered user entry (or vice versa), preserving strict `historyIdGroups` floor isolation.
  - In `bots.ts` (`conversations.retry`), re-bind both the retried user message (`messageId`) and any companion/steered user messages from the failed attempt to the new retried `run.id` so a retried turn that fails again stays grouped under its latest `runId` and cannot be mistaken for a failed turn while the retry is actively running.
- **Grouping & Synthetic Assistant Status Bridge (`unanswered-history.ts` + `run-lifecycle.ts`)**:
  - Keep `selectHistoryWithinBudget(prior, compaction, windowTokens, fixedTokens, maxMessages)` operating on the logically ordered `prior` array so compaction (`coveredUntilSeq`), token budgeting, and `maxMessages` apply uniformly to both answered and unanswered turns.
  - When converting `selectedHistory.history` into `coalescedHistory` (`PromptMessage[]`):
    - Consecutive unanswered `user` messages belonging to the **same** failed/cancelled `runId` (e.g., an initial user prompt plus a mid-run steered message on the same failed attempt) coalesce into a single `user` entry (preserving image attachments from all messages in that group).
    - Immediately after each unanswered `user` run group (before the next history entry or before `current`), emit **one** deterministic host-generated `assistant` bridge message:
      - When `priorRun.status === 'failed'`:

        ```text
        <tidehand_turn_status status="failed" code="MODEL_TOOL_DENIED">The previous attempt for this user message failed before producing a final reply. Verify workspace or external state before assuming whether any action took effect.</tidehand_turn_status>
        ```

        (Include `code="..."` only when `priorRun.error` matches `/^[A-Z][A-Z0-9_]{1,63}$/`; never interpolate raw `protocolMessage`, stack traces, or user/tool payloads into the bridge.)
      - When `priorRun.status === 'interrupted'`:

        ```text
        <tidehand_turn_status status="interrupted" code="EXECUTION_UNKNOWN">The previous attempt for this user message was interrupted before producing a final reply. Verify workspace or external state before assuming whether any action took effect.</tidehand_turn_status>
        ```
      - When `priorRun.status === 'cancelled'`:

        ```text
        <tidehand_turn_status status="cancelled">The previous attempt for this user message was stopped by the user before producing a final reply. Only resume or act on this stopped request if the user explicitly asks to continue it, and verify workspace or external state before assuming whether any action took effect.</tidehand_turn_status>
        ```

    - If a regular `assistant` message immediately follows a synthetic bridge in `selectedHistory.history`, coalesce or keep them clean: coalescing consecutive `assistant` entries (existing `prev.role === role` branch) naturally merges `<tidehand_turn_status ...>` followed by a later scheduled/proactive `assistant` message into one `assistant` turn while keeping `coalescedHistoryIdGroups` and `coalescedHistoryMaxSeqs` aligned!
    - **Strict 1:1 metadata alignment (`T4-DISP-02`)**:
      - Every emitted synthetic assistant bridge pushes the exact same `[...groupMessageIds]` into `coalescedHistoryIdGroups` and the same `groupMaxSeq` into `coalescedHistoryMaxSeqs` as its paired unanswered `user` entry.
      - Because `buildHistorySince()` checks `prior.length === groups.length` and filters by `seq >= floor`, a failed/cancelled pair is either retained intact or dropped intact, never leaving an orphaned bridge or misaligned index.
    - **No SQLite mutation**: Synthetic status bridges exist strictly in prompt assembly (`PreparedRun.messages`); `STORE_TABLES.messages`, `completedSeq`, and UI transcripts remain completely untouched.

### 2. Force Clean Native-Session Rebuild When Trailing Unanswered Turns Exist

- In `run-lifecycle.ts` / `unanswered-history.ts`:
  - Compute `lastCompletedInteractiveSeq` as the maximum user-anchor `seq` (`originalUser?.seq ?? message.seq`) among `messages` where `role === 'assistant' && typeof completedSeq === 'number'` (so a queued user message whose `seq` falls between `U1.seq` and `A1.seq` and subsequently fails is still strictly greater than `lastCompletedInteractiveSeq`; scheduled/proactive runs are `new_ephemeral` and do not set `completedSeq` or update `harness_sessions`).
  - Set `hasTrailingUnansweredTurns = true` in `prepared.metadata` whenever `selectedHistory.history` includes at least one unanswered failed/cancelled `user` message with `seq > lastCompletedInteractiveSeq`.
- In `src/main/models/dispatch.ts`:
  - Compute `const forceRecoveryRebuild = prepared.metadata?.hasTrailingUnansweredTurns === true;`.
  - Gate `wantOwned` with `!forceRecoveryRebuild` (in addition to `!forceFreshSession && !!preferred?.handle && ...`).
  - Effect across all harnesses:
    - On the recovery turn immediately following one or more failed/cancelled turns, `wantOwned` is `false`: TideHand starts a clean fresh native session and replays the full authoritative `prepared.messages` (including the failed user turn(s) and `<tidehand_turn_status>` bridge(s)) across `pi` (proxy and direct SDK), `claude`, `codex`, `antigravity`, and `opencode`.
    - Once the recovery turn succeeds, `settle()` writes a new `assistant` message with incremented `completedSeq` and `seq` above the failed turns, and `dispatch.ts` persists the new `OwnedSession` handle. On the very next turn, `hasTrailingUnansweredTurns` is `false` and warm `wantOwned = true` prefix caching resumes automatically.

### 3. Preserve Bounded History on Explicit Owner Cross-Route Switches (`direct → modelRoute` / `route A → route B`)

- In `src/main/domains/bots/run-lifecycle.ts`:
  - Preserve existing `explicitModelSwitch: true` for owner interactive 1:1 BOT turns when `explicitSelection?.kind === 'direct'`.
  - Additionally emit `explicitRouteSwitchEligible: true` for owner interactive 1:1 BOT turns (`isInteractiveBotMessage(run) && !nonOwnerRun && !isGroupChannel`) when `explicitSelection?.kind === 'modelRoute' || explicitSelection?.kind === 'providerRoute'`.
- In `src/main/models/dispatch.ts` & `src/main/models/routes.ts`:
  - Compute `explicitRouteEntrySwitch` in `dispatch.ts` as `true` when ALL of the following hold:
    1. `!isolatedPrincipalSession && !isUnattendedFailClosedRun(run)`
    2. `run.request.trigger !== 'memory_review' && run.request.trigger !== 'memory_curation' && run.request.trigger !== 'flow_retrospective'`
    3. `prepared.metadata?.explicitRouteSwitchEligible === true && !subagentFallbackToBase`
    4. `selection.kind === 'modelRoute' || selection.kind === 'providerRoute'`
    5. `previous !== undefined` AND the configured route changed relative to `previous`: `previous.routing?.id !== selection.routeId` (covers `direct → modelRoute`/`providerRoute`, where `previous.routing` is `undefined`, as well as `route A → route B`; within the same `providerRoute` pool, `sameProviderFallback` already handles same-provider history continuity).
    6. Never active under `handoffPolicy === 'strict_always_ask'`, synthetic role routes, or automatic routes.
  - Pass `explicitRouteEntrySwitch` explicitly ONLY on initial resolution (`preflight`, `snapshot`, and `latest()` when `attempted.size <= 1`) — never in shared `baseOptions` or `peekNextRouteCandidatePolicy()` (which always forces `explicitRouteEntrySwitch: false`):
    - In `routes.ts`, when `handoffPolicy !== 'strict_always_ask' && options.explicitRouteEntrySwitch && !isSyntheticRoleRoute && !route?.automatic && !(strategy === 'order' && !route?.autoFallback && primaryKey && candidate.key !== primaryKey) && candidate.key === picked`, do not mark that initial picked candidate as `needs_handoff`.
    - When an `order` route has `autoFallback: false` and its primary candidate is unavailable (auth failed, offline, quota exhausted, or disabled), the secondary candidate is NOT exempted and still requires `needs_handoff` approval and history restriction.
    - Non-picked fallback candidates in the route remain governed by normal `handoffPolicy` and `route.autoFallback` rules.
  - In `dispatch.ts`:
    - When `attempted.size === 1 && explicitRouteEntrySwitch && !requiredHandoffApproval && !isOrderFallbackPastPrimary && !snapshot.route?.automatic` (clean initial entry into the newly chosen route without fallback or handoff gating), include it in `preserveBoundedHistory`:

      ```ts
      const isInitialExplicitRouteSwitch = explicitRouteEntrySwitch && attempted.size === 1;
      const preserveBoundedHistory =
        switchedDestination &&
        (explicitSwitch || isInitialExplicitRouteSwitch || sameProviderFallback || routeTrustedFallback);
      ```
    - Pass `routeTrustedFallback: routeTrustedFallback || isInitialExplicitRouteSwitch` (or an explicit `preserveFullHandoffSystem` flag) into `assembleDispatchAttemptMessages()` so operational BOT system segments are preserved on the explicit route switch just like `direct` switches (`Item 1-1`).
    - On subsequent fallback candidates (`attempted.size > 1`), `isInitialExplicitRouteSwitch` is `false`, so automatic failover within the route continues to enforce `handoffPolicy` and `route.autoFallback` strictly.

## Failure Handling, Security Invariants & Impact

- **`strict_always_ask` remains completely fail-closed**:
  - `explicitRouteEntrySwitch` is ignored under `strict_always_ask`; cross-provider approval is still prompted and `buildBoundedHandoffMessages()` still falls back to minimal `[system, latestInput]` (`buildHandoffMessages`).
- **Mid-route automatic fallback isolation**:
  - Same-route runs (`previous.routing?.id === selection.routeId`) have `explicitRouteEntrySwitch === false`, and any 2nd candidate after failure (`attempted.size > 1`) has `isInitialExplicitRouteSwitch === false`, so automatic provider drift cannot bypass `ask_on_cross_provider`.
- **Cross-principal privacy & redaction**:
  - Unanswered failed/cancelled turns from another principal are never included in a non-owner or external channel run.
  - Synthetic status bridges carry only canonical error code identifiers (no raw error details, secrets, or tool arguments).
- **Retry / Edit-and-Resend / Compaction compatibility**:
  - `conversations.retry` reuses `messageId` (`ownMessage`), so the retried message is never duplicated into `prior`.
  - `conversations.editAndResend` truncates messages after `targetUser.seq` and binds steered predecessors to the active run (`sameRunCompanionIds`), keeping `r4-context-and-im-regressions.test.ts` green.
  - Compaction `coveredUntilSeq` cleanly trims compacted failed/cancelled messages.
  - Zero SQLite schema migrations; zero changes to wire APIs or System Skills / product help catalog (`pnpm check:system-skills` verified green).

## Acceptance Criteria

1. **Failed user turn retained on follow-up `"Continue"` (same model & after model switch)**:
   - When turn `U1` fails (`status === 'failed'`, no assistant message) and the user switches model (or stays on the same model) and sends `U2` (`"Continue"`), `prepared.messages` includes `U1`, followed by a `<tidehand_turn_status status="failed" ...>` assistant bridge, followed by `U2`, with strict `user`/`assistant` alternation and zero adjacent `user` turns.
2. **Multiple consecutive failed turns, retention cap, & steered companions**:
   - Two separate failed runs (`U1` from run A, `U2` from run B) each appear chronologically with their own status bridge; multiple user messages on the same failed run (initial + steered) coalesce into one user turn with one status bridge.
   - When more than `MAX_RETAINED_UNANSWERED_RUNS` (5) distinct failed/cancelled runs occur in a session, only the 5 most recent unanswered runs are retained in `prior` and older ones are dropped cleanly.
3. **Cancelled user turn retained with `status="cancelled"`**:
   - A user-stopped turn (`status === 'cancelled'`, no assistant reply) followed by model switch + follow-up retains the stopped message paired with `<tidehand_turn_status status="cancelled">`.
4. **Queued/in-flight runs excluded & `Retry` / `Edit & Resend` deduplicated**:
   - Non-terminal (`queued`/`running`) runs are never pulled into another run's `prior`; `conversations.retry` and `conversations.editAndResend` never duplicate the retried/edited user message into `prior`.
5. **1:1 `historyIdGroups` alignment (`T4-DISP-02`)**:
   - `coalescedHistory.length === historyIdGroups.length === historyMaxSeqs.length` holds with synthetic bridges present, and `buildHistorySince()` cleanly filters/retains failed pairs by `floor`.
6. **Native-session recovery rebuild on trailing unanswered turns**:
   - When `hasTrailingUnansweredTurns === true` on a stateful owned session (`claude`/`codex`/`antigravity`/`opencode`/`pi`), `dispatch()` sets `wantOwned = false` so the runtime receives full `prepared.messages` instead of `slice(-1)`; on the next turn after recovery succeeds, `hasTrailingUnansweredTurns` is `false` and `wantOwned = true` resumes.
7. **Explicit `direct → modelRoute` / `route A → route B` switch preserves bounded history**:
   - Under `ask_on_cross_provider` with `route.autoFallback === false`, switching an owner BOT from a succeeded `direct` connection A to a `modelRoute` starting on connection B succeeds without spurious `model_handoff` prompt and preserves bounded recent history (including full operational BOT system segments); meanwhile, mid-route fallback (`attempted.size > 1`) and `strict_always_ask` still enforce `needs_handoff` and history restriction.
8. **Principal isolation**:
   - Failed/cancelled turns from principal A (or owner) never leak into a non-owner/channel run for principal B.
9. **Verification suite**:
   - New targeted unit/integration tests covering AC 1–8 plus existing `src/main/domains/` and `src/main/models/` test suites, `pnpm typecheck`, `pnpm lint`, and `pnpm check:system-skills` all pass.
