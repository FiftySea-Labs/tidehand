# Mobile Background-to-Foreground Reconnection & Quiet Resume Fix

## Background & Problem Statement

Switching the TideHand mobile app (iOS / Android) to the background and returning to the foreground frequently triggers unnecessary disconnects, slow recovery, or jarring `"Connecting..."` / pulsing yellow indicator flashes even when the network and host are healthy. Five root causes interact across `@tidehand/remote-protocol`, `@tidehand/remote-client`, and `apps/mobile`:

1. **Background `network === 'none'` teardowns and wake blips**: Android OEM ROMs, Data Saver, background UID firewalls, and brief OS wake transitions emit `{ isConnected: false }` (`'none'`) from `expo-network` while backgrounded or for ~50–300 ms during foreground wake, immediately followed by `'wifi'` / `'cellular'`. `ConnectionRecoveryController.onNetworkChange('none')` unconditionally disconnects open WebSockets even while `appState === 'background'`, forcing a full `'network_moved'` reconnect on return.
2. **Unconditional teardown at `awayMs >= APP_BACKGROUND_KEEP_MS` (`120_000 ms`)**: When returning from background after `>= 120s`, `ConnectionRecoveryController.onAppStateChange('active')` skips `probeAlive` completely and forcibly disconnects (`'foreground_rebuild'`) even if the underlying socket is still alive (e.g., Android keepalive, surviving Wi-Fi TCP session, iPad multitasking).
3. **Background heartbeat drift, hanging `probeAlive` on closed iOS sockets, and slow LAN probes**:
   - `createRelayTransportLink` and `createLanTransportLink` keep 15 s heartbeat `setInterval` timers running during background suspension, accumulating `missedHeartbeats` while inbound socket reads are frozen and triggering self-inflicted `heartbeat_timeout` (`4000`) closes.
   - `relay-link.ts` clears `pendingProbeWaiters` on close **without** resolving pending `probeAlive` promises to `false`. On iOS, when a background-reclaimed socket still reports `readyState === 1` on wake and receives `RELAY_PING_FRAME`, `ws.onclose(1006)` fires ~20 ms later: `probeAlive` stalls for the full `2_000 ms` timeout while `onTransportClosed` enters a `1_000 ms` `reconnecting` backoff timer and bumps `attempt` to `2`.
   - On direct LAN/Overlay links (`connect-host.ts`), `probeAlive` always invokes a full encrypted RPC (`remote.hostSummary`) instead of using the fast raw WebSocket `{"kind":"ping"}` / `{"kind":"pong"}` frame pair supported by `src/main/remote/lan-server.ts`.
4. **No foreground resume quiet grace window**: Cold start hides `<StatusPill>` during `quietStartUntil`, but only when `hydrationState === 'cached'`, clears it to `0` once `'live'`, and never steadies `<ConnectionDot>`. Whenever iOS genuinely reclaims a background socket on an already-`'live'` workspace, `<StatusPill>` immediately mounts (shifting layout down and snapping back ~400 ms later) and every header `<ConnectionDot>` flashes yellow.
5. **Unbounded Relay → LAN upgrade probes & non-conditional reconnect `openBot`**: Foreground Wi-Fi resumes schedule `tryUpgradeRelayToLan` unconditionally without checking `LanDiscoveryCoordinator` rate-limit or endpoint backoff state, and reconnect snapshots call `chatCtrl.openBot` without page ETags, re-fetching unchanged message histories.

## Expected Behavior & Contracts

### 1. Probe-First Foreground Resume (Including `>= 120s`)

- Export `FOREGROUND_LONG_PROBE_TIMEOUT_MS = 1_000` in `packages/remote-protocol/src/recovery.ts`.
- When returning to `'active'` from `'background'` with `!hadBgDrop && state.kind === 'online'`:
  - If `probeAlive` is provided, probe with timeout `FOREGROUND_PROBE_TIMEOUT_MS` (`2_000 ms`) for `< 25s`, `FOREGROUND_SOFT_PROBE_TIMEOUT_MS` (`1_500 ms`) for `25s..120s`, and `FOREGROUND_LONG_PROBE_TIMEOUT_MS` (`1_000 ms`) for `>= 120s`.
  - Reuse the live socket with zero reconnect when the probe resolves `true` (and no close occurred during the probe).
  - Preserve the `< 120s` keep / `>= 120s` rebuild fallback when no `probeAlive` hook is supplied.
