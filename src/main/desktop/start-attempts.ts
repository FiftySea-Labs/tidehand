import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const START_ATTEMPTS_FILE = 'start-attempts-v1.json';
export const START_FAILURE_LIMIT = 3;

export type StartFailureKind = 'error' | 'exception' | 'crash';

export interface StartAttemptsRecord {
  version: 1;
  appVersion: string;
  consecutiveFailures: number;
  lastFailure: StartFailureKind | null;
  lastErrorCode: string | null;
  lastGoodVersion: string | null;
  attempt: {
    startedAt: number;
    state: 'starting' | 'failed' | 'quitting';
    failure: StartFailureKind | null;
  } | null;
}

export interface StartAttemptsSummary {
  appVersion: string;
  consecutiveFailures: number;
  lastFailure: StartFailureKind | null;
  lastErrorCode: string | null;
  lastGoodVersion: string | null;
  loopDetected: boolean;
}

export interface StartAttemptsOptions {
  userDataDir: string;
  appVersion: string;
  now?: () => number;
}

function readRecord(path: string): StartAttemptsRecord | null {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<StartAttemptsRecord>;
    if (parsed.version !== 1 || typeof parsed.appVersion !== 'string') return null;
    if (
      typeof parsed.consecutiveFailures !== 'number' ||
      !Number.isInteger(parsed.consecutiveFailures) ||
      parsed.consecutiveFailures < 0
    ) {
      return null;
    }
    return {
      version: 1,
      appVersion: parsed.appVersion,
      consecutiveFailures: parsed.consecutiveFailures,
      lastFailure:
        parsed.lastFailure === 'error' || parsed.lastFailure === 'exception' || parsed.lastFailure === 'crash'
          ? parsed.lastFailure
          : null,
      lastErrorCode: typeof parsed.lastErrorCode === 'string' ? parsed.lastErrorCode : null,
      lastGoodVersion: typeof parsed.lastGoodVersion === 'string' ? parsed.lastGoodVersion : null,
      attempt:
        parsed.attempt && typeof parsed.attempt === 'object'
          ? {
              startedAt: typeof parsed.attempt.startedAt === 'number' ? parsed.attempt.startedAt : 0,
              state:
                parsed.attempt.state === 'failed' || parsed.attempt.state === 'quitting'
                  ? parsed.attempt.state
                  : 'starting',
              failure:
                parsed.attempt.failure === 'error' ||
                parsed.attempt.failure === 'exception' ||
                parsed.attempt.failure === 'crash'
                  ? parsed.attempt.failure
                  : null,
            }
          : null,
    };
  } catch {
    return null;
  }
}

function writeRecordAtomically(path: string, record: StartAttemptsRecord): void {
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, path);
  } catch {
    // Non-fatal: startup tracking must never block launch itself.
  }
}

/**
 * Tracks consecutive startup failures across restarts so a crash loop automatically
 * routes the user into the isolated startup recovery window.
 */
export function beginStartAttempts(options: StartAttemptsOptions) {
  const now = options.now ?? Date.now;
  const path = join(options.userDataDir, START_ATTEMPTS_FILE);
  const previous = readRecord(path);

  const sameVersion = previous?.appVersion === options.appVersion;
  let nextFailures = 0;
  let lastFailure: StartFailureKind | null = null;
  let lastErrorCode: string | null = null;

  if (previous && sameVersion) {
    const prevAttempt = previous.attempt;
    if (prevAttempt && prevAttempt.state !== 'quitting') {
      nextFailures = previous.consecutiveFailures + 1;
      lastFailure = prevAttempt.failure ?? 'crash';
      lastErrorCode = previous.lastErrorCode;
    } else {
      nextFailures = previous.consecutiveFailures;
      lastFailure = previous.lastFailure;
      lastErrorCode = previous.lastErrorCode;
    }
  }

  let record: StartAttemptsRecord = {
    version: 1,
    appVersion: options.appVersion,
    consecutiveFailures: nextFailures,
    lastFailure,
    lastErrorCode,
    lastGoodVersion: previous?.lastGoodVersion ?? null,
    attempt: {
      startedAt: now(),
      state: 'starting',
      failure: null,
    },
  };
  writeRecordAtomically(path, record);

  function update(patch: Partial<StartAttemptsRecord>) {
    record = { ...record, ...patch };
    writeRecordAtomically(path, record);
  }

  return {
    get loopDetected(): boolean {
      return record.consecutiveFailures >= START_FAILURE_LIMIT;
    },
    summary(): StartAttemptsSummary {
      return {
        appVersion: record.appVersion,
        consecutiveFailures: record.consecutiveFailures,
        lastFailure: record.lastFailure,
        lastErrorCode: record.lastErrorCode,
        lastGoodVersion: record.lastGoodVersion,
        loopDetected: record.consecutiveFailures >= START_FAILURE_LIMIT,
      };
    },
    markFailed(failure: Exclude<StartFailureKind, 'crash'>, errorCode?: string): void {
      if (!record.attempt || record.attempt.state !== 'starting') return;
      update({
        lastFailure: failure,
        lastErrorCode: errorCode ?? record.lastErrorCode,
        attempt: { ...record.attempt, state: 'failed', failure },
      });
    },
    markQuitting(): void {
      if (!record.attempt || record.attempt.state !== 'starting') return;
      update({ attempt: { ...record.attempt, state: 'quitting' } });
    },
    markFinished(): void {
      update({
        consecutiveFailures: 0,
        lastFailure: null,
        lastErrorCode: null,
        lastGoodVersion: record.appVersion,
        attempt: null,
      });
    },
    resetFailures(): void {
      update({
        consecutiveFailures: 0,
        lastFailure: null,
        lastErrorCode: null,
        attempt: {
          startedAt: now(),
          state: 'starting',
          failure: null,
        },
      });
    },
  };
}

export type StartAttemptsTracker = ReturnType<typeof beginStartAttempts>;
