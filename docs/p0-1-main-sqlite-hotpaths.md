# P0-1: Main Process Hot-Path Full-Table Scan Elimination & SQLite PRAGMA / Statement-Cache Optimization

## 1. Problem Statement & Evidence

Profiling and static auditing of the Electron main process and headless server identified recurring full-table SQLite `store.list(...)` scans on hot paths, coupled with suboptimal SQLite connection PRAGMAs and uncached dynamic `db.prepare(...)` calls:

1. **SQLite PRAGMA & Prepared Statement Overhead (`src/main/storage/sqlite.ts`, `src/main/storage/indexed-queries.ts`)**
   - `openWorkspace` configured `PRAGMA busy_timeout=250;` while the background `fts-indexer` worker opens SQLite with a `5000ms` busy timeout. Under concurrent FTS drains or burst writes, the main connection can hit `SQLITE_BUSY` prematurely.
   - `PRAGMA synchronous` defaulted to `FULL` (extra fsync per WAL commit) and `PRAGMA cache_size` defaulted to `-2000` (~2 MiB), increasing page cache churn on multi-thousand-message workspaces.
   - Dynamic SQL builders in `sqlite.ts` (`search`, `searchGlobal`) and `indexed-queries.ts` called `db.prepare(...)` on every invocation without a per-connection statement cache.

2. **Full-Table Scans in Notification Delivery (`src/main/core/settings.ts`)**
   - `settings.deliver()` was triggered on every run settlement and `attention_requests` mutation, calling `store.list('attention_requests')` and `store.list('runs')`, followed by N+1 `store.get('bots'|'flows', ...)` and `store.get('notification_deliveries', ...)` lookups for every historical run in the workspace.

3. **Full-Table Scans in List Enrichment & Unified Inbox (`src/main/domains/entity-list-enrichment.ts`, `src/main/domains/inbox-sources.ts`, `src/main/domains/mcp-auth-inbox-source.ts`, `src/main/domains/inbox.ts`)**
   - `enrichBotsList` and `enrichGroupChatsList` scanned every row of `messages` and `group_messages` to resolve a single latest preview per visible session.
   - `collectActiveEntityRuns` scanned all `runs` instead of querying only active non-terminal runs via `queryActiveRuns`.
   - `collectUnreadConversations` scanned all `messages` and `group_messages` to build unread session previews.
   - `proactiveAndFollowUpsSourceProvider` scanned all `messages` in memory to find messages with `uiBlocks` in the last 7 days.
   - `mcpAuthRequiredSourceProvider` scanned all `runs` when correlating active MCP auth alerts.
   - `inbox.ts` deleted stale triage receipts in an unbatched loop (`store.remove`), causing N separate autocommit transactions and redundant `onChange` notifications.

4. **Project Indexer TTL Cache-Hit Ordering Bug (`src/main/domains/projects/indexer-core.ts`)**
   - `syncProjectIndex` scanned the entire `project_file_index` table across all projects _before_ checking the `INDEX_FRESHNESS_MS` (10s) TTL fast path, negating the cache.
   - `removeSingleProjectFileIndex` and `indexer.ts` scanned all projects' `project_file_index` rows instead of querying by `projectId`.

5. **Workspace Library Redundant Multi-Table Scans (`src/main/domains/library.ts`)**
   - `library.get`, `library.preview`, and `library.stageToTarget` invoked `buildLookupMaps()`, which performed full-table scans of 6 tables including all `runs`, `bot_sessions`, and `group_sessions` just to resolve a single item.
   - `library.list` scanned all `runs`, `bot_sessions`, `group_sessions`, `messages`, and `group_messages` on every call and wrote `library_items` without reusing the materialized table or skipping redundant joins.

6. **Run Attempt Full-Table Scan (`src/main/runtime/runs.ts`)**
   - `attempts(id)` scanned every row of `run_attempts` and filtered by `attempt.runId === id` in memory.

## 2. Design & Architecture

### 2.1 SQLite PRAGMAs & Bounded WeakMap Statement Cache

