/**
 * Sanitized diagnostic bundle builder, anchor-based log trimmer, ZIP packager (`fflate`),
 * clipboard summary builder, and prefilled GitHub Issue URL generator.
 *
 * Privacy invariants:
 * - Only reads allowlisted NDJSON log streams, run markers, and sanitized entity metadata;
 * - Never reads conversation messages, workspace files, BOT memories, keychain material, or raw SQLite files;
 * - Drops all `localOnly: true` records and any scope outside `isScopeExportAllowed`;
 * - Applies secondary redaction (workspace path aliases, non-official host masking, dynamic secrets);
 * - Binary `.dmp` crash dumps are excluded by default and included only when explicitly opted in.
 */

import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { arch, release as osRelease, totalmem, freemem } from 'node:os';
import { strToU8, zipSync } from 'fflate';
import { formatAppVersion, normalizeGitCommit, UNKNOWN_GIT_COMMIT } from '../../shared/build-info';
import {
  DIAGNOSTIC_CODE_ALPHABET,
  formatDiagnosticCode,
  type BundleFilePreview,
  type BundleMode,
  type BundlePreview,
  type CrashDumpInfo,
  type FeedbackCategory,
  type LogRecord,
  type PreviousExitReport,
  type TraceSummarySnapshot,
  type WorkspaceDbStats,
} from '../../shared/diagnostics';
import type { Data, Item, Run, Store } from '../../shared/host';
import { executeIndexedQuery, queryRecentToolReceiptsByRunIds } from '../storage/indexed-queries';
import { queryRecentRunsBounded } from '../storage/domain-indexed-queries';
import { EXPORT_EXCLUDED_SUMMARY, isScopeExportAllowed } from './allowlist';
import { buildErrorRef } from './error-ref';
import { redactText, redactValue, type RedactOptions } from './redact';
import type { DiagnosticsLogger } from './logger';
import { sampleV8CodeSpaceStats, type V8CodeSpaceStats } from '../desktop/v8-code-space';
import { STORE_TABLES } from '../../shared/store-tables';

const STANDARD_LOOKBACK_MS = 48 * 60 * 60 * 1000;
const MAX_RECORDS_PER_STREAM = 2_000;
const MAX_STREAM_BYTES = 1024 * 1024;
const MAX_PREVIEW_CHARS = 24_000;
const MAX_DMP_FILES = 2;
const MAX_DMP_BYTES = 10 * 1024 * 1024;
const FEEDBACK_REPO_URL = 'https://github.com/FiftySea-Labs/tidehand/issues/new';

export function generateDiagnosticCode(): string {
  const bytes = randomBytes(8);
  let raw = '';
  for (let i = 0; i < 8; i++) {
    raw += DIAGNOSTIC_CODE_ALPHABET[bytes[i] % DIAGNOSTIC_CODE_ALPHABET.length];
  }
  return formatDiagnosticCode(raw);
}

export interface BundleCollectorContext {
  store: Store;
  logger: DiagnosticsLogger;
  appVersion: string;
  gitCommit?: string;
  isPackaged: boolean;
  rosettaTranslated: boolean;
  lastExitReport?: PreviousExitReport;
  crashDumps: Array<CrashDumpInfo & { fullPath: string }>;
  eventLoopDelayMs?: { p50: number; p95: number; max: number };
  v8CodeSpace?: V8CodeSpaceStats;
  traceSummary?: TraceSummarySnapshot;
  dbStats?: WorkspaceDbStats;
  homeDir?: string;
  now?: () => number;
}

export interface BundleBuildOptions {
  mode: BundleMode;
  runId?: string;
  includeCrashDumps?: boolean;
  note?: string;
  code?: string;
}

export interface BuiltBundleArtifact {
  code: string;
  preview: BundlePreview;
  entries: Array<{ path: string; data: Uint8Array; summary: string; binary?: boolean; previewText?: string }>;
}

