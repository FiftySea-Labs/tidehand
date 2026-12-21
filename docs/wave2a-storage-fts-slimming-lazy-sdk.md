# Wave 2A: SQLite Performance Governance, Async FTS5, Lossless Slimming, Deferred Code Highlight, and Lazy SDK Loading

## Overview

Wave 2A (`P0-3`) addresses long-term SQLite growth, write-lock contention, cold-start latency, and streaming render overhead across TideHand Desktop/Host:

1. **Additive-Only Migration Backup Skip (`src/main/storage/migration-backup-policy.ts`)**:
   - Classifies pending SQL migrations with a fail-closed static SQL parser before `openWorkspace()` runs `snapshotBeforeMigration()`.
   - Skips the full `VACUUM INTO` + artifacts backup only when every pending migration statement is strictly additive (`CREATE TABLE`, `CREATE [UNIQUE] INDEX`, `ALTER TABLE ... ADD COLUMN`). Any `DROP`, `DELETE`, `UPDATE`, `INSERT`, `TRIGGER`, `VIRTUAL TABLE`, `PRAGMA`, or function migration always forces a full pre-migration backup.
2. **Background Async FTS5 Indexing (`src/main/storage/fts-indexer.ts`, Migration 18)**:
   - Replaces synchronous `records_fts` trigger rewrites with lightweight `records_fts_pending` queue inserts.
   - Processes pending FTS5 updates off the main thread in a `node:worker_threads` worker (`BATCH_ROWS = 64`, `4ms` budget, adaptive sleep, `1000ms` retry on `SQLITE_BUSY`/`SQLITE_LOCKED`, `SharedArrayBuffer` + `Atomics` shutdown up to `2.5s` on synchronous close).
   - Preserves 0 ms search consistency in `search()` and `searchGlobal()` by excluding pending keys inside SQL (`AND NOT EXISTS`) prior to `LIMIT` so stale rows cannot crowd out valid results, then merging matching pending `upsert` rows in-query.
3. **Zero-PII `dbstat` Diagnostics, Lossless >7d Run Event Slimming & Indexed Schedule Queries (`src/main/storage/db-stats.ts`, `retention-pruner.ts`, `indexed-queries.ts`, Migration 19)**:
   - Exposes `dbstat` table/index page utilization in `diagnostics.getState()` and `db-stats.json` inside diagnostic bundles with zero PII.
   - Slims terminal runs older than 7 days (`delta`/`reasoning_delta` removal and `>4 KiB` `tool_end` payload preview truncation) by selecting old terminal `runs` records before `LIMIT` (preventing starvation by >400 recent runs) without touching `messages`. Fresh workspaces enable `PRAGMA auto_vacuum = INCREMENTAL` prior to WAL initialization so bounded `wal_checkpoint(TRUNCATE)` + `incremental_vacuum(256)` genuinely reclaims freelist pages (with one-time guarded transition for bloated legacy `auto_vacuum=0` databases).
   - Adds partial indexes on `schedule_occurrences` (Migration 19, additive-only) and removes full-table scans in `inbox-sources.ts` and `schedules/index.ts`.
4. **Streaming Long Code Fence Deferred Highlight (`src/renderer/shared/execution/MarkdownContent.tsx`)**:
   - Defers `@speed-highlight/core` highlighting for active streaming tail fences exceeding 4,000 chars or 80 lines until completion, and defers DOM `innerHTML` replacement while a user text selection intersects the `<pre>` block.
5. **Lazy IM & Archive SDK Loading (`feishu.ts`, `dingtalk.ts`, `wecom.ts`, `cua-driver-runtime.ts`)**:
   - Converts `@larksuiteoapi/node-sdk`, `dingtalk-stream`, `@wecom/aibot-node-sdk`, and `tar` to on-demand dynamic `import()` with transient failure cache eviction and monotonic `lifecycleGeneration` guards so cancelled/reconfigured channels discard stale async loads cleanly.
