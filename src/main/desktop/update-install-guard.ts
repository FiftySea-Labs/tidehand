import { spawnSync } from 'node:child_process';
import { closeSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { compareSemver } from '../../shared/update-policy';

export const UPDATE_HANDOVER_FILE = 'update-handover.json';
export const UPDATE_INSTALL_RECORD_FILE = 'update-install.json';
export const UPDATE_FAILURES_FILE = 'update-failures-v1.json';
export const SHIPIT_JOB_LABEL = 'com.fiftysea.tidehand.desktop.ShipIt';
export const HANDOVER_MAX_AGE_MS = 10 * 60 * 1_000;
export const MAX_AUTO_INSTALL_FAILURES_PER_VERSION = 2;

const LOG_TAIL_BYTES = 64 * 1024;
const SHIPIT_INSTALL_REQUEST = 'Detected this as an install request';
const SHIPIT_LAUNCHING_APP = 'and launching:';
const SHIPIT_QUITTING = 'ShipIt quitting';

export interface UpdateHandoverRecord {
  fromVersion: string;
  targetVersion: string;
  startedAt: number;
}

export interface UpdateInstallRecord {
  fromVersion: string;
  targetVersion: string;
  startedAt: number;
  notes?: string;
}

export interface FailedUpdateState {
  version: string;
  attempts: number;
  lastFailedAt: number;
}

export interface SucceededUpgradeInfo {
  fromVersion: string;
  targetVersion: string;
  completedAt: number;
  notes?: string;
}

export interface PreviousInstallOutcome {
  failedVersion: string | null;
  failureCount: number;
  autoInstallSuppressed: boolean;
  succeededUpgrade?: SucceededUpgradeInfo;
}

export function macShipItDirectory(homeDir: string = homedir()): string {
  return join(homeDir, 'Library', 'Caches', SHIPIT_JOB_LABEL);
}

function readJsonFile<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch {
    return null;
  }
}

export function writeUpdateHandover(
  userDataDir: string,
  fromVersion: string,
  targetVersion: string,
  startedAt: number = Date.now(),
): void {
  const payload: UpdateHandoverRecord = { fromVersion, targetVersion, startedAt };
  writeFileSync(join(userDataDir, UPDATE_HANDOVER_FILE), JSON.stringify(payload), { mode: 0o600 });
}

export function writeUpdateInstallRecord(
  userDataDir: string,
  fromVersion: string,
  targetVersion: string,
  startedAt: number = Date.now(),
  notes?: string,
): void {
  const trimmedNotes = typeof notes === 'string' && notes.trim() ? notes.trim().slice(0, 12_000) : undefined;
  const payload: UpdateInstallRecord = {
    fromVersion,
    targetVersion,
    startedAt,
    ...(trimmedNotes ? { notes: trimmedNotes } : {}),
  };
  writeFileSync(join(userDataDir, UPDATE_INSTALL_RECORD_FILE), JSON.stringify(payload), { mode: 0o600 });
}

export function clearUpdateInstallMarkers(userDataDir: string): void {
  for (const name of [UPDATE_HANDOVER_FILE, UPDATE_INSTALL_RECORD_FILE]) {
    try {
      rmSync(join(userDataDir, name), { force: true });
    } catch {
      // Ignore cleanup errors.
    }
  }
}