function collectWorkspacePathAliases(store: Store, homeDir?: string): Array<{ path: string; alias: string }> {
  const aliases: Array<{ path: string; alias: string }> = [];
  const addAlias = (rawPath: string | undefined, alias: string) => {
    if (typeof rawPath !== 'string' || rawPath.length <= 1) return;
    aliases.push({ path: rawPath, alias });
    // Also match the already-home-masked form persisted by write-time redaction.
    const masked = redactText(rawPath, { homeDir });
    if (masked !== rawPath && masked.length > 1) aliases.push({ path: masked, alias });
  };
  try {
    for (const bot of store.list<Item & { workspacePath?: string }>(STORE_TABLES.bots)) {
      addAlias(bot.workspacePath, `<workspace:bot:${bot.id.slice(0, 8)}>`);
    }
    for (const flow of store.list<Item & { workspacePath?: string }>(STORE_TABLES.flows)) {
      addAlias(flow.workspacePath, `<workspace:flow:${flow.id.slice(0, 8)}>`);
    }
    for (const grant of store.list<Item & { resourcePath?: string }>(STORE_TABLES.grants)) {
      addAlias(grant.resourcePath, `<grant-path:${grant.id.slice(0, 8)}>`);
    }
  } catch {
    // Store may be partially initialized during recovery.
  }
  return aliases;
}

/**
 * Anchor-based record trimming:
 * keeps records closest to failure/crash/run anchors when exceeding caps.
 */
export function trimRecordsByAnchors(
  records: readonly LogRecord[],
  anchors: readonly number[],
  maxRecords: number,
  maxBytes: number,
): { kept: LogRecord[]; dropped: number } {
  const sorted = [...records].sort((a, b) => a.ts - b.ts);
  if (!sorted.length) return { kept: [], dropped: 0 };

  let candidates: LogRecord[];
  if (sorted.length <= maxRecords) {
    candidates = sorted;
  } else if (anchors.length > 0) {
    const scored = sorted.map((record, index) => {
      let best = Number.MAX_SAFE_INTEGER;
      for (const anchor of anchors) {
        const d = Math.abs(record.ts - anchor);
        if (d < best) best = d;
      }
      return { record, index, dist: best };
    });
    scored.sort((a, b) => (a.dist !== b.dist ? a.dist - b.dist : a.index - b.index));
    const slice = scored.slice(0, maxRecords).sort((a, b) => a.index - b.index);
    candidates = slice.map((item) => item.record);
  } else {
    candidates = sorted.slice(-maxRecords);
  }

  // Enforce byte ceiling from newest/anchor-prioritized end.
  let usedBytes = 0;
  const keptRev: LogRecord[] = [];
  for (let i = candidates.length - 1; i >= 0; i--) {
    const lineBytes = Buffer.byteLength(JSON.stringify(candidates[i]), 'utf8') + 1;
    if (usedBytes + lineBytes > maxBytes && keptRev.length > 0) continue;
    usedBytes += lineBytes;
    keptRev.push(candidates[i]);
  }
  keptRev.reverse();
  return { kept: keptRev, dropped: Math.max(0, sorted.length - keptRev.length) };
}

function collectStreamRecords(
  logger: DiagnosticsLogger,
  stream: 'app' | 'runtime',
  windowStartMs: number,
  anchors: readonly number[],
  redactOptions: RedactOptions,
  focusRunId?: string,
): { kept: LogRecord[]; scanned: number; droppedByAllowlist: number; droppedByCap: number } {
  const dedup = new Map<string, LogRecord>();
  let scanned = 0;
  let droppedByAllowlist = 0;

  const ingest = (rec: LogRecord) => {
    scanned += 1;
    if (rec.localOnly) {
      droppedByAllowlist += 1;
      return;
    }
    if (!isScopeExportAllowed(rec.scope)) {
      droppedByAllowlist += 1;
      return;
    }
    const matchesFocus = focusRunId && rec.ctx?.runId === focusRunId;
    if (!matchesFocus && rec.ts < windowStartMs) return;

    const sanitized: LogRecord = {
      ts: rec.ts,
      iso: rec.iso,
      level: rec.level,
      stream: rec.stream,
      proc: rec.proc,
      scope: rec.scope,
      msg: redactText(rec.msg, redactOptions),
      ...(rec.ctx ? { ctx: redactValue(rec.ctx, redactOptions) as LogRecord['ctx'] } : {}),
      ...(rec.data ? { data: redactValue(rec.data, redactOptions) as Record<string, unknown> } : {}),
    };
    const key = `${sanitized.ts}|${sanitized.scope}|${sanitized.msg}`;
    dedup.set(key, sanitized);
  };

  // 1. Read persisted NDJSON files within lookback window.
  const writer = logger.getWriter();
  if (writer) {
    const files = writer
      .listFiles()
      .filter((f) => f.stream === stream)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, 14);
    for (const file of files) {
      let raw: string;
      try {
        raw = readFileSync(file.path, 'utf8');
      } catch {
        continue;
      }
      for (const line of raw.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed) as LogRecord;
          if (
            parsed &&
            typeof parsed.ts === 'number' &&
            typeof parsed.scope === 'string' &&
            typeof parsed.msg === 'string'
          ) {
            ingest(parsed);
          }
        } catch {
          // Skip partial/corrupt NDJSON line.
        }
      }
    }
  }

  // 2. Include live in-memory ring buffer so newest unflushed records are never missed.
  const live = logger.tail({ stream, limit: 2_000 }).records;
  for (const rec of live) ingest(rec);

  const { kept, dropped } = trimRecordsByAnchors(
    [...dedup.values()],
    anchors,
    MAX_RECORDS_PER_STREAM,
    MAX_STREAM_BYTES,
  );
  return { kept, scanned, droppedByAllowlist, droppedByCap: dropped };
}

