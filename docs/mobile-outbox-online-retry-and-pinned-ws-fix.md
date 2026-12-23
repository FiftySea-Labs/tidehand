# Mobile Online Outbox Auto-Retry, Lifecycle Flush Hardening & iOS Pinned WebSocket Send Error Reporting

## Background

During real-world iOS usage over 5G with a self-hosted SPKI-pinned relay, a user sent a BOT message while the top header showed the blue relay-connected indicator (`connectionState.kind === 'online' && route === 'relay'`). The sent message remained stuck beneath its bubble with `Waiting for connection… · Remove` (`等待连接恢复… · 移除`) for over a minute, and only flushed after the user left the app, disconnected, and triggered a full relay reconnect.

Forensic cross-checking of host logs and `apps/mobile/src/` identified the root causes:

1. **Single lifecycle flush trigger (`hydrateActiveHostFull` tail)**: `flushHostOutbox(hostId)` was only triggered automatically at the very end of `hydrateActiveHostFull` (`apps/mobile/src/context/RemoteAppContext.tsx`). When `sendBotMessage` or `steerOrQueueBotMessage` caught a transient error (such as a 20s `RPC_TIMEOUT` on a cellular hiccup) while the subsequent 5s `remote.hostSummary` liveness probe succeeded, the relay connection stayed `online` (blue dot) without reconnecting, and the newly enqueued `queued_offline` outbox entry was never flushed automatically. Similarly, transient failures inside `durableOutbox.flushHost` returned entries to `queued_offline` without scheduling any follow-up retry.
2. **Missing flush triggers on reused-connection foreground resume and manual refresh**:
   - When returning from background within `< 120s` and `probeAlive` succeeds, `ConnectionRecoveryController.onAppStateChange` reuses the existing socket without calling `hydrateActiveHostFull`; `runForegroundSessionCatchUp` refreshed active runs and viewed sessions but never flushed pending outbox entries.
   - Manual `refreshWorkspace` synced workspace snapshots without flushing pending outbox entries.
   - `hydrateActiveHostFull` invoked `flushHostOutboxRef.current?.(hostId)` outside a `try/finally` block and was launched fire-and-forget (`void hydrateActiveHostFull(...)`), so any mid-hydration error skipped the outbox flush while the header still displayed the online indicator.
3. **Misleading online copy and missing manual retry for `queued_offline` entries**:
   - `OutboxMessageStatus` unconditionally displayed `Waiting for connection…` (`等待连接恢复…`) and only exposed `Remove` (`移除`) for `queued_offline` entries, even when the host connection was already `online`.
   - `durableOutbox.retryEntry(id)` only accepted entries in `'failed'` status and ignored `'queued_offline'`, preventing an immediate manual retry while online.
4. **Silent send failures on iOS SPKI-pinned WebSocket**:
   - `TideHandPinnedTransportModule.swift`'s `handleWsSend` called `NWConnection.send(..., completion: .idempotent)`, silently discarding transport send errors instead of reporting them and closing the broken socket. Consequently, dead cellular sockets waited the full 20s `RPC_TIMEOUT` before triggering recovery.

## Requirements & Design

### 1. Online Outbox Auto-Retry Scheduler (`apps/mobile/src/features/bots/outboxFlushScheduler.ts`)

Introduce a pure, framework-free domain scheduler `createOutboxFlushScheduler`:

- **Backoff schedule**: `[2_000, 5_000, 10_000, 20_000]` ms (`OUTBOX_ONLINE_RETRY_BACKOFF_MS`), capped at `20_000` ms.
- **Inputs**:
  - `hasQueuedEntries(hostId)`: returns true when the host has any unaccepted `queued_offline` entry.
  - `canFlush(hostId)`: returns true when the active host has an attached controller and live RPC client.
  - `flushHost(hostId)`: invokes `flushHostOutbox(hostId)` and returns `{ sent, failed, deferred }` (or `undefined` when skipped).
