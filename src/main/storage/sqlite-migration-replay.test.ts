import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { CURRENT_SCHEMA_VERSION, openWorkspace } from './sqlite';

const EXPECTED_PARTIAL_INDEXES = [
  'idx_records_messages_session_seq',
  'idx_records_group_messages_session_seq',
  'idx_records_bot_sessions_bot_updated',
  'idx_records_runs_status_created',
  'idx_records_runs_executor_created',
  'idx_records_runs_session_created',
  'idx_records_turn_changes_bot_session',
  'idx_records_control_actions_bot_created',
  'idx_records_attention_status_created',
  'idx_records_attention_created',
  'idx_records_memories_bot_status',
  'idx_records_memory_changelog_bot_epoch',
  'idx_records_memory_curation_batches_bot_created',
  'idx_records_memory_snapshots_bot',
  'idx_records_memory_candidates_status',
  'idx_records_follow_ups_status',
  'idx_records_inbox_triage_principal',
  'idx_records_flow_opt_suggestions_status_created',
  'idx_records_flow_opt_suggestions_flow_created',
  'idx_records_attachments_created',
  'idx_records_artifacts_run',
  'idx_usage_ledger_principal',
  'idx_run_usage_receipts_unsettled',
  'idx_records_runs_switch_offer',
  'idx_records_runs_group_created',
  'idx_records_project_file_index_project',
  'idx_records_fts_pending_key',
  'idx_records_schedule_occurrences_sched_ts',
  'idx_records_schedule_occurrences_status_ts',
  'idx_session_file_history_owner',
  'idx_vec_scope',
  'idx_vec_entity_cleanup',
  'idx_vec_session_cleanup',
  'idx_records_messages_uiblocks_created',
  'idx_records_bot_sessions_chat_unread',
  'idx_records_group_sessions_group_updated',
  'idx_records_run_attempts_run',
  'idx_records_runs_mcp_auth_server',
  'idx_records_runs_terminal_ended',
  'idx_records_runs_executor_created_id',
];

function getIndexNames(db: DatabaseSync): Set<string> {
  const rows = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'index'").all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

function getUserVersion(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number };
  return row.user_version;
}