function buildRuntimeTopology(store: Store, redactOptions: RedactOptions): Data {
  const safeList = <T extends Item>(scope: string): T[] => {
    try {
      return store.list<T>(scope);
    } catch {
      return [];
    }
  };

  const connections = safeList<
    Item & {
      kind?: string;
      harness?: string;
      authMode?: string;
      enabled?: boolean;
      status?: string;
      lastError?: string;
      modelCount?: number;
      runtimeVersion?: string;
    }
  >('model_connections').map((conn) => ({
    id: conn.id.slice(0, 8),
    kind: conn.kind,
    harness: conn.harness,
    authMode: conn.authMode,
    enabled: conn.enabled !== false,
    status: conn.status,
    runtimeVersion: conn.runtimeVersion,
    lastError: typeof conn.lastError === 'string' ? redactText(conn.lastError, redactOptions) : undefined,
  }));

  const routes = safeList<Item & { kind?: string; strategy?: string; enabled?: boolean; candidates?: unknown[] }>(
    'model_routes',
  ).map((route) => ({
    id: route.id.slice(0, 8),
    kind: route.kind,
    strategy: route.strategy,
    enabled: route.enabled !== false,
    candidateCount: Array.isArray(route.candidates) ? route.candidates.length : 0,
  }));

  const mcpServers = safeList<
    Item & {
      transport?: string;
      enabled?: boolean;
      status?: string;
      lastError?: string;
      tools?: unknown[];
    }
  >('mcp_servers').map((server) => ({
    id: server.id.slice(0, 8),
    transport: server.transport,
    enabled: server.enabled !== false,
    status: server.status,
    toolCount: Array.isArray(server.tools) ? server.tools.length : 0,
    lastError: typeof server.lastError === 'string' ? redactText(server.lastError, redactOptions) : undefined,
  }));

  const channels = safeList<Item & { kind?: string; enabled?: boolean; status?: string; lastError?: string }>(
    'channels',
  ).map((ch) => ({
    id: ch.id.slice(0, 8),
    kind: ch.kind,
    enabled: ch.enabled !== false,
    status: ch.status,
    lastError: typeof ch.lastError === 'string' ? redactText(ch.lastError, redactOptions) : undefined,
  }));

  const schedules = safeList<Item & { enabled?: boolean; mode?: string }>('schedules');
  const bots = safeList<Item & { archived?: boolean; permissionPolicy?: string }>('bots');
  const flows = safeList<Item & { archived?: boolean; permissionPolicy?: string }>('flows');

  return {
    counts: {
      bots: bots.filter((b) => !b.archived).length,
      archivedBots: bots.filter((b) => b.archived).length,
      flows: flows.filter((f) => !f.archived).length,
      schedulesEnabled: schedules.filter((s) => s.enabled !== false).length,
      schedulesTotal: schedules.length,
    },
    connections,
    routes,
    mcpServers,
    channels,
  };
}