- **State transitions**:
  - `notifyConnectionState(hostId, isOnline)`:
    - Switching host or leaving `online` clears any armed timer and resets backoff to step `0`.
    - Transitioning into `online` (or switching to a new online host) resets backoff to step `0` and immediately triggers a flush when `hasQueuedEntries(hostId) && canFlush(hostId)`.
  - `notifyOutboxChanged(hostId)`:
    - Ignores non-active hosts.
    - When `hasQueuedEntries(hostId)` becomes `false`, clears any armed timer and resets backoff to step `0`.
    - When `hasQueuedEntries(hostId)` is `true`, the host is online and send-ready, and no flush is currently in flight or timer already armed, arms a retry timer at the current backoff step (`2s` initially so transient hiccups or a parallel timeout liveness probe can settle cleanly without request storms).
  - **Post-flush continuation**:
    - When a flush finishes and `queued_offline` entries still remain while online and send-ready: if `result.sent > 0`, reset backoff to step `0`; otherwise advance backoff by 1 step (capped at `20s`) and arm the next timer.
    - When no queued entries remain or the host is no longer online/active, clear timers and reset backoff.
  - `triggerImmediateFlush(hostId)`: cancels any pending backoff timer, resets backoff to step `0`, and flushes immediately (used by manual retry, foreground catch-up, and manual workspace refresh).
  - `dispose()`: clears timers and prevents any post-unmount execution.

### 2. Lifecycle Flush Hardening (`useOutboxAutoFlush.ts`, `RemoteAppContext.tsx`, `activeRunSyncHelpers.ts`, `useHostLifecycleActions.ts`)

- Bind `createOutboxFlushScheduler` in a dedicated hook (`apps/mobile/src/context/remote-app/useOutboxAutoFlush.ts`) wired to `activeHost?.hostId`, `connectionState.kind === 'online'`, `durableOutbox.subscribe`, and `flushHostOutbox`.
- In `hydrateActiveHostFull` (`RemoteAppContext.tsx`), wrap post-setup hydration in `try { ... } finally { ... }` so `durableOutbox.loadHost(hostId)` and `flushHostOutboxRef.current?.(hostId)` execute even if snapshot or active-run catch-up throws (guarded by active host and live RPC match). Attach a non-empty catch handler on `void hydrateActiveHostFull(...)` in `useMultiHostPool.ts` to prevent unhandled rejections.
- Add optional `flushOutbox?: (hostId: string) => void` to `runForegroundSessionCatchUp` (`activeRunSyncHelpers.ts`) and wire it from `RemoteAppContext.tsx` so `< 120s` foreground resumes that reuse a healthy socket immediately flush queued outbox entries.
- Wire `flushHostOutboxRef` into `refreshWorkspace` (`useHostLifecycleActions.ts`) so manual refresh also triggers an immediate flush when connected.

### 3. Online Outbox Status Copy & Manual Retry (`durableOutbox.ts`, `OutboxMessageStatus.tsx`, `useBotChatSlashAndSend.ts`, `@tidehand/i18n`)

- Keep `durableOutbox.retryEntry(id)` strictly scoped to `'failed' -> 'queued_offline'` transitions (preserving `P1-4a` and attachment retry-cap semantics), and update `retryOutboxMessage` (`useBotConversationActions.ts`) to also accept unaccepted `'queued_offline'` entries and trigger an immediate flush through the scheduler when a live RPC (`getActiveRpc()`) is attached (preserving the exact `clientRequestId` for host-side idempotency).
- Add localized copy key `mobile.bots.outboxWaitingToRetry`:
  - `en`: `'Waiting to retry…'`
  - `zh-CN`: `'等待重试…'`
- Update `OutboxMessageStatus`:
  - Accept optional `isOnline?: boolean` (defaulting to `useHostSessionStore((s) => s.connectionState.kind === 'online')` so existing callers work without prop drilling and tests can override explicitly).
  - When `status === 'queued_offline'` and `isOnline` is `true`, display `Waiting to retry…` (`等待重试…`) and render an inline accent `Retry` (`重试`) action alongside `Remove` (`移除`) using the existing calm single-line editorial layout.
  - When `status === 'queued_offline'` and `isOnline` is `false`, preserve `Waiting for connection… · Remove` (`等待连接恢复… · 移除`).
