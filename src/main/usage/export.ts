/**
 * Sanitized CSV and JSON serializers for local usage ledger export.
 * Exports strictly metadata, token counts, estimated costs, and timing metrics —
 * never conversation text, prompts, tool arguments, or secrets.
 */

import type { UsageRunRow } from '../../shared/usage';

const CSV_HEADERS = [
  'runId',
  'occurredAt',
  'localDay',
  'executorKind',
  'executorName',
  'triggerKind',
  'status',
  'errorCode',
  'harness',
  'providerKey',
  'modelId',
  'routeName',
  'dispatchDecision',
  'billingKind',
  'inputTokens',
  'outputTokens',
  'reasoningTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
  'totalTokens',
  'costKind',
  'costUsd',
  'pricingSource',
  'ttftMs',
  'durationMs',
  'tokensPerSec',
  'toolCalls',
  'toolErrors',
  'childRuns',
] as const;

function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let str = String(value);
  // Mitigate spreadsheet formula injection when exported CSV is opened in Excel/Numbers.
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function serializeUsageExportCsv(rows: readonly UsageRunRow[]): string {
  const lines: string[] = [CSV_HEADERS.join(',')];
  for (const row of rows) {
    lines.push(
      [
        row.runId,
        new Date(row.occurredAt).toISOString(),
        row.localDay,
        row.executorKind,
        row.executorName,
        row.triggerKind,
        row.status,
        row.errorCode ?? '',
        row.harness ?? '',
        row.providerKey ?? '',
        row.modelId ?? '',
        row.routeName ?? '',
        row.dispatchDecision ?? '',
        row.billingKind,
        row.inputTokens ?? '',
        row.outputTokens ?? '',
        row.reasoningTokens ?? '',
        row.cacheReadTokens ?? '',
        row.cacheWriteTokens ?? '',
        row.totalTokens,
        row.costKind,
        row.costUsd !== null ? row.costUsd.toFixed(6) : '',
        row.pricingSource,
        row.ttftMs ?? '',
        row.durationMs ?? '',
        row.tokensPerSec ?? '',
        row.toolCalls,
        row.toolErrors,
        row.childRuns,
      ]
        .map(escapeCsvCell)
        .join(','),
    );
  }
  return `${lines.join('\n')}\n`;
}

export function serializeUsageExportJson(rows: readonly UsageRunRow[], exportedAt = new Date().toISOString()): string {
  return `${JSON.stringify(
    {
      schemaVersion: 1,
      exportedAt,
      privacyNotice: 'Sanitized TideHand usage export (excludes message text, prompts, workspace files, and secrets).',
      rowCount: rows.length,
      runs: rows.map((row) => ({
        runId: row.runId,
        occurredAt: new Date(row.occurredAt).toISOString(),
        localDay: row.localDay,
        executorKind: row.executorKind,
        executorName: row.executorName,
        triggerKind: row.triggerKind,
        status: row.status,
        ...(row.errorCode ? { errorCode: row.errorCode } : {}),
        harness: row.harness ?? null,
        providerKey: row.providerKey ?? null,
        modelId: row.modelId ?? null,
        routeName: row.routeName ?? null,
        dispatchDecision: row.dispatchDecision ?? null,
        billingKind: row.billingKind,
        inputTokens: row.inputTokens,
        outputTokens: row.outputTokens,
        reasoningTokens: row.reasoningTokens,
        cacheReadTokens: row.cacheReadTokens,
        cacheWriteTokens: row.cacheWriteTokens,
        totalTokens: row.totalTokens,
        costKind: row.costKind,
        costUsd: row.costUsd,
        pricingSource: row.pricingSource,
        ttftMs: row.ttftMs,
        durationMs: row.durationMs,
        tokensPerSec: row.tokensPerSec,
        toolCalls: row.toolCalls,
        toolErrors: row.toolErrors,
        childRuns: row.childRuns,
      })),
    },
    null,
    2,
  )}\n`;
}
