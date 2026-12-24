# P1-2: Main Process Leak Closure, Serialization/IPC Slimming & Background WAL Checkpointer

## 1. Context & Goals

Long-running TideHand Desktop and headless Host sessions accumulate main-process memory, OS descriptors, redundant serialization work, and synchronous SQLite WAL checkpoint stalls under sustained multi-window, remote-peer, and streaming workloads.

This design closes four concrete classes of main-process overhead without changing user-facing workflows or breaking existing RPC/IPC contracts:

1. **Main-Process Resource & Cache Leak Closure** — owner-scoped watcher cleanup on renderer crash/close and remote disconnect, bounded `internalWriteMarks`, global + per-run exited terminal caps, dormant browser tab LRU + TTL eviction, bounded domain caches, and watcher timer/DB-read hygiene. (Note: `src/main/domains/bots/memory-read-collector.ts` was already bounded by `#510` and is verified unchanged.)
2. **Serialization & IPC Bloat Slimming** — single-pass JSON serialization for remote gateway ETag + frame-size checks, single-pass Base64 encoding in `artifacts.read`, and removing redundant 32ms `runs:delta` scope-change broadcasts when streaming deltas already flow over `local_run_event` / `remoteEventBus` and 500ms SQLite checkpoints.
3. **Relay Hub Indexing & Ephemeral Bucket Hygiene** — `O(peers_of_host)` presence broadcasts via a secondary `activeByHost` index in `@tidehand/remote-relay`, and eager `burstBuckets` cleanup on disconnect/replacement/alarm in Cloudflare Durable Objects (`services/relay-cf/src/hub-do.ts`).
4. **Background Passive WAL Checkpointer** — off-main-thread `PRAGMA wal_checkpoint(PASSIVE)` worker using `node:worker_threads` + `SharedArrayBuffer` / `Atomics` with a `PRAGMA wal_autocheckpoint = 8000` backstop and bounded shutdown synchronization before `store.close()` runs `PRAGMA wal_checkpoint(TRUNCATE)`.

---

## 2. Main Process Resource & Cache Leak Closure

### 2.1 Owner-Scoped Filesystem Watchers (`projects/watcher.ts`, `workspace-watcher.ts`)

- **Problem**: `projects.watchStart` and `workspace.watchStart` allocate ref-counted `FSWatcher` tokens (`watchId`). If a renderer window closes or crashes (`webContents.destroyed` / `render-process-gone`) or a remote peer disconnects without calling `watchStop`, the OS watcher handle and per-principal `watchOwners` quota entries leak until host shutdown. Additionally, `projects/watcher.ts`'s `internalWriteMarks` Map grows without bound per project if external watch events never match written paths.
- **Contract**:
  - `createProjectWatcher().start(projectId, rootPath, ownerKey?)` and `createWorkspaceWatcher().start(targetDir, ownerKey?)` accept an optional `ownerKey?: string` while remaining 100% backwards-compatible with existing two-argument / one-argument callers.
  - Both watchers expose `releaseOwner(ownerKey: string): number`, stopping every `watchId` registered under `ownerKey`, decrementing root ref-counts, tearing down unreferenced OS `FSWatcher`s, and returning the count of released tokens.
  - `projects/file-handlers.ts` records `ownerKey` alongside `watchOwners` entries and exposes `releaseWatchOwner(ownerKey)` so crashed/disconnected owners release both OS handles and their `MAX_WATCHES_PER_PRINCIPAL` quota.
  - Desktop IPC (`src/main/index.ts`) stamps `_watchOwnerKey: "renderer:<webContentsId>"` on `workspace.watchStart` and `projects.watchStart` and invokes `host?.releaseWatcherOwner("renderer:<webContentsId>")` on `webContents.once('destroyed')` and renderer `render-process-gone` / window `closed`.
  - Remote Gateway (`src/main/remote/gateway.ts`) strips any client-supplied `_watchOwnerKey` (preventing spoofing), derives `remote:<deviceId>` from the authoritative `origin.deviceId`, and invokes `onDeviceDisconnected(deviceId)` inside `disconnectDevice(...)` so `core/host.ts` releases `remote:<deviceId>` across both workspace and project watchers.
  - `projects/watcher.ts` caps `internalWriteMarks` at `MAX_INTERNAL_WRITE_MARKS_PER_PROJECT = 512` per project, pruning expired entries (`nowMs - markedAt > INTERNAL_WRITE_GRACE_MS`) on insert and evicting oldest keys when the cap is reached. Empty per-project maps are removed on prune/lookup.
  - `workspace-watcher.ts` calls `.unref?.()` on its debounce timer so background watcher timers never pin process exit.

### 2.2 Exited Terminal Retention Bounds (`terminal-tools.ts`)

