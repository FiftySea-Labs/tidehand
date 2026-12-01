import type { DatabaseSync } from 'node:sqlite';

type JsonRecord = Record<string, unknown>;

const LEGACY_TOOL_NAME_MAP: Readonly<Record<string, string>> = {
  create_task: 'create_flow',
  invoke_task: 'invoke_flow',
  invoke_task_tool: 'invoke_flow_tool',
  task_report_no_update: 'flow_report_no_update',
  list_tasks: 'list_flows',
  get_task: 'get_flow',
};

function isPlainObject(value: unknown): value is JsonRecord {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function mapToolName(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  return LEGACY_TOOL_NAME_MAP[value] ?? value;
}

function rewriteObjectRef(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  if (value.kind === 'task') {
    value.kind = 'flow';
    return true;
  }
  return false;
}

function rewritePinArray(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  let changed = false;
  for (const entry of value) {
    if (isPlainObject(entry) && entry.kind === 'task') {
      entry.kind = 'flow';
      changed = true;
    }
  }
  return changed;
}

function moveScope(
  db: DatabaseSync,
  fromScope: string,
  toScope: string,
  transformBody?: (body: JsonRecord) => JsonRecord,
): void {
  const rows = db.prepare('SELECT id, body FROM records WHERE scope = ?').all(fromScope) as Array<{
    id: string;
    body: string;
  }>;
  if (!rows.length) return;
  const upsert = db.prepare(
    `INSERT INTO records (scope, id, body) VALUES (?, ?, ?)
     ON CONFLICT (scope, id) DO UPDATE SET body = excluded.body`,
  );
  const del = db.prepare('DELETE FROM records WHERE scope = ? AND id = ?');
  for (const row of rows) {
    let bodyText = row.body;
    if (transformBody) {
      const parsed: unknown = JSON.parse(row.body);
      if (isPlainObject(parsed)) {
        bodyText = JSON.stringify(transformBody(parsed));
      }
    }
    upsert.run(toScope, row.id, bodyText);
    del.run(fromScope, row.id);
  }
}

function transformScopeInPlace(
  db: DatabaseSync,
  scope: string,
  transform: (id: string, body: JsonRecord) => { id?: string; changed: boolean },
): void {
  const rows = db.prepare('SELECT id, body FROM records WHERE scope = ?').all(scope) as Array<{
    id: string;
    body: string;
  }>;
  if (!rows.length) return;
  const updateSame = db.prepare('UPDATE records SET body = ? WHERE scope = ? AND id = ?');
  const upsert = db.prepare(
    `INSERT INTO records (scope, id, body) VALUES (?, ?, ?)
     ON CONFLICT (scope, id) DO UPDATE SET body = excluded.body`,
  );
  const del = db.prepare('DELETE FROM records WHERE scope = ? AND id = ?');

  for (const row of rows) {
    const parsed: unknown = JSON.parse(row.body);
    if (!isPlainObject(parsed)) continue;
    const outcome = transform(row.id, parsed);
    if (!outcome.changed) continue;
    const nextId = outcome.id ?? row.id;
    if (nextId !== row.id) {
      parsed.id = nextId;
      upsert.run(scope, nextId, JSON.stringify(parsed));
      del.run(scope, row.id);
    } else {
      updateSame.run(JSON.stringify(parsed), scope, row.id);
    }
  }
}

/**
 * Atomic, idempotent SQLite Migration 6 (v5 -> v6):
 * Losslessly migrates all persisted Task entity scopes, run histories, schedules,
 * permissions, approvals, capability bindings, attachments, turn-change sets,
 * webhooks, ACL principals, local API scopes, sidebar pins, usage ledger rows,
 * and FTS5 triggers from legacy `task` naming to `flow`.
 */
export function migrateTaskToFlow(db: DatabaseSync): void {
  // 1. Direct record scope migrations.
  moveScope(db, 'tasks', 'flows');
  moveScope(db, 'task_definition_versions', 'flow_definition_versions', (body) => {
    if (typeof body.taskId === 'string' && body.flowId === undefined) {
      body.flowId = body.taskId;
      delete body.taskId;
    }
    return body;
  });
  moveScope(db, 'task_guard_state', 'flow_guard_state');
  moveScope(db, 'task_creation_receipts', 'flow_creation_receipts', (body) => {
    if (typeof body.taskId === 'string' && body.flowId === undefined) {
      body.flowId = body.taskId;
      delete body.taskId;
    }
    return body;
  });
  moveScope(db, 'task_no_update_stage', 'flow_no_update_stage');
  moveScope(db, 'task_tool_steps', 'flow_tool_steps');

  // 2. Runs: trigger, executor, target, and origin references.
  transformScopeInPlace(db, 'runs', (_id, body) => {
    let changed = false;
    if (isPlainObject(body.request)) {
      const req = body.request;
      if (req.trigger === 'task_manual') {
        req.trigger = 'flow_manual';
        changed = true;
      }
      if (rewriteObjectRef(req.executor)) changed = true;
      if (isPlainObject(req.target) && typeof req.target.taskId === 'string') {
        if (req.target.flowId === undefined) req.target.flowId = req.target.taskId;
        delete req.target.taskId;
        changed = true;
      }
      if (isPlainObject(req.origin)) {
        const origin = req.origin;
        if (origin.kind === 'task_handoff') {
          origin.kind = 'flow_handoff';
          changed = true;
        }
        if (typeof origin.handoffFromTaskId === 'string') {
          if (origin.handoffFromFlowId === undefined) origin.handoffFromFlowId = origin.handoffFromTaskId;
          delete origin.handoffFromTaskId;
          changed = true;
        }
        if (rewriteObjectRef(origin.caller)) changed = true;
        if (rewriteObjectRef(origin.creator)) changed = true;
      }
    }
    return { changed };
  });

  // 3. Schedules: owner.kind & mode.
  transformScopeInPlace(db, 'schedules', (_id, body) => {
    let changed = false;
    if (rewriteObjectRef(body.owner)) changed = true;
    if (body.mode === 'task') {
      body.mode = 'flow';
      changed = true;
    }
    return { changed };
  });

  // 4. Grants & Approval Rules.
  transformScopeInPlace(db, 'grants', (_id, body) => {
    let changed = false;
    if (rewriteObjectRef(body.executor)) changed = true;
    const mappedTool = mapToolName(body.toolName);
    if (mappedTool !== body.toolName) {
      body.toolName = mappedTool;
      changed = true;
    }
    return { changed };
  });

  transformScopeInPlace(db, 'approval_rules', (_id, body) => {
    let changed = false;
    if (rewriteObjectRef(body.executor)) changed = true;
    const mappedTool = mapToolName(body.toolName);
    if (mappedTool !== body.toolName) {
      body.toolName = mappedTool;
      changed = true;
    }
    if (typeof body.scopeKey === 'string') {
      let nextKey = body.scopeKey;
      if (nextKey.startsWith('object_call:task:')) {
        nextKey = `object_call:flow:${nextKey.slice('object_call:task:'.length)}`;
      } else {
        for (const [legacyTool, nextTool] of Object.entries(LEGACY_TOOL_NAME_MAP)) {
          if (nextKey === legacyTool || nextKey.startsWith(`${legacyTool}:`)) {
            nextKey = nextTool + nextKey.slice(legacyTool.length);
            break;
          }
        }
      }
      if (nextKey !== body.scopeKey) {
        body.scopeKey = nextKey;
        changed = true;
      }
    }
    return { changed };
  });

  // 5. Skill capability bindings (`<skillId>:task:<id>` -> `<skillId>:flow:<id>`).
  transformScopeInPlace(db, 'capability_refs', (rowId, body) => {
    let changed = false;
    let nextId = rowId;
    const exactLegacyId =
      typeof body.skillId === 'string' && isPlainObject(body.executor) && typeof body.executor.id === 'string'
        ? `${body.skillId}:task:${body.executor.id}`
        : undefined;
    if (rewriteObjectRef(body.executor)) changed = true;
    if (exactLegacyId && rowId === exactLegacyId) {
      nextId = `${body.skillId as string}:flow:${(body.executor as JsonRecord).id as string}`;
      changed = true;
    } else if (!exactLegacyId && rowId.includes(':task:')) {
      nextId = rowId.replace(':task:', ':flow:');
      changed = true;
    }
    return { id: nextId, changed };
  });

  // 6. Attachments.
  transformScopeInPlace(db, 'attachments', (_id, body) => ({
    changed: rewriteObjectRef(body.owner),
  }));

  // 7. Turn change sets (`botId: task:<id>`, `sessionId: task-run:<runId>`).
  transformScopeInPlace(db, 'turn_change_sets', (_id, body) => {
    let changed = false;
    if (typeof body.botId === 'string' && body.botId.startsWith('task:')) {
      body.botId = `flow:${body.botId.slice(5)}`;
      changed = true;
    }
    if (typeof body.sessionId === 'string' && body.sessionId.startsWith('task-run:')) {
      body.sessionId = `flow-run:${body.sessionId.slice(9)}`;
      changed = true;
    }
    return { changed };
  });

  // 8. Cross-object calls.
  transformScopeInPlace(db, 'object_calls', (_id, body) => {
    const a = rewriteObjectRef(body.executor);
    const b = rewriteObjectRef(body.target);
    return { changed: a || b };
  });

  // 9. Control actions ledger (`create_task` -> `create_flow`, plus schedule snapshots for undo safety).
  transformScopeInPlace(db, 'control_actions', (_id, body) => {
    let changed = false;
    if (body.kind === 'create_task') {
      body.kind = 'create_flow';
      changed = true;
    }
    for (const snapKey of ['beforeSnapshot', 'afterSnapshot'] as const) {
      const snap = body[snapKey];
      if (!isPlainObject(snap)) continue;
      if (rewriteObjectRef(snap.owner)) changed = true;
      if (snap.mode === 'task') {
        snap.mode = 'flow';
        changed = true;
      }
    }
    return { changed };
  });

  // 10. Attention requests.
  transformScopeInPlace(db, 'attention_requests', (_id, body) => {
    let changed = false;
    if (isPlainObject(body.details)) {
      const details = body.details;
      if (typeof details.taskId === 'string' && details.flowId === undefined) {
        details.flowId = details.taskId;
        delete details.taskId;
        changed = true;
      }
      if (rewriteObjectRef(details.executor)) changed = true;
      if (rewriteObjectRef(details.target)) changed = true;
      const mappedToolName = mapToolName(details.toolName);
      if (mappedToolName !== details.toolName) {
        details.toolName = mappedToolName;
        changed = true;
      }
      const mappedTool = mapToolName(details.tool);
      if (mappedTool !== details.tool) {
        details.tool = mappedTool;
        changed = true;
      }
      const mappedToolLabel = mapToolName(details.toolLabel);
      if (mappedToolLabel !== details.toolLabel) {
        details.toolLabel = mappedToolLabel;
        changed = true;
      }
      if (isPlainObject(details.data) && Array.isArray(details.data.categories)) {
        let catChanged = false;
        details.data.categories = details.data.categories.map((cat) => {
          if (cat === 'task_definition') {
            catChanged = true;
            return 'flow_definition';
          }
          return cat;
        });
        if (catChanged) changed = true;
      }
    }
    return { changed };
  });

  // 11. Inbound webhooks.
  transformScopeInPlace(db, 'inbound_webhooks', (_id, body) => ({
    changed: rewriteObjectRef(body.target),
  }));

  // 12. Remote Host ACL principals (`tasks` -> `flows`, `receiveAuthorizedTaskResults` -> `receiveAuthorizedFlowResults`).
  transformScopeInPlace(db, 'remote_principals', (_id, body) => {
    let changed = false;
    if (isPlainObject(body.tasks) && !isPlainObject(body.flows)) {
      body.flows = body.tasks;
      delete body.tasks;
      changed = true;
    }
    if (isPlainObject(body.notifications) && typeof body.notifications.receiveAuthorizedTaskResults === 'boolean') {
      if (body.notifications.receiveAuthorizedFlowResults === undefined) {
        body.notifications.receiveAuthorizedFlowResults = body.notifications.receiveAuthorizedTaskResults;
      }
      delete body.notifications.receiveAuthorizedTaskResults;
      changed = true;
    }
    return { changed };
  });

  // 13. Local external API client scopes (`tasks:read` -> `flows:read`).
  transformScopeInPlace(db, 'local_api_clients', (_id, body) => {
    if (!Array.isArray(body.scopes)) return { changed: false };
    let changed = false;
    body.scopes = body.scopes.map((scope) => {
      if (scope === 'tasks:read') {
        changed = true;
        return 'flows:read';
      }
      return scope;
    });
    return { changed };
  });

  // 14. Sidebar preferences & legacy desktop sidebar pins.
  transformScopeInPlace(db, 'sidebar_prefs', (_id, body) => {
    const a = rewritePinArray(body.pins);
    const b = rewritePinArray(body.itemOrder);
    return { changed: a || b };
  });

  transformScopeInPlace(db, 'settings', (rowId, body) => {
    if (rowId !== 'desktop') return { changed: false };
    return { changed: rewritePinArray(body.sidebarPins) };
  });

  // 15. Tool receipts (`toolName` and MCP App `mcp_app:task:` runId prefix).
  transformScopeInPlace(db, 'tool_receipts', (_id, body) => {
    let changed = false;
    const mapped = mapToolName(body.toolName);
    if (mapped !== body.toolName) {
      body.toolName = mapped;
      changed = true;
    }
    if (typeof body.runId === 'string' && body.runId.startsWith('mcp_app:task:')) {
      body.runId = `mcp_app:flow:${body.runId.slice('mcp_app:task:'.length)}`;
      changed = true;
    }
    return { changed };
  });

  // 16. Usage ledger relational table.
  db.exec(`
    UPDATE usage_ledger SET executor_kind = 'flow' WHERE executor_kind = 'task';
    UPDATE usage_ledger SET trigger_kind = 'flow_manual' WHERE trigger_kind = 'task_manual';
  `);

  // 17. Rebuild FTS5 triggers and index for 'flows' instead of 'tasks'.
  db.exec(`
    DROP TRIGGER IF EXISTS records_search_insert;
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
      FROM records WHERE scope IN ('bot_sessions','messages','memories','bots','flows','schedules');
    CREATE TRIGGER records_search_insert AFTER INSERT ON records
    WHEN new.scope IN ('bot_sessions','messages','memories','bots','flows','schedules') BEGIN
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
    WHEN new.scope IN ('bot_sessions','messages','memories','bots','flows','schedules') BEGIN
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
    WHEN old.scope IN ('bot_sessions','messages','memories','bots','flows','schedules') BEGIN
      DELETE FROM records_fts WHERE scope=old.scope AND item_id=old.id;
    END;
  `);
}