test('replays all 15 SQLite migrations losslessly from a legacy v1 database and stays idempotent on reopen', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-mig-v1-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 1. Construct a real legacy v1 database (records + run_events only, no FTS, no usage_ledger, legacy `tasks` scope).
  const dbPath = join(dir, 'workspace.sqlite');
  const raw = new DatabaseSync(dbPath);
  try {
    raw.exec(`
      CREATE TABLE records (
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
      ) WITHOUT ROWID;
      PRAGMA user_version = 1;
    `);

    const insertRecord = raw.prepare('INSERT INTO records (scope, id, body) VALUES (?, ?, ?)');
    insertRecord.run(
      'bots',
      'bot-legacy-1',
      JSON.stringify({ id: 'bot-legacy-1', name: 'Legacy Analyst', role: 'Finance review' }),
    );
    insertRecord.run(
      'bot_sessions',
      'sess-legacy-1',
      JSON.stringify({ id: 'sess-legacy-1', botId: 'bot-legacy-1', title: 'Q4 Forecast Thread' }),
    );
    insertRecord.run(
      'messages',
      'msg-legacy-1',
      JSON.stringify({
        id: 'msg-legacy-1',
        botId: 'bot-legacy-1',
        sessionId: 'sess-legacy-1',
        seq: 1,
        text: 'Quarterly nebula metric confirmed',
      }),
    );
    insertRecord.run(
      'memories',
      'mem-legacy-1',
      JSON.stringify({ id: 'mem-legacy-1', botId: 'bot-legacy-1', text: 'Always cite ledger currency in USD' }),
    );
    insertRecord.run(
      'tasks',
      'task-legacy-1',
      JSON.stringify({
        id: 'task-legacy-1',
        name: 'Nightly Ledger Audit',
        goal: 'Verify daily settlement totals',
        version: 1,
      }),
    );
    raw
      .prepare('INSERT INTO run_events (run_id, seq, type, payload) VALUES (?, ?, ?, ?)')
      .run('run-legacy-1', 1, 'delta', JSON.stringify({ text: 'Legacy stream chunk' }));
  } finally {
    raw.close();
  }

  // 2. Open with production `openWorkspace` to replay migrations 2..17.
  let backupCountAfterUpgrade = 0;
  const store = openWorkspace(dir);
  try {
    assert.ok(store.db, 'WorkspaceStore must expose DatabaseSync instance');
    assert.equal(getUserVersion(store.db), CURRENT_SCHEMA_VERSION);
    const ftsRow = store.db
      .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'project_files_fts'")
      .get() as { name?: string } | undefined;
    assert.equal(ftsRow?.name, 'project_files_fts');

    // Pre-migration backup snapshot must have been taken once.
    const backupEntries = readdirSync(join(dir, 'backups'));
    backupCountAfterUpgrade = backupEntries.length;
    assert.equal(backupCountAfterUpgrade, 1, `Expected 1 pre-migration backup, got: ${JSON.stringify(backupEntries)}`);

    // Legacy records preserved & `tasks` migrated cleanly into `flows` with zero leftover `tasks`.
    assert.equal(store.get('bots', 'bot-legacy-1')?.name, 'Legacy Analyst');
    assert.equal(store.get('messages', 'msg-legacy-1')?.text, 'Quarterly nebula metric confirmed');
    assert.equal(store.get('memories', 'mem-legacy-1')?.text, 'Always cite ledger currency in USD');
    assert.equal(store.list('tasks').length, 0, 'Legacy tasks scope must be emptied after migration to flows');
    const migratedFlow = store.get('flows', 'task-legacy-1');
    assert.ok(migratedFlow, 'Legacy task record must be migrated into flows scope');
    assert.equal(migratedFlow.name, 'Nightly Ledger Audit');

    // Legacy run_events preserved.
    const events = store.events('run-legacy-1', 0, 10);
    assert.equal(events.length, 1);
    assert.equal(events[0]?.payload.text, 'Legacy stream chunk');

    // FTS5 trigram search works across migrated bots, messages, memories, and flows.
    assert.ok(store.search, 'WorkspaceStore must provide FTS search');
    assert.ok(store.searchGlobal, 'WorkspaceStore must provide global FTS search');
    assert.equal(store.search('messages', 'bot-legacy-1', 'nebula metric').length, 1);
    assert.equal(store.search('memories', 'bot-legacy-1', 'ledger currency').length, 1);
    assert.equal(
      store.searchGlobal('Legacy Analyst').some((hit) => hit.scope === 'bots' && hit.id === 'bot-legacy-1'),
      true,
      'Global FTS must index migrated bots',
    );
    assert.equal(
      store.searchGlobal('Nightly Ledger').some((hit) => hit.scope === 'flows' && hit.id === 'task-legacy-1'),
      true,
      'Global FTS must index migrated flows',
    );

    // All partial expression indexes and materialized tables exist.
    const indexes = getIndexNames(store.db);
    for (const idx of EXPECTED_PARTIAL_INDEXES) {
      assert.equal(indexes.has(idx), true, `Missing expected index after migration replay: ${idx}`);
    }
    const libTable = store.db
      .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'library_items'")
      .get() as { name?: string } | undefined;
    assert.equal(libTable?.name, 'library_items');
    const receiptsTable = store.db
      .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'run_usage_receipts'")
      .get() as { name?: string } | undefined;
    assert.equal(receiptsTable?.name, 'run_usage_receipts');

    // Group chat async FTS triggers (Migration 18) provide 0ms search consistency immediately
    // and materialize into records_fts upon flush.
    store.put('group_chats', { id: 'grp-1', name: 'Release Squad', instructions: 'Coordinate rollout' });
    store.put('group_messages', {
      id: 'gmsg-1',
      groupChatId: 'grp-1',
      groupSessionId: 'gs-1',
      seq: 1,
      text: 'Canary green on cluster',
    });
    assert.equal(store.search('group_messages', 'grp-1', 'Canary green').length, 1);
    store.flushFtsPending?.();
    const ftsGroupHit = store.db
      .prepare(
        "SELECT item_id FROM records_fts WHERE scope = 'group_messages' AND records_fts MATCH '\"Canary green\"'",
      )
      .all() as Array<{ item_id: string }>;
    assert.equal(ftsGroupHit.length, 1);
    assert.equal(ftsGroupHit[0]?.item_id, 'gmsg-1');
  } finally {
    store.close();
  }

  // 3. Reopen must be completely idempotent without creating duplicate backups.
  const reopened = openWorkspace(dir);
  try {
    assert.equal(getUserVersion(reopened.db!), CURRENT_SCHEMA_VERSION);
    assert.equal(readdirSync(join(dir, 'backups')).length, backupCountAfterUpgrade);
    assert.equal(reopened.get('flows', 'task-legacy-1')?.name, 'Nightly Ledger Audit');
    assert.equal(reopened.get('group_messages', 'gmsg-1')?.text, 'Canary green on cluster');
  } finally {
    reopened.close();
  }
});