function buildRecentRunsSummary(store: Store, focusRunId: string | undefined, redactOptions: RedactOptions): Data[] {
  const selected: Run[] = [];
  const seen = new Set<string>();

  const pick = (run: Run | undefined) => {
    if (!run || seen.has(run.id)) return;
    seen.add(run.id);
    selected.push(run);
  };

  try {
    if (focusRunId) {
      const focus = store.get<Run>(STORE_TABLES.runs, focusRunId);
      pick(focus);
      if (focus?.request.parentRunId) {
        pick(store.get<Run>(STORE_TABLES.runs, focus.request.parentRunId));
      }
      const children = executeIndexedQuery<Run>(store, {
        scope: STORE_TABLES.runs,
        where: [{ op: 'eq', path: 'request.parentRunId', value: focusRunId }],
        orderBy: [{ path: 'createdAt', dir: 'DESC' }],
        limit: 20,
      });
      for (const child of children) pick(child);
    }
    // Prioritize failed/interrupted runs merged chronologically so neither status starves the other.
    if (selected.length < 20) {
      const failureCandidates: Run[] = [];
      for (const status of ['failed', 'interrupted'] as const) {
        failureCandidates.push(
          ...executeIndexedQuery<Run>(store, {
            scope: STORE_TABLES.runs,
            where: [{ op: 'eq', path: 'status', value: status, sqlLiteral: true }],
            orderBy: [{ path: 'createdAt', dir: 'DESC' }],
            limit: 20,
          }),
        );
      }
      failureCandidates.sort((a, b) => b.createdAt - a.createdAt);
      for (const run of failureCandidates) {
        if (selected.length >= 20) break;
        pick(run);
      }
    }
    if (selected.length < 20) {
      for (const run of queryRecentRunsBounded(store, 20)) {
        if (selected.length >= 20) break;
        pick(run);
      }
    }
  } catch {
    return [];
  }

  const receipts = (() => {
    try {
      return queryRecentToolReceiptsByRunIds(
        store,
        selected.map((r) => r.id),
        100,
      );
    } catch {
      return [];
    }
  })();

  return selected.map((run) => {
    const runReceipts = receipts
      .filter((r) => r.runId === run.id)
      .map((r) => ({
        toolName: r.toolName,
        status: r.status,
        error: typeof r.error === 'string' ? redactText(r.error, redactOptions) : undefined,
      }));
    const actualModel = run.actualModel
      ? {
          harness: run.actualModel.harness,
          modelId: run.actualModel.modelId,
          decision: run.actualModel.decision,
          routingReason: run.actualModel.routingReason,
          fallbackReason: run.actualModel.fallbackReason,
          exposedToolCount: run.actualModel.exposedToolCount,
        }
      : undefined;
    return {
      runId: run.id,
      parentRunId: run.request.parentRunId,
      trigger: run.request.trigger,
      executorKind: run.request.executor.kind,
      status: run.status,
      createdAt: new Date(run.createdAt).toISOString(),
      startedAt: run.startedAt ? new Date(run.startedAt).toISOString() : undefined,
      endedAt: run.endedAt ? new Date(run.endedAt).toISOString() : undefined,
      error: run.error,
      errRef: run.error ? buildErrorRef(run.error) : undefined,
      errorDetail: run.errorDetail ? redactValue(run.errorDetail, redactOptions) : undefined,
      needsVerification: run.needsVerification,
      actualModel,
      timing: run.timing,
      usage: run.usage,
      stepCount: run.steps?.length ?? 0,
      toolReceipts: runReceipts,
    };
  });
}

/**
 * Builds all sanitized files for a diagnostic bundle along with a user-inspectable preview.
 */
