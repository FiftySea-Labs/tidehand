# Mobile Real-Time Message Sync & Interactive Action Stream Takeover

## Background

Users reported two closely related real-time sync failures on TideHand Mobile (reproduced on Android and affecting iOS identically because all defective layers are platform-agnostic):

1. **Initiative / Proactive action buttons (`proactive.feedbackAction`)**: Tapping a proposal button on an Initiative card immediately updates the card to `Handled` with a checkmark via local component state, yet neither the submitted prompt nor the BOT's streaming or final reply appears in the conversation until the user exits and re-enters the chat or app.
2. **Cross-device Desktop-to-Mobile messages (`conversations.send`)**: Sending a message from the Desktop host does not appear in real time on a Mobile client viewing the same BOT conversation; the user must exit and re-enter the chat to see the turn.

Root-cause investigation identified three compounding gaps across the Host event pipeline, interactive action handlers, and Mobile session subscription recovery:

1. **Host missing session-change broadcasts on new messages and run start/resume**:
   - Unlike Group Chats (`src/main/domains/group-chats.ts`), which invoke `onGroupChanged` on every send and message mutation, 1:1 BOT `submit()` (`src/main/domains/bots.ts` — serving Desktop `conversations.send`, retries, `proactive.feedbackAction`, `followUps.respond`, and `ask_user` direct replies) and `conversations.editAndResend` never invoke `onSessionChanged`.
   - `runtime.onEvent` in `src/main/core/host.ts` only invokes `remoteEventBus.emitBotSessionsChanged(...)` on `steer_injected` and `settled`, never on `queued`, `preparing`, `started`, or `resumed`. Although Mobile's `sessions.changed` handler in `RemoteAppContext.tsx` already detects `running`/`awaiting` sessions and hydrates active run streams via the composite BOT session-open RPC, the Host never sends `sessions.changed` while a turn is in flight.
2. **Interactive action handlers drop `runId` / stream subscriptions**:
   - `sendProactiveFeedbackAction` (`apps/mobile/src/context/remote-app/useGovernanceAndInboxActions.ts`) discards the `{ runId, sessionId, messageId }` returned by `proactive.feedbackAction`, and `src/main/remote/gateway.ts` omits `proactive.feedbackAction` from its `delta-sync-v1` implicit `run:<runId>` auto-subscription list.
   - `attention.respond` (for runs started on Desktop or by background automation), `remote.switchOfferRespond`, and `followUps.respond` have partial or missing run-target registration, `run:<runId>` subscription, or immediate page refresh on Mobile.
3. **Mobile subscription & foreground/reconnect recovery gaps (explaining why even `settled` turns can be missed)**:
   - `hydrateActiveHostFull` (`apps/mobile/src/context/RemoteAppContext.tsx`) does not include currently viewed `bot:<botId>:sessions` / `group:<groupId>:sessions` in `initialTopics`, relying solely on `commitHostSnapshotAndOpenFirstBot` succeeding after `remote.syncSnapshot`.
   - `foregroundCatchUpRef` returns early when `trackedIds.length === 0`, skipping active-view transcript refresh and subscription restoration when returning from background (especially common on Android over cellular/VPN).
   - Cold-start route initialization in `apps/mobile/app/bots/[botId]/index.tsx` calls `sessionGuard.markInitSettled` even when `loadBotConversation` ran before `chatCtrl` was online and returned a cached session ID.
   - `event-bus.ts` (`subscribeIfRoom`) enforces `MAX_TOPICS_PER_DEVICE = 32` while Mobile never unsubscribes `bot:*:sessions` / `group:*:sessions` on navigation; once full with session topics, `subscribeIfRoom` only evicts terminal `run:*` topics and silently drops newly opened BOT subscriptions.

## Design & Contracts

### 1. Host Real-Time Broadcast & Gateway Auto-Subscription

- **BOT domain session mutation hooks (`src/main/domains/bots.ts`, `src/main/domains/proactive/feedback-actions.ts`, `src/main/domains/proactive.ts`)**:
  - Invoke `extras?.onSessionChanged?.(botId, sessionId)` immediately after committing transactions in `submit()` (including `ask_user` direct replies, new sends, retries, `proactive.feedbackAction` `act`, and `followUps.respond`), `conversations.editAndResend`, `conversations.deleteMessage`, and `conversations.rewindCommit`.
  - Pass `onSessionChanged` into `handleProactiveFeedbackAction` so `dismiss` / `throttle` / `pause` block-state updates also notify connected peers without waiting for a manual refresh.