test('upgrades a legacy v3 usage_ledger without principal_id cleanly through migration 15', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-mig-v3-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const dbPath = join(dir, 'workspace.sqlite');
  const raw = new DatabaseSync(dbPath);
  try {
    raw.exec(`
      CREATE TABLE records (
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
      ) WITHOUT ROWID;
      CREATE VIRTUAL TABLE records_fts USING fts5(scope UNINDEXED, item_id UNINDEXED, owner_id UNINDEXED, content, tokenize='trigram');
      CREATE TABLE usage_ledger (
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
      CREATE TABLE usage_checkpoints (
        counter_key TEXT PRIMARY KEY,
        tokens_json TEXT NOT NULL CHECK (json_valid(tokens_json)),
        updated_at INTEGER NOT NULL
      ) WITHOUT ROWID;
      PRAGMA user_version = 3;
    `);

    raw
      .prepare(
        `INSERT INTO usage_ledger (run_id, occurred_at, local_day, executor_kind, executor_id, executor_name, trigger_kind, status, total_tokens)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'run-v3-1',
        1_700_000_000_000,
        '2026-01-15',
        'task',
        'task-1',
        'Legacy Task',
        'task_manual',
        'succeeded',
        420,
      );
  } finally {
    raw.close();
  }

  const store = openWorkspace(dir);
  try {
    assert.equal(getUserVersion(store.db!), CURRENT_SCHEMA_VERSION);
    const row = store
      .db!.prepare('SELECT principal_id, executor_kind, trigger_kind, total_tokens FROM usage_ledger WHERE run_id = ?')
      .get('run-v3-1') as
      | { principal_id: string; executor_kind: string; trigger_kind: string; total_tokens: number }
      | undefined;
    assert.ok(row);
    assert.equal(row.principal_id, 'owner');
    assert.equal(row.executor_kind, 'flow');
    assert.equal(row.trigger_kind, 'flow_manual');
    assert.equal(row.total_tokens, 420);
  } finally {
    store.close();
  }
});

test('migration 17 upgrades a v16 database, creates project_files_fts, and clears stale project_file_index rows', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-mig-v16-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // First open normally to get the full schema, then downgrade to simulated v16 state with stale project_file_index rows.
  const seeded = openWorkspace(dir);
  try {
    seeded.put('projects', { id: 'prj-1', name: 'Research Vault', rootPath: '/tmp/vault' });
    seeded.put('project_file_index', {
      id: 'prj-1::notes.md',
      projectId: 'prj-1',
      relPath: 'notes.md',
      name: 'notes.md',
      title: 'Stale v16 Note',
      bodyText: 'stale v16 truncated preview',
    });
    const db = seeded.db!;
    db.exec('DROP TABLE IF EXISTS project_files_fts;');
    db.prepare(
      "INSERT INTO records_fts (scope, item_id, owner_id, content) VALUES ('project_file_index', 'prj-1::notes.md', 'prj-1', 'Stale v16 Note')",
    ).run();
    db.exec('PRAGMA user_version = 16;');
    const beforeRecords = db
      .prepare("SELECT COUNT(*) AS cnt FROM records WHERE scope = 'project_file_index'")
      .get() as { cnt: number };
    const beforeFts = db
      .prepare("SELECT COUNT(*) AS cnt FROM records_fts WHERE scope = 'project_file_index'")
      .get() as { cnt: number };
    assert.equal(beforeRecords.cnt, 1);
    assert.equal(beforeFts.cnt, 1);
  } finally {
    seeded.close();
  }

  // Reopen to replay Migrations 17..19.
  const upgraded = openWorkspace(dir);
  try {
    const db = upgraded.db!;
    assert.equal(getUserVersion(db), CURRENT_SCHEMA_VERSION);
    const ftsTable = db
      .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'project_files_fts'")
      .get() as { name?: string } | undefined;
    assert.equal(ftsTable?.name, 'project_files_fts');

    // Stale v16 `project_file_index` rows must be cleared from both `records` and `records_fts`.
    assert.equal(upgraded.list('project_file_index').length, 0);
    const afterFts = db.prepare("SELECT COUNT(*) AS cnt FROM records_fts WHERE scope = 'project_file_index'").get() as {
      cnt: number;
    };
    assert.equal(afterFts.cnt, 0);

    // Other scopes such as `projects` remain intact.
    assert.equal(upgraded.get('projects', 'prj-1')?.name, 'Research Vault');
  } finally {
    upgraded.close();
  }
});