- Track overlapping liveness probes via a token set (`activeProbes`) inside `runLivenessProbe` in `ConnectionRecoveryController`, shared by both foreground `onAppStateChange('active')` and same-kind `onNetworkChange` probes: non-terminal unexpected closes arriving during any active liveness probe record `backgroundDisconnectPending = true` instead of entering `1s` `reconnecting` backoff, so the controller immediately triggers a `0 ms` rebuild (`attempt = 1`) as soon as the probe settles (and concurrent probes never clobber each other's active flag). Authoritative states (`DEVICE_REVOKED`, `PROTOCOL_VERSION_MISMATCH`, `REMOTE_DISABLED`, `host_offline`, `host_sleeping`) still apply immediately, and `shouldRebuildAfterFailedProbe` refuses to overwrite `host_offline`.

### 2. Background Network Isolation & Wake-Blip Filtering

- In `ConnectionRecoveryController.onNetworkChange('none')`:
  - While `appState === 'background'`, clear retry timers, abort any in-flight connect, tear down standby-only sockets (`background_standby`), and return **without** disconnecting an open online transport or transitioning to `network_offline`.
  - When waking to `'active'` while `this.network === 'none'`, explicitly clean up any preserved background socket (`inHostOfflineStandby = false`, `onlineSinceMono = null`, `abortInFlightConnect()`, `disconnectTransport('network_offline')`) before entering `network_offline` so `host-pool` never reports `network_offline` alongside `subscriptionMode: 'full'`.
  - Track `lastActiveNetwork` (`'wifi' | 'cellular'`). When returning from a background `'none'` report while still `online` with `!backgroundDisconnectPending`:
    - If the same interface returns (`next === lastActiveNetwork`), run the normal same-kind liveness probe (in foreground) instead of unconditionally tearing down.
    - If the interface actually changed (`next !== lastActiveNetwork`), disconnect (`'network_moved'`) and rebuild (or mark `backgroundDisconnectPending` while still in background).
- In `apps/mobile/src/context/remote-app/helpers.ts`, add `createMobileNetworkTransitionFilter` (`offlineDebounceMs = 600`, `wakeDedupeMs = 500`):
  - Debounce `'none'` notifications by `600 ms` so transient wake blips (`wifi -> none -> wifi`) never reach `pool.onNetworkChange`.
  - Suppress redundant same-kind `'wifi'` / `'cellular'` duplicates within `500 ms` of foreground wake (`noteForegroundWake()`), preventing duplicate concurrent probes alongside `pool.onAppStateChange('active')`.

### 3. Heartbeat Pause/Resume & Fast Close/Ping Probes

- Add optional `setHeartbeatPaused?(paused: boolean): void` to `TransportLink`, `ConnectedHostSession`, and `HostPoolConnectionHandle`.
- `createMultiHostPool` tracks `currentAppState` (`'active' | 'background'`), pauses heartbeats on `'background'` and resumes them on `'active'` (resetting `missedHeartbeats = 0`) across all live handles, and immediately pauses any handle that finishes connecting (`connectHost`) or upgrades (`replaceHostHandle`) while `currentAppState === 'background'`.
- Both `createRelayTransportLink` and `createLanTransportLink`:
  - Resolve pending `probeAlive` waiters to `false` immediately on `emitClose` (and `closeStandbyQuietly` on relay) so dead sockets never hang until `timeoutMs`.
  - Resolve pending `probeAlive` waiters to `true` on valid liveness frames (relay: `pong`, `forward`, `registered` with `hostOnline`, `presence` with `online: true`; direct LAN/overlay: any non-empty inbound frame including `LAN_PONG_FRAME`).
- Direct LAN/Overlay links expose `supportsFastProbe` and `probeAlive(timeoutMs)`:
  - When `peerSupportsPong` is already confirmed, `connect-host.ts` uses `selectedLink.probeAlive(timeoutMs)` directly.
  - Otherwise, it probes with `LAN_PING_FRAME` for `min(timeoutMs, 300 ms)` first, returning `false` immediately if the link closes or falls back to `rpc.invoke('remote.hostSummary', {}, max(250, timeoutMs - fastWindowMs))` for legacy hosts.

### 4. Foreground Quiet Resume Grace Window

- Add `FOREGROUND_QUIET_RECONNECT_MS = 3_500` (`apps/mobile/src/context/remote-app/helpers.ts`) and `quietFallbackRoute: TransportMode | null` in `useHostSessionStore` / `remoteStoreSetters` / `resetActiveWorkspaceView`.
- When the app transitions `background -> active`, if the active host was `'online'` at background entry and `hydrationState !== 'empty'`, `viewHelpers.handleAppStateQuietGrace` arms `quietFallbackRoute` (the last online route) and `quietStartUntil = Date.now() + 3_500`.
- Clear both `quietFallbackRoute` and `quietStartUntil` atomically on returning `'online'`, on `attempt >= 2` (both `connecting` and `reconnecting`), on any non-grace state (`host_offline`, `network_offline`, `revoked`, `protocol_incompatible`, `unpaired`), and immediately via `handleAppStateQuietGrace('active_settled')` when `pool.onAppStateChange('active')` settles with an `'online'` reused socket.
- Extend `resolveClientConnectionIndicator(state, { quietFallbackRoute })` so `connecting` / `reconnecting` with `attempt <= 1` displays the prior route color steadily during the grace window.
- Centralize quiet-grace detection in `apps/mobile/src/components/useVisualConnectionIndicator.ts` (`isWithinQuietConnectionGrace` + `useVisualConnectionIndicator`): `'cached'` workspaces still honor cold-start grace even when `quietFallbackRoute` is `null`, while `'live'` workspaces require a non-null `quietFallbackRoute` so `<StatusPill>` and `<ConnectionDot>` stay strictly synchronized (including across manual Retry).
- In `StatusPill.tsx`, evaluate the `isHostRestarting` pill **before** the `inQuietGrace` early return so active desktop host-update restarts always remain visible.
- Adopt `useVisualConnectionIndicator` across Mobile chrome surfaces (`MobileRootTabHeader`, `BotChatFloatingHeader`, `GroupChatFloatingHeader`, `TabletBotsMasterPane`, `TabletSessionsMasterPane`, `TabletEmptyDetailStage`, `HostSwitcherModal` active row, `SettingsHomeList`, and `HostSectionContent`), while keeping `DiagnosticsSectionContent` on raw `resolveClientConnectionIndicator`.

### 5. Backoff-Aware LAN Upgrades & ETag-Conditional Reconnect `openBot`

- In `useMultiHostPool.ts` (`tryUpgradeRelayToLan`), skip automatic probes when `lanDiscoveryRef.current?.isHostRateLimited(hostId)` and filter candidate hints through `isEndpointBackedOff(hostId, candidate)`.
- In `useOsAndPushLifecycle.ts`, deduplicate and cancel the `300 ms` `tryUpgradeLanRef` timer on background entry and effect unmount, and verify `latestMappedState === 'active'`, `networkKind === 'wifi'`, and active `'relay'` route before probing. On foreground resume while `networkKindRef.current === 'none'`, await a `200 ms`-bounded `Network.getNetworkStateAsync()` reconciliation before calling `pool.onAppStateChange('active')`.
- In `hydrateHostSnapshot.ts` (`commitHostSnapshotAndOpenFirstBot`), pass `resolveOpenBotEtagOptions(...)` to `chatCtrl.openBot`, skip redundant message writes/cache updates when `opened.pageUnchanged` is true, and preserve `conversationsByBot` array references via `areBotConversationsEqual`.

## Impact & Compatibility

- **Pure JS/TS scope**: Zero native iOS or Android module edits; Expo `runtimeVersion` OTA fingerprint parity is preserved.
- **Protocol backward compatibility**: `LAN_PING_FRAME` / `LAN_PONG_FRAME` probing falls back seamlessly to `remote.hostSummary` for legacy hosts; `setHeartbeatPaused` is optional on `TransportLink`, `ConnectedHostSession`, and `HostPoolConnectionHandle`.
- **Diagnostics honesty**: `DiagnosticsSectionContent` continues displaying the raw `ConnectionState` without quiet-grace masking.

## Failure Handling & Acceptance Criteria

1. Returning from background after `< 25s`, `25s..120s`, or `>= 120s` probes liveness and reuses the open socket with zero reconnect when alive, and rebuilds immediately via `'foreground'` when dead.
2. A socket closing mid-`probeAlive` resolves `probeAlive(false)` immediately and triggers a `0 ms` `'foreground'` reconnect at `attempt === 1` without entering `1 s` `reconnecting` backoff or bumping `attempt` to `2`, while still surfacing `host_sleeping` / `DEVICE_REVOKED` immediately.
3. Background `onNetworkChange('none')` never disconnects an online socket; returning on the same interface probes liveness, while returning on a different interface rebuilds via `'network_moved'`.
4. Client relay and LAN heartbeat intervals pause cleanly in `'background'` and resume in `'active'` without firing false `heartbeat_timeout` closes.
5. `createMobileNetworkTransitionFilter` suppresses transient `< 600 ms` `'none'` wake blips and duplicate same-kind wake events within `500 ms`, while forwarding sustained `'none'` after `600 ms`.
6. An online host resumed into a brief reconnect on a `'live'` workspace suppresses `<StatusPill>` (unless `isHostRestarting`) and keeps `<ConnectionDot>` steady for up to `3_500 ms` on `attempt <= 1`, clearing immediately on `'online'`, `attempt >= 2`, or any error/offline state.
7. `tryUpgradeRelayToLan` skips probes while rate-limited or backed off, and reconnect `openBot` sends ETags and preserves unchanged list/message references.
8. `pnpm format`, `pnpm lint`, `pnpm typecheck`, `pnpm check:i18n`, `pnpm check:terminology`, `pnpm check:test-hygiene`, `pnpm check:code-health`, `pnpm test`, and `pnpm test:mobile` all pass cleanly.