- **`src/main/storage/sqlite.ts` (`openWorkspace`)**:
  - Set `PRAGMA busy_timeout=5000;` (aligned with `fts-indexer`).
  - Set `PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA synchronous=NORMAL; PRAGMA cache_size=-65536;` (64 MiB cache, WAL-safe `NORMAL` sync).
- **`src/main/storage/statement-cache.ts`**:
  - Export `prepareCached(db, sql, maxEntries = 256)`, `clearStatementCache(db)`, and `getStatementCacheSize(db)`.
  - Backed by `WeakMap<DatabaseSync, Map<string, StatementSync>>` with LRU eviction capped at 256 entries per `DatabaseSync` instance so dynamic SQL never leaks memory.
  - Cleared on `store.close()` and used across `sqlite.ts`, `indexed-queries.ts`, `hotpath-queries.ts`, and `library.ts`.

### 2.2 Additive-Only SQLite Migration 23

Add Migration 23 containing strictly additive `CREATE INDEX IF NOT EXISTS ...` statements so `classifyPendingMigrations` automatically returns `skipBackup: true` (avoiding expensive `VACUUM INTO` backups during upgrades):

1. `idx_records_messages_uiblocks_created`:
   Partial expression index on `(json_type(body, '$.uiBlocks'), json_extract(body, '$.createdAt') DESC)` `WHERE scope = 'messages'`, enabling SQLite to execute `json_type(body, '$.uiBlocks') = 'array' AND createdAt >= ? ORDER BY createdAt DESC` as a pure index range scan with zero `TEMP B-TREE`.
2. `idx_records_bot_sessions_chat_unread`:
   Scope-prefixed partial index on `(scope, json_extract(body, '$.botId'), json_extract(body, '$.lastAssistantMessageAt') DESC)` `WHERE scope = 'bot_sessions' AND json_extract(body, '$.purpose') = 'chat' AND COALESCE(json_extract(body, '$.archived'), 0) != 1`, ensuring SQLite selects `USING INDEX` without `ANALYZE` for single-BOT, multi-BOT `IN`, and unfiltered queries.
3. `idx_records_group_sessions_group_updated`:
   Scope-prefixed partial index on `(scope, json_extract(body, '$.groupChatId'), json_extract(body, '$.updatedAt') DESC)` `WHERE scope = 'group_sessions' AND COALESCE(json_extract(body, '$.archived'), 0) != 1`, ensuring SQLite selects `USING INDEX` without `ANALYZE`.
4. `idx_records_run_attempts_run`:
   Partial index on `(json_extract(body, '$.runId'))` `WHERE scope = 'run_attempts'`.
5. `idx_records_runs_mcp_auth_server`:
   Partial index on `(json_extract(body, '$.result.mcpAuthRequired.serverId'), json_extract(body, '$.createdAt') DESC)` `WHERE scope = 'runs' AND json_extract(body, '$.result.mcpAuthRequired.serverId') IS NOT NULL`.
6. `idx_records_runs_terminal_ended`:
   Scope-prefixed partial index on `(scope, COALESCE(json_extract(body, '$.endedAt'), json_extract(body, '$.createdAt')) DESC)` `WHERE scope = 'runs' AND json_extract(body, '$.status') IN ('succeeded', 'failed', 'interrupted', 'partial') AND COALESCE(json_extract(body, '$.request.trigger'), '') NOT IN ('memory_review', 'memory_curation', 'flow_retrospective', 'flow_builder', 'follow_up')`, ensuring long-running runs that finish after many shorter runs are ordered at the head by settlement time without internal trigger noise.

### 2.3 Cohesive Hot-Path Indexed Queries (`src/main/storage/hotpath-queries.ts`)

Add domain-focused indexed query helpers (re-exported from `src/main/storage/indexed-queries.ts`), every one with a deterministic in-memory fallback when `store.db` is absent (for lightweight mock-store unit tests):