- **Runtime lifecycle session broadcasts (`src/main/core/host.ts`, `src/main/core/host/remote-domain-hooks.ts`)**:
  - Branch `run.request.trigger === 'group_message'` at the outer level in `runtime.onEvent` so group-chat member runs never fall through into the 1:1 BOT broadcast branch (preventing `groupSessionId` leakage on `bot:*:sessions` topics), and emit `remoteEventBus.emitGroupSessionsChanged(...)` across group run lifecycle transitions (`queued`, `preparing`, `started`, `resumed`, `steer_injected`, `settled`).
  - For 1:1 BOT runs (`executor.kind === 'bot'`, `trigger !== 'group_message'`, `!target.groupChatId`, `!isInternalProactiveReflectionRun(run)`), emit `remoteEventBus.emitBotSessionsChanged(run.request.executor.id, run.request.target.sessionId)` on `queued`, `preparing`, `started`, and `resumed` in addition to `steer_injected` and `settled`.
  - Rely on `RemoteEventBus`'s existing `150ms` `SESSIONS_COALESCE_MS` coalescing window per `(device, bot:<botId>:sessions)` so `submit()` + `queued` + `preparing` + `started` collapse into a single outbound `sessions.changed` event.
- **Gateway implicit auto-subscriptions (`src/main/remote/gateway.ts`)**:
  - Add `'proactive.feedbackAction'` and `'attention.respond'` to the `delta-sync-v1` auto-subscription block, and ensure `'followUps.respond'` and `'remote.switchOfferRespond'` also include `bot:<botId>:sessions`.
  - For `'proactive.feedbackAction'`, auto-subscribe `run:<runId>` (via `extractRunTopicsFromResult`) and `bot:<botId>:sessions` (from input/result).
  - For `'attention.respond'`, look up the target `attention_requests` record and its `Run` in `deps.store` (using ACL-authorized `resolveRunAccess` / existing authorization) without altering the `attention.respond` return contract `{ id, version }`:
    - For blocking approvals/inputs, auto-subscribe `run:<runId>` and its `bot:<botId>:sessions` or `group:<groupChatId>:sessions` topic.
    - For non-blocking `ask_user` inputs (`kind === 'input' && details.nonBlocking === true`), skip subscribing to the already-terminal originating `run:<runId>` and only subscribe to the target `bot:<botId>:sessions` topic (falling back to `details.rootBotId` for delegated child runs).
  - Pass every computed `autoTopics` list through `aclEnforcer.authorizeTopic(policy, topic)` before calling `eventBus.subscribeIfRoom(...)` as defense-in-depth.
- **Event bus topic-cap eviction & ACL fail-closed (`src/main/remote/event-bus.ts`)**:
  - Refresh insertion order (LRU recency) when `subscribe` or `subscribeIfRoom` touches an already-subscribed topic.
  - Share the same slot-eviction policy across both explicit `subscribe()` and implicit `subscribeIfRoom()` when reaching `MAX_TOPICS_PER_DEVICE` (32): first evict the oldest terminal `run:*` topic (not in the incoming batch), then evict the oldest `bot:*:sessions` or `group:*:sessions` topic (not in the incoming batch). Active non-terminal `run:*` topics and core global topics (`host:status`, `attention:inbox`, `flows:overview`) are never evicted; explicit `subscribe()` only throws `SUBSCRIPTION_LIMIT_EXCEEDED` atomically when insufficient evictable slots exist.
  - In `emitBotSessionsChanged`, when a non-owner device receives an update carrying a `sessionId` and a backing store is present, fail closed if `bot_sessions` lookup returns `undefined` so unknown/cross-scope session IDs are never leaked.

### 2. Mobile Interactive Action Stream Takeover