- **Problem**: `MAX_RETAINED_EXITED_PER_RUN = 32` is enforced inside `flushAndFinalizeSession`, but there is no global cap across runs (`sessions` Map can accumulate unbounded exited `keepAliveAfterRun` or undisposed run terminals) and `stopForUi` does not prune exited sessions or release stopped non-persistent terminals.
- **Contract**:
  - Introduce `MAX_RETAINED_EXITED_TOTAL = 128` alongside `MAX_RETAINED_EXITED_PER_RUN = 32` (both optionally overridable in `TerminalManagerOptions` for deterministic unit testing).
  - Unify pruning in `pruneExitedTerminals(runId?)`: first evict oldest exited terminals for `runId` exceeding `maxRetainedExitedPerRun`, then evict oldest exited terminals globally across `sessions` exceeding `maxRetainedExitedTotal`.
  - Invoke `pruneExitedTerminals(session.runId)` on process exit (`flushAndFinalizeSession`), `stop`, and `stopForUi`.
  - In `stopForUi`: non-persistent (`!session.keepAliveAfterRun`) terminals are removed from `sessions` once stopped (emitting `'stopped'`), while `keepAliveAfterRun` terminals remain visible to `listForUi` (`running: false`) subject to the global and per-run exited retention caps.

### 2.3 Dormant Browser Tab Bounds & Partition Hygiene (`electron-views.ts`)

- **Problem**: `dormant` Map stores evicted tab metadata indefinitely with no upper bound or TTL, and `configuredPartitions` retains entries for destroyed persistent profiles.
- **Contract**:
  - Track `evictedAt: number` on each `DormantTabEntry`.
  - Enforce `MAX_DORMANT_TABS = 32` (LRU eviction of oldest entries) and `DORMANT_TAB_TTL_MS = 60 * 60 * 1000` (1 hour idle TTL) via `pruneDormantTabs(nowMs)` on every dormant insertion, during `runIdleSweep()`, and in `listTabs()`.
  - In `destroyProfile(profileKey)`: also delete `profile.partition` from `configuredPartitions` for destroyed persistent profiles (clearing `webRequest` listeners if the session is accessible) so recreated profiles re-register cleanly and the Set stays bounded.

### 2.4 Domain Cache Caps & Watcher Timer/Store Hygiene

- **`src/main/domains/library.ts`**:
  - Bound `workspaceDocCache` to `MAX_WORKSPACE_DOC_CACHE_BOTS = 64` with true Map-order LRU refresh on hit and oldest-entry eviction on insert.
  - Clear the deleted bot's `workspaceDocCache` entry immediately in `src/main/domains/index.ts` `onBotDeleted` via `libraryRef?.invalidateWorkspaceCache(botId)`.
  - Replace the blunt `if (fileHashCache.size > 4000) fileHashCache.clear()` cliff with true LRU eviction (`MAX_FILE_HASH_CACHE_ENTRIES = 4_000`, refreshing recency on hit and evicting the oldest entry on overflow).
- **`src/main/domains/git-worktrees.ts`**:
  - Cap `repoDirtyProbeCircuits` at `MAX_DIRTY_PROBE_CIRCUITS = 256` with LRU refresh on hit and oldest-idle-entry eviction on overflow (avoiding evicting circuits with active `AbortController`s whenever idle entries exist).
- **`src/main/schedules/calendar.ts`**:
  - Cap `formatters` at `MAX_FORMATTER_CACHE = 128` using LRU refresh on hit and single-entry oldest eviction instead of clearing the entire Map at 80.
- **`src/main/domains/watchers.ts`**:
  - Call `.unref?.()` on both debounce (`recordFileEvent`) and cooldown-deferral (`dispatchBatch`) `setTimeout` timers.
  - Filter ignored watch paths (`isAlwaysIgnoredWatchPath` and cached `watcherKinds` + `isIgnoredPath`) **before** calling `store.get(WORKSPACE_WATCHERS_TABLE, watcherId)` in `recordFileEvent`, eliminating SQLite reads on noisy build/VCS/temp file bursts while re-checking authoritative `watcher.kind` after lookup.

---

## 3. Serialization, IPC Bloat & Relay Indexing

### 3.1 Single-Pass Gateway Serialization (`src/main/remote/gateway.ts`)

- For `conversations.page` (`beforeSeq === undefined`), serialize `projected` once (`const serialized = JSON.stringify(projected)`), compute the SHA-256 ETag directly from that JSON string via `computePayloadEtagFromJson(serialized)`, and compute `encodedBytes` from `Buffer.byteLength(serialized, 'utf8')` plus the fixed `,"etag":"<16-hex>"` byte delta when `etag` was newly appended—cutting 50% of gateway JSON stringification CPU on every page fetch.

### 3.2 Single-Pass Base64 in `artifacts.read` (`src/main/core/host/local-handlers.ts`)

- Reuse the Base64 payload already embedded in `unified.dataUrl` (when `buildUnifiedFilePreview` encoded an image) or compute `const b64 = bytes.toString('base64')` once and share it across both `base64` and `dataUrl`. Preserves 100% response shape while eliminating ~20 MiB duplicate string allocations on 15 MiB PDFs/images.

### 3.3 Eliminating Redundant 32ms `runs:delta` Scope Broadcasts (`src/main/runtime/runs.ts`)