- `queryActiveChatBotSessions(store, botIds?)`: uses `idx_records_bot_sessions_chat_unread`.
- `queryActiveGroupSessions(store, groupIds?)`: uses `idx_records_group_sessions_group_updated`.
- `queryLatestPreviewMessageForBotSession(store, botId, sessionId, accept?)`: uses `idx_records_messages_session_seq` descending with bounded cursor fallback for formatting-only messages.
- `queryLatestPreviewMessageForGroupSession(store, groupChatId, groupSessionId, accept?)`: uses `idx_records_group_messages_session_seq` descending with bounded cursor pagination so M18 non-owner unauthorized-member-BOT filtering preserves 100% parity with full scans.
- `queryLatestAssistantMessageForBotSession(store, botId, sessionId)` and `queryLatestBotMessageForGroupSession(store, groupChatId, groupSessionId)`: O(log N) unread preview lookups for `collectUnreadConversations`.
- `queryMessagesWithUiBlocksSince(store, sinceMs, limit)`: uses `idx_records_messages_uiblocks_created`. `proactiveAndFollowUpsSourceProvider` queries these messages first and fetches their exact `bot_sessions` rows via `queryRecordsByIds`, preserving `purpose: 'schedule'` and legacy omitted-`purpose` sessions.
- `queryLatestRunsForMcpAuthServers(store, serverIds)`: uses `idx_records_runs_mcp_auth_server`.
- `queryRecentUndeliveredTerminalRuns(store, limit)`: single bounded index scan on `idx_records_runs_terminal_ended` ordered by `COALESCE(endedAt, createdAt) DESC` (excluding internal non-notifiable triggers) and filtered via primary-key `NOT EXISTS` against `notification_deliveries`.
- `queryProjectFileIndexByProject(store, projectId)`: uses `idx_records_project_file_index_project` with `ORDER BY json_extract(body, '$.relPath')` so SQLite chooses the partial index without `ANALYZE`.
- `queryRunAttemptsByRunId(store, runId)`: uses `idx_records_run_attempts_run`.
- `queryRecordsByIds(store, scope, ids)`: targeted batch primary-key lookup (`WHERE scope = ? AND id IN (...)`) for `library.ts`.
- `queryMessagesWithAttachments(store, scope)`: SQL-filtered `json_array_length(body, '$.attachments') > 0` scan for `library.ts` legacy fallback resolution.

### 2.4 Event-Driven & Indexed Notification Delivery (`src/main/core/settings.ts`, `src/main/core/host.ts`)

- Expose `deliverRun(run)` and `deliverAttention(record)` on `createCoreSettings` and wire them into `host.ts` (`runtime.onSettled` and `attention.subscribe.onCreated`) when `awake` is true, achieving O(1) notification evaluation on live events without scanning `runs` and avoiding redundant 50ms fallback `settings.deliver()` invocations for runtime-handled events.
- Prime `settings.deliver()` in `host.ts` right before `scheduler.resume()` and `runtime.resume()` so runs settling immediately upon resume are never dropped as unprimed.
- Update `deliver()` (used on startup priming, resume, out-of-band fallback, and direct test calls) to use `queryPendingAttentionRecords` and `queryRecentUndeliveredTerminalRuns`, short-circuiting already-delivered IDs before entity lookups and caching BOT/Flow entity reads within a delivery pass.

### 2.5 Transactional Inbox Triage Cleanup (`src/main/domains/inbox.ts`)

- Wrap stale `inbox_triage` receipt removals inside `store.transaction(...)` (only when `staleReceiptIds.length > 0`) so cleanup executes atomically in one transaction and avoids recursive `onChange` amplification.
- Replace the fallback `store.list(STORE_TABLES.runs)` in `dismissItems` with `queryRecentRunsBySession`.

### 2.6 Project Indexer TTL Cache-Hit Fix (`src/main/domains/projects/indexer-core.ts`, `indexer.ts`)

