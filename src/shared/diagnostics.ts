/**
 * Cross-process diagnostics, structured logging, live tail, and bundle export contracts.
 */

export type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';
export type LogStream = 'app' | 'runtime';
export type LogProc = 'main' | 'renderer' | 'child';

export const LOG_LEVELS: readonly LogLevel[] = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'];
export const LOG_LEVEL_RANK: Record<LogLevel, number> = {
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  error: 50,
  fatal: 60,
};

export interface LogCorrelationContext {
  runId?: string;
  attemptId?: string;
  sessionId?: string;
  executorId?: string;
  toolCallId?: string;
  connectionId?: string;
  serverId?: string;
  scheduleId?: string;
  reqId?: string;
  errRef?: string;
}

export interface LogRecord {
  /** Monotonic in-memory sequence number for incremental live-tail polling. */
  seq?: number;
  /** Epoch milliseconds. */
  ts: number;
  /** Local ISO-8601 timestamp with timezone offset. */
  iso: string;
  level: LogLevel;
  stream: LogStream;
  proc: LogProc;
  scope: string;
  msg: string;
  ctx?: LogCorrelationContext;
  data?: Record<string, unknown>;
  /** Local-only debug records (e.g. raw protocol traces) are never included in exported bundles. */
  localOnly?: boolean;
}

export interface RendererLogEntry {
  level: LogLevel;
  scope: string;
  msg: string;
  ctx?: LogCorrelationContext;
  data?: Record<string, unknown>;
}

export type RetentionDays = 7 | 14 | 30;

export interface DiagnosticsConfig {
  level: LogLevel;
  retentionDays: RetentionDays;
  maxTotalMb: number;
  developerMode: boolean;
  /** Epoch ms until which local-only protocol wire tracing stays active (max 30m, never exported). */
  protocolTraceUntil?: number;
}

export type TraceCategory = 'startup' | 'ipc' | 'run' | 'slow_op';

export interface TraceSpanRecord {
  ts: number;
  category: TraceCategory;
  name: string;
  durationMs: number;
  ok: boolean;
  errorCode?: string;
}

export interface TraceSummaryEntry {
  category: TraceCategory;
  name: string;
  count: number;
  errorCount: number;
  errorRate: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
}

export interface TraceSummarySnapshot {
  generatedAt: number;
  totalSpans: number;
  entries: TraceSummaryEntry[];
}

export interface WorkspaceBackupCounts {
  bots: number;
  sessions: number;
  messages: number;
  memories: number;
  attachments: number;
  skills: number;
}

export interface WorkspaceBackupInfo {
  id: string;
  version: number;
  createdAt: number;
  artifactCount: number;
  sqliteBytes: number;
  totalBytes?: number;
  kind: 'migration' | 'manual';
  formatVersion?: number;
  includesBotWorkspaces?: boolean;
  attachmentCount?: number;
  skillCount?: number;
  counts?: WorkspaceBackupCounts;
  verified?: boolean;
}

export interface BackupLocationState {
  activeDir: string;
  defaultDir: string;
  isCustom: boolean;
  available: boolean;
  unavailableReason?: string;
  fallbackActive?: boolean;
  freeBytes: number | null;
  existingBackupCount: number;
}

export interface BackupLocationPickResult {
  canceled: boolean;
  selectedPath?: string;
  resolvedPath?: string;
  willUseSubdir?: boolean;
  existingBackupCount?: number;
  errorCode?: string;
}

export interface BackupLocationUpdateResult {
  location: BackupLocationState;
  movedCount: number;
}

export type StorageSegmentKey = 'database' | 'attachments' | 'backups' | 'runtimes' | 'botWorkspaces';

export interface StorageSegment {
  key: StorageSegmentKey;
  bytes: number;
}

export interface WorkspaceStorageOverview {
  scannedAt: number;
  totalBytes: number;
  databaseBytes: number;
  walBytes: number;
  freelistBytes: number;
  attachmentsBytes: number;
  backupsBytes: number;
  runtimesBytes: number;
  botWorkspacesBytes: number;
  freeBytes: number | null;
  backupFreeBytes: number | null;
  segments: StorageSegment[];
}

export interface ReclaimDatabaseResult {
  beforeBytes: number;
  afterBytes: number;
  reclaimedBytes: number;
  checkpointTruncated: boolean;
}

export interface WorkspaceMigrationExportResult {
  saved: boolean;
  canceled?: boolean;
  path?: string;
  totalBytes?: number;
  encrypted: boolean;
  includesSecrets: boolean;
  includesBotWorkspaces: boolean;
  counts?: WorkspaceBackupCounts;
}

