import { equal, ok, deepEqual } from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { strToU8, zipSync } from 'fflate';
import type { Item } from '../../shared/host';
import { parseTideHandDeepLink } from '../desktop/deep-link';
import { createApprovalRules } from '../domains/approval-rules';
import { createDomains } from '../domains/index';
import { createRemoteAclStore } from '../remote/acl';
import { createDesktopRemoteClientStorage, createMemoryRemoteClientSecretVault } from '../remote-client/storage';
import { createRuntime } from '../runtime/runs';
import { createScheduler } from '../schedules/index';
import { createArtifacts } from './artifacts';
import { migrateTaskToFlow } from './migrate-task-to-flow';
import { openWorkspace } from './sqlite';

/**
 * Seeds a realistic SQLite user_version=5 database matching pre-rename TideHand state
 * containing legacy Task definitions, versions, run histories, artifacts, schedules,
 * permissions, approvals, skills, attachments, turn-change sets, webhooks, ACL principals,
 * local API scopes, sidebar pins, and usage ledger records.
 */
function seedLegacyV5Workspace(root: string) {
  mkdirSync(root, { recursive: true });
  const dbPath = join(root, 'workspace.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode=WAL;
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
      principal_id TEXT NOT NULL DEFAULT 'owner',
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
    CREATE TRIGGER records_search_insert AFTER INSERT ON records
    WHEN new.scope IN ('bot_sessions','messages','memories','bots','tasks','schedules') BEGIN
      INSERT INTO records_fts (scope,item_id,owner_id,content) VALUES (new.scope, new.id, coalesce(json_extract(new.body,'$.botId'), new.id), coalesce(json_extract(new.body,'$.name'),''));
    END;
    CREATE TRIGGER records_search_update AFTER UPDATE ON records
    WHEN new.scope IN ('bot_sessions','messages','memories','bots','tasks','schedules') BEGIN
      DELETE FROM records_fts WHERE scope=old.scope AND item_id=old.id;
      INSERT INTO records_fts (scope,item_id,owner_id,content) VALUES (new.scope, new.id, coalesce(json_extract(new.body,'$.botId'), new.id), coalesce(json_extract(new.body,'$.name'),''));
    END;
    CREATE TRIGGER records_search_delete AFTER DELETE ON records
    WHEN old.scope IN ('bot_sessions','messages','memories','bots','tasks','schedules') BEGIN
      DELETE FROM records_fts WHERE scope=old.scope AND item_id=old.id;
    END;
  `);

  const put = db.prepare('INSERT INTO records (scope, id, body) VALUES (?, ?, ?)');
  const putRow = (scope: string, id: string, body: Record<string, unknown>) => {
    put.run(scope, id, JSON.stringify({ id, ...body }));
  };

  const now = 1_760_000_000_000;
  const legacyTask = {
    id: 'task-daily-digest',
    version: 2,
    name: 'Daily Digest Flow',
    goal: 'Summarize engineering updates into a concise digest',
    steps: [{ id: 's1', instruction: 'Gather notes', required: true, kind: 'instruction' }],
    inputFields: [{ name: 'topic', type: 'text', required: true }],
    output: 'Markdown summary',
    completion: 'Summary produced',
    outputMode: 'markdown',
    notifyPolicy: 'always',
    archived: false,
    createdAt: now - 10_000,
    updatedAt: now,
  };

  putRow('bots', 'bot-1', {
    version: 1,
    name: 'Harbor',
    role: 'Planner',
    archived: false,
    createdAt: now,
    updatedAt: now,
  });
  putRow('tasks', legacyTask.id, legacyTask);
  putRow('task_definition_versions', `${legacyTask.id}:2`, { taskId: legacyTask.id, definition: legacyTask });
  putRow('task_guard_state', legacyTask.id, { fingerprint: 'abc123', updatedAt: now });
  putRow('task_creation_receipts', 'rcpt-create-1', { taskId: legacyTask.id, version: 1 });
  putRow('task_no_update_stage', 'run-legacy-1', { reason: 'quiet' });
  putRow('task_tool_steps', 'step-key-1', { runId: 'run-legacy-1', stepId: 's1', toolReceiptId: 'tr-1' });

  putRow('runs', 'run-legacy-1', {
    request: {
      requestId: 'task:req-1',
      trigger: 'task_manual',
      executor: { kind: 'task', id: legacyTask.id },
      target: { taskId: legacyTask.id },
      input: { topic: 'Release readiness' },
      origin: {
        kind: 'task_handoff',
        handoffFromTaskId: legacyTask.id,
        caller: { kind: 'task', id: legacyTask.id },
        creator: { kind: 'task', id: legacyTask.id },
      },
    },
    status: 'succeeded',
    lastSeq: 2,
    createdAt: now,
    startedAt: now + 50,
    endedAt: now + 500,
    text: '# Digest\nAll green.',
    result: { definitionVersion: 2 },
  });

  // Seed a real artifact file on disk linked to run-legacy-1.
  const artifactId = '11111111-1111-4111-8111-111111111111';
  mkdirSync(join(root, 'artifacts'), { recursive: true });
  const artifactBytes = Buffer.from('Legacy report content', 'utf8');
  writeFileSync(join(root, 'artifacts', artifactId), artifactBytes);
  putRow('artifacts', artifactId, {
    runId: 'run-legacy-1',
    name: 'digest.txt',
    bytes: artifactBytes.length,
    sha256: createHash('sha256').update(artifactBytes).digest('hex'),
  });

  putRow('schedules', 'sched-1', {
    version: 2,
    owner: { kind: 'task', id: legacyTask.id },
    name: 'Morning Digest',
    mode: 'task',
    targetId: legacyTask.id,
    input: { topic: 'Daily' },
    enabled: true,
    frequency: 'daily',
    time: '09:00',
    timeZone: 'UTC',
  });

  putRow('grants', 'grant-1', {
    version: 1,
    executor: { kind: 'task', id: legacyTask.id },
    toolName: 'invoke_task_tool',
    access: 'read',
    revoked: false,
    updatedAt: now,
  });

  putRow('approval_rules', 'rule-1', {
    version: 1,
    executor: { kind: 'bot', id: 'bot-1' },
    scopeKey: `object_call:task:${legacyTask.id}`,
    scopeLabel: 'Run Digest',
    toolName: 'invoke_task',
    createdAt: now,
  });
  putRow('approval_rules', 'rule-2', {
    version: 1,
    executor: { kind: 'task', id: legacyTask.id },
    scopeKey: `invoke_task:${legacyTask.id}`,
    scopeLabel: 'Legacy Tool Prefix',
    toolName: 'invoke_task',
    createdAt: now,
  });

  putRow('capability_refs', `skill-1:task:${legacyTask.id}`, {
    skillId: 'skill-1',
    executor: { kind: 'task', id: legacyTask.id },
    required: true,
  });

  putRow('attachments', 'att-1', {
    botId: '',
    owner: { kind: 'task', id: legacyTask.id },
    name: 'input.md',
    mimeType: 'text/markdown',
    bytes: 12,
    kind: 'text',
    sha256: 'deadbeef',
    createdAt: now,
  });

  // Seed a real legacy workspace file + on-disk turn-changes/task-run_run-legacy-1/cs-1.json detail.
  const projectDir = join(root, 'sample-workspace');
  mkdirSync(projectDir, { recursive: true });
  const beforeText = 'hello before\n';
  const afterText = 'hello after\n';
  writeFileSync(join(projectDir, 'notes.txt'), afterText, 'utf8');
  const beforeSha = createHash('sha256').update(beforeText, 'utf8').digest('hex');
  const afterSha = createHash('sha256').update(afterText, 'utf8').digest('hex');
  const unifiedDiff = '--- notes.txt\n+++ notes.txt\n@@ -1 +1 @@\n-hello before\n+hello after\n';
  mkdirSync(join(root, 'turn-changes', 'task-run_run-legacy-1'), { recursive: true });
  writeFileSync(
    join(root, 'turn-changes', 'task-run_run-legacy-1', 'cs-1.json'),
    JSON.stringify({
      version: 1,
      reversibleFormat: 'exact-text-v1',
      id: 'cs-1',
      botId: `task:${legacyTask.id}`,
      sessionId: 'task-run:run-legacy-1',
      runId: 'run-legacy-1',
      anchorMessageId: 'run-legacy-1',
      cwd: projectDir,
      unifiedDiff,
      files: [
        {
          path: 'notes.txt',
          status: 'modified',
          beforeExists: true,
          beforeText,
          beforeSha256: beforeSha,
          afterExists: true,
          afterText,
          afterSha256: afterSha,
          additions: 1,
          deletions: 1,
          unifiedDiff,
        },
      ],
    }),
    'utf8',
  );

  putRow('turn_change_sets', 'cs-1', {
    botId: `task:${legacyTask.id}`,
    sessionId: 'task-run:run-legacy-1',
    runId: 'run-legacy-1',
    anchorMessageId: 'run-legacy-1',
    cwd: projectDir,
    source: 'controlled-cow',
    state: 'complete',
    workspaceState: 'applied',
    isReversible: true,
    incompleteReasons: [],
    files: [
      {
        path: 'notes.txt',
        status: 'modified',
        additions: 1,
        deletions: 1,
        beforeSha256: beforeSha,
        afterSha256: afterSha,
      },
    ],
    fileCount: 1,
    additions: 1,
    deletions: 1,
    createdAt: now,
    completedAt: now,
  });

  putRow('object_calls', 'call-1', {
    rootRunId: 'run-parent',
    parentRunId: 'run-parent',
    childRunId: 'run-legacy-1',
    executor: { kind: 'bot', id: 'bot-1' },
    target: { kind: 'task', id: legacyTask.id },
    required: true,
    status: 'succeeded',
    createdAt: now,
  });

  putRow('control_actions', 'ca-1', {
    version: 1,
    runId: 'run-parent',
    botId: 'bot-1',
    kind: 'create_task',
    targetId: legacyTask.id,
    targetName: legacyTask.name,
    summary: 'Created Task',
    afterVersion: 2,
    undone: false,
    createdAt: now,
  });
  putRow('control_actions', 'ca-sched-update', {
    version: 1,
    runId: 'run-parent',
    botId: 'bot-1',
    kind: 'schedule_update',
    targetId: 'sched-1',
    targetName: 'Morning Digest',
    summary: 'Updated Schedule',
    afterVersion: 2,
    beforeSnapshot: {
      id: 'sched-1',
      version: 1,
      owner: { kind: 'task', id: legacyTask.id },
      name: 'Morning Digest',
      mode: 'task',
      targetId: legacyTask.id,
      input: { topic: 'Previous' },
      enabled: true,
      frequency: 'daily',
      time: '08:30',
      timeZone: 'UTC',
    },
    undone: false,
    createdAt: now,
  });

  putRow('attention_requests', 'att-req-1', {
    runId: 'run-legacy-1',
    kind: 'approval',
    status: 'pending',
    details: {
      taskId: legacyTask.id,
      toolName: 'create_task',
      toolLabel: 'invoke_task',
      executor: { kind: 'task', id: legacyTask.id },
      target: { kind: 'task', id: legacyTask.id },
      data: { categories: ['task_definition', 'memory'] },
    },
  });

  // Seed a non-object valid JSON row to confirm Migration 6 tolerates edge rows safely.
  put.run('tool_receipts', 'tr-null', 'null');

  putRow('inbound_webhooks', 'wh-1', {
    version: 1,
    name: 'GitHub Hook',
    target: { kind: 'task', id: legacyTask.id },
    enabled: true,
    secretRef: 'webhook-secret:wh-1',
    secretHint: '••••1234',
    triggerCount: 1,
    createdAt: now,
    updatedAt: now,
  });

  putRow('remote_principals', 'member-1', {
    version: 1,
    displayName: 'Family Member',
    preset: 'family',
    bots: { defaultMode: 'none', grants: {}, canCreateDedicatedBot: false },
    tasks: { defaultMode: 'view_results', grants: { [legacyTask.id]: 'run' }, canToggleSchedules: true },
    capabilities: {
      approvalAuthority: 'delegate_to_owner',
      workspaceBrowseAndDiff: false,
      workspaceApplyUndo: false,
      artifactDownload: true,
      attachmentUpload: true,
      canSelectBotModel: false,
      memoryAccess: 'none',
      allowHostMcpAndCua: false,
    },
    notifications: {
      receiveOwnRunResults: true,
      receiveAuthorizedTaskResults: true,
      receiveApprovals: false,
    },
    createdAt: now,
    updatedAt: now,
  });

  putRow('local_api_clients', 'cli-1', {
    name: 'Raycast',
    tokenHash: 'hash',
    scopes: ['bots:read', 'tasks:read', 'runs:write'],
    createdAt: now,
  });

  putRow('sidebar_prefs', 'owner', {
    version: 1,
    sortMode: 'manual',
    pins: [{ kind: 'task', id: legacyTask.id }],
    itemOrder: [
      { kind: 'bot', id: 'bot-1' },
      { kind: 'task', id: legacyTask.id },
    ],
    updatedAt: now,
  });

  putRow('settings', 'desktop', {
    version: 1,
    sidebarPins: [{ kind: 'task', id: legacyTask.id }],
  });

  putRow('tool_receipts', 'tr-1', {
    runId: `mcp_app:task:${legacyTask.id}`,
    attemptId: 'att-1',
    toolCallId: 'tc-1',
    toolName: 'task_report_no_update',
    fingerprint: 'fp',
    status: 'confirmed',
    updatedAt: now,
  });

  db.prepare(`
    INSERT INTO usage_ledger (
      run_id, device_id, principal_id, occurred_at, local_day,
      executor_kind, executor_id, executor_name, trigger_kind, status, total_tokens
    ) VALUES (?, 'local', 'owner', ?, '2026-11-29', 'task', ?, ?, 'task_manual', 'succeeded', 420)
  `).run('run-legacy-1', now, legacyTask.id, legacyTask.name);

  db.exec('PRAGMA user_version=5;');
  db.close();
}

test('AC-FLOW-2: automatically and losslessly migrates legacy SQLite v5 Task workspace to v6 Flow schema', () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-flow-mig-'));
  try {
    seedLegacyV5Workspace(root);

    // Open workspace with current openWorkspace -> runs snapshotBeforeMigration + Migration 6 automatically.
    const store = openWorkspace(root);
    try {
      const versionRow = store.db!.prepare('PRAGMA user_version').get() as { user_version: number };
      ok(versionRow.user_version >= 6);

      // Verify pre-migration v5 backup snapshot was created.
      const backupDir = join(root, 'backups');
      ok(existsSync(backupDir));
      ok(readdirSync(backupDir).length > 0);

      // Verify direct scope migrations and zero leftover legacy scopes.
      equal(store.list('tasks').length, 0);
      equal(store.list('task_definition_versions').length, 0);
      equal(store.list('task_guard_state').length, 0);
      equal(store.list('task_creation_receipts').length, 0);
      equal(store.list('task_no_update_stage').length, 0);
      equal(store.list('task_tool_steps').length, 0);

      const flow = store.get<Item & { name: string; version: number }>('flows', 'task-daily-digest');
      equal(flow?.name, 'Daily Digest Flow');
      equal(flow?.version, 2);

      const ver = store.get<Item & { flowId?: string; taskId?: string }>(
        'flow_definition_versions',
        'task-daily-digest:2',
      );
      equal(ver?.flowId, 'task-daily-digest');
      equal(ver?.taskId, undefined);

      equal(store.get<Item & { fingerprint: string }>('flow_guard_state', 'task-daily-digest')?.fingerprint, 'abc123');
      equal(
        store.get<Item & { flowId?: string }>('flow_creation_receipts', 'rcpt-create-1')?.flowId,
        'task-daily-digest',
      );
      equal(store.get<Item & { reason: string }>('flow_no_update_stage', 'run-legacy-1')?.reason, 'quiet');
      equal(store.get<Item & { stepId: string }>('flow_tool_steps', 'step-key-1')?.stepId, 's1');

      // Verify migrated run history & artifacts.
      const run = store.get<
        Item & {
          request: {
            trigger: string;
            executor: { kind: string; id: string };
            target: { flowId?: string; taskId?: string };
            origin: { kind: string; handoffFromFlowId?: string; caller: { kind: string }; creator: { kind: string } };
          };
        }
      >('runs', 'run-legacy-1');
      equal(run?.request.trigger, 'flow_manual');
      deepEqual(run?.request.executor, { kind: 'flow', id: 'task-daily-digest' });
      equal(run?.request.target.flowId, 'task-daily-digest');
      equal(run?.request.target.taskId, undefined);
      equal(run?.request.origin.kind, 'flow_handoff');
      equal(run?.request.origin.handoffFromFlowId, 'task-daily-digest');
      equal(run?.request.origin.caller.kind, 'flow');
      equal(run?.request.origin.creator.kind, 'flow');

      const artifacts = createArtifacts(root, store);
      const loadedArtifact = artifacts.read('11111111-1111-4111-8111-111111111111', 'run-legacy-1');
      equal(loadedArtifact.bytes.toString('utf8'), 'Legacy report content');

      // Verify schedules, grants, approval rules, skill capability_refs, attachments, turn_change_sets.
      const sched = store.get<Item & { owner: { kind: string }; mode: string }>('schedules', 'sched-1');
      equal(sched?.owner.kind, 'flow');
      equal(sched?.mode, 'flow');

      const grant = store.get<Item & { executor: { kind: string }; toolName: string }>('grants', 'grant-1');
      equal(grant?.executor.kind, 'flow');
      equal(grant?.toolName, 'invoke_flow_tool');

      const rule1 = store.get<Item & { executor: { kind: string }; toolName: string; scopeKey: string }>(
        'approval_rules',
        'rule-1',
      );
      equal(rule1?.executor.kind, 'bot');
      equal(rule1?.toolName, 'invoke_flow');
      equal(rule1?.scopeKey, 'object_call:flow:task-daily-digest');

      const rule2 = store.get<Item & { executor: { kind: string }; toolName: string; scopeKey: string }>(
        'approval_rules',
        'rule-2',
      );
      equal(rule2?.executor.kind, 'flow');
      equal(rule2?.toolName, 'invoke_flow');
      equal(rule2?.scopeKey, 'invoke_flow:task-daily-digest');

      equal(store.get('capability_refs', 'skill-1:task:task-daily-digest'), undefined);
      const capRef = store.get<Item & { executor: { kind: string; id: string } }>(
        'capability_refs',
        'skill-1:flow:task-daily-digest',
      );
      equal(capRef?.executor.kind, 'flow');
      equal(capRef?.id, 'skill-1:flow:task-daily-digest');

      const att = store.get<Item & { owner: { kind: string } }>('attachments', 'att-1');
      equal(att?.owner.kind, 'flow');

      const cs = store.get<Item & { botId: string; sessionId: string }>('turn_change_sets', 'cs-1');
      equal(cs?.botId, 'flow:task-daily-digest');
      equal(cs?.sessionId, 'flow-run:run-legacy-1');

      const call = store.get<Item & { target: { kind: string } }>('object_calls', 'call-1');
      equal(call?.target.kind, 'flow');

      const ca = store.get<Item & { kind: string }>('control_actions', 'ca-1');
      equal(ca?.kind, 'create_flow');

      const caSched = store.get<Item & { beforeSnapshot: { owner: { kind: string }; mode: string } }>(
        'control_actions',
        'ca-sched-update',
      );
      equal(caSched?.beforeSnapshot.owner.kind, 'flow');
      equal(caSched?.beforeSnapshot.mode, 'flow');

      const attReq = store.get<
        Item & {
          details: {
            flowId?: string;
            taskId?: string;
            toolName?: string;
            toolLabel?: string;
            executor: { kind: string };
            target: { kind: string };
            data: { categories: string[] };
          };
        }
      >('attention_requests', 'att-req-1');
      equal(attReq?.details.flowId, 'task-daily-digest');
      equal(attReq?.details.taskId, undefined);
      equal(attReq?.details.toolName, 'create_flow');
      equal(attReq?.details.toolLabel, 'invoke_flow');
      equal(attReq?.details.executor.kind, 'flow');
      equal(attReq?.details.target.kind, 'flow');
      deepEqual(attReq?.details.data.categories, ['flow_definition', 'memory']);

      const wh = store.get<Item & { target: { kind: string } }>('inbound_webhooks', 'wh-1');
      equal(wh?.target.kind, 'flow');

      // Verify Host ACL principal migrated and passes strict policy validation (never falls back to fail-closed).
      const aclStore = createRemoteAclStore(store);
      const memberPolicy = aclStore.resolvePolicy('member-1');
      equal(memberPolicy.displayName, 'Family Member');
      equal(memberPolicy.flows.defaultMode, 'view_results');
      equal(memberPolicy.flows.grants['task-daily-digest'], 'run');
      equal(memberPolicy.flows.canToggleSchedules, true);
      equal(memberPolicy.notifications.receiveAuthorizedFlowResults, true);

      // Verify local API client scopes, sidebar pins, tool receipts, and usage ledger.
      const cli = store.get<Item & { scopes: string[] }>('local_api_clients', 'cli-1');
      deepEqual(cli?.scopes, ['bots:read', 'flows:read', 'runs:write']);

      const sidebarPrefs = store.get<Item & { pins: Array<{ kind: string }>; itemOrder: Array<{ kind: string }> }>(
        'sidebar_prefs',
        'owner',
      );
      equal(sidebarPrefs?.pins[0]?.kind, 'flow');
      equal(sidebarPrefs?.itemOrder[1]?.kind, 'flow');

      const desktopSettings = store.get<Item & { sidebarPins: Array<{ kind: string }> }>('settings', 'desktop');
      equal(desktopSettings?.sidebarPins[0]?.kind, 'flow');

      const receipt = store.get<Item & { toolName: string; runId: string }>('tool_receipts', 'tr-1');
      equal(receipt?.toolName, 'flow_report_no_update');
      equal(receipt?.runId, 'mcp_app:flow:task-daily-digest');

      const ledgerRow = store
        .db!.prepare('SELECT executor_kind, trigger_kind, total_tokens FROM usage_ledger WHERE run_id = ?')
        .get('run-legacy-1') as {
        executor_kind: string;
        trigger_kind: string;
        total_tokens: number;
      };
      equal(ledgerRow.executor_kind, 'flow');
      equal(ledgerRow.trigger_kind, 'flow_manual');
      equal(ledgerRow.total_tokens, 420);

      // Verify live domain handlers + FTS5 global search + scheduler + turnChanges + controlActions work seamlessly on migrated data.
      const runtime = createRuntime(store);
      const domainsRef = createDomains(store, runtime.runs, undefined, undefined, root);
      const scheduler = createScheduler(store, runtime, domainsRef);

      const listedFlows = domainsRef.handlers['flows.list']!({}) as Array<{ id: string }>;
      equal(listedFlows.length, 1);
      equal(listedFlows[0]?.id, 'task-daily-digest');

      const history = domainsRef.handlers['flows.history']!({ flowId: 'task-daily-digest' }) as Array<{ id: string }>;
      equal(history.length, 1);
      equal(history[0]?.id, 'run-legacy-1');

      const v2 = domainsRef.handlers['flows.version']!({ flowId: 'task-daily-digest', version: 2 }) as { name: string };
      equal(v2.name, 'Daily Digest Flow');

      const searchRes = domainsRef.handlers['search.global']!({ query: 'Daily Digest' }) as {
        items: Array<{ kind: string; id: string }>;
      };
      ok(searchRes.items.some((hit) => hit.kind === 'flow' && hit.id === 'task-daily-digest'));

      const schedList = scheduler.handlers['schedules.list']!({}) as { rules: Array<{ id: string; mode: string }> };
      equal(schedList.rules.length, 1);
      equal(schedList.rules[0]?.mode, 'flow');

      // Verify migrated approval_rules with real production scopeKey matches cross-object flow calls within TTL.
      const approvalRules = createApprovalRules(store);
      equal(
        approvalRules.matches({ kind: 'bot', id: 'bot-1' }, 'object_call:flow:task-daily-digest', {
          now: 1_760_000_000_000 + 1000,
        }),
        true,
      );

      // Verify legacy on-disk turn-changes detail reads, undoes, and reapplies cleanly via flowId.
      const changeDetail = domainsRef.handlers['turnChanges.get']!({
        flowId: 'task-daily-digest',
        changeSetId: 'cs-1',
      }) as { diffs: Array<{ path: string }> };
      equal(changeDetail.diffs.length, 1);
      equal(changeDetail.diffs[0]?.path, 'notes.txt');

      domainsRef.handlers['turnChanges.applyAction']!({
        flowId: 'task-daily-digest',
        changeSetId: 'cs-1',
        action: 'undo',
      });
      equal(readFileSync(join(root, 'sample-workspace', 'notes.txt'), 'utf8'), 'hello before\n');

      domainsRef.handlers['turnChanges.applyAction']!({
        flowId: 'task-daily-digest',
        changeSetId: 'cs-1',
        action: 'reapply',
      });
      equal(readFileSync(join(root, 'sample-workspace', 'notes.txt'), 'utf8'), 'hello after\n');

      // Verify undoing a migrated schedule_update restores a clean v6 schedule (mode: 'flow', owner.kind: 'flow').
      domainsRef.handlers['controlActions.undo']!({ actionId: 'ca-sched-update' });
      const undoneSched = store.get<Item & { owner: { kind: string }; mode: string; time: string }>(
        'schedules',
        'sched-1',
      );
      equal(undoneSched?.owner.kind, 'flow');
      equal(undoneSched?.mode, 'flow');
      equal(undoneSched?.time, '08:30');

      // Verify desktop remote-client-state.json normalizes legacy lastEffectiveAcl.taskModes -> flowModes.
      const remoteStateDir = join(root, 'remote-client-compat');
      mkdirSync(remoteStateDir, { recursive: true });
      writeFileSync(
        join(remoteStateDir, 'remote-client-state.json'),
        JSON.stringify({
          version: 1,
          startupTarget: { mode: 'local' },
          lastActiveHostId: 'local',
          hosts: [
            {
              hostId: 'host-legacy',
              alias: 'Office Mac',
              hostName: 'Office Mac',
              hostPubKey: 'pk-1',
              relayUrl: 'https://relay.example.com',
              deviceId: 'dev-1',
              pairedAt: 1_760_000_000_000,
              order: 0,
              lastEffectiveAcl: {
                principalId: 'member-1',
                displayName: 'Member',
                preset: 'family',
                botModes: {},
                taskModes: { 'task-daily-digest': 'run' },
                canCreateDedicatedBot: false,
                canToggleSchedules: true,
                capabilities: {
                  approvalAuthority: 'delegate_to_owner',
                  workspaceBrowseAndDiff: false,
                  workspaceApplyUndo: false,
                  artifactDownload: true,
                  attachmentUpload: true,
                  canSelectBotModel: false,
                  memoryAccess: 'none',
                  allowHostMcpAndCua: false,
                },
              },
            },
          ],
        }),
        'utf8',
      );
      const rcStorage = createDesktopRemoteClientStorage({
        userDataDir: remoteStateDir,
        secrets: createMemoryRemoteClientSecretVault(),
      });
      const loadedRcState = rcStorage.loadState();
      deepEqual(loadedRcState.hosts[0]?.lastEffectiveAcl?.flowModes, { 'task-daily-digest': 'run' });
      equal(
        (loadedRcState.hosts[0]?.lastEffectiveAcl as unknown as Record<string, unknown> | undefined)?.taskModes,
        undefined,
      );

      // Verify legacy portable .zip (kind: 'task') imports cleanly as a Flow.
      const legacyZip = zipSync({
        'manifest.json': strToU8(
          JSON.stringify({
            format: 'tidehand-portable-v1',
            kind: 'task',
            name: 'Old Export',
            exportedAt: '2026-11-01T00:00:00Z',
            strippedFields: [],
          }),
        ),
        'entity.json': strToU8(
          JSON.stringify({
            name: 'Old Export',
            goal: 'Test legacy zip',
            steps: [{ id: '1', instruction: 'Run', required: true, kind: 'instruction' }],
            inputFields: [],
            output: 'Text',
            completion: 'Done',
          }),
        ),
      });
      const imported = domainsRef.handlers['portability.importEntity']!({
        zipBase64: Buffer.from(legacyZip).toString('base64'),
      }) as { kind: string; entity: { name: string } };
      equal(imported.kind, 'flow');
      equal(imported.entity.name, 'Old Export');

      // Verify legacy deep links route seamlessly to flows/*.
      deepEqual(parseTideHandDeepLink('tidehand://tasks/task-daily-digest'), {
        kind: 'navigate',
        path: 'flows/task-daily-digest',
      });
      deepEqual(parseTideHandDeepLink('tidehand://flows/task-daily-digest'), {
        kind: 'navigate',
        path: 'flows/task-daily-digest',
      });

      // Verify Migration 6 is idempotent when called again.
      migrateTaskToFlow(store.db!);
      equal(store.list('flows').length, 2);
    } finally {
      store.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
