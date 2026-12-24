import type { DatabaseSync } from 'node:sqlite';
import type { Data, Item, Run, RunUsage, Store } from '../../shared/host';
import type { Connection } from '../models/types';
import { TABLE } from '../models/routes';
import { computeCodexTurnDelta, normalizeGenericUsage, type TokenCounterSnapshot } from './normalize';
import { classifyBillingKind, estimateRunCost, resolveModelTariff, type ResolvedPrice } from './pricing';
import { STORE_TABLES } from '../../shared/store-tables';

export function localDayKey(ts: number = Date.now()): string {
  const date = new Date(ts);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function asObj(value: unknown): Data {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Data) : {};
}

function strOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function intOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
}

function resolveExecutorName(store: Store, kind: 'bot' | 'flow', id: string): string {
  const row = store.get<Item & { name?: string }>(kind === 'bot' ? 'bots' : 'flows', id);
  return typeof row?.name === 'string' && row.name.trim() ? row.name.trim() : id;
}

function resolveProviderKey(connection?: Connection, harness?: string): string | null {
  if (connection?.presetId) return connection.presetId;
  if (connection?.kind === 'codex') return 'openai';
  if (connection?.kind === 'claude') return 'anthropic';
  if (connection?.kind === 'opencode') return 'opencode';
  if (connection?.kind === 'acp-plugin') return connection.pluginEngineId ?? 'acp-plugin';
  return harness ?? null;
}

