/**
 * Diagnostics domain service orchestrating:
 * - Persistent diagnostics configuration (`diagnostics-config.json`);
 * - Unified main/renderer structured NDJSON logger & periodic retention cleanup;
 * - Local Crashpad & per-PID RunMarker exit autopsy;
 * - Transparent diagnostic bundle preview, ZIP export, clipboard summary, and GitHub Issue handoff.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DEFAULT_DIAGNOSTICS_CONFIG,
  LOG_LEVELS,
  type BundleMode,
  type DiagnosticsConfig,
  type DiagnosticsState,
  type FeedbackCategory,
  type LogLevel,
  type PreviousExitReport,
  type RetentionDays,
  type TailLogsQuery,
} from '../../shared/diagnostics';
import { HostError, type Data, type Handlers, type Store } from '../../shared/host';
import {
  buildDiagnosticBundle,
  buildDiagnosticSummaryText,
  buildFeedbackIssueUrl,
  packageBundleToZip,
  type BundleCollectorContext,
} from './bundle';
import { DiagnosticsLogger, parseLogLevel, setGlobalDiagnosticsLogger } from './logger';
import { detectRosettaTranslation, RunMarkerStore, scanAndPruneCrashDumps } from './run-marker';
import { createTraceRecorder } from './trace';
import { BoundedLogWriter } from './writer';
import {
  createManualBackup,
  deleteBackup,
  listMigrationBackups,
  pruneOldBackups,
  restoreFromBackup,
} from '../storage/backup';
import type { WorkspaceStore } from '../storage/sqlite';
import { resolveMainBuildCommit } from '../core/build-info';

const CONFIG_FILENAME = 'diagnostics-config.json';
const MAX_PROTOCOL_TRACE_MS = 30 * 60 * 1000;
const INITIAL_CLEANUP_DELAY_MS = 10_000;
const PERIODIC_CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000;

export interface DiagnosticsDesktopHooks {
  saveZipFile(defaultFileName: string, bytes: Uint8Array): Promise<{ saved: boolean; path?: string }>;
  openPath(targetPath: string): Promise<boolean>;
  openExternalUrl(url: string): Promise<boolean>;
  copyToClipboard(text: string): boolean;
  getEventLoopDelayMs?: () => { p50: number; p95: number; max: number } | undefined;
}

export interface CreateDiagnosticsServiceOptions {
  root: string;
  logDir: string;
  crashDumpsDir: string;
  store: Store;
  appVersion: string;
  gitCommit?: string;
  isPackaged: boolean;
  hooks: DiagnosticsDesktopHooks;
  now?: () => number;
}

function readPersistedConfig(configPath: string, isPackaged: boolean, nowMs: number): DiagnosticsConfig {
  const defaultLevel: LogLevel = isPackaged ? 'info' : 'debug';
  try {
    const raw = JSON.parse(readFileSync(configPath, 'utf8')) as Partial<DiagnosticsConfig>;
    const level = parseLogLevel(raw.level, defaultLevel);
    const retentionDays: RetentionDays =
      raw.retentionDays === 7 || raw.retentionDays === 14 || raw.retentionDays === 30
        ? raw.retentionDays
        : DEFAULT_DIAGNOSTICS_CONFIG.retentionDays;
    const maxTotalMb =
      typeof raw.maxTotalMb === 'number' && Number.isFinite(raw.maxTotalMb)
        ? Math.min(500, Math.max(20, Math.round(raw.maxTotalMb)))
        : DEFAULT_DIAGNOSTICS_CONFIG.maxTotalMb;
    const developerMode = typeof raw.developerMode === 'boolean' ? raw.developerMode : !isPackaged;
    const protocolTraceUntil =
      typeof raw.protocolTraceUntil === 'number' &&
      Number.isFinite(raw.protocolTraceUntil) &&
      raw.protocolTraceUntil > nowMs
        ? Math.min(raw.protocolTraceUntil, nowMs + MAX_PROTOCOL_TRACE_MS)
        : undefined;
    return {
      level,
      retentionDays,
      maxTotalMb,
      developerMode,
      ...(protocolTraceUntil ? { protocolTraceUntil } : {}),
    };
  } catch {
    return { ...DEFAULT_DIAGNOSTICS_CONFIG, level: defaultLevel, developerMode: !isPackaged };
  }
}

function writePersistedConfig(configPath: string, root: string, config: DiagnosticsConfig): void {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const tmp = `${configPath}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, configPath);
}

export function createDiagnosticsService(options: CreateDiagnosticsServiceOptions) {
  const now = options.now ?? Date.now;
  const gitCommit = resolveMainBuildCommit({
    override: options.gitCommit,
    isPackaged: options.isPackaged,
  });
  const configPath = join(options.root, CONFIG_FILENAME);
  let config = readPersistedConfig(configPath, options.isPackaged, now());
  const envLevelOverride = process.env.TIDEHAND_LOG_LEVEL
    ? parseLogLevel(process.env.TIDEHAND_LOG_LEVEL, config.level)
    : undefined;
  const effectiveLevel = (): LogLevel => envLevelOverride ?? config.level;

  const writer = new BoundedLogWriter({ logDir: options.logDir, now });
  const trace = createTraceRecorder({ logDir: options.logDir, now });
  const logger = new DiagnosticsLogger({
    writer,
    level: effectiveLevel(),
    devMirror: !options.isPackaged,
    now,
  });
  logger.setProtocolTraceUntil(config.protocolTraceUntil);
  setGlobalDiagnosticsLogger(logger);

  const diagLog = logger.createLogger('startup-diagnostics');
  const rosettaTranslated = detectRosettaTranslation();
  if (rosettaTranslated) {
    diagLog.warn('TideHand is running under Rosetta ARM64 translation on macOS; performance may be degraded');
  }

  const markerStore = new RunMarkerStore({
    dir: join(options.root, 'diagnostics', 'run-markers'),
    version: options.appVersion,
    rosettaTranslated,
    now,
  });
  const previousReports = markerStore.analyzePreviousRuns();
  const lastExitReport: PreviousExitReport | undefined =
    previousReports.find((r) => r.kind !== 'still-running') ?? previousReports[0];
  const recentCrashDumps = scanAndPruneCrashDumps(options.crashDumpsDir, now(), true);

  if (lastExitReport && lastExitReport.kind !== 'clean' && lastExitReport.kind !== 'still-running') {
    diagLog.error('Previous process exited abnormally', {
      lastExitReport,
      recentCrashDumpCount: recentCrashDumps.length,
    });
  } else {
    diagLog.info('Diagnostics initialized', {
      appVersion: options.appVersion,
      gitCommit,
      packaged: options.isPackaged,
      level: effectiveLevel(),
      logDir: options.logDir,
      recentCrashDumpCount: recentCrashDumps.length,
    });
  }
  markerStore.begin();

  // Schedule non-blocking retention cleanup.
  const runCleanup = () => {
    const res = writer.cleanup(config.retentionDays, config.maxTotalMb);
    if (res.removedFiles > 0) {
      diagLog.info('Cleaned up expired log files', res);
    }
    const pruned = pruneOldBackups(options.root);
    if (pruned.removedBackups > 0 || pruned.removedPreRestores > 0) {
      diagLog.info('Pruned old workspace backups', pruned);
    }
  };
  const initialCleanupTimer = setTimeout(runCleanup, INITIAL_CLEANUP_DELAY_MS);
  initialCleanupTimer.unref?.();
  const periodicCleanupTimer = setInterval(runCleanup, PERIODIC_CLEANUP_INTERVAL_MS);
  periodicCleanupTimer.unref?.();

  function collectorContext(): BundleCollectorContext {
    return {
      store: options.store,
      logger,
      appVersion: options.appVersion,
      gitCommit,
      isPackaged: options.isPackaged,
      rosettaTranslated,
      lastExitReport,
      crashDumps: scanAndPruneCrashDumps(options.crashDumpsDir, now(), false),
      eventLoopDelayMs: options.hooks.getEventLoopDelayMs?.(),
      traceSummary: trace.summarize(),
      dbStats: (options.store as WorkspaceStore).getDbStats?.(),
      now,
    };
  }

  function getState(): DiagnosticsState {
    const stats = writer.diskStats();
    const dumps = scanAndPruneCrashDumps(options.crashDumpsDir, now(), false).map(({ name, mtimeMs, bytes }) => ({
      name,
      mtimeMs,
      bytes,
    }));
    const protocolTraceActive = logger.isProtocolTraceActive();
    if (!protocolTraceActive && config.protocolTraceUntil) {
      const { protocolTraceUntil: _expired, ...rest } = config;
      config = rest;
      try {
        writePersistedConfig(configPath, options.root, config);
      } catch {
        // Ignore persistence errors during passive state reads.
      }
    }
    let dbStats: DiagnosticsState['dbStats'];
    try {
      dbStats = (options.store as WorkspaceStore).getDbStats?.();
    } catch {
      // Ignore transient DB stats read errors during passive state checks.
    }
    return {
      config,
      effectiveLevel: effectiveLevel(),
      protocolTraceActive,
      logDir: options.logDir,
      diskUsageBytes: stats.diskUsageBytes,
      fileCount: stats.fileCount,
      droppedCount: logger.getDroppedCount(),
      lastExitReport,
      recentCrashDumps: dumps,
      rosettaTranslated,
      appVersion: options.appVersion,
      gitCommit,
      platform: process.platform,
      arch: process.arch,
      ...(dbStats ? { dbStats } : {}),
    };
  }

  function parseBundleOptions(input: Data): {
    mode: BundleMode;
    runId?: string;
    includeCrashDumps: boolean;
    note?: string;
    code?: string;
  } {
    const mode: BundleMode = input.mode === 'run' ? 'run' : 'standard';
    const runId = typeof input.runId === 'string' && input.runId.trim() ? input.runId.trim() : undefined;
    if (mode === 'run' && !runId) throw new HostError('INVALID_INPUT', { field: 'runId' });
    const includeCrashDumps = input.includeCrashDumps === true;
    const note = typeof input.note === 'string' ? input.note.slice(0, 2_000) : undefined;
    const code =
      typeof input.code === 'string' && /^TH-[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/.test(input.code)
        ? input.code
        : undefined;
    return { mode, runId, includeCrashDumps, note, code };
  }

  async function exportBundle(input: Data = {}) {
    const parsed = parseBundleOptions(input);
    const built = buildDiagnosticBundle(collectorContext(), parsed);
    const zipBytes = packageBundleToZip(built);
    const stamp = new Date(now()).toISOString().slice(0, 10).replace(/-/g, '');
    const defaultName = `TideHand-diag-${stamp}-${built.code}.zip`;
    const result = await options.hooks.saveZipFile(defaultName, zipBytes);
    if (result.saved) {
      diagLog.info('Exported diagnostic bundle', {
        code: built.code,
        mode: parsed.mode,
        includeCrashDumps: parsed.includeCrashDumps,
        zipBytes: zipBytes.byteLength,
      });
    }
    return {
      saved: result.saved,
      path: result.path,
      code: built.code,
      totalBytes: zipBytes.byteLength,
    };
  }

  const handlers: Handlers = {
    'diagnostics.getState': () => getState(),

    'diagnostics.updateConfig': (input) => {
      const next: DiagnosticsConfig = { ...config };
      if (typeof input.level === 'string') {
        if (!LOG_LEVELS.includes(input.level as LogLevel)) throw new HostError('INVALID_INPUT', { field: 'level' });
        next.level = input.level as LogLevel;
      }
      if (input.retentionDays !== undefined) {
        if (input.retentionDays !== 7 && input.retentionDays !== 14 && input.retentionDays !== 30) {
          throw new HostError('INVALID_INPUT', { field: 'retentionDays' });
        }
        next.retentionDays = input.retentionDays as RetentionDays;
      }
      if (input.maxTotalMb !== undefined) {
        if (
          typeof input.maxTotalMb !== 'number' ||
          !Number.isFinite(input.maxTotalMb) ||
          input.maxTotalMb < 20 ||
          input.maxTotalMb > 500
        ) {
          throw new HostError('INVALID_INPUT', { field: 'maxTotalMb' });
        }
        next.maxTotalMb = Math.round(input.maxTotalMb);
      }
      if (typeof input.developerMode === 'boolean') {
        next.developerMode = input.developerMode;
      }
      if (input.protocolTraceUntil === null || input.protocolTraceUntil === 0 || input.protocolTraceEnabled === false) {
        delete next.protocolTraceUntil;
      } else if (input.protocolTraceEnabled === true) {
        const mins =
          typeof input.protocolTraceMinutes === 'number' && Number.isFinite(input.protocolTraceMinutes)
            ? Math.min(30, Math.max(1, Math.round(input.protocolTraceMinutes)))
            : 30;
        next.protocolTraceUntil = now() + mins * 60_000;
      } else if (typeof input.protocolTraceUntil === 'number' && Number.isFinite(input.protocolTraceUntil)) {
        const clamped = Math.min(input.protocolTraceUntil, now() + MAX_PROTOCOL_TRACE_MS);
        if (clamped > now()) next.protocolTraceUntil = clamped;
        else delete next.protocolTraceUntil;
      }
      config = next;
      writePersistedConfig(configPath, options.root, config);
      logger.setLevel(effectiveLevel());
      logger.setProtocolTraceUntil(config.protocolTraceUntil);
      diagLog.info('Updated diagnostics configuration', { config, effectiveLevel: effectiveLevel() });
      return getState();
    },

    'diagnostics.traceSummary': () => trace.summarize(),

    'diagnostics.listBackups': () => listMigrationBackups(options.root),

    'diagnostics.createBackup': () => {
      const db = (options.store as WorkspaceStore).db;
      if (!db) throw new HostError('STORAGE_UNAVAILABLE');
      const row = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
      const schemaVersion = typeof row?.user_version === 'number' ? row.user_version : 0;
      const created = createManualBackup(db, options.root, schemaVersion);
      diagLog.info('Created manual workspace backup', { id: created.id, sqliteBytes: created.sqliteBytes });
      return { backup: created, backups: listMigrationBackups(options.root) };
    },

    'diagnostics.restoreBackup': (input) => {
      const backupId = typeof input.backupId === 'string' ? input.backupId.trim() : '';
      if (!backupId) throw new HostError('INVALID_INPUT', { field: 'backupId' });
      try {
        const result = restoreFromBackup(options.root, backupId);
        diagLog.warn('Restored workspace backup; app restart required', { backupId });
        return { ...result, requiresRestart: true };
      } catch (error) {
        const code = error instanceof Error ? error.message : 'RESTORE_FAILED';
        throw new HostError(code === 'BACKUP_NOT_FOUND' || code === 'INVALID_BACKUP_ID' ? code : 'RESTORE_FAILED');
      }
    },

    'diagnostics.deleteBackup': (input) => {
      const backupId = typeof input.backupId === 'string' ? input.backupId.trim() : '';
      if (!backupId) throw new HostError('INVALID_INPUT', { field: 'backupId' });
      try {
        const result = deleteBackup(options.root, backupId);
        diagLog.info('Deleted workspace backup', { backupId });
        return { ...result, backups: listMigrationBackups(options.root) };
      } catch (error) {
        const code = error instanceof Error ? error.message : 'DELETE_FAILED';
        throw new HostError(code === 'BACKUP_NOT_FOUND' || code === 'INVALID_BACKUP_ID' ? code : 'DELETE_FAILED');
      }
    },

    'diagnostics.tail': (input) => {
      const query: TailLogsQuery = {
        afterSeq: typeof input.afterSeq === 'number' ? input.afterSeq : undefined,
        level:
          typeof input.level === 'string' && LOG_LEVELS.includes(input.level as LogLevel)
            ? (input.level as LogLevel)
            : undefined,
        stream: input.stream === 'app' || input.stream === 'runtime' || input.stream === 'all' ? input.stream : 'all',
        scope: typeof input.scope === 'string' ? input.scope : undefined,
        runId: typeof input.runId === 'string' ? input.runId : undefined,
        query: typeof input.query === 'string' ? input.query : undefined,
        limit: typeof input.limit === 'number' ? input.limit : undefined,
      };
      return logger.tail(query);
    },

    'diagnostics.queryRunLogs': (input) => {
      if (typeof input.runId !== 'string' || !input.runId.trim()) {
        throw new HostError('INVALID_INPUT', { field: 'runId' });
      }
      const limit = typeof input.limit === 'number' ? input.limit : 200;
      return logger.queryRunLogs(input.runId, limit);
    },

    'diagnostics.previewBundle': (input) => {
      const parsed = parseBundleOptions(input);
      return buildDiagnosticBundle(collectorContext(), parsed).preview;
    },

    'diagnostics.exportBundle': (input) => exportBundle(input),

    'diagnostics.copySummary': (input) => {
      const category = ['bug', 'model_or_tool', 'crash_or_freeze', 'suggestion'].includes(String(input.category))
        ? (input.category as FeedbackCategory)
        : undefined;
      const text = buildDiagnosticSummaryText(collectorContext(), {
        category,
        note: typeof input.note === 'string' ? input.note : undefined,
        runId: typeof input.runId === 'string' ? input.runId : undefined,
        errorRef: typeof input.errorRef === 'string' ? input.errorRef : undefined,
        bundleCode: typeof input.bundleCode === 'string' ? input.bundleCode : undefined,
      });
      const copied = options.hooks.copyToClipboard(text);
      return { copied, text, textLength: text.length };
    },

    'diagnostics.openFeedbackIssue': async (input) => {
      const category: FeedbackCategory = ['bug', 'model_or_tool', 'crash_or_freeze', 'suggestion'].includes(
        String(input.category),
      )
        ? (input.category as FeedbackCategory)
        : 'bug';
      const url = buildFeedbackIssueUrl(collectorContext(), {
        category,
        title: typeof input.title === 'string' ? input.title : undefined,
        note: typeof input.note === 'string' ? input.note : undefined,
        runId: typeof input.runId === 'string' ? input.runId : undefined,
        errorRef: typeof input.errorRef === 'string' ? input.errorRef : undefined,
        bundleCode: typeof input.bundleCode === 'string' ? input.bundleCode : undefined,
      });
      const opened = await options.hooks.openExternalUrl(url);
      return { opened, url };
    },

    'diagnostics.openLogsDir': async () => {
      mkdirSync(options.logDir, { recursive: true, mode: 0o700 });
      const opened = await options.hooks.openPath(options.logDir);
      return { opened, path: options.logDir };
    },

    'diagnostics.clearLogs': () => {
      const cleared = writer.clearHistory();
      diagLog.info('User cleared historical logs', cleared);
      return { ...cleared, state: getState() };
    },
  };

  return {
    handlers,
    logger,
    trace,
    markerStore,
    getState,
    exportBundle,
    openLogsDir: async () => {
      mkdirSync(options.logDir, { recursive: true, mode: 0o700 });
      return options.hooks.openPath(options.logDir);
    },
    markSuspended: () => markerStore.markSuspended(),
    markResumed: () => markerStore.markResumed(),
    markShutdownBegin: (reason: string) => markerStore.markShutdownBegin(reason),
    markDisposed: () => markerStore.markDisposed(),
    markExited: (code: number) => markerStore.markExited(code),
    async close(): Promise<void> {
      clearTimeout(initialCleanupTimer);
      clearInterval(periodicCleanupTimer);
      trace.close();
      markerStore.markDisposed();
      await logger.close();
    },
  };
}

export type DiagnosticsService = ReturnType<typeof createDiagnosticsService>;