- **Initiative feedback action (`apps/mobile/src/context/remote-app/useGovernanceAndInboxActions.ts`, `RemoteAppContext.tsx`)**:
  - `sendProactiveFeedbackAction` keeps its `Promise<void>` return contract while capturing the RPC response (`{ ok?: boolean; action?: string; sessionId?: string; messageId?: string; runId?: string }`) internally.
  - When `input.action === 'act'` succeeds with `runId` (and resolved `sessionId = res.sessionId ?? input.sessionId`), Mobile clears any session `failedRun`, registers `runTarget` (`{ kind: 'bot', botId: input.botId, sessionId }`), seeds an initial `running` entry in both `chatCtrl` and `useRunStreamStore`, subscribes `['run:' + runId, 'bot:' + input.botId + ':sessions']`, and triggers a lightweight `refreshBotSessionPage` (`chatCtrl.loadPage`) refresh so the submitted prompt bubble and `acted` block state render immediately without mutating `activeBotSessionRef`.
- **Attention approval/input response (`apps/mobile/src/context/remote-app/useHostLifecycleActions.ts`)**:
  - Before/after `attCtrl.respond(...)`, capture the local `MobileAttentionItem` metadata (`runId`, `botId`/`sessionId`, or `groupChatId`/`groupSessionId` together with speaker `botId` and `groupRoundId`).
  - For non-blocking `ask_user` inputs (`kind === 'input' && details.nonBlocking === true`), on `decision === 'allow'` subscribe `bot:<botId>:sessions` and trigger a lightweight session page refresh.
  - For blocking approvals and inputs, on **both** `decision === 'allow'` and `decision === 'deny'` (since denied tool approvals still return `TOOL_APPROVAL_DENIED` to the model to continue or settle), register the BOT or Group run target (preserving group speaker `botId` and `roundId`), seed/subscribe `run:<runId>`, call `chatCtrl.catchUpRun(runId)`, and consume its returned snapshot through `reconcileCaughtTerminalRun` whenever the run already reached a terminal state before subscription attached.
- **Model switch offer response (`apps/mobile/src/context/remote-app/useHostLifecycleActions.ts`)**:
  - Capture the RPC result of `attCtrl.respondSwitchOffer(params)`. When `params.accept === true` returns a `runId` and `sessionId` (or `botId`), clear `failedRun`, register `runTarget`, seed `chatCtrl` + `activeRuns[runId]`, subscribe `run:<runId>` + `bot:<botId>:sessions`, and trigger a lightweight page refresh.
- **Follow-up response (`apps/mobile/src/context/remote-app/useBotMemoryAndFollowUpActions.ts`)**:
  - After `followUps.respond` returns `runId`, seed `chatCtrl` + `activeRuns[runId]` (in addition to `registerRunTarget` and `rpc.subscribe`) and trigger a lightweight `refreshBotSessionPage(botId, targetSessionId)` refresh so answering from Unified Inbox never overwrites `activeBotSessionRef` for another active conversation of that BOT.
- **Fast-settle / stale-running self-healing (`apps/mobile/src/context/remote-app/hostTopicHandlers.ts`)**:
  - In `handleBotSessionsChangedTopicEvent`, whenever `conversations.list` reports a session is no longer `running`/`awaiting` while local `activeRunsBySession[sid]` still holds an active `runId`, run `chatCtrl.catchUpRun(runId)` and invoke `reconcileCaughtTerminalRun` if confirmed terminal so fast-settled or fast-failed runs (including legacy hosts without `delta-sync-v1`) never leave permanent stuck `running` bubbles.

### 3. Mobile Reconnect, Foreground & Cold-Start Self-Healing

- **Active view session registry (`apps/mobile/src/context/remote-app/hydrateHostSnapshot.ts`)**:
  - Extend the per-entity view stack registry with `registerActiveGroupViewSession` / `getSubscribedGroupSessionsSnapshot` alongside `registerActiveBotViewSession` / `getSubscribedBotSessionsSnapshot`.
- **Reconnect `initialTopics` (`apps/mobile/src/context/RemoteAppContext.tsx`)**:
  - Include all actively viewed `bot:<botId>:sessions` and `group:<groupId>:sessions` topics in `initialTopics` during `hydrateActiveHostFull`, so session event subscriptions are restored immediately upon connection even if `remote.syncSnapshot` or the composite BOT session-open RPC transiently fails.
  - Also reload actively viewed group chat sessions on reconnect via `commitHostSnapshotAndOpenFirstBot` / post-snapshot reconciliation.