function shipItLogShowsActiveInstall(logPath: string, handoverAt: number): boolean {
  try {
    const { mtimeMs, size } = statSync(logPath);
    if (mtimeMs < handoverAt || size <= 0) return false;
    const length = Math.min(size, LOG_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    const fd = openSync(logPath, 'r');
    try {
      readSync(fd, buffer, 0, length, size - length);
    } finally {
      closeSync(fd);
    }
    const tail = buffer.toString('utf8');
    const start = tail.lastIndexOf(SHIPIT_INSTALL_REQUEST);
    if (start === -1) return false;
    const run = tail.slice(start);
    return !run.includes(SHIPIT_LAUNCHING_APP) && !run.includes(SHIPIT_QUITTING);
  } catch {
    return false;
  }
}

function isLaunchdShipItRunning(): boolean {
  try {
    const res = spawnSync('/bin/launchctl', ['list', SHIPIT_JOB_LABEL], {
      encoding: 'utf8',
      timeout: 2_000,
    });
    return res.status === 0 && /"PID" = \d+;/u.test(res.stdout);
  } catch {
    return false;
  }
}

/**
 * Checks whether macOS Squirrel.Mac ShipIt is actively replacing the app bundle.
 * Prevents a user from reopening the old bundle mid-swap and triggering code-signing SIGTRAP.
 */
export function isShipItInstallInProgress(options: {
  userDataDir: string;
  currentVersion: string;
  shipItDir?: string;
  now?: number;
  platform?: NodeJS.Platform;
  checkLaunchdJob?: () => boolean;
}): boolean {
  const platform = options.platform ?? process.platform;
  if (platform !== 'darwin') return false;
  const now = options.now ?? Date.now();
  const recordPath = join(options.userDataDir, UPDATE_HANDOVER_FILE);
  const record = readJsonFile<UpdateHandoverRecord>(recordPath);
  const valid =
    Boolean(record) &&
    record!.fromVersion === options.currentVersion &&
    now >= record!.startedAt &&
    now - record!.startedAt < HANDOVER_MAX_AGE_MS;

  if (!valid) {
    try {
      rmSync(recordPath, { force: true });
    } catch {
      // Ignore cleanup errors.
    }
    return false;
  }

  const shipItDir = options.shipItDir ?? macShipItDirectory();
  const logPath = join(shipItDir, 'ShipIt_stderr.log');
  const logActive = shipItLogShowsActiveInstall(logPath, record!.startedAt);
  if (!logActive) return false;
  const checkJob = options.checkLaunchdJob ?? isLaunchdShipItRunning;
  return checkJob();
}

export function readUpdateFailureState(userDataDir: string): FailedUpdateState | null {
  const raw = readJsonFile<FailedUpdateState>(join(userDataDir, UPDATE_FAILURES_FILE));
  if (!raw || typeof raw.version !== 'string' || typeof raw.attempts !== 'number') return null;
  return raw;
}

/**
 * Reconciles the pending install record on cold start:
 * - If the version did not advance (`currentVersion === fromVersion`), records an install failure
 *   and suppresses repeated automatic restarts once attempts reach the threshold.
 * - If the version advanced, clears the install and failure markers.
 */
export function reconcilePreviousUpdateInstall(
  userDataDir: string,
  currentVersion: string,
  now: number = Date.now(),
): PreviousInstallOutcome {
  const installPath = join(userDataDir, UPDATE_INSTALL_RECORD_FILE);
  const failuresPath = join(userDataDir, UPDATE_FAILURES_FILE);
  const record = readJsonFile<UpdateInstallRecord>(installPath);

  if (
    record &&
    record.fromVersion === currentVersion &&
    record.targetVersion &&
    record.targetVersion !== currentVersion
  ) {
    const prev = readUpdateFailureState(userDataDir);
    const attempts = prev && prev.version === record.targetVersion ? prev.attempts + 1 : 1;
    const nextState: FailedUpdateState = {
      version: record.targetVersion,
      attempts,
      lastFailedAt: now,
    };
    try {
      writeFileSync(failuresPath, JSON.stringify(nextState), { mode: 0o600 });
      rmSync(installPath, { force: true });
    } catch {
      // Ignore write/cleanup errors.
    }
    return {
      failedVersion: record.targetVersion,
      failureCount: attempts,
      autoInstallSuppressed: attempts >= MAX_AUTO_INSTALL_FAILURES_PER_VERSION,
    };
  }

  const succeededUpgrade: SucceededUpgradeInfo | undefined =
    record?.fromVersion && record.fromVersion !== currentVersion
      ? {
          fromVersion: record.fromVersion,
          targetVersion: record.targetVersion || currentVersion,
          completedAt: now,
          ...(typeof record.notes === 'string' && record.notes.trim() ? { notes: record.notes.trim() } : {}),
        }
      : undefined;

  // Version changed or no matching record: clear stale markers (including older failed versions superseded by upgrade).
  try {
    rmSync(installPath, { force: true });
    const prev = readUpdateFailureState(userDataDir);
    if (
      prev &&
      (succeededUpgrade || prev.version === currentVersion || compareSemver(currentVersion, prev.version) >= 0)
    ) {
      rmSync(failuresPath, { force: true });
    }
  } catch {
    // Ignore cleanup errors.
  }

  const existing = readUpdateFailureState(userDataDir);
  if (existing && existing.version !== currentVersion) {
    return {
      failedVersion: existing.version,
      failureCount: existing.attempts,
      autoInstallSuppressed: existing.attempts >= MAX_AUTO_INSTALL_FAILURES_PER_VERSION,
      ...(succeededUpgrade ? { succeededUpgrade } : {}),
    };
  }
  return {
    failedVersion: null,
    failureCount: 0,
    autoInstallSuppressed: false,
    ...(succeededUpgrade ? { succeededUpgrade } : {}),
  };
}

/**
 * Inspects whether a macOS `.app` bundle carries a valid non-ad-hoc code signature
 * required by Squirrel.Mac for unattended in-place updates.
 * Returns `true` on non-macOS platforms or when a Developer ID / Authority chain is present.
 */
export function isMacAppBundleProperlySigned(
  options: {
    execPath?: string;
    platform?: NodeJS.Platform;
    runCodesign?: (bundlePath: string) => { status: number | null; stdout: string; stderr: string };
  } = {},
): boolean {
  const platform = options.platform ?? process.platform;
  if (platform !== 'darwin') return true;
  const execPath = options.execPath ?? process.execPath;
  const appIdx = execPath.indexOf('.app/');
  if (appIdx === -1) return false;
  const bundlePath = execPath.slice(0, appIdx + 4);
  try {
    const res = options.runCodesign
      ? options.runCodesign(bundlePath)
      : spawnSync('/usr/bin/codesign', ['-dv', bundlePath], {
          encoding: 'utf8',
          timeout: 3_000,
        });
    if (res.status !== 0) return false;
    const output = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
    if (/Signature=adhoc/i.test(output)) return false;
    return /Authority=/i.test(output);
  } catch {
    return false;
  }
}