- Update `useBotChatSlashAndSend.ts` toast notice for `steerOrQueueBotMessage`'s `queued_offline` fallback to reflect online vs. offline state consistently.

### 4. iOS SPKI-Pinned WebSocket Send Error Reporting (`TideHandPinnedTransportModule.swift` & `pinnedTransport.ts`)

- Extract an idempotent `closeManagedSocket(socketId:entry:code:reason:)` helper in `TideHandPinnedTransportModule.swift` shared by connect timeout, receive errors, state failures, viability loss, and send failures.
- Switch `handleWsSend` from `completion: .idempotent` to `.contentProcessed { [weak self] error in ... }`: when `NWConnection.send` reports a transport error on an open socket, emit `onWsError` and tear down via `closeManagedSocket(..., code: 1006, reason: msg)` so JS `relay-link.ts` immediately triggers reconnect recovery instead of waiting 20s for `RPC_TIMEOUT`.
- In `apps/mobile/src/transport/pinnedTransport.ts`, throw `new Error('WS_NOT_OPEN')` in `send()` when `readyState !== WS_OPEN` (matching standard `relay-link.ts` / WebSocket expectations) so callers never silently swallow writes onto a closed socket.

## Impact & Compatibility

- **OTA & native fingerprint note**: Improvements 1–3 are pure JS/TS. Improvement 4 modifies `apps/mobile/modules/tidehand-pinned-transport/ios/TideHandPinnedTransportModule.swift`, which is tracked in `apps/mobile/fingerprint.config.cjs` (`modules/tidehand-pinned-transport/ios`) and therefore rotates the iOS Expo `runtimeVersion` fingerprint on `main` (requiring a new iOS native/TestFlight build to receive the full bundle, whereas existing iOS binaries need either a native update or a JS-only cherry-pick against the prior fingerprint). Android's native fingerprint is unaffected.
- **No protocol or host changes**: Reuses existing `clientRequestId` idempotency on `conversations.send` and `runs.steerActive`.
- **No nested UI chrome**: Preserves TideHand's calm borderless L1 inline status row beneath user bubbles.

## Failure Handling & Acceptance Criteria

1. When `sendBotMessage` or `steerOrQueueBotMessage` hits a transient error (`RPC_TIMEOUT`, etc.) while the host remains `online`, the scheduler automatically retries with bounded exponential backoff (`2s -> 5s -> 10s -> 20s`) until delivered, deterministically failed, cancelled, or disconnected.
2. When the host disconnects, any armed retry timer is cancelled and backoff resets to `0`; when the host transitions back to `online`, pending outbox entries flush immediately without waiting for backoff.
3. Foreground catch-up (`< 120s` reused connection), manual `refreshWorkspace`, and `hydrateActiveHostFull` error paths all still trigger outbox flushing when connected.
4. `durableOutbox.hasQueuedHostEntries` accurately tracks unaccepted `'queued_offline'` entries while `retryEntry` keeps its `'failed'`-only transition invariant, and `retryOutboxMessage` flushes both `'failed'` and `'queued_offline'` entries immediately when online.
5. `OutboxMessageStatus` renders `Waiting to retry… · Retry · Remove` when `queued_offline && isOnline`, and `Waiting for connection… · Remove` when `queued_offline && !isOnline`.
6. iOS `TideHandPinnedTransportModule.swift` uses `.contentProcessed` for `NWConnection.send` and closes broken sockets on send error; `pinnedTransport.ts` rejects sends on non-open sockets with `WS_NOT_OPEN`.
7. `pnpm test:mobile`, `pnpm check:i18n`, `pnpm lint`, `pnpm typecheck`, `pnpm check:test-hygiene`, and `pnpm check:code-health` all pass cleanly.