- **Foreground catch-up (`apps/mobile/src/context/RemoteAppContext.tsx`)**:
  - On `AppState -> active` (`foregroundCatchUpRef`), in addition to catching up tracked `activeRuns`, re-subscribe and refresh actively viewed BOT sessions (via `loadBotConversation` with ETag and active-run hydration) and actively viewed Group sessions so returning from background with a still-open socket reconciles any missed Desktop turns or silently dropped subscriptions.
- **Cold-start route init guard (`apps/mobile/app/bots/[botId]/index.tsx`, `apps/mobile/src/context/RemoteAppContext.tsx`)**:
  - Distinguish cached-offline fallback from a live host load when `loadBotConversation` runs while `!chatCtrlRef.current`: do not lock `sessionGuard.markInitSettled` on an offline cache fallback, and re-run initialization once `connectionState.kind === 'online'` if not yet live-loaded.

## Impact & Failure Handling

- **Backwards compatibility**: Zero database schema changes, zero breaking RPC contract changes, and full compatibility with older hosts (missing `proactive.feedbackAction` `runId` gracefully falls back to session reload; older hosts without `delta-sync-v1` still receive explicit `rpc.subscribe`).
- **ACL & privacy preservation**: All new `emitBotSessionsChanged` emissions pass through `RemoteEventBus`'s existing per-device ACL checks (`isBotReadable`, `canAccessSession`); internal proactive reflection runs are excluded.
- **Traffic & coalescing bounds**: `RemoteEventBus` coalesces rapid `emitBotSessionsChanged` calls within `150ms`; foreground catch-up uses the existing composite BOT session-open RPC with ETag (`ifNoneMatch`) when messages are already cached in memory so unchanged sessions return lightweight 304 payloads.
- **No System Skills / Product Catalog changes required**: Internal real-time synchronization reliability fix; no user-facing tools, settings, permissions, or workflows are added or renamed.

## Acceptance Criteria

1. **Host unit tests**:
   - `bots.submit()` (Desktop `conversations.send`, `conversations.retry`, `ask_user` direct reply, `proactive.feedbackAction` `act`, `followUps.respond`) and `conversations.editAndResend` invoke `onSessionChanged(botId, sessionId)`.
   - `proactive.feedbackAction` (`dismiss` / `throttle` / `pause`) invokes `onSessionChanged`.
   - `host.ts` / `runtime.onEvent` emits `emitBotSessionsChanged` on `queued` / `preparing` / `started` / `resumed` / `settled` for 1:1 BOT runs, skips internal proactive reflection runs, and never routes `group_message` runs into `bot:*:sessions` (while fail-closed ACL prevents non-owners from receiving unknown session IDs).
   - `gateway.ts` auto-subscribes ACL-authorized topics on `proactive.feedbackAction`, `attention.respond` (skipping terminal `run:*` for non-blocking `ask_user`), `followUps.respond`, and `remote.switchOfferRespond`, never auto-subscribing unauthorized topics for non-owners.
   - `event-bus.ts` evicts the oldest terminal `run:*` then oldest idle `bot:*:sessions` / `group:*:sessions` topic in both `subscribe()` and `subscribeIfRoom()` when at `MAX_TOPICS_PER_DEVICE`, while never evicting active `run:*` or core global topics.
2. **Mobile unit tests**:
   - `sendProactiveFeedbackAction` (`action: 'act'`) registers `runTarget`, seeds `activeRuns`, subscribes `run:<runId>` + `bot:<botId>:sessions`, and refreshes the session page.
   - `respondHostAttention` (both `allow` with fast terminal catch-up reconciliation and `deny` resuming a blocking run, plus group speaker metadata) and `respondSwitchOffer` take over streaming runs started outside Mobile without getting stuck in `running`.
   - `handleBotSessionsChangedTopicEvent` self-heals a locally stuck optimistic `running` stream when the host reports the session is no longer running.
   - `initialTopics` includes actively viewed `bot:*:sessions` and `group:*:sessions`; `runForegroundSessionCatchUp` refreshes actively viewed BOT and Group sessions even when `trackedIds.length === 0`.
   - Cold-start route init does not permanently settle on an offline cache fallback.
3. **Full verification**: `pnpm check`, `pnpm test:mobile`, and relevant Host/Remote test suites pass with zero errors.