- Track `{ syncedAt, indexedCount, epoch }` per `(store, projectId)` using a `WeakMap<Store, Map<...>>` paired with a per-`projectId` invalidation epoch counter so cache state never leaks across test stores and `invalidateProjectIndexCache(projectId)` invalidates immediately.
- Check `!options.force && cached && cached.epoch === currentEpoch && nowMs - cached.syncedAt < INDEX_FRESHNESS_MS && cached.indexedCount > 0` **before** any store query, resulting in 0 `store.list` and 0 SQL queries on TTL hits.
- Invalidate the cache whenever `indexSingleProjectFile`, `removeSingleProjectFileIndex`, or `removeProjectIndex` mutates the index.
- In `indexer.ts` (`indexProjectNow`), snapshot `getProjectIndexInvalidationEpoch(store, project.id)` before starting the async directory walk and only stamp the freshness cache if `!closed` and the epoch has not advanced, ensuring concurrent file mutations or early close never leave a stale TTL cache entry.
- Replace all full `store.list(STORE_TABLES.project_file_index)` scans in `indexer-core.ts` and `indexer.ts` with `queryProjectFileIndexByProject(store, projectId)`.

### 2.7 Library Hot-Path Optimization (`src/main/domains/library.ts`)

- Single-item operations (`library.get`, `library.preview`, `library.stageToTarget`) resolve only the target record and its directly referenced `run`, `session`, and `bot`/`flow`/`group` via O(1) `store.get`, eliminating 6-table full scans.
- `library.list` uses targeted batch lookups (`buildScopedLookupMaps`) instead of scanning full `runs`, `bot_sessions`, `group_sessions`, `messages`, and `group_messages` tables: it batch-fetches only the `runs` referenced by `attachments`/`artifacts` first via `queryRecordsByIds`, derives group vs. BOT session ownership from both attachment metadata and those fetched runs, batch-fetches only the referenced `bot_sessions` and `group_sessions` via `queryRecordsByIds`, and filters legacy message fallback scans via `queryMessagesWithAttachments`.
- The SQLite `library_items` mirror table is updated using cached prepared statements and skips redundant `BEGIN IMMEDIATE` mirror writes when the serialized L1 metadata fingerprint is unchanged (reads are always assembled live from the targeted lookups and verified against live blob/artifact existence).

## 3. Failure Handling & Rollback Safety

- **Mock-store fallback**: Every query helper checks `(store as { db?: DatabaseSync }).db`. When absent (pure in-memory test doubles), it executes identical semantics against `store.list(...)`.
- **Additive-only migration**: Migration 23 contains only `CREATE INDEX IF NOT EXISTS ...`. It is idempotent, requires no destructive DDL, skips `VACUUM INTO`, and can be rolled back cleanly if interrupted inside `BEGIN IMMEDIATE`.
- **M18 ACL preservation**: All BOT/Group preview and Library queries enforce identical `canAccessSession`, `canAccessGroupSession`, `isBotReadable`, `resolveRunAccess`, and `uploadedByPrincipalId` checks.
- **Cache consistency**: `syncProjectIndex` cache is invalidated on every single-file or project mutation and guarded by an invalidation epoch check across async `indexProjectNow` walks; `library.ts` builds live responses from targeted primary-key lookups and only skips redundant `library_items` mirror writes when the serialized L1 fingerprint matches.

## 4. Acceptance Criteria

1. Opening a workspace sets `busy_timeout=5000`, `synchronous=NORMAL` (1), and `cache_size=-65536`, upgrades cleanly to `user_version=23`, and skips `VACUUM INTO` backup when upgrading from v22 to v23.
2. `prepareCached` reuses prepared statements per DB and enforces the bounded `maxEntries` cap.
3. All indexed queries produce results identical to full-table scans across owner and M18 non-owner ACL principals, `uiBlocks` 7-day window, MCP auth correlation, and run attempts.
4. `syncProjectIndex` TTL fast path performs 0 `store.list` calls.
5. `settings.deliver()` performs bounded indexed queries (zero full `runs` table scans) and delivers notifications identically for both primed and unprimed runs/attentions.
6. Stale triage cleanup in `inbox.ts` executes inside a single `store.transaction(...)`.
7. Synthetic 2,000+ message SQLite benchmark achieves P95 < 25ms for `enrichBotsList`, `collectUnreadConversations`, and `syncProjectIndex` cache hit.
8. All gates pass: `pnpm lint`, `pnpm typecheck`, `pnpm check:code-health`, `pnpm check:i18n`, `pnpm check:system-skills`, `pnpm test`, `pnpm build:server`.
