/**
 * Process run-marker exit autopsy & local Crashpad dump scanner.
 *
 * Writes `<markerDir>/run-<pid>.json` with a 30s heartbeat while running.
 * On next startup, scans markers for exited PIDs to distinguish:
 *   - clean exit
 *   - sleep followed by OS reboot
 *   - incomplete shutdown (quit started but never finished)
 *   - abnormal crash or event-loop hang
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { uptime } from 'node:os';
import { join } from 'node:path';
import type { CrashDumpInfo, ExitReportKind, PreviousExitReport } from '../../shared/diagnostics';

const HEARTBEAT_INTERVAL_MS = 30_000;
const DUMP_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
const DUMP_MAX_KEEP = 10;
const MARKER_RE = /^run-(\d+)\.json$/;

export type MarkerState = 'running' | 'shutdown-begin' | 'disposed' | 'exited';

export interface RunMarkerRecord {
  v: 1;
  pid: number;
  version: string;
  startedAt: string;
  startedAtMs: number;
  heartbeatAt: string;
  heartbeatAtMs: number;
  state: MarkerState;
  shutdownReason?: string;
  exitCode?: number;
  suspendedAtMs?: number;
  rosettaTranslated?: boolean;
}

export function detectRosettaTranslation(): boolean {
  if (process.platform !== 'darwin' || process.arch !== 'x64') return false;
  try {
    const out = execFileSync('sysctl', ['-in', 'sysctl.proc_translated'], {
      encoding: 'utf8',
      timeout: 1_500,
    }).trim();
    return out === '1';
  } catch {
    return false;
  }
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export interface RunMarkerStoreOptions {
  dir: string;
  pid?: number;
  version: string;
  rosettaTranslated?: boolean;
  now?: () => number;
  bootedAtMs?: () => number;
  checkAlive?: (pid: number) => boolean;
}

export class RunMarkerStore {
  private readonly dir: string;
  private readonly pid: number;
  private readonly version: string;
  private readonly rosettaTranslated: boolean;
  private readonly now: () => number;
  private readonly bootedAtMs: () => number;
  private readonly checkAlive: (pid: number) => boolean;
  private record?: RunMarkerRecord;
  private heartbeatTimer?: ReturnType<typeof setInterval>;

  constructor(options: RunMarkerStoreOptions) {
    this.dir = options.dir;
    this.pid = options.pid ?? process.pid;
    this.version = options.version;
    this.rosettaTranslated = options.rosettaTranslated ?? false;
    this.now = options.now ?? Date.now;
    this.bootedAtMs = options.bootedAtMs ?? (() => this.now() - uptime() * 1_000);
    this.checkAlive = options.checkAlive ?? isProcessAlive;
  }

  private markerPath(pid = this.pid): string {
    return join(this.dir, `run-${pid}.json`);
  }

  private writeAtomic(record: RunMarkerRecord): void {
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      const target = this.markerPath(record.pid);
      const tmp = `${target}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
      renameSync(tmp, target);
    } catch {
      // Diagnostics must never crash host startup or shutdown.
    }
  }

  /**
   * Analyzes previous run markers left behind by dead processes and removes stale markers.
   */
  analyzePreviousRuns(): PreviousExitReport[] {
    let entries: string[];
    try {
      entries = readdirSync(this.dir);
    } catch {
      return [];
    }
    const reports: PreviousExitReport[] = [];
    const bootMs = this.bootedAtMs();

    for (const name of entries) {
      const match = MARKER_RE.exec(name);
      if (!match) continue;
      const pid = Number(match[1]);
      if (pid === this.pid) continue;
      const fullPath = join(this.dir, name);
      let parsed: RunMarkerRecord;
      try {
        parsed = JSON.parse(readFileSync(fullPath, 'utf8')) as RunMarkerRecord;
      } catch {
        try {
          unlinkSync(fullPath);
        } catch {
          /* ignore */
        }
        continue;
      }
      if (this.checkAlive(pid)) {
        reports.push({
          pid: parsed.pid,
          version: parsed.version,
          startedAt: parsed.startedAt,
          heartbeatAt: parsed.heartbeatAt,
          kind: 'still-running',
          rosettaTranslated: parsed.rosettaTranslated,
        });
        continue;
      }

      let kind: ExitReportKind;
      if (parsed.state === 'exited' || parsed.state === 'disposed') {
        kind = 'clean';
      } else if (parsed.state === 'shutdown-begin') {
        kind = parsed.shutdownReason === 'session-end' ? 'clean' : 'shutdown-incomplete';
      } else if (typeof parsed.suspendedAtMs === 'number' && bootMs > parsed.heartbeatAtMs) {
        kind = 'sleep-os-reboot';
      } else {
        kind = 'abnormal-crash-or-hang';
      }

      reports.push({
        pid: parsed.pid,
        version: parsed.version,
        startedAt: parsed.startedAt,
        heartbeatAt: parsed.heartbeatAt,
        kind,
        shutdownReason: parsed.shutdownReason,
        exitCode: parsed.exitCode,
        rosettaTranslated: parsed.rosettaTranslated,
      });

      try {
        unlinkSync(fullPath);
      } catch {
        /* ignore */
      }
    }

    return reports.sort((a, b) => b.heartbeatAt.localeCompare(a.heartbeatAt));
  }

  begin(): void {
    const ts = this.now();
    const iso = new Date(ts).toISOString();
    this.record = {
      v: 1,
      pid: this.pid,
      version: this.version,
      startedAt: iso,
      startedAtMs: ts,
      heartbeatAt: iso,
      heartbeatAtMs: ts,
      state: 'running',
      rosettaTranslated: this.rosettaTranslated,
    };
    this.writeAtomic(this.record);
    this.heartbeatTimer = setInterval(() => this.heartbeat(), HEARTBEAT_INTERVAL_MS);
    this.heartbeatTimer.unref?.();
  }

  heartbeat(): void {
    if (!this.record || this.record.state !== 'running') return;
    const ts = this.now();
    this.record = { ...this.record, heartbeatAt: new Date(ts).toISOString(), heartbeatAtMs: ts };
    this.writeAtomic(this.record);
  }

  markSuspended(): void {
    if (!this.record) return;
    const ts = this.now();
    this.record = { ...this.record, suspendedAtMs: ts, heartbeatAt: new Date(ts).toISOString(), heartbeatAtMs: ts };
    this.writeAtomic(this.record);
  }

  markResumed(): void {
    if (!this.record) return;
    const ts = this.now();
    const next = { ...this.record, heartbeatAt: new Date(ts).toISOString(), heartbeatAtMs: ts };
    delete next.suspendedAtMs;
    this.record = next;
    this.writeAtomic(this.record);
  }

  markShutdownBegin(reason: string): void {
    if (!this.record || this.record.state === 'exited') return;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    const ts = this.now();
    this.record = {
      ...this.record,
      state: 'shutdown-begin',
      shutdownReason: reason,
      heartbeatAt: new Date(ts).toISOString(),
      heartbeatAtMs: ts,
    };
    this.writeAtomic(this.record);
  }

  markDisposed(): void {
    if (!this.record) return;
    const ts = this.now();
    this.record = { ...this.record, state: 'disposed', heartbeatAt: new Date(ts).toISOString(), heartbeatAtMs: ts };
    this.writeAtomic(this.record);
  }

  markExited(exitCode: number): void {
    if (!this.record) return;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    const ts = this.now();
    this.record = {
      ...this.record,
      state: 'exited',
      exitCode,
      heartbeatAt: new Date(ts).toISOString(),
      heartbeatAtMs: ts,
    };
    this.writeAtomic(this.record);
  }

  stop(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
  }
}

