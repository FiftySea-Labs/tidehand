import type { DatabaseSync } from 'node:sqlite';
import type { RunUsage } from '../../shared/host';

export type UsageReportMode = 'step' | 'cumulative';

export interface UsageReportMeta {
  readonly mode?: UsageReportMode;
  readonly receiptId?: string;
}

export interface RunUsageReceiptInput {
  readonly runId: string;
  readonly settlementId: string;
  readonly receiptId: string;
  readonly mode?: UsageReportMode;
  readonly connectionId?: string;
  readonly providerKey?: string;
  readonly harness?: string;
  readonly modelId?: string;
  readonly usage: RunUsage;
  readonly recordedAt: number;
}

function nonNegInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : 0;
}

function optionalPosInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : null;
}

/**
 * Idempotently persists a single LLM step receipt (`mode = 'step'`) or replaces the latest
 * cumulative turn snapshot (`mode = 'cumulative'`) for a run.
 * Repeated writes with the same `(run_id, settlement_id, receipt_id)` never double-count tokens.
 */
export function recordRunUsageReceipt(db: DatabaseSync | undefined, input: RunUsageReceiptInput): boolean {
  if (!db) return false;
  const inputTokens = nonNegInt(input.usage.inputTokens);
  const outputTokens = nonNegInt(input.usage.outputTokens);
  const cacheReadTokens = nonNegInt(input.usage.cacheReadTokens ?? input.usage.cachedTokens);
  const cacheWriteTokens = nonNegInt(input.usage.cacheWriteTokens);
  const reasoningTokens = nonNegInt(input.usage.reasoningTokens);
  const contextTokens = optionalPosInt(input.usage.contextTokens);
  if (
    inputTokens === 0 &&
    outputTokens === 0 &&
    cacheReadTokens === 0 &&
    cacheWriteTokens === 0 &&
    reasoningTokens === 0 &&
    contextTokens === null
  ) {
    return false;
  }
  const isCumulative = input.mode === 'cumulative';
  const receiptId = isCumulative ? input.receiptId || 'cumulative' : input.receiptId;
  const sql = isCumulative
    ? `INSERT INTO run_usage_receipts (
        run_id, settlement_id, receipt_id, connection_id, provider_key, harness, model_id,
        input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens,
        context_tokens, recorded_at, settled
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
      ON CONFLICT (run_id, settlement_id, receipt_id) DO UPDATE SET
        input_tokens = excluded.input_tokens,
        output_tokens = excluded.output_tokens,
        cache_read_tokens = excluded.cache_read_tokens,
        cache_write_tokens = excluded.cache_write_tokens,
        reasoning_tokens = excluded.reasoning_tokens,
        context_tokens = COALESCE(excluded.context_tokens, run_usage_receipts.context_tokens),
        recorded_at = MAX(run_usage_receipts.recorded_at, excluded.recorded_at)
      WHERE run_usage_receipts.settled = 0`
    : `INSERT INTO run_usage_receipts (
        run_id, settlement_id, receipt_id, connection_id, provider_key, harness, model_id,
        input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens,
        context_tokens, recorded_at, settled
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
      ON CONFLICT (run_id, settlement_id, receipt_id) DO NOTHING`;
  const result = db
    .prepare(sql)
    .run(
      input.runId,
      input.settlementId,
      receiptId,
      input.connectionId ?? null,
      input.providerKey ?? null,
      input.harness ?? null,
      input.modelId ?? null,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      reasoningTokens,
      contextTokens,
      input.recordedAt,
    );
  return Number(result.changes ?? 0) > 0;
}

/**
 * Aggregates recorded usage receipts for a run into a normalized `RunUsage` summary.
 * When `onlyUnsettled` is true, returns only receipts not yet rolled into `usage_ledger`.
 */
export function aggregateRunUsageReceipts(
  db: DatabaseSync | undefined,
  runId: string,
  options: { onlyUnsettled?: boolean; markIncomplete?: boolean } = {},
): RunUsage | undefined {
  if (!db) return undefined;
  const where = options.onlyUnsettled ? 'run_id = ? AND settled = 0' : 'run_id = ?';
  const row = db
    .prepare(
      `SELECT
        COUNT(*) AS cnt,
        COALESCE(SUM(input_tokens), 0) AS input_tokens,
        COALESCE(SUM(output_tokens), 0) AS output_tokens,
        COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
        COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
        COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
        (SELECT context_tokens FROM run_usage_receipts WHERE ${where} AND context_tokens IS NOT NULL ORDER BY recorded_at DESC, receipt_id DESC LIMIT 1) AS last_context_tokens
      FROM run_usage_receipts
      WHERE ${where}`,
    )
    .get(runId, runId) as
    | {
        cnt?: number;
        input_tokens?: number;
        output_tokens?: number;
        cache_read_tokens?: number;
        cache_write_tokens?: number;
        reasoning_tokens?: number;
        last_context_tokens?: number | null;
      }
    | undefined;
  if (!row?.cnt || row.cnt <= 0) return undefined;
  const inputTokens = nonNegInt(row.input_tokens);
  const outputTokens = nonNegInt(row.output_tokens);
  const cacheReadTokens = nonNegInt(row.cache_read_tokens);
  const cacheWriteTokens = nonNegInt(row.cache_write_tokens);
  const reasoningTokens = nonNegInt(row.reasoning_tokens);
  const totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens + reasoningTokens;
  const contextTokens = optionalPosInt(row.last_context_tokens) ?? undefined;
  if (totalTokens === 0 && contextTokens === undefined) return undefined;
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    ...(cacheReadTokens > 0 ? { cachedTokens: cacheReadTokens } : {}),
    ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
    totalTokens,
    ...(contextTokens !== undefined ? { contextTokens } : {}),
    ...(options.markIncomplete ? { incomplete: true } : {}),
  };
}

/**
 * Marks all persisted usage receipts for `runId` as settled so recovery passes stay idempotent.
 */
export function markRunUsageReceiptsSettled(db: DatabaseSync | undefined, runId: string): number {
  if (!db) return 0;
  const result = db.prepare('UPDATE run_usage_receipts SET settled = 1 WHERE run_id = ? AND settled = 0').run(runId);
  return Number(result.changes ?? 0);
}