export function buildDiagnosticBundle(
  context: BundleCollectorContext,
  options: BundleBuildOptions,
): BuiltBundleArtifact {
  const nowMs = (context.now ?? Date.now)();
  const code = options.code ?? generateDiagnosticCode();
  const focusRun =
    options.mode === 'run' && options.runId
      ? (() => {
          try {
            return context.store.get<Run>(STORE_TABLES.runs, options.runId);
          } catch {
            return undefined;
          }
        })()
      : undefined;

  const anchors: number[] = [];
  if (focusRun) anchors.push(focusRun.endedAt ?? focusRun.startedAt ?? focusRun.createdAt);
  if (context.lastExitReport && context.lastExitReport.kind !== 'clean') {
    const parsed = Date.parse(context.lastExitReport.heartbeatAt);
    if (Number.isFinite(parsed)) anchors.push(parsed);
  }

  let windowStartMs = nowMs - STANDARD_LOOKBACK_MS;
  for (const anchor of anchors) {
    // Expand lookback when anchoring on an older crash/run (capped at 14 days).
    const preAnchor = anchor - 60 * 60 * 1000;
    if (preAnchor < windowStartMs) windowStartMs = Math.max(nowMs - 14 * 24 * 60 * 60 * 1000, preAnchor);
  }

  const redactOptions: RedactOptions = {
    homeDir: context.homeDir,
    maskPaths: collectWorkspacePathAliases(context.store, context.homeDir),
    maskNonLocalUrls: true,
    maxLength: 2_000,
  };

  const appStream = collectStreamRecords(context.logger, 'app', windowStartMs, anchors, redactOptions, options.runId);
  const runtimeStream = collectStreamRecords(
    context.logger,
    'runtime',
    windowStartMs,
    anchors,
    redactOptions,
    options.runId,
  );

  const gitCommit = normalizeGitCommit(context.gitCommit) ?? UNKNOWN_GIT_COMMIT;
  const systemSummary = {
    app: {
      name: 'TideHand',
      version: context.appVersion,
      commit: gitCommit,
      packaged: context.isPackaged,
    },
    os: {
      platform: process.platform,
      arch: arch(),
      release: osRelease(),
      rosettaTranslated: context.rosettaTranslated,
    },
    runtime: {
      electron: process.versions.electron ?? null,
      node: process.versions.node,
      chrome: process.versions.chrome ?? null,
      uptimeSeconds: Math.round(process.uptime()),
      memoryRssMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
      v8CodeSpace: context.v8CodeSpace ?? sampleV8CodeSpaceStats(),
      systemTotalMemGb: Math.round((totalmem() / 1024 ** 3) * 10) / 10,
      systemFreeMemGb: Math.round((freemem() / 1024 ** 3) * 10) / 10,
      ...(context.eventLoopDelayMs ? { eventLoopDelayMs: context.eventLoopDelayMs } : {}),
    },
    lastExitReport: context.lastExitReport ?? null,
    recentCrashDumps: context.crashDumps.map((d) => ({
      name: d.name,
      modifiedAt: new Date(d.mtimeMs).toISOString(),
      bytes: d.bytes,
    })),
  };

  const topology = buildRuntimeTopology(context.store, redactOptions);
  const recentRuns = buildRecentRunsSummary(context.store, options.runId, redactOptions);

  const entries: BuiltBundleArtifact['entries'] = [];
  const addTextFile = (path: string, content: string, summary: string) => {
    const data = strToU8(content);
    entries.push({
      path,
      data,
      summary,
      previewText:
        content.length > MAX_PREVIEW_CHARS
          ? `${content.slice(0, MAX_PREVIEW_CHARS)}\n… [preview truncated, total ${content.length} chars]`
          : content,
    });
  };

  const appNdjson = appStream.kept.map((rec) => JSON.stringify(rec)).join('\n');
  const runtimeNdjson = runtimeStream.kept.map((rec) => JSON.stringify(rec)).join('\n');

  const manifest = {
    schemaVersion: 1,
    diagnosticCode: code,
    mode: options.mode,
    ...(options.runId ? { focusRunId: options.runId } : {}),
    generatedAt: new Date(nowMs).toISOString(),
    ...(options.note?.trim() ? { userNote: redactText(options.note.trim(), redactOptions) } : {}),
    privacyNotice:
      'Sanitized diagnostic bundle. Excludes conversation text, workspace source files, BOT memories, API keys, OAuth tokens, and raw SQLite databases.',
    excluded: [...EXPORT_EXCLUDED_SUMMARY],
    stats: {
      appLogs: {
        kept: appStream.kept.length,
        scanned: appStream.scanned,
        droppedByAllowlist: appStream.droppedByAllowlist,
        droppedByCap: appStream.droppedByCap,
      },
      runtimeLogs: {
        kept: runtimeStream.kept.length,
        scanned: runtimeStream.scanned,
        droppedByAllowlist: runtimeStream.droppedByAllowlist,
        droppedByCap: runtimeStream.droppedByCap,
      },
      recentRunsCount: recentRuns.length,
      crashDumpsIncluded: 0,
    },
  };

  // Optional crash dumps (explicit opt-in only).
  const includedDumps: Array<{ name: string; bytes: Uint8Array }> = [];
  if (options.includeCrashDumps) {
    for (const dump of context.crashDumps.slice(0, MAX_DMP_FILES)) {
      if (dump.bytes > MAX_DMP_BYTES) continue;
      try {
        const buf = readFileSync(dump.fullPath);
        includedDumps.push({ name: dump.name, bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) });
      } catch {
        // Ignore unreadable crash dump.
      }
    }
  }
  manifest.stats.crashDumpsIncluded = includedDumps.length;

  addTextFile(
    'manifest.json',
    `${JSON.stringify(manifest, null, 2)}\n`,
    'Diagnostic metadata, privacy scope, and collection counts',
  );
  addTextFile(
    'system-summary.json',
    `${JSON.stringify(systemSummary, null, 2)}\n`,
    'App/OS/Electron versions, memory, exit autopsy, and crash dump index',
  );
  addTextFile(
    'runtime-topology.json',
    `${JSON.stringify(topology, null, 2)}\n`,
    'Sanitized model providers, routes, MCP servers, and channels status',
  );
  addTextFile(
    'recent-runs.json',
    `${JSON.stringify(recentRuns, null, 2)}\n`,
    `Recent ${recentRuns.length} run metadata & tool receipt summaries (no message text)`,
  );
  addTextFile(
    'logs/app.ndjson',
    appNdjson ? `${appNdjson}\n` : '',
    `${appStream.kept.length} allowlisted app/IPC/lifecycle log records`,
  );
  addTextFile(
    'logs/runtime.ndjson',
    runtimeNdjson ? `${runtimeNdjson}\n` : '',
    `${runtimeStream.kept.length} allowlisted model/MCP/tool/stderr log records`,
  );
  if (context.traceSummary && context.traceSummary.entries.length > 0) {
    addTextFile(
      'logs/trace-summary.json',
      `${JSON.stringify(context.traceSummary, null, 2)}\n`,
      `Aggregated startup, IPC, and run P50/P95 timing metrics (${context.traceSummary.totalSpans} spans, no user content)`,
    );
  }
  if (context.dbStats) {
    addTextFile(
      'db-stats.json',
      `${JSON.stringify(context.dbStats, null, 2)}\n`,
      'Zero-PII SQLite page utilization, WAL size, and Top-10 dbstat table/index breakdown',
    );
  }

  for (const dump of includedDumps) {
    entries.push({
      path: `crashes/${dump.name}`,
      data: dump.bytes,
      summary: 'Native Crashpad minidump (explicitly opted in by user)',
      binary: true,
    });
  }

  const files: BundleFilePreview[] = entries.map((entry) => ({
    path: entry.path,
    bytes: entry.data.byteLength,
    summary: entry.summary,
    ...(entry.binary ? { binary: true } : { previewText: entry.previewText }),
  }));
  const totalBytes = files.reduce((sum, f) => sum + f.bytes, 0);

  return {
    code,
    entries,
    preview: {
      code,
      mode: options.mode,
      ...(options.runId ? { runId: options.runId } : {}),
      generatedAt: manifest.generatedAt,
      totalBytes,
      files,
      excludedItems: [...EXPORT_EXCLUDED_SUMMARY],
      crashDumpsAvailable: context.crashDumps.length,
    },
  };
}