- Live streaming consumers receive every 32ms delta immediately over `runtime.onEvent` (`local_run_event` for Desktop Local and `remoteEventBus.emitRunEvent` for Remote). Secondary polling views (`DesktopRuns`) receive `runs:delta` on the 500ms durable SQLite checkpoint (`flushLiveRunToStore`).
- Remove the redundant `else { store.emitScopeChange?.('runs:delta', false); }` call between 500ms checkpoints in `updateStreamingDelta`, reducing main-to-renderer scope broadcasts during streaming by ~10× while preserving immediate `runs:step` notifications on phase entry (`enteredReasoning` / `enteredResponding`), 32ms live streaming, and 500ms crash-recovery checkpoints.

### 3.4 Relay Hub `hostId` Indexing & Durable Object Burst Bucket Cleanup

- **`packages/remote-relay/src/hub.ts`**: Maintain a secondary `activeByHost: Map<string, Set<ActiveSocket>>` synchronized on `attach`, socket replacement, `close`, `disconnectPeer`, and `closeAll` so `broadcastPresence(hostId, ...)` runs in `O(peers_of_host)` rather than scanning all connected sockets across all hosts.
- **`services/relay-cf/src/hub-do.ts`**: In addition to deleting `this.burstBuckets.delete(att.connId)` on `webSocketClose` / `webSocketError`, eagerly delete `burstBuckets` entries on server-initiated socket replacement (`handleWebSocketUpgrade`) and revocation (`disconnectPeer`), and prune expired buckets during `alarm()`.

---

## 4. Background Passive WAL Checkpointer

### 4.1 Design (`src/main/storage/wal-checkpointer.ts`)

- Dedicated `node:worker_threads` worker running `PRAGMA wal_checkpoint(PASSIVE)` off the main thread, coordinated through three tiny `SharedArrayBuffer`s (`control`, `ack`, `stats`) and `Atomics`:
  - `COMMITS_PER_CHECKPOINT = 64`: main thread increments a lightweight commit counter on every top-level write commit (`transaction` commit and standalone autocommit `put`/`putWithScope`/`remove`/`append`/`redactRunEvents`).
  - `WAL_AUTOCHECKPOINT_BACKSTOP = 8_000`: configured on the main SQLite connection in `openWorkspace` so the main thread rarely stalls on SQLite's default 1000-page synchronous autocheckpoint while still bounding WAL size if the worker is busy or unavailable.
  - **Lazy spawn**: worker thread spawns on the first checkpoint threshold (zero startup overhead for cold boot or short-lived test databases; optional `eager: true` for tests), calls `worker.unref()`, and sleeps in `Atomics.wait` between passive checkpoints.
  - **Graceful fallback**: no-ops cleanly when `dbPath` is `:memory:` (or `file::memory:...`) or when `Worker` / `SharedArrayBuffer` / `Atomics` are unavailable.

### 4.2 Failure & Recovery Invariants

- Worker catches `SQLITE_BUSY` / transient checkpoint errors and backs off without crashing the host; the main connection's `wal_autocheckpoint = 8000` backstop guarantees bounded WAL growth even if the worker terminates unexpectedly.
- `store.close()` invokes `ftsIndexer.stopSync()`, then `walCheckpointer.stopSync()` (which signals `STATE_STOP`, wakes the worker via `Atomics.notify`, waits up to 2.5s via `Atomics.wait(ack, 0, 0, ...)` for the worker's `finally { db.close(); }`, and calls `worker.terminate()`), and only then runs `PRAGMA wal_checkpoint(TRUNCATE)` and `db.close()`. This guarantees zero leaked worker handles and clean WAL/SHM release for Node's test runner and temporary directory cleanup.

---

## 5. Acceptance Criteria & Verification

- `projects/watcher.ts` & `workspace-watcher.ts` support optional `ownerKey` and `releaseOwner(ownerKey)` releasing all owned watches and closing unreferenced OS watchers; `internalWriteMarks` stays bounded at `<= 512` per project.
- `terminal-tools.ts` enforces per-run (`32`) and global (`128`) exited terminal caps across exits and `stopForUi` while keeping `terminal-tools.test.ts` and `terminal-service-urls.test.ts` 100% green.
- `electron-views.ts` bounds `dormant` to `<= 32` entries and evicts entries older than `60m`, and cleans `configuredPartitions` on `destroyProfile`.
- `library.ts`, `git-worktrees.ts`, `schedules/calendar.ts`, and `watchers.ts` enforce all LRU caps, timer `.unref()`, and pre-store ignored path filtering.
- `gateway.ts` single-pass ETag/byte-size calculation, `local-handlers.ts` single-pass Base64, `runs.ts` reduced `runs:delta` scope chatter, `remote-relay` `hostId`-indexed presence broadcast, and `hub-do.ts` `burstBuckets` cleanup all pass existing + new unit tests.
- `wal-checkpointer.test.ts` and `resource-bounds.test.ts` pass; `pnpm lint`, `pnpm typecheck`, `pnpm check:code-health`, `pnpm check:test-hygiene`, `pnpm check:i18n`, `pnpm test:workers`, `pnpm build:desktop`, and `pnpm build:server` all exit 0.