/**
 * Scans Crashpad minidump directory recursively (depth <= 3) for recent `.dmp` files
 * and prunes dumps older than 14 days or beyond the 10-file cap.
 */
export function scanAndPruneCrashDumps(
  crashDumpsDir: string,
  nowMs = Date.now(),
  prune = true,
): Array<CrashDumpInfo & { fullPath: string }> {
  const found: Array<CrashDumpInfo & { fullPath: string }> = [];
  function walk(dir: string, depth: number): void {
    if (depth > 3) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith('.dmp')) {
        try {
          const info = statSync(fullPath);
          found.push({ name: entry.name, fullPath, mtimeMs: info.mtimeMs, bytes: info.size });
        } catch {
          // Ignore disappeared dump.
        }
      }
    }
  }
  walk(crashDumpsDir, 0);
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const kept: Array<CrashDumpInfo & { fullPath: string }> = [];
  for (let i = 0; i < found.length; i++) {
    const item = found[i];
    const expired = nowMs - item.mtimeMs > DUMP_RETENTION_MS;
    const overCap = i >= DUMP_MAX_KEEP;
    if (prune && (expired || overCap)) {
      try {
        unlinkSync(item.fullPath);
      } catch {
        /* ignore */
      }
      continue;
    }
    if (!expired && i < DUMP_MAX_KEEP) kept.push(item);
  }
  return kept;
}