/**
 * Compresses a built diagnostic bundle into a standard ZIP archive using `fflate`.
 */
export function packageBundleToZip(bundle: BuiltBundleArtifact): Uint8Array {
  const archive: Record<string, Uint8Array> = {};
  for (const entry of bundle.entries) {
    archive[entry.path] = entry.data;
  }
  return zipSync(archive, { level: 6 });
}

/**
 * Builds a concise sanitized Markdown summary suitable for clipboard pasting or GitHub Issue bodies.
 */
export function buildDiagnosticSummaryText(
  context: BundleCollectorContext,
  options: {
    category?: FeedbackCategory;
    note?: string;
    runId?: string;
    errorRef?: string;
    bundleCode?: string;
  } = {},
): string {
  const redactOptions: RedactOptions = {
    homeDir: context.homeDir,
    maskPaths: collectWorkspacePathAliases(context.store, context.homeDir),
    maskNonLocalUrls: true,
    maxLength: 500,
  };
  const recentErrors = context.logger
    .tail({ level: 'warn', limit: 30 })
    .records.filter((r) => !r.localOnly && isScopeExportAllowed(r.scope))
    .slice(-12)
    .map(
      (r) =>
        `- ${r.iso} [${r.level.toUpperCase()}] [${r.scope}]${r.ctx?.errRef ? ` (${r.ctx.errRef})` : ''} ${redactText(r.msg, redactOptions)}`,
    );

  const gitCommit = normalizeGitCommit(context.gitCommit) ?? UNKNOWN_GIT_COMMIT;
  const lines = [
    '### TideHand Diagnostic Summary',
    `- **Diagnostic ID**: \`${options.bundleCode ?? generateDiagnosticCode()}\``,
    `- **App Version**: \`${formatAppVersion(context.appVersion)}\` (\`${gitCommit}\`, ${context.isPackaged ? 'packaged' : 'dev'})`,
    `- **Environment**: \`${process.platform} ${osRelease()} (${arch()}${context.rosettaTranslated ? ', Rosetta' : ''})\` · Electron \`${process.versions.electron ?? 'n/a'}\` · Node \`${process.versions.node}\``,
  ];
  if (options.category) lines.push(`- **Category**: \`${options.category}\``);
  if (options.runId) lines.push(`- **Run ID**: \`${options.runId}\``);
  if (options.errorRef) lines.push(`- **Error Ref**: \`${options.errorRef}\``);
  if (context.lastExitReport && context.lastExitReport.kind !== 'clean') {
    lines.push(
      `- **Previous Exit**: \`${context.lastExitReport.kind}\` (heartbeat ${context.lastExitReport.heartbeatAt})`,
    );
  }
  if (options.note?.trim()) {
    lines.push('', '### Description', redactText(options.note.trim(), redactOptions));
  }
  lines.push('', '### Recent Sanitized Warnings & Errors');
  if (recentErrors.length) {
    lines.push('```text', ...recentErrors, '```');
  } else {
    lines.push('_No recent warnings or errors recorded._');
  }
  lines.push('', '_Sensitive keys, user paths, workspace files, and conversation contents have been redacted._');
  return lines.join('\n');
}