export interface WorkspaceMigrationInspectResult {
  canceled?: boolean;
  path?: string;
  valid: boolean;
  errorCode?: string;
  formatVersion?: number;
  schemaVersion?: number;
  createdAt?: number;
  appVersion?: string;
  encrypted: boolean;
  includesSecrets: boolean;
  includesBotWorkspaces: boolean;
  archiveBytes?: number;
  counts?: WorkspaceBackupCounts;
}

export interface WorkspaceMigrationImportResult {
  imported: boolean;
  requiresRestart: boolean;
  restoredSecrets: number;
  skippedSecrets: number;
  restoredAttachments: number;
  restoredSkills: number;
  restoredBotWorkspaces: boolean;
  strippedDeviceBindings: string[];
  previousArchiveDir?: string;
}

export const DEFAULT_DIAGNOSTICS_CONFIG: DiagnosticsConfig = {
  level: 'info',
  retentionDays: 14,
  maxTotalMb: 100,
  developerMode: false,
};

export type ExitReportKind =
  | 'clean'
  | 'sleep-os-reboot'
  | 'shutdown-incomplete'
  | 'abnormal-crash-or-hang'
  | 'still-running';

export interface PreviousExitReport {
  pid: number;
  version: string;
  startedAt: string;
  heartbeatAt: string;
  kind: ExitReportKind;
  shutdownReason?: string;
  exitCode?: number;
  rosettaTranslated?: boolean;
}

export interface CrashDumpInfo {
  name: string;
  mtimeMs: number;
  bytes: number;
}

export interface WorkspaceDbObjectStat {
  name: string;
  pages: number;
  totalBytes: number;
  unusedBytes: number;
}

export interface WorkspaceDbStats {
  pageSize: number;
  pageCount: number;
  freelistCount: number;
  freelistBytes: number;
  autoVacuum: number;
  sqliteBytes: number;
  walBytes: number;
  shmBytes: number;
  pendingFtsRows: number;
  vectorCount?: number;
  vectorBytes?: number;
  dbstatAvailable: boolean;
  topObjects: WorkspaceDbObjectStat[];
}

export interface DiagnosticsState {
  config: DiagnosticsConfig;
  effectiveLevel: LogLevel;
  protocolTraceActive: boolean;
  logDir: string;
  diskUsageBytes: number;
  fileCount: number;
  droppedCount: number;
  lastExitReport?: PreviousExitReport;
  recentCrashDumps: CrashDumpInfo[];
  rosettaTranslated: boolean;
  appVersion: string;
  gitCommit: string;
  platform: string;
  arch: string;
  dbStats?: WorkspaceDbStats;
}

export interface TailLogsQuery {
  afterSeq?: number;
  level?: LogLevel;
  stream?: LogStream | 'all';
  scope?: string;
  runId?: string;
  query?: string;
  limit?: number;
}

export interface TailLogsResponse {
  seq: number;
  droppedCount: number;
  records: LogRecord[];
}

export interface RunLogsResponse {
  runId: string;
  records: LogRecord[];
  truncated: boolean;
}

export type BundleMode = 'standard' | 'run';
export type FeedbackCategory = 'bug' | 'model_or_tool' | 'crash_or_freeze' | 'suggestion';

export interface BundleFilePreview {
  path: string;
  bytes: number;
  summary: string;
  previewText?: string;
  binary?: boolean;
}

export interface BundlePreview {
  code: string;
  mode: BundleMode;
  runId?: string;
  generatedAt: string;
  totalBytes: number;
  files: BundleFilePreview[];
  excludedItems: string[];
  crashDumpsAvailable: number;
}

export interface ExportBundleResult {
  saved: boolean;
  path?: string;
  code?: string;
  totalBytes?: number;
}

export interface CopySummaryResult {
  copied: boolean;
  text: string;
  textLength: number;
}

export const DIAGNOSTIC_CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTVWXYZ';

/** Format a Crockford-style human-readable code (no 0/O/1/I/L confusion), e.g. TH-7K4M-9P2Q. */
export function formatDiagnosticCode(raw: string): string {
  const clean = raw
    .toUpperCase()
    .replace(/[^2-9A-HJ-NP-Z]/g, '')
    .slice(0, 8);
  const left = clean.slice(0, 4).padEnd(4, '2');
  const right = clean.slice(4, 8).padEnd(4, '2');
  return `TH-${left}-${right}`;
}
