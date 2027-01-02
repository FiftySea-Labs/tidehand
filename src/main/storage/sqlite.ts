import { mkdirSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { WorkspaceDbStats } from '../../shared/diagnostics';
import { snapshotBeforeMigration } from './backup';
import { collectWorkspaceDbStats } from './db-stats';
import { searchMessageHistory } from './message-history';
import { extractFtsFieldsFromRecord, FTS_INDEXED_SCOPES, startAsyncFtsIndexer } from './fts-indexer';
import { buildFts5MatchExpr, matchesAllTerms, parseFtsQuery } from './fts-query';
import { classifyPendingMigrations } from './migration-backup-policy';
import { migrateTaskToFlow } from './migrate-task-to-flow';
import { createProjectFileFtsIndex } from './project-fts';
import { pruneWorkspaceRetention, type RetentionPruneOptions, type RetentionPruneResult } from './retention-pruner';
import { createRunMetaSyncController, RUN_META_MIGRATION_SQL, type RunMetaSyncController } from './run-meta';
import { clearStatementCache, prepareCached } from './statement-cache';
import { startWalCheckpointer, WAL_AUTOCHECKPOINT_BACKSTOP } from './wal-checkpointer';
import { createLogger } from '../diagnostics/logger';
import { HostError, type Item, type RunEvent, type Store } from '../../shared/host';

const sqliteLog = createLogger('storage');

export interface WorkspaceStore extends Store {
  readonly db?: DatabaseSync;
  events(runId: string, afterSeq: number, limit: number): RunEvent[];
  append(event: RunEvent): void;
  pruneRetention?(options?: RetentionPruneOptions): RetentionPruneResult;
  flushFtsPending?(): number;
  getWriteEpoch?(): number;
  getDbStats?(): WorkspaceDbStats;
  close(): void;
}

const migrations: Array<string | ((db: DatabaseSync) => void)> = [
  `CREATE TABLE records (
    scope TEXT NOT NULL,
    id TEXT NOT NULL,
    body TEXT NOT NULL CHECK (json_valid(body)),
    PRIMARY KEY (scope, id)
  ) WITHOUT ROWID;
  CREATE TABLE run_events (
    run_id TEXT NOT NULL,
    seq INTEGER NOT NULL CHECK (seq > 0),
    type TEXT NOT NULL,
    payload TEXT NOT NULL CHECK (json_valid(payload)),
    PRIMARY KEY (run_id, seq)
  ) WITHOUT ROWID;`,
  `CREATE VIRTUAL TABLE records_fts USING fts5(scope UNINDEXED, item_id UNINDEXED, owner_id UNINDEXED, content, tokenize='trigram');
  INSERT INTO records_fts (scope,item_id,owner_id,content)
    SELECT scope, id, json_extract(body,'$.botId'), coalesce(json_extract(body,'$.text'),json_extract(body,'$.title'),'')
    FROM records WHERE scope IN ('bot_sessions','messages','memories');
  CREATE TRIGGER records_search_insert AFTER INSERT ON records
  WHEN new.scope IN ('bot_sessions','messages','memories') BEGIN
    INSERT INTO records_fts (scope,item_id,owner_id,content) VALUES
      (new.scope,new.id,json_extract(new.body,'$.botId'),coalesce(json_extract(new.body,'$.text'),json_extract(new.body,'$.title'),''));
  END;
  CREATE TRIGGER records_search_update AFTER UPDATE ON records
  WHEN new.scope IN ('bot_sessions','messages','memories') BEGIN
    DELETE FROM records_fts WHERE scope=old.scope AND item_id=old.id;
    INSERT INTO records_fts (scope,item_id,owner_id,content) VALUES
      (new.scope,new.id,json_extract(new.body,'$.botId'),coalesce(json_extract(new.body,'$.text'),json_extract(new.body,'$.title'),''));
  END;
  CREATE TRIGGER records_search_delete AFTER DELETE ON records
  WHEN old.scope IN ('bot_sessions','messages','memories') BEGIN
    DELETE FROM records_fts WHERE scope=old.scope AND item_id=old.id;
  END;`,
  `CREATE TABLE IF NOT EXISTS usage_ledger (
    run_id TEXT PRIMARY KEY,
    device_id TEXT NOT NULL DEFAULT 'local',
    occurred_at INTEGER NOT NULL,
    local_day TEXT NOT NULL,
    executor_kind TEXT NOT NULL,
    executor_id TEXT NOT NULL,
    executor_name TEXT NOT NULL,
    session_id TEXT,
    trigger_kind TEXT NOT NULL,
    parent_run_id TEXT,
    status TEXT NOT NULL,
    error_code TEXT,
    connection_id TEXT,
    connection_name TEXT,
    provider_key TEXT,
    harness TEXT,
    model_id TEXT,
    route_id TEXT,
    route_name TEXT,
    routing_reason TEXT,
    dispatch_decision TEXT,
    fallback_reason TEXT,
    attempt_count INTEGER NOT NULL DEFAULT 1,
    billing_kind TEXT NOT NULL DEFAULT 'unknown',
    input_tokens INTEGER,
    output_tokens INTEGER,
    cache_read_tokens INTEGER,
    cache_write_tokens INTEGER,
    reasoning_tokens INTEGER,
    total_tokens INTEGER NOT NULL DEFAULT 0,
    incomplete_usage INTEGER NOT NULL DEFAULT 0,
    cost_kind TEXT NOT NULL DEFAULT 'unpriced',
    cost_usd REAL,
    cost_currency TEXT NOT NULL DEFAULT 'USD',
    pricing_source TEXT NOT NULL DEFAULT 'none',
    queued_ms INTEGER,
    ttft_ms INTEGER,
    duration_ms INTEGER,
    generation_ms INTEGER,
    tool_calls INTEGER NOT NULL DEFAULT 0,
    tool_errors INTEGER NOT NULL DEFAULT 0,
    child_runs INTEGER NOT NULL DEFAULT 0,
    backfilled INTEGER NOT NULL DEFAULT 0
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS idx_usage_ledger_day ON usage_ledger(local_day, occurred_at DESC);
  CREATE INDEX IF NOT EXISTS idx_usage_ledger_model ON usage_ledger(harness, model_id, local_day);
  CREATE INDEX IF NOT EXISTS idx_usage_ledger_executor ON usage_ledger(executor_kind, executor_id, local_day);
  CREATE INDEX IF NOT EXISTS idx_usage_ledger_route ON usage_ledger(route_id, local_day);
  CREATE TABLE IF NOT EXISTS usage_checkpoints (
    counter_key TEXT PRIMARY KEY,
    tokens_json TEXT NOT NULL CHECK (json_valid(tokens_json)),
    updated_at INTEGER NOT NULL
  ) WITHOUT ROWID;`,
  (db: DatabaseSync) => {
    const cols = db.prepare('PRAGMA table_info(usage_ledger)').all() as Array<{ name?: string }>;
    if (!cols.some((c) => c.name === 'principal_id')) {
      db.exec("ALTER TABLE usage_ledger ADD COLUMN principal_id TEXT NOT NULL DEFAULT 'owner';");
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_usage_ledger_principal ON usage_ledger(principal_id, local_day);');
  },
  // Migration 5: Expand records_fts triggers & backfill to cover bots, tasks, and schedules for global Cmd+K FTS5 search.
  `DROP TRIGGER IF EXISTS records_search_insert;
  DROP TRIGGER IF EXISTS records_search_update;
  DROP TRIGGER IF EXISTS records_search_delete;
  DELETE FROM records_fts;
  INSERT INTO records_fts (scope,item_id,owner_id,content)
    SELECT scope, id, coalesce(json_extract(body,'$.botId'), id),
      trim(
        coalesce(json_extract(body,'$.text'), '') || ' ' ||
        coalesce(json_extract(body,'$.title'), '') || ' ' ||
        coalesce(json_extract(body,'$.name'), '') || ' ' ||
        coalesce(json_extract(body,'$.role'), '') || ' ' ||
        coalesce(json_extract(body,'$.goal'), '') || ' ' ||
        coalesce(json_extract(body,'$.summary'), '')
      )
    FROM records WHERE scope IN ('bot_sessions','messages','memories','bots','tasks','schedules');
  CREATE TRIGGER records_search_insert AFTER INSERT ON records
  WHEN new.scope IN ('bot_sessions','messages','memories','bots','tasks','schedules') BEGIN
    INSERT INTO records_fts (scope,item_id,owner_id,content) VALUES (
      new.scope,
      new.id,
      coalesce(json_extract(new.body,'$.botId'), new.id),
      trim(
        coalesce(json_extract(new.body,'$.text'), '') || ' ' ||
        coalesce(json_extract(new.body,'$.title'), '') || ' ' ||
        coalesce(json_extract(new.body,'$.name'), '') || ' ' ||
        coalesce(json_extract(new.body,'$.role'), '') || ' ' ||
        coalesce(json_extract(new.body,'$.goal'), '') || ' ' ||
        coalesce(json_extract(new.body,'$.summary'), '')
      )
    );
  END;
  CREATE TRIGGER records_search_update AFTER UPDATE ON records
  WHEN new.scope IN ('bot_sessions','messages','memories','bots','tasks','schedules') BEGIN
    DELETE FROM records_fts WHERE scope=old.scope AND item_id=old.id;
    INSERT INTO records_fts (scope,item_id,owner_id,content) VALUES (
      new.scope,
      new.id,
      coalesce(json_extract(new.body,'$.botId'), new.id),
      trim(
        coalesce(json_extract(new.body,'$.text'), '') || ' ' ||
        coalesce(json_extract(new.body,'$.title'), '') || ' ' ||
        coalesce(json_extract(new.body,'$.name'), '') || ' ' ||
        coalesce(json_extract(new.body,'$.role'), '') || ' ' ||
        coalesce(json_extract(new.body,'$.goal'), '') || ' ' ||
        coalesce(json_extract(new.body,'$.summary'), '')
      )
    );
  END;
  CREATE TRIGGER records_search_delete AFTER DELETE ON records
  WHEN old.scope IN ('bot_sessions','messages','memories','bots','tasks','schedules') BEGIN
    DELETE FROM records_fts WHERE scope=old.scope AND item_id=old.id;
  END;`,
  // Migration 6: Full-stack lossless migration of legacy Task entity records, usage ledger, and FTS5 triggers to Flow.
  (db: DatabaseSync) => {
    migrateTaskToFlow(db);
  },
  // Migration 7: Guard records_search_update trigger against non-indexed metadata updates so FTS5 avoids redundant rewrites.
  `DROP TRIGGER IF EXISTS records_search_update;
  CREATE TRIGGER records_search_update AFTER UPDATE ON records
  WHEN new.scope IN ('bot_sessions','messages','memories','bots','flows','schedules')
    AND (
      coalesce(json_extract(old.body,'$.botId'), old.id) IS NOT coalesce(json_extract(new.body,'$.botId'), new.id)
      OR coalesce(json_extract(old.body,'$.text'), '') IS NOT coalesce(json_extract(new.body,'$.text'), '')
      OR coalesce(json_extract(old.body,'$.title'), '') IS NOT coalesce(json_extract(new.body,'$.title'), '')
      OR coalesce(json_extract(old.body,'$.name'), '') IS NOT coalesce(json_extract(new.body,'$.name'), '')
      OR coalesce(json_extract(old.body,'$.role'), '') IS NOT coalesce(json_extract(new.body,'$.role'), '')
      OR coalesce(json_extract(old.body,'$.goal'), '') IS NOT coalesce(json_extract(new.body,'$.goal'), '')
      OR coalesce(json_extract(old.body,'$.summary'), '') IS NOT coalesce(json_extract(new.body,'$.summary'), '')
    )
  BEGIN
    DELETE FROM records_fts WHERE scope=old.scope AND item_id=old.id;
    INSERT INTO records_fts (scope,item_id,owner_id,content) VALUES (
      new.scope,
      new.id,
      coalesce(json_extract(new.body,'$.botId'), new.id),
      trim(
        coalesce(json_extract(new.body,'$.text'), '') || ' ' ||
        coalesce(json_extract(new.body,'$.title'), '') || ' ' ||
        coalesce(json_extract(new.body,'$.name'), '') || ' ' ||
        coalesce(json_extract(new.body,'$.role'), '') || ' ' ||
        coalesce(json_extract(new.body,'$.goal'), '') || ' ' ||
        coalesce(json_extract(new.body,'$.summary'), '')
      )
    );
  END;`,
  // Migration 8: Partial expression indexes on `records` for O(log N) scoped queries without full-table JSON parsing.
  `CREATE INDEX IF NOT EXISTS idx_records_messages_session_seq
    ON records(json_extract(body, '$.botId'), json_extract(body, '$.sessionId'), json_extract(body, '$.seq'))
    WHERE scope = 'messages';
  CREATE INDEX IF NOT EXISTS idx_records_group_messages_session_seq
    ON records(json_extract(body, '$.groupChatId'), json_extract(body, '$.groupSessionId'), json_extract(body, '$.seq'))
    WHERE scope = 'group_messages';
  CREATE INDEX IF NOT EXISTS idx_records_bot_sessions_bot_updated
    ON records(json_extract(body, '$.botId'), json_extract(body, '$.updatedAt'))
    WHERE scope = 'bot_sessions';
  CREATE INDEX IF NOT EXISTS idx_records_runs_status_created
    ON records(json_extract(body, '$.status'), json_extract(body, '$.createdAt'))
    WHERE scope = 'runs';
  CREATE INDEX IF NOT EXISTS idx_records_runs_executor_created
    ON records(json_extract(body, '$.request.executor.kind'), json_extract(body, '$.request.executor.id'), json_extract(body, '$.createdAt'))
    WHERE scope = 'runs';
  CREATE INDEX IF NOT EXISTS idx_records_runs_session_created
    ON records(json_extract(body, '$.request.target.sessionId'), json_extract(body, '$.createdAt'))
    WHERE scope = 'runs';
  CREATE INDEX IF NOT EXISTS idx_records_turn_changes_bot_session
    ON records(json_extract(body, '$.botId'), json_extract(body, '$.sessionId'), json_extract(body, '$.createdAt'))
    WHERE scope = 'turn_change_sets';
  CREATE INDEX IF NOT EXISTS idx_records_control_actions_bot_created
    ON records(json_extract(body, '$.botId'), json_extract(body, '$.createdAt'))
    WHERE scope = 'control_actions';
  CREATE INDEX IF NOT EXISTS idx_records_attention_status_created
    ON records(json_extract(body, '$.status'), json_extract(body, '$.createdAt'))
    WHERE scope = 'attention_requests';
  CREATE INDEX IF NOT EXISTS idx_records_attention_created
    ON records(json_extract(body, '$.createdAt'))
    WHERE scope = 'attention_requests';`,
  // Migration 9: Extend FTS5 full-text search triggers and index backfill to cover multi-BOT group chats and group messages.
  `DROP TRIGGER IF EXISTS records_search_insert;
  DROP TRIGGER IF EXISTS records_search_update;
  DROP TRIGGER IF EXISTS records_search_delete;
  CREATE TRIGGER records_search_insert AFTER INSERT ON records
  WHEN new.scope IN ('bot_sessions','messages','memories','bots','flows','schedules','group_chats','group_messages') BEGIN
    INSERT INTO records_fts (scope,item_id,owner_id,content) VALUES (
      new.scope,
      new.id,
      coalesce(json_extract(new.body,'$.botId'), json_extract(new.body,'$.groupChatId'), new.id),
      trim(
        coalesce(json_extract(new.body,'$.text'), '') || ' ' ||
        coalesce(json_extract(new.body,'$.title'), '') || ' ' ||
        coalesce(json_extract(new.body,'$.name'), '') || ' ' ||
        coalesce(json_extract(new.body,'$.role'), '') || ' ' ||
        coalesce(json_extract(new.body,'$.goal'), '') || ' ' ||
        coalesce(json_extract(new.body,'$.summary'), '') || ' ' ||
        coalesce(json_extract(new.body,'$.instructions'), '')
      )
    );
  END;
  CREATE TRIGGER records_search_update AFTER UPDATE ON records
  WHEN new.scope IN ('bot_sessions','messages','memories','bots','flows','schedules','group_chats','group_messages')
    AND (
      coalesce(json_extract(old.body,'$.botId'), json_extract(old.body,'$.groupChatId'), old.id)
        IS NOT coalesce(json_extract(new.body,'$.botId'), json_extract(new.body,'$.groupChatId'), new.id)
      OR coalesce(json_extract(old.body,'$.text'), '') IS NOT coalesce(json_extract(new.body,'$.text'), '')
      OR coalesce(json_extract(old.body,'$.title'), '') IS NOT coalesce(json_extract(new.body,'$.title'), '')
      OR coalesce(json_extract(old.body,'$.name'), '') IS NOT coalesce(json_extract(new.body,'$.name'), '')
      OR coalesce(json_extract(old.body,'$.role'), '') IS NOT coalesce(json_extract(new.body,'$.role'), '')
      OR coalesce(json_extract(old.body,'$.goal'), '') IS NOT coalesce(json_extract(new.body,'$.goal'), '')
      OR coalesce(json_extract(old.body,'$.summary'), '') IS NOT coalesce(json_extract(new.body,'$.summary'), '')
      OR coalesce(json_extract(old.body,'$.instructions'), '') IS NOT coalesce(json_extract(new.body,'$.instructions'), '')
    )
  BEGIN
    DELETE FROM records_fts WHERE scope=old.scope AND item_id=old.id;
    INSERT INTO records_fts (scope,item_id,owner_id,content) VALUES (
      new.scope,
      new.id,
      coalesce(json_extract(new.body,'$.botId'), json_extract(new.body,'$.groupChatId'), new.id),
      trim(
        coalesce(json_extract(new.body,'$.text'), '') || ' ' ||
        coalesce(json_extract(new.body,'$.title'), '') || ' ' ||
        coalesce(json_extract(new.body,'$.name'), '') || ' ' ||
        coalesce(json_extract(new.body,'$.role'), '') || ' ' ||
        coalesce(json_extract(new.body,'$.goal'), '') || ' ' ||
        coalesce(json_extract(new.body,'$.summary'), '') || ' ' ||
        coalesce(json_extract(new.body,'$.instructions'), '')
      )
    );
  END;
  CREATE TRIGGER records_search_delete AFTER DELETE ON records
  WHEN old.scope IN ('bot_sessions','messages','memories','bots','flows','schedules','group_chats','group_messages') BEGIN
    DELETE FROM records_fts WHERE scope=old.scope AND item_id=old.id;
  END;
  DELETE FROM records_fts WHERE scope IN ('group_chats','group_messages');
  INSERT INTO records_fts (scope,item_id,owner_id,content)
  SELECT
    scope,
    id,
    coalesce(json_extract(body,'$.botId'), json_extract(body,'$.groupChatId'), id),
    trim(
      coalesce(json_extract(body,'$.text'), '') || ' ' ||
      coalesce(json_extract(body,'$.title'), '') || ' ' ||
      coalesce(json_extract(body,'$.name'), '') || ' ' ||
      coalesce(json_extract(body,'$.role'), '') || ' ' ||
      coalesce(json_extract(body,'$.goal'), '') || ' ' ||
      coalesce(json_extract(body,'$.summary'), '') || ' ' ||
      coalesce(json_extract(body,'$.instructions'), '')
    )
  FROM records
  WHERE scope IN ('group_chats','group_messages');`,
  // Migration 10: Materialized workspace library metadata table & composite indexes for O(log N) library browsing.
  `CREATE TABLE IF NOT EXISTS library_items (
    id TEXT PRIMARY KEY,
    entry_kind TEXT NOT NULL,
    origin TEXT NOT NULL,
    source_kind TEXT NOT NULL,
    source_id TEXT NOT NULL,
    session_id TEXT,
    message_id TEXT,
    run_id TEXT,
    name TEXT NOT NULL,
    category TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    width INTEGER,
    height INTEGER,
    dangerous INTEGER NOT NULL DEFAULT 0,
    caption TEXT,
    original_attachment_id TEXT,
    created_at INTEGER NOT NULL
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS idx_library_created ON library_items(created_at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS idx_library_source ON library_items(source_kind, source_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_library_category ON library_items(category, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_library_sha256 ON library_items(sha256);
  CREATE INDEX IF NOT EXISTS idx_records_attachments_created
    ON records(json_extract(body, '$.createdAt'))
    WHERE scope = 'attachments';
  CREATE INDEX IF NOT EXISTS idx_records_artifacts_run
    ON records(json_extract(body, '$.runId'))
    WHERE scope = 'artifacts';`,
  // Migration 11: Partial expression indexes for memory lifecycle, change logs, curation batches, and frozen snapshots.
  `CREATE INDEX IF NOT EXISTS idx_records_memories_bot_status
    ON records(json_extract(body, '$.botId'), json_extract(body, '$.status'), json_extract(body, '$.tier'))
    WHERE scope = 'memories';
  CREATE INDEX IF NOT EXISTS idx_records_memory_changelog_bot_epoch
    ON records(json_extract(body, '$.botId'), json_extract(body, '$.epoch'))
    WHERE scope = 'memory_change_log';
  CREATE INDEX IF NOT EXISTS idx_records_memory_curation_batches_bot_created
    ON records(json_extract(body, '$.botId'), json_extract(body, '$.createdAt') DESC)
    WHERE scope = 'memory_curation_batches';
  CREATE INDEX IF NOT EXISTS idx_records_memory_snapshots_bot
    ON records(json_extract(body, '$.botId'), json_extract(body, '$.sessionId'))
    WHERE scope = 'memory_session_snapshots';`,
  // Migration 12: Partial expression indexes for O(log N) Unified Inbox aggregation and triage ledger reads.
  `CREATE INDEX IF NOT EXISTS idx_records_memory_candidates_status
    ON records(json_extract(body, '$.status'), json_extract(body, '$.createdAt'))
    WHERE scope = 'memory_candidates';
  CREATE INDEX IF NOT EXISTS idx_records_follow_ups_status
    ON records(json_extract(body, '$.status'), json_extract(body, '$.updatedAt'))
    WHERE scope = 'follow_ups';
  CREATE INDEX IF NOT EXISTS idx_records_inbox_triage_principal
    ON records(json_extract(body, '$.principalId'), json_extract(body, '$.updatedAt'))
    WHERE scope = 'inbox_triage';`,
  // Migration 13: Partial expression indexes for cumulative Flow retrospective optimization suggestions.
  `CREATE INDEX IF NOT EXISTS idx_records_flow_opt_suggestions_status_created
    ON records(json_extract(body, '$.status'), json_extract(body, '$.createdAt') DESC)
    WHERE scope = 'flow_optimization_suggestions';
  CREATE INDEX IF NOT EXISTS idx_records_flow_opt_suggestions_flow_created
    ON records(json_extract(body, '$.flowId'), json_extract(body, '$.createdAt') DESC)
    WHERE scope = 'flow_optimization_suggestions';`,
  // Migration 14: Idempotent per-request usage receipts table for non-destructive failure & crash usage accounting.
  `CREATE TABLE IF NOT EXISTS run_usage_receipts (
    run_id TEXT NOT NULL,
    settlement_id TEXT NOT NULL,
    receipt_id TEXT NOT NULL,
    connection_id TEXT,
    provider_key TEXT,
    harness TEXT,
    model_id TEXT,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    reasoning_tokens INTEGER NOT NULL DEFAULT 0,
    context_tokens INTEGER,
    recorded_at INTEGER NOT NULL,
    settled INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (run_id, settlement_id, receipt_id)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS idx_run_usage_receipts_unsettled
    ON run_usage_receipts(settled, run_id);`,
  // Migration 15: Partial expression indexes for O(log N) switch-offer & group-chat run lookups without scanning `runs`.
  `CREATE INDEX IF NOT EXISTS idx_records_runs_switch_offer
    ON records(json_type(body, '$.switchOffer'), json_extract(body, '$.createdAt'))
    WHERE scope = 'runs';
  CREATE INDEX IF NOT EXISTS idx_records_runs_group_created
    ON records(
      json_extract(body, '$.request.trigger'),
      json_extract(body, '$.request.target.groupChatId'),
      json_extract(body, '$.createdAt')
    )
    WHERE scope = 'runs';`,
  // Migration 16: Extend records_fts triggers and indexes to cover `projects` and `project_file_index` for full-project & Cmd+K search.
  `DROP TRIGGER IF EXISTS records_search_insert;
  DROP TRIGGER IF EXISTS records_search_update;
  DROP TRIGGER IF EXISTS records_search_delete;
  CREATE TRIGGER records_search_insert AFTER INSERT ON records
  WHEN new.scope IN ('bot_sessions','messages','memories','bots','flows','schedules','group_chats','group_messages','projects','project_file_index') BEGIN
    INSERT INTO records_fts (scope,item_id,owner_id,content) VALUES (
      new.scope,
      new.id,
      CASE
        WHEN new.scope = 'project_file_index' THEN coalesce(json_extract(new.body,'$.projectId'), new.id)
        ELSE coalesce(json_extract(new.body,'$.botId'), json_extract(new.body,'$.groupChatId'), new.id)
      END,
      trim(
        coalesce(json_extract(new.body,'$.text'), '') || ' ' ||
        coalesce(json_extract(new.body,'$.title'), '') || ' ' ||
        coalesce(json_extract(new.body,'$.name'), '') || ' ' ||
        coalesce(json_extract(new.body,'$.role'), '') || ' ' ||
        coalesce(json_extract(new.body,'$.goal'), '') || ' ' ||
        coalesce(json_extract(new.body,'$.summary'), '') || ' ' ||
        coalesce(json_extract(new.body,'$.instructions'), '') || ' ' ||
        coalesce(json_extract(new.body,'$.relPath'), '') || ' ' ||
        coalesce(json_extract(new.body,'$.frontmatterTokens'), '') || ' ' ||
        coalesce(json_extract(new.body,'$.bodyText'), '')
      )
    );
  END;
  CREATE TRIGGER records_search_update AFTER UPDATE ON records
  WHEN new.scope IN ('bot_sessions','messages','memories','bots','flows','schedules','group_chats','group_messages','projects','project_file_index')
    AND (
      CASE
        WHEN old.scope = 'project_file_index' THEN coalesce(json_extract(old.body,'$.projectId'), old.id)
        ELSE coalesce(json_extract(old.body,'$.botId'), json_extract(old.body,'$.groupChatId'), old.id)
      END
        IS NOT
      CASE
        WHEN new.scope = 'project_file_index' THEN coalesce(json_extract(new.body,'$.projectId'), new.id)
        ELSE coalesce(json_extract(new.body,'$.botId'), json_extract(new.body,'$.groupChatId'), new.id)
      END
      OR coalesce(json_extract(old.body,'$.text'), '') IS NOT coalesce(json_extract(new.body,'$.text'), '')
      OR coalesce(json_extract(old.body,'$.title'), '') IS NOT coalesce(json_extract(new.body,'$.title'), '')
      OR coalesce(json_extract(old.body,'$.name'), '') IS NOT coalesce(json_extract(new.body,'$.name'), '')
      OR coalesce(json_extract(old.body,'$.role'), '') IS NOT coalesce(json_extract(new.body,'$.role'), '')
      OR coalesce(json_extract(old.body,'$.goal'), '') IS NOT coalesce(json_extract(new.body,'$.goal'), '')
      OR coalesce(json_extract(old.body,'$.summary'), '') IS NOT coalesce(json_extract(new.body,'$.summary'), '')
      OR coalesce(json_extract(old.body,'$.instructions'), '') IS NOT coalesce(json_extract(new.body,'$.instructions'), '')
      OR coalesce(json_extract(old.body,'$.relPath'), '') IS NOT coalesce(json_extract(new.body,'$.relPath'), '')
      OR coalesce(json_extract(old.body,'$.frontmatterTokens'), '') IS NOT coalesce(json_extract(new.body,'$.frontmatterTokens'), '')
      OR coalesce(json_extract(old.body,'$.bodyText'), '') IS NOT coalesce(json_extract(new.body,'$.bodyText'), '')
    )
  BEGIN
    DELETE FROM records_fts WHERE scope=old.scope AND item_id=old.id;
    INSERT INTO records_fts (scope,item_id,owner_id,content) VALUES (
      new.scope,
      new.id,
      CASE
        WHEN new.scope = 'project_file_index' THEN coalesce(json_extract(new.body,'$.projectId'), new.id)
        ELSE coalesce(json_extract(new.body,'$.botId'), json_extract(new.body,'$.groupChatId'), new.id)
      END,
      trim(
        coalesce(json_extract(new.body,'$.text'), '') || ' ' ||
        coalesce(json_extract(new.body,'$.title'), '') || ' ' ||
        coalesce(json_extract(new.body,'$.name'), '') || ' ' ||
        coalesce(json_extract(new.body,'$.role'), '') || ' ' ||
        coalesce(json_extract(new.body,'$.goal'), '') || ' ' ||
        coalesce(json_extract(new.body,'$.summary'), '') || ' ' ||
        coalesce(json_extract(new.body,'$.instructions'), '') || ' ' ||
        coalesce(json_extract(new.body,'$.relPath'), '') || ' ' ||
        coalesce(json_extract(new.body,'$.frontmatterTokens'), '') || ' ' ||
        coalesce(json_extract(new.body,'$.bodyText'), '')
      )
    );
  END;
  CREATE TRIGGER records_search_delete AFTER DELETE ON records
  WHEN old.scope IN ('bot_sessions','messages','memories','bots','flows','schedules','group_chats','group_messages','projects','project_file_index') BEGIN
    DELETE FROM records_fts WHERE scope=old.scope AND item_id=old.id;
  END;
  DELETE FROM records_fts WHERE scope IN ('projects','project_file_index');
  INSERT INTO records_fts (scope,item_id,owner_id,content)
  SELECT
    scope,
    id,
    CASE
      WHEN scope = 'project_file_index' THEN coalesce(json_extract(body,'$.projectId'), id)
      ELSE id
    END,
    trim(
      coalesce(json_extract(body,'$.name'), '') || ' ' ||
      coalesce(json_extract(body,'$.title'), '') || ' ' ||
      coalesce(json_extract(body,'$.relPath'), '') || ' ' ||
      coalesce(json_extract(body,'$.frontmatterTokens'), '') || ' ' ||
      coalesce(json_extract(body,'$.bodyText'), '')
    )
  FROM records
  WHERE scope IN ('projects','project_file_index');
  CREATE INDEX IF NOT EXISTS idx_records_project_file_index_project
    ON records(json_extract(body, '$.projectId'), json_extract(body, '$.relPath'))
    WHERE scope = 'project_file_index';`,
  // Migration 17: Host-local FTS5 full-text index for project files & PDF sidecars (never stored inside user project folders).
  `CREATE VIRTUAL TABLE IF NOT EXISTS project_files_fts USING fts5(
    project_id UNINDEXED,
    rel_path UNINDEXED,
    title,
    frontmatter_text,
    body,
    tokenize='trigram'
  );
  DELETE FROM records WHERE scope = 'project_file_index';
  DELETE FROM records_fts WHERE scope = 'project_file_index';`,
  // Migration 18: Move records_fts updates off main-thread write transactions via lightweight records_fts_pending queue.
  `CREATE TABLE IF NOT EXISTS records_fts_pending (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    scope TEXT NOT NULL,
    item_id TEXT NOT NULL,
    op TEXT NOT NULL CHECK (op IN ('upsert', 'delete'))
  );
  CREATE INDEX IF NOT EXISTS idx_records_fts_pending_key ON records_fts_pending(scope, item_id);
  DROP TRIGGER IF EXISTS records_search_insert;
  DROP TRIGGER IF EXISTS records_search_update;
  DROP TRIGGER IF EXISTS records_search_delete;
  CREATE TRIGGER records_search_insert AFTER INSERT ON records
  WHEN new.scope IN ('bot_sessions','messages','memories','bots','flows','schedules','group_chats','group_messages','projects') BEGIN
    INSERT INTO records_fts_pending (scope, item_id, op) VALUES (new.scope, new.id, 'upsert');
  END;
  CREATE TRIGGER records_search_update AFTER UPDATE ON records
  WHEN new.scope IN ('bot_sessions','messages','memories','bots','flows','schedules','group_chats','group_messages','projects')
    AND (
      coalesce(json_extract(old.body,'$.botId'), json_extract(old.body,'$.groupChatId'), old.id)
        IS NOT coalesce(json_extract(new.body,'$.botId'), json_extract(new.body,'$.groupChatId'), new.id)
      OR coalesce(json_extract(old.body,'$.text'), '') IS NOT coalesce(json_extract(new.body,'$.text'), '')
      OR coalesce(json_extract(old.body,'$.title'), '') IS NOT coalesce(json_extract(new.body,'$.title'), '')
      OR coalesce(json_extract(old.body,'$.name'), '') IS NOT coalesce(json_extract(new.body,'$.name'), '')
      OR coalesce(json_extract(old.body,'$.role'), '') IS NOT coalesce(json_extract(new.body,'$.role'), '')
      OR coalesce(json_extract(old.body,'$.goal'), '') IS NOT coalesce(json_extract(new.body,'$.goal'), '')
      OR coalesce(json_extract(old.body,'$.summary'), '') IS NOT coalesce(json_extract(new.body,'$.summary'), '')
      OR coalesce(json_extract(old.body,'$.instructions'), '') IS NOT coalesce(json_extract(new.body,'$.instructions'), '')
    )
  BEGIN
    INSERT INTO records_fts_pending (scope, item_id, op) VALUES (new.scope, new.id, 'upsert');
  END;
  CREATE TRIGGER records_search_delete AFTER DELETE ON records
  WHEN old.scope IN ('bot_sessions','messages','memories','bots','flows','schedules','group_chats','group_messages','projects') BEGIN
    INSERT INTO records_fts_pending (scope, item_id, op) VALUES (old.scope, old.id, 'delete');
  END;`,
  // Migration 19: Additive partial expression indexes for O(log N) schedule occurrence status & alert queries.
  `CREATE INDEX IF NOT EXISTS idx_records_schedule_occurrences_sched_ts
    ON records(json_extract(body, '$.scheduleId'), json_extract(body, '$.scheduledForUtc'))
    WHERE scope = 'schedule_occurrences';
  CREATE INDEX IF NOT EXISTS idx_records_schedule_occurrences_status_ts
    ON records(json_extract(body, '$.status'), json_extract(body, '$.scheduledForUtc'))
    WHERE scope = 'schedule_occurrences';`,
  // Migration 20: Additive persistent session file history for cross-restart bare-filename link resolution.
  `CREATE TABLE IF NOT EXISTS session_file_history (
    session_id TEXT PRIMARY KEY,
    owner_kind TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    paths_json TEXT NOT NULL CHECK (json_valid(paths_json)),
    folders_json TEXT NOT NULL CHECK (json_valid(folders_json)),
    updated_at INTEGER NOT NULL
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS idx_session_file_history_owner
    ON session_file_history(owner_kind, owner_id, updated_at DESC);`,
  // Migration 21: Chunked host-local FTS5 index for project files (up to 4 MiB per text file with exact line provenance).
  `CREATE VIRTUAL TABLE IF NOT EXISTS project_file_chunks_fts USING fts5(
    project_id UNINDEXED,
    rel_path UNINDEXED,
    chunk_index UNINDEXED,
    start_line UNINDEXED,
    end_line UNINDEXED,
    title,
    frontmatter_text,
    body,
    tokenize='trigram'
  );
  DELETE FROM project_files_fts;
  DELETE FROM records WHERE scope = 'project_file_index';`,
  // Migration 22: Additive local Int8-quantized vector store (VACUUM INTO & multi-connection safe).
  `CREATE TABLE IF NOT EXISTS vector_embeddings (
    entity_kind TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    chunk_index INTEGER NOT NULL DEFAULT 0,
    session_id TEXT,
    start_line INTEGER,
    end_line INTEGER,
    snippet_preview TEXT,
    model_fingerprint TEXT NOT NULL,
    dims INTEGER NOT NULL,
    quantization TEXT NOT NULL DEFAULT 'int8',
    norm_scale REAL NOT NULL,
    vector_blob BLOB NOT NULL,
    content_sha256 TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (entity_kind, owner_id, entity_id, chunk_index, model_fingerprint)
  );
  CREATE INDEX IF NOT EXISTS idx_vec_scope
    ON vector_embeddings (entity_kind, owner_id, model_fingerprint);
  CREATE INDEX IF NOT EXISTS idx_vec_entity_cleanup
    ON vector_embeddings (entity_kind, owner_id, entity_id);
  CREATE INDEX IF NOT EXISTS idx_vec_session_cleanup
    ON vector_embeddings (entity_kind, session_id);`,
  // Migration 23: Additive partial expression indexes for P0-1 hot-path full-table scan elimination.
  `CREATE INDEX IF NOT EXISTS idx_records_messages_uiblocks_created
    ON records(json_type(body, '$.uiBlocks'), json_extract(body, '$.createdAt') DESC)
    WHERE scope = 'messages';
  CREATE INDEX IF NOT EXISTS idx_records_bot_sessions_chat_unread
    ON records(scope, json_extract(body, '$.botId'), json_extract(body, '$.lastAssistantMessageAt') DESC)
    WHERE scope = 'bot_sessions'
      AND json_extract(body, '$.purpose') = 'chat'
      AND COALESCE(json_extract(body, '$.archived'), 0) != 1;
  CREATE INDEX IF NOT EXISTS idx_records_group_sessions_group_updated
    ON records(scope, json_extract(body, '$.groupChatId'), json_extract(body, '$.updatedAt') DESC)
    WHERE scope = 'group_sessions'
      AND COALESCE(json_extract(body, '$.archived'), 0) != 1;
  CREATE INDEX IF NOT EXISTS idx_records_run_attempts_run
    ON records(json_extract(body, '$.runId'))
    WHERE scope = 'run_attempts';
  CREATE INDEX IF NOT EXISTS idx_records_runs_mcp_auth_server
    ON records(json_extract(body, '$.result.mcpAuthRequired.serverId'), json_extract(body, '$.createdAt') DESC)
    WHERE scope = 'runs' AND json_extract(body, '$.result.mcpAuthRequired.serverId') IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_records_runs_terminal_ended
    ON records(scope, COALESCE(json_extract(body, '$.endedAt'), json_extract(body, '$.createdAt')) DESC)
    WHERE scope = 'runs'
      AND json_extract(body, '$.status') IN ('succeeded', 'failed', 'interrupted', 'partial')
      AND COALESCE(json_extract(body, '$.request.trigger'), '') NOT IN (
        'memory_review', 'memory_curation', 'flow_retrospective', 'flow_builder', 'follow_up'
      );`,
  // Migration 24: Composite partial expression index including `id` for zero-sort SQLite row-value cursor seek in Flow history.
  `CREATE INDEX IF NOT EXISTS idx_records_runs_executor_created_id
    ON records(json_extract(body, '$.request.executor.kind'), json_extract(body, '$.request.executor.id'), json_extract(body, '$.createdAt'), id)
    WHERE scope = 'runs';`,
  // Migration 25: Additive partial expression index for global chronological `runs.list({ limit })` queries without full-table scan or TEMP B-TREE sort.
  // Scoping the partial predicate with `json_extract(body, '$.createdAt') IS NOT NULL` prevents SQLite from hijacking narrower partial indexes (such as `idx_records_runs_mcp_auth_server`) when ANALYZE has not run.
  `CREATE INDEX IF NOT EXISTS idx_records_runs_created
    ON records(scope, json_extract(body, '$.createdAt') DESC)
    WHERE scope = 'runs' AND json_extract(body, '$.createdAt') IS NOT NULL;`,
  // Migration 26: Additive partial expression indexes to eliminate remaining full-table scans on attachments, child runs, and session-scoped messages.
  `CREATE INDEX IF NOT EXISTS idx_records_attachments_run
    ON records(json_extract(body, '$.runId'))
    WHERE scope = 'attachments' AND json_extract(body, '$.runId') IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_records_attachments_session
    ON records(json_extract(body, '$.sessionId'))
    WHERE scope = 'attachments' AND json_extract(body, '$.sessionId') IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_records_attachments_group_session
    ON records(json_extract(body, '$.groupChatId'), json_extract(body, '$.sessionId'))
    WHERE scope = 'attachments' AND json_extract(body, '$.groupChatId') IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_records_attachments_group
    ON records(json_extract(body, '$.groupChatId'))
    WHERE scope = 'attachments' AND json_extract(body, '$.groupChatId') IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_records_attachments_owner
    ON records(json_extract(body, '$.owner.id'))
    WHERE scope = 'attachments' AND json_extract(body, '$.owner.id') IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_records_attachments_sha256
    ON records(json_extract(body, '$.sha256'))
    WHERE scope = 'attachments' AND json_extract(body, '$.sha256') IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_records_attachments_bot
    ON records(json_extract(body, '$.botId'))
    WHERE scope = 'attachments' AND json_extract(body, '$.botId') IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_records_runs_parent
    ON records(json_extract(body, '$.request.parentRunId'))
    WHERE scope = 'runs' AND json_extract(body, '$.request.parentRunId') IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_records_messages_session_only
    ON records(json_extract(body, '$.sessionId'), json_extract(body, '$.seq'))
    WHERE scope = 'messages';
  CREATE INDEX IF NOT EXISTS idx_records_group_messages_session_only
    ON records(json_extract(body, '$.groupSessionId'), json_extract(body, '$.seq'))
    WHERE scope = 'group_messages';
  CREATE INDEX IF NOT EXISTS idx_records_memories_bot
    ON records(json_extract(body, '$.botId'))
    WHERE scope = 'memories';`,
  // Migration 27: Additive `WITHOUT ROWID` materialized run metadata summary table (`run_meta`).
  RUN_META_MIGRATION_SQL,
];

export const CURRENT_SCHEMA_VERSION = migrations.length;

export function openWorkspace(
  root: string,
  onChange: (notify: boolean, scopes?: readonly string[]) => void = () => {},
): WorkspaceStore {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const path = join(root, 'workspace.sqlite');
  const db = new DatabaseSync(path);
  let runMeta: RunMetaSyncController;
  try {
    chmodSync(path, 0o600);
    db.exec('PRAGMA busy_timeout=5000;');
    const pageCount = Number(
      (db.prepare('PRAGMA page_count').get() as { page_count?: number } | undefined)?.page_count ?? 0,
    );
    if (pageCount === 0) {
      // Enable INCREMENTAL auto_vacuum on fresh workspaces BEFORE journal_mode=WAL writes page 1,
      // so bounded `PRAGMA incremental_vacuum(N)` genuinely reclaims freelist pages without full VACUUM.
      db.exec('PRAGMA auto_vacuum = INCREMENTAL;');
    }
    db.exec(
      `PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=${WAL_AUTOCHECKPOINT_BACKSTOP}; PRAGMA foreign_keys=ON; PRAGMA synchronous=NORMAL; PRAGMA cache_size=-65536;`,
    );
    const current = Number(db.prepare('PRAGMA user_version').get()?.user_version);
    if (current > migrations.length) throw new HostError('STORAGE_NEWER_VERSION');
    const pendingMigrations = current < migrations.length ? migrations.slice(current) : [];
    const backupPolicy = classifyPendingMigrations(pendingMigrations);
    if (current && pendingMigrations.length > 0 && !backupPolicy.skipBackup) {
      snapshotBeforeMigration(db, root, current);
    }
    if (pendingMigrations.length > 0) {
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const migration of pendingMigrations) {
          if (typeof migration === 'string') db.exec(migration);
          else migration(db);
        }
        db.exec(`PRAGMA user_version=${migrations.length}`);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    }
    runMeta = createRunMetaSyncController(db);
  } catch (error) {
    db.close();
    throw error;
  }

  const ftsIndexer = startAsyncFtsIndexer(path);
  const walCheckpointer = startWalCheckpointer(path);
  let writeEpoch = 1;

  const read = db.prepare('SELECT body FROM records WHERE scope=? AND id=?');
  const list = db.prepare('SELECT body FROM records WHERE scope=? ORDER BY id');
  const put = db.prepare(`INSERT INTO records (scope,id,body) VALUES (?,?,?)
    ON CONFLICT (scope,id) DO UPDATE SET body=excluded.body`);
  const remove = db.prepare('DELETE FROM records WHERE scope=? AND id=?');
  const redact = db.prepare("UPDATE run_events SET payload='{}' WHERE run_id=? AND type='delta'");
  const append = db.prepare('INSERT INTO run_events (run_id,seq,type,payload) VALUES (?,?,?,?)');
  const events = db.prepare('SELECT seq,type,payload FROM run_events WHERE run_id=? AND seq>? ORDER BY seq LIMIT ?');
  const search =
    db.prepare(`SELECT records.id AS item_id, records_fts.content AS fts_content, records.body FROM records_fts JOIN records
    ON records.scope=records_fts.scope AND records.id=records_fts.item_id
    WHERE records_fts MATCH ? AND records_fts.scope=? AND owner_id=?
      AND NOT EXISTS (SELECT 1 FROM records_fts_pending p WHERE p.scope = records_fts.scope AND p.item_id = records_fts.item_id)
    ORDER BY rank,item_id LIMIT 200`);
  const shortSearch =
    db.prepare(`SELECT records.id AS item_id, records_fts.content AS fts_content, records.body FROM records_fts JOIN records
    ON records.scope=records_fts.scope AND records.id=records_fts.item_id
    WHERE records_fts.scope=? AND owner_id=? AND instr(lower(content),lower(?))>0
      AND NOT EXISTS (SELECT 1 FROM records_fts_pending p WHERE p.scope = records_fts.scope AND p.item_id = records_fts.item_id)
    ORDER BY item_id LIMIT 200`);
  const globalSearch =
    db.prepare(`SELECT records_fts.scope, records_fts.item_id, records_fts.owner_id, records_fts.content AS fts_content, records.body
    FROM records_fts JOIN records
    ON records.scope=records_fts.scope AND records.id=records_fts.item_id
    WHERE records_fts MATCH ?
      AND NOT EXISTS (SELECT 1 FROM records_fts_pending p WHERE p.scope = records_fts.scope AND p.item_id = records_fts.item_id)
    ORDER BY rank, records_fts.item_id LIMIT ?`);
  const globalShortSearch =
    db.prepare(`SELECT records_fts.scope, records_fts.item_id, records_fts.owner_id, records_fts.content AS fts_content, records.body
    FROM records_fts JOIN records
    ON records.scope=records_fts.scope AND records.id=records_fts.item_id
    WHERE instr(lower(content),lower(?))>0
      AND NOT EXISTS (SELECT 1 FROM records_fts_pending p WHERE p.scope = records_fts.scope AND p.item_id = records_fts.item_id)
    ORDER BY records_fts.item_id LIMIT ?`);
  const readPendingScoped = db.prepare(
    `SELECT p.item_id, p.op, r.body
     FROM records_fts_pending p
     LEFT JOIN records r ON r.scope = p.scope AND r.id = p.item_id
     WHERE p.scope = ?
     ORDER BY p.seq ASC`,
  );
  const readPendingAll = db.prepare(
    `SELECT p.scope, p.item_id, p.op, r.body
     FROM records_fts_pending p
     LEFT JOIN records r ON r.scope = p.scope AND r.id = p.item_id
     ORDER BY p.seq ASC`,
  );
  const projectFileFts = createProjectFileFtsIndex(db);
  let transactionDepth = 0;
  let pendingChange = false;
  let pendingNotification = false;
  let pendingScopes = new Set<string>();
  let pendingAfterCommit: Array<() => void> = [];

  function changed(notify = false, scope?: string) {
    if (!transactionDepth) return onChange(notify, scope ? [scope] : undefined);
    pendingChange = true;
    pendingNotification ||= notify;
    if (scope) pendingScopes.add(scope);
  }

  return {
    db,
    get<T extends Item>(scope: string, id: string): T | undefined {
      const row = read.get(scope, id);
      return row ? (JSON.parse(String(row.body)) as T) : undefined;
    },
    list<T extends Item>(scope: string): T[] {
      return list.all(scope).map((row) => JSON.parse(String(row.body)) as T);
    },
    search<T extends Item>(scope: string, ownerId: string, query: string): T[] {
      const parsed = parseFtsQuery(query);
      if (parsed.allTerms.length === 0 || !ownerId) return [];
      const pendingRows = readPendingScoped.all(scope) as Array<{
        item_id?: string;
        op?: string;
        body?: string | null;
      }>;
      const latestPending = new Map<string, { op: string; body?: string }>();
      for (const p of pendingRows) {
        if (typeof p.item_id !== 'string') continue;
        latestPending.set(p.item_id, {
          op: String(p.op ?? 'upsert'),
          body: typeof p.body === 'string' ? p.body : undefined,
        });
      }
      const extraShortTerms = parsed.trigramTerms.length > 0 ? parsed.shortTerms : parsed.shortTerms.slice(1);
      let ftsRows: Array<{ item_id?: string; fts_content?: string; body?: string }>;
      if (extraShortTerms.length === 0) {
        ftsRows = (
          parsed.trigramTerms.length > 0
            ? search.all(buildFts5MatchExpr(parsed.trigramTerms), scope, ownerId)
            : shortSearch.all(scope, ownerId, parsed.shortTerms[0]!)
        ) as Array<{ item_id?: string; fts_content?: string; body?: string }>;
      } else {
        const shortClauses = extraShortTerms.map(() => 'AND instr(lower(content), lower(?)) > 0').join(' ');
        if (parsed.trigramTerms.length > 0) {
          ftsRows = prepareCached(
            db,
            `SELECT records.id AS item_id, records_fts.content AS fts_content, records.body FROM records_fts JOIN records
               ON records.scope=records_fts.scope AND records.id=records_fts.item_id
               WHERE records_fts MATCH ? AND records_fts.scope=? AND owner_id=? ${shortClauses}
                 AND NOT EXISTS (SELECT 1 FROM records_fts_pending p WHERE p.scope = records_fts.scope AND p.item_id = records_fts.item_id)
               ORDER BY rank, item_id LIMIT 200`,
          ).all(buildFts5MatchExpr(parsed.trigramTerms), scope, ownerId, ...extraShortTerms) as Array<{
            item_id?: string;
            fts_content?: string;
            body?: string;
          }>;
        } else {
          ftsRows = prepareCached(
            db,
            `SELECT records.id AS item_id, records_fts.content AS fts_content, records.body FROM records_fts JOIN records
               ON records.scope=records_fts.scope AND records.id=records_fts.item_id
               WHERE records_fts.scope=? AND owner_id=? AND instr(lower(content), lower(?)) > 0 ${shortClauses}
                 AND NOT EXISTS (SELECT 1 FROM records_fts_pending p WHERE p.scope = records_fts.scope AND p.item_id = records_fts.item_id)
               ORDER BY item_id LIMIT 200`,
          ).all(scope, ownerId, parsed.shortTerms[0]!, ...extraShortTerms) as Array<{
            item_id?: string;
            fts_content?: string;
            body?: string;
          }>;
        }
      }
      const out: T[] = [];
      const seen = new Set<string>();
      for (const row of ftsRows) {
        const itemId = String(row.item_id);
        if (latestPending.has(itemId) || seen.has(itemId)) continue;
        seen.add(itemId);
        out.push(JSON.parse(String(row.body)) as T);
        if (out.length >= 150) break;
      }
      if (latestPending.size > 0 && out.length < 150) {
        for (const [itemId, entry] of latestPending) {
          if (entry.op === 'delete' || !entry.body || seen.has(itemId)) continue;
          const fields = extractFtsFieldsFromRecord(scope, itemId, entry.body);
          if (fields.ownerId !== ownerId) continue;
          if (!matchesAllTerms(fields.content, parsed.allTerms)) continue;
          seen.add(itemId);
          out.push(JSON.parse(entry.body) as T);
          if (out.length >= 150) break;
        }
      }
      return out;
    },
    searchMessageHistory: (query) => searchMessageHistory(db, query),
    searchGlobal(query: string, limit = 40) {
      const parsed = parseFtsQuery(query);
      if (parsed.allTerms.length === 0) return [];
      const capped = Math.max(1, Math.min(100, Math.floor(limit)));
      const pendingRows = readPendingAll.all() as Array<{
        scope?: string;
        item_id?: string;
        op?: string;
        body?: string | null;
      }>;
      const latestPending = new Map<string, { scope: string; itemId: string; op: string; body?: string }>();
      for (const p of pendingRows) {
        if (typeof p.scope !== 'string' || typeof p.item_id !== 'string') continue;
        latestPending.set(`${p.scope}\u0000${p.item_id}`, {
          scope: p.scope,
          itemId: p.item_id,
          op: String(p.op ?? 'upsert'),
          body: typeof p.body === 'string' ? p.body : undefined,
        });
      }
      const extraShortTerms = parsed.trigramTerms.length > 0 ? parsed.shortTerms : parsed.shortTerms.slice(1);
      let ftsRows: Array<{ scope?: string; item_id?: string; owner_id?: string; fts_content?: string; body?: string }>;
      if (extraShortTerms.length === 0) {
        ftsRows = (
          parsed.trigramTerms.length > 0
            ? globalSearch.all(buildFts5MatchExpr(parsed.trigramTerms), capped)
            : globalShortSearch.all(parsed.shortTerms[0]!, capped)
        ) as Array<{ scope?: string; item_id?: string; owner_id?: string; fts_content?: string; body?: string }>;
      } else {
        const shortClauses = extraShortTerms.map(() => 'AND instr(lower(content), lower(?)) > 0').join(' ');
        if (parsed.trigramTerms.length > 0) {
          ftsRows = prepareCached(
            db,
            `SELECT records_fts.scope, records_fts.item_id, records_fts.owner_id, records_fts.content AS fts_content, records.body
               FROM records_fts JOIN records
               ON records.scope=records_fts.scope AND records.id=records_fts.item_id
               WHERE records_fts MATCH ? ${shortClauses}
                 AND NOT EXISTS (SELECT 1 FROM records_fts_pending p WHERE p.scope = records_fts.scope AND p.item_id = records_fts.item_id)
               ORDER BY rank, records_fts.item_id LIMIT ?`,
          ).all(buildFts5MatchExpr(parsed.trigramTerms), ...extraShortTerms, capped) as Array<{
            scope?: string;
            item_id?: string;
            owner_id?: string;
            fts_content?: string;
            body?: string;
          }>;
        } else {
          ftsRows = prepareCached(
            db,
            `SELECT records_fts.scope, records_fts.item_id, records_fts.owner_id, records_fts.content AS fts_content, records.body
               FROM records_fts JOIN records
               ON records.scope=records_fts.scope AND records.id=records_fts.item_id
               WHERE instr(lower(content), lower(?)) > 0 ${shortClauses}
                 AND NOT EXISTS (SELECT 1 FROM records_fts_pending p WHERE p.scope = records_fts.scope AND p.item_id = records_fts.item_id)
               ORDER BY records_fts.item_id LIMIT ?`,
          ).all(parsed.shortTerms[0]!, ...extraShortTerms, capped) as Array<{
            scope?: string;
            item_id?: string;
            owner_id?: string;
            fts_content?: string;
            body?: string;
          }>;
        }
      }
      const results: Array<{ scope: string; id: string; ownerId?: string; body: Item }> = [];
      const seen = new Set<string>();
      for (const row of ftsRows) {
        const scope = String(row.scope);
        const id = String(row.item_id);
        const key = `${scope}\u0000${id}`;
        if (latestPending.has(key) || seen.has(key)) continue;
        seen.add(key);
        results.push({
          scope,
          id,
          ownerId: typeof row.owner_id === 'string' ? row.owner_id : undefined,
          body: JSON.parse(String(row.body)) as Item,
        });
        if (results.length >= capped) break;
      }
      if (latestPending.size > 0 && results.length < capped) {
        for (const [key, entry] of latestPending) {
          if (entry.op === 'delete' || !entry.body || seen.has(key)) continue;
          const fields = extractFtsFieldsFromRecord(entry.scope, entry.itemId, entry.body);
          if (!matchesAllTerms(fields.content, parsed.allTerms)) continue;
          seen.add(key);
          results.push({
            scope: entry.scope,
            id: entry.itemId,
            ownerId: fields.ownerId,
            body: JSON.parse(entry.body) as Item,
          });
          if (results.length >= capped) break;
        }
      }
      return results;
    },
    upsertProjectFileFts(entry) {
      projectFileFts.upsert(entry);
    },
    deleteProjectFileFts(projectId, relPath) {
      projectFileFts.deleteOne(projectId, relPath);
    },
    deleteAllProjectFilesFts(projectId) {
      projectFileFts.deleteAll(projectId);
    },
    searchProjectBodyChunks: projectFileFts.bodyChunks,
    searchProjectFilesFts(params) {
      return projectFileFts.search(params);
    },
    put<T extends Item>(scope: string, item: T): T {
      put.run(scope, item.id, JSON.stringify(item));
      if (scope === 'runs') runMeta.upsert(item);
      writeEpoch += 1;
      if (transactionDepth === 0) walCheckpointer.notifyCommit();
      if (FTS_INDEXED_SCOPES.has(scope)) ftsIndexer.notifyWrite();
      changed(scope === 'attention_requests', scope);
      return item;
    },
    putWithScope<T extends Item>(scope: string, item: T, emitScope?: string): T {
      put.run(scope, item.id, JSON.stringify(item));
      if (scope === 'runs') runMeta.upsert(item);
      writeEpoch += 1;
      if (transactionDepth === 0) walCheckpointer.notifyCommit();
      if (FTS_INDEXED_SCOPES.has(scope)) ftsIndexer.notifyWrite();
      const effectiveScope = emitScope ?? scope;
      changed(effectiveScope === 'attention_requests', effectiveScope);
      return item;
    },
    remove(scope, id) {
      if (remove.run(scope, id).changes) {
        if (scope === 'runs') runMeta.remove(id);
        writeEpoch += 1;
        if (transactionDepth === 0) walCheckpointer.notifyCommit();
        if (FTS_INDEXED_SCOPES.has(scope)) ftsIndexer.notifyWrite();
        changed(false, scope);
      }
    },
    emitScopeChange(scope: string, notify = false) {
      changed(notify, scope);
    },
    afterCommit(cb: () => void) {
      if (transactionDepth === 0) {
        cb();
        return;
      }
      pendingAfterCommit.push(cb);
    },
    transaction<T>(write: () => T): T {
      const nested = transactionDepth > 0;
      if (!nested && db.isTransaction) {
        sqliteLog.warn('Detected orphan SQLite connection transaction at top-level entry; rolling back to self-heal');
        try {
          db.exec('ROLLBACK');
        } catch (rollbackError) {
          sqliteLog.warn('Best-effort rollback of orphan SQLite transaction failed', {
            error: rollbackError instanceof Error ? rollbackError.message : String(rollbackError),
          });
        }
      }
      const key = `nested_${transactionDepth}`;
      db.exec(nested ? `SAVEPOINT ${key}` : 'BEGIN IMMEDIATE');
      transactionDepth++;
      const hadChange = pendingChange;
      const hadNotification = pendingNotification;
      const hadScopes = new Set(pendingScopes);
      const hadAfterCommitLen = pendingAfterCommit.length;
      let value: T;
      try {
        value = write();
        if (value instanceof Promise) throw new HostError('ASYNC_TRANSACTION');
        db.exec(nested ? `RELEASE ${key}` : 'COMMIT');
      } catch (error) {
        try {
          if (nested) db.exec(`ROLLBACK TO ${key}; RELEASE ${key}`);
          else db.exec('ROLLBACK');
        } finally {
          pendingChange = hadChange;
          pendingNotification = hadNotification;
          pendingScopes = hadScopes;
          pendingAfterCommit.length = hadAfterCommitLen;
        }
        throw error;
      } finally {
        transactionDepth--;
      }
      if (!nested) {
        walCheckpointer.notifyCommit();
        const shouldNotifyChange = pendingChange;
        const notify = pendingNotification;
        const scopes = pendingScopes.size > 0 ? [...pendingScopes] : undefined;
        pendingChange = false;
        pendingNotification = false;
        pendingScopes = new Set<string>();

        const callbacks = pendingAfterCommit;
        pendingAfterCommit = [];

        try {
          if (shouldNotifyChange) {
            onChange(notify, scopes);
          }
        } finally {
          for (const cb of callbacks) {
            try {
              cb();
            } catch {
              // Isolate listener failures so a committed transaction never throws retroactively.
            }
          }
        }
      }
      return value;
    },
    redactRunEvents(runId) {
      if (redact.run(runId).changes) {
        if (transactionDepth === 0) walCheckpointer.notifyCommit();
        changed(false, 'run_events');
      }
    },
    append(event) {
      append.run(event.runId, event.seq, event.type, JSON.stringify(event.payload));
      if (transactionDepth === 0) walCheckpointer.notifyCommit();
      const emitScope =
        event.type === 'delta' || event.type === 'reasoning_delta'
          ? 'runs:delta'
          : event.type === 'tool_start' || event.type === 'tool_end' || event.type === 'step_note'
            ? 'runs:step'
            : 'runs';
      changed(event.type === 'settled', emitScope);
    },
    events(runId, afterSeq, limit) {
      return events.all(runId, afterSeq, limit).map((row) => ({
        runId,
        seq: Number(row.seq),
        type: String(row.type),
        payload: JSON.parse(String(row.payload)),
      }));
    },
    pruneRetention(options?: RetentionPruneOptions) {
      return pruneWorkspaceRetention(db, options);
    },
    flushFtsPending() {
      return ftsIndexer.flushSync(db);
    },
    getWriteEpoch() {
      return writeEpoch;
    },
    getDbStats() {
      return collectWorkspaceDbStats(db, root);
    },
    close() {
      ftsIndexer.stopSync();
      walCheckpointer.stopSync();
      clearStatementCache(db);
      try {
        db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      } catch {
        // Ignore checkpoint errors if database is read-only or already closing.
      }
      db.close();
    },
  };
}