function readCheckpoint(db: DatabaseSync, counterKey: string): TokenCounterSnapshot | undefined {
  const row = db.prepare('SELECT tokens_json FROM usage_checkpoints WHERE counter_key = ?').get(counterKey) as
    | { tokens_json?: string }
    | undefined;
  if (!row?.tokens_json) return undefined;
  try {
    const parsed = JSON.parse(row.tokens_json) as Partial<TokenCounterSnapshot>;
    if (typeof parsed.inputTokens === 'number' && typeof parsed.outputTokens === 'number') {
      return {
        inputTokens: parsed.inputTokens,
        outputTokens: parsed.outputTokens,
        cacheReadTokens: parsed.cacheReadTokens ?? 0,
        cacheWriteTokens: parsed.cacheWriteTokens ?? 0,
        reasoningTokens: parsed.reasoningTokens ?? 0,
      };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function writeCheckpoint(db: DatabaseSync, counterKey: string, snapshot: TokenCounterSnapshot, now: number): void {
  db.prepare(
    `INSERT INTO usage_checkpoints (counter_key, tokens_json, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(counter_key) DO UPDATE SET tokens_json = excluded.tokens_json, updated_at = excluded.updated_at`,
  ).run(counterKey, JSON.stringify(snapshot), now);
}

function resolveRunUsageWithCheckpoint(db: DatabaseSync, run: Run, backfilled: boolean): RunUsage | undefined {
  const usageMeta = asObj(asObj(run.result).usageMeta);
  const counterKey = strOrNull(usageMeta.codexCounterKey);
  if (!backfilled && counterKey && (usageMeta.codexTotal || usageMeta.codexLast)) {
    const total = usageMeta.codexTotal as TokenCounterSnapshot | undefined;
    const last = usageMeta.codexLast as TokenCounterSnapshot | undefined;
    const previous = readCheckpoint(db, counterKey);
    const { usage, nextCheckpoint } = computeCodexTurnDelta({
      total,
      last,
      previous,
      resumedWithoutCheckpoint: usageMeta.codexResumed === true && !previous,
    });
    if (nextCheckpoint) {
      writeCheckpoint(db, counterKey, nextCheckpoint, run.endedAt ?? Date.now());
    }
    if (usage) return usage;
  }
  return normalizeGenericUsage(run.usage ?? asObj(run.result).usage);
}

/**
 * Projects a settled Run into the indexed `usage_ledger` fact table.
 * Idempotent by `run_id` primary key and safe to invoke for both live runs and historical backfill.
 */
export function recordRunToLedger(
  db: DatabaseSync,
  store: Store,
  run: Run,
  options: { backfilled?: boolean; cachedCatalog?: Map<string, ResolvedPrice> } = {},
): void {
  const backfilled = options.backfilled === true;
  const occurredAt = run.endedAt ?? run.startedAt ?? run.createdAt;
  const localDay = localDayKey(occurredAt);
  const actual = asObj(run.actualModel);
  const connectionId = strOrNull(actual.connectionId);
  const connection = connectionId ? store.get<Connection>(TABLE.connection, connectionId) : undefined;
  const connectionName = strOrNull(actual.connectionName) ?? connection?.name ?? null;
  const harness = strOrNull(actual.harness) ?? connection?.kind ?? null;
  const modelId = strOrNull(actual.modelId);
  const providerKey = resolveProviderKey(connection, harness ?? undefined);
  const billingKind = classifyBillingKind(connection);

  const usage = resolveRunUsageWithCheckpoint(db, run, backfilled);
  const tariff = resolveModelTariff({
    store,
    connection,
    modelId: modelId ?? undefined,
    cachedCatalog: options.cachedCatalog,
  });
  const cost = estimateRunCost({
    billingKind,
    usage,
    modelId: modelId ?? undefined,
    tariff,
  });

  const attemptCountRow = db
    .prepare("SELECT COUNT(*) AS cnt FROM records WHERE scope = 'run_attempts' AND json_extract(body, '$.runId') = ?")
    .get(run.id) as { cnt?: number } | undefined;
  const attemptCount = Number(attemptCountRow?.cnt ?? 0);
  const steps = run.steps ?? [];
  const toolSteps = steps.filter((s) => s.kind === 'tool');
  const childSteps = steps.filter((s) => s.kind === 'child_run');
  const receiptStats = db
    .prepare(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN json_extract(body, '$.status') = 'failed' THEN 1 ELSE 0 END) AS failed
       FROM records WHERE scope = 'tool_receipts' AND json_extract(body, '$.runId') = ?`,
    )
    .get(run.id) as { total?: number; failed?: number } | undefined;
  const childRunCountRow = db
    .prepare(
      "SELECT COUNT(*) AS cnt FROM records WHERE scope = 'child_runs' AND json_extract(body, '$.parentRunId') = ?",
    )
    .get(run.id) as { cnt?: number } | undefined;

  const toolCalls = Math.max(toolSteps.length, Number(receiptStats?.total ?? 0));
  const toolErrors = Math.max(toolSteps.filter((s) => s.status === 'failed').length, Number(receiptStats?.failed ?? 0));
  const childRunCount = Math.max(childSteps.length, Number(childRunCountRow?.cnt ?? 0));

  const durationMs =
    run.timing?.durationMs ??
    (run.endedAt !== undefined ? Math.max(0, run.endedAt - (run.startedAt ?? run.createdAt)) : null);
  const queuedMs =
    run.timing?.queuedMs ?? (run.startedAt !== undefined ? Math.max(0, run.startedAt - run.createdAt) : null);
  const deviceId = strOrNull(run.request.origin?.deviceId) ?? 'local';
  const principalId = strOrNull(run.request.origin?.principalId) ?? 'owner';

  const sql = backfilled
    ? `INSERT OR IGNORE INTO usage_ledger (
        run_id, device_id, principal_id, occurred_at, local_day, executor_kind, executor_id, executor_name,
        session_id, trigger_kind, parent_run_id, status, error_code,
        connection_id, connection_name, provider_key, harness, model_id,
        route_id, route_name, routing_reason, dispatch_decision, fallback_reason, attempt_count,
        billing_kind, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens,
        total_tokens, incomplete_usage, cost_kind, cost_usd, cost_currency, pricing_source,
        queued_ms, ttft_ms, duration_ms, generation_ms, tool_calls, tool_errors, child_runs, backfilled
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      )`
    : `INSERT INTO usage_ledger (
        run_id, device_id, principal_id, occurred_at, local_day, executor_kind, executor_id, executor_name,
        session_id, trigger_kind, parent_run_id, status, error_code,
        connection_id, connection_name, provider_key, harness, model_id,
        route_id, route_name, routing_reason, dispatch_decision, fallback_reason, attempt_count,
        billing_kind, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens,
        total_tokens, incomplete_usage, cost_kind, cost_usd, cost_currency, pricing_source,
        queued_ms, ttft_ms, duration_ms, generation_ms, tool_calls, tool_errors, child_runs, backfilled
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      )
      ON CONFLICT(run_id) DO UPDATE SET
        device_id = excluded.device_id,
        principal_id = excluded.principal_id,
        occurred_at = excluded.occurred_at,
        local_day = excluded.local_day,
        executor_name = excluded.executor_name,
        status = excluded.status,
        error_code = excluded.error_code,
        connection_id = excluded.connection_id,
        connection_name = excluded.connection_name,
        provider_key = excluded.provider_key,
        harness = excluded.harness,
        model_id = excluded.model_id,
        route_id = excluded.route_id,
        route_name = excluded.route_name,
        routing_reason = excluded.routing_reason,
        dispatch_decision = excluded.dispatch_decision,
        fallback_reason = excluded.fallback_reason,
        attempt_count = excluded.attempt_count,
        billing_kind = excluded.billing_kind,
        input_tokens = excluded.input_tokens,
        output_tokens = excluded.output_tokens,
        cache_read_tokens = excluded.cache_read_tokens,
        cache_write_tokens = excluded.cache_write_tokens,
        reasoning_tokens = excluded.reasoning_tokens,
        total_tokens = excluded.total_tokens,
        incomplete_usage = excluded.incomplete_usage,
        cost_kind = excluded.cost_kind,
        cost_usd = excluded.cost_usd,
        cost_currency = excluded.cost_currency,
        pricing_source = excluded.pricing_source,
        queued_ms = excluded.queued_ms,
        ttft_ms = excluded.ttft_ms,
        duration_ms = excluded.duration_ms,
        generation_ms = excluded.generation_ms,
        tool_calls = excluded.tool_calls,
        tool_errors = excluded.tool_errors,
        child_runs = excluded.child_runs,
        backfilled = excluded.backfilled`;

  db.prepare(sql).run(
    run.id,
    deviceId,
    principalId,
    occurredAt,
    localDay,
    run.request.executor.kind,
    run.request.executor.id,
    resolveExecutorName(store, run.request.executor.kind, run.request.executor.id),
    run.request.target.sessionId ?? null,
    run.request.trigger,
    run.request.parentRunId ?? null,
    run.status,
    run.error ?? null,
    connectionId,
    connectionName,
    providerKey,
    harness,
    modelId,
    strOrNull(actual.routeId),
    strOrNull(actual.routeName),
    strOrNull(actual.routingReason),
    strOrNull(actual.decision),
    strOrNull(actual.fallbackReason),
    Math.max(1, attemptCount),
    billingKind,
    intOrNull(usage?.inputTokens),
    intOrNull(usage?.outputTokens),
    intOrNull(usage?.cacheReadTokens ?? usage?.cachedTokens),
    intOrNull(usage?.cacheWriteTokens),
    intOrNull(usage?.reasoningTokens),
    intOrNull(usage?.totalTokens) ?? 0,
    usage?.incomplete ? 1 : 0,
    cost.costKind,
    cost.costUsd,
    cost.costCurrency,
    cost.pricingSource,
    intOrNull(queuedMs),
    intOrNull(run.timing?.ttftMs),
    intOrNull(durationMs),
    intOrNull(run.timing?.generationMs),
    toolCalls,
    toolErrors,
    childRunCount,
    backfilled ? 1 : 0,
  );
}

export function queryPrincipalUsage(
  db: DatabaseSync,
  principalId: string,
  localDay: string = localDayKey(),
  monthPrefix: string = localDay.slice(0, 7),
): { dailyTokens: number; monthlyUsd: number } {
  const dayRow = db
    .prepare(
      'SELECT COALESCE(SUM(total_tokens), 0) AS total FROM usage_ledger WHERE principal_id = ? AND local_day = ?',
    )
    .get(principalId, localDay) as { total?: number } | undefined;
  const monthRow = db
    .prepare(
      "SELECT COALESCE(SUM(cost_usd), 0) AS total FROM usage_ledger WHERE principal_id = ? AND local_day LIKE ? AND cost_kind = 'actual_estimate'",
    )
    .get(principalId, `${monthPrefix}%`) as { total?: number } | undefined;
  return {
    dailyTokens: Number(dayRow?.total ?? 0),
    monthlyUsd: Number(monthRow?.total ?? 0),
  };
}

const TERMINAL_STATUSES = new Set(['succeeded', 'partial', 'failed', 'cancelled', 'interrupted']);

/**
 * Idempotently backfills historical terminal `runs` records into `usage_ledger` once on upgrade.
 */
export function backfillLegacyRuns(db: DatabaseSync, store: Store, cachedCatalog?: Map<string, ResolvedPrice>): number {
  const alreadyDone = store.get(STORE_TABLES.settings, 'usage_backfill_v1');
  if (alreadyDone) return 0;

  const runs = store.list<Run>(STORE_TABLES.runs).filter((r) => TERMINAL_STATUSES.has(r.status));
  let inserted = 0;
  store.transaction(() => {
    for (const run of runs) {
      recordRunToLedger(db, store, run, { backfilled: true, cachedCatalog });
      inserted++;
    }
    store.put(STORE_TABLES.settings, {
      id: 'usage_backfill_v1',
      completedAt: new Date().toISOString(),
      collectionStartedAt: new Date().toISOString(),
      backfilledCount: inserted,
    });
  });
  return inserted;
}

/**
 * Re-estimates cost for previously unpriced ledger rows after a pricing catalog refresh.
 */
export function repriceUnpricedLedgerRows(
  db: DatabaseSync,
  store: Store,
  cachedCatalog?: Map<string, ResolvedPrice>,
): number {
  const rows = db
    .prepare(
      `SELECT run_id, connection_id, billing_kind, model_id, input_tokens, output_tokens,
            cache_read_tokens, cache_write_tokens, reasoning_tokens, total_tokens
     FROM usage_ledger
     WHERE cost_kind = 'unpriced' AND total_tokens > 0 AND model_id IS NOT NULL`,
    )
    .all() as Array<{
    run_id: string;
    connection_id: string | null;
    billing_kind: string;
    model_id: string | null;
    input_tokens: number | null;
    output_tokens: number | null;
    cache_read_tokens: number | null;
    cache_write_tokens: number | null;
    reasoning_tokens: number | null;
    total_tokens: number;
  }>;

  let updated = 0;
  const updateStmt = db.prepare(
    `UPDATE usage_ledger
     SET cost_kind = ?, cost_usd = ?, cost_currency = ?, pricing_source = ?
     WHERE run_id = ?`,
  );
  store.transaction(() => {
    for (const row of rows) {
      const connection = row.connection_id ? store.get<Connection>(TABLE.connection, row.connection_id) : undefined;
      const tariff = resolveModelTariff({
        store,
        connection,
        modelId: row.model_id ?? undefined,
        cachedCatalog,
      });
      if (!tariff) continue;
      const cost = estimateRunCost({
        billingKind: row.billing_kind as ReturnType<typeof classifyBillingKind>,
        usage: {
          inputTokens: row.input_tokens ?? 0,
          outputTokens: row.output_tokens ?? 0,
          cacheReadTokens: row.cache_read_tokens ?? 0,
          cacheWriteTokens: row.cache_write_tokens ?? 0,
          reasoningTokens: row.reasoning_tokens ?? 0,
          totalTokens: row.total_tokens,
        },
        modelId: row.model_id ?? undefined,
        tariff,
      });
      if (cost.costKind === 'unpriced') continue;
      updateStmt.run(cost.costKind, cost.costUsd, cost.costCurrency, cost.pricingSource, row.run_id);
      updated += 1;
    }
  });
  return updated;
}

/**
 * Deletes `usage_ledger` rows older than `retentionDays` without touching any business tables.
 */
export function pruneUsageLedger(db: DatabaseSync, retentionDays: number, now = Date.now()): number {
  if (!Number.isFinite(retentionDays) || retentionDays <= 0) return 0;
  const cutoffMs = now - Math.round(retentionDays) * 86_400_000;
  const result = db.prepare('DELETE FROM usage_ledger WHERE occurred_at < ?').run(cutoffMs);
  db.prepare('DELETE FROM run_usage_receipts WHERE settled = 1 AND recorded_at < ?').run(cutoffMs);
  return Number(result.changes ?? 0);
}

/**
 * Clears all usage analytics tables (`usage_ledger`, `usage_checkpoints`, and `run_usage_receipts`)
 * while preserving all BOTs, Flows, conversations, runs, and settings intact.
 */
export function clearUsageLedger(db: DatabaseSync): { deletedRuns: number } {
  const result = db.prepare('DELETE FROM usage_ledger').run();
  db.prepare('DELETE FROM usage_checkpoints').run();
  db.prepare('DELETE FROM run_usage_receipts').run();
  return { deletedRuns: Number(result.changes ?? 0) };
}