export function buildFeedbackIssueUrl(
  context: BundleCollectorContext,
  options: {
    category: FeedbackCategory;
    title?: string;
    note?: string;
    runId?: string;
    errorRef?: string;
    bundleCode?: string;
  },
): string {
  const prefixMap: Record<FeedbackCategory, string> = {
    bug: '[Bug]: ',
    model_or_tool: '[Model/Tool]: ',
    crash_or_freeze: '[Crash/Freeze]: ',
    suggestion: '[Feedback]: ',
  };
  const cleanTitle = options.title?.trim()
    ? `${prefixMap[options.category]}${options.title.trim().slice(0, 120)}`
    : `${prefixMap[options.category]}${options.errorRef ?? 'Issue report'}`;
  const summaryBody = [
    buildDiagnosticSummaryText(context, options),
    '',
    '> Tip: You can drag and drop the saved `TideHand-diag-*.zip` bundle into this GitHub Issue.',
  ]
    .join('\n')
    .slice(0, 6_000);
  const template = options.category === 'suggestion' ? 'feature_request.yml' : 'bug_report.yml';
  const params = new URLSearchParams({
    template,
    title: cleanTitle,
  });
  if (template === 'feature_request.yml') {
    params.set('problem', summaryBody);
  } else {
    const commitSuffix = context.gitCommit ? ` (${context.gitCommit.slice(0, 7)})` : '';
    params.set(
      'environment',
      [
        `- TideHand version or commit / 版本或提交: v${context.appVersion}${commitSuffix}`,
        `- OS & architecture / 系统与芯片: ${process.platform} ${process.arch}`,
        `- Install method / 安装方式: ${context.isPackaged ? 'Packaged app' : 'Source'}`,
      ].join('\n'),
    );
    if (options.note?.trim()) {
      params.set('description', redactText(options.note.trim(), { homeDir: context.homeDir }).slice(0, 1_500));
    }
    params.set('logs', summaryBody);
  }
  return `${FEEDBACK_REPO_URL}?${params.toString()}`;
}
