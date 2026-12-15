import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { redactText } from '../diagnostics/redact';
import { localIsoTimestamp } from '../diagnostics/writer';

export const BOOTSTRAP_FATAL_LOG_FILE = 'bootstrap-fatal.ndjson';

export interface BootstrapFatalHandlerDeps {
  logsDir: string;
  showErrorBox?: (title: string, content: string) => void;
  exit: (code: number) => void;
  suppressDialog?: boolean;
  now?: () => number;
}

export interface BootstrapFatalRecord {
  ts: number;
  iso: string;
  level: 'fatal';
  stream: 'app';
  proc: 'main';
  scope: 'bootstrap';
  errRef: 'process/BOOTSTRAP_UNCAUGHT_EXCEPTION';
  msg: string;
  data: {
    name: string;
    message: string;
    stack?: string;
  };
}

function serializeBootstrapError(error: unknown): { name: string; message: string; stack?: string } {
  if (error instanceof Error) {
    return {
      name: redactText(error.name || 'Error').slice(0, 120),
      message: redactText(error.message || String(error)).slice(0, 1_000),
      ...(error.stack ? { stack: redactText(error.stack).slice(0, 3_000) } : {}),
    };
  }
  return {
    name: 'Error',
    message: redactText(String(error)).slice(0, 1_000),
  };
}

/**
 * Persists a redacted fatal startup record synchronously so pre-host crashes
 * before the main file logger attaches still leave an on-disk diagnostic trail.
 */
export function appendBootstrapFatalLog(logsDir: string, error: unknown, now: () => number = Date.now): string | null {
  try {
    mkdirSync(logsDir, { recursive: true, mode: 0o700 });
    const ts = now();
    const record: BootstrapFatalRecord = {
      ts,
      iso: localIsoTimestamp(ts),
      level: 'fatal',
      stream: 'app',
      proc: 'main',
      scope: 'bootstrap',
      errRef: 'process/BOOTSTRAP_UNCAUGHT_EXCEPTION',
      msg: 'Uncaught exception during desktop bootstrap before host initialization',
      data: serializeBootstrapError(error),
    };
    const logPath = join(logsDir, BOOTSTRAP_FATAL_LOG_FILE);
    appendFileSync(logPath, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
    return logPath;
  } catch {
    return null;
  }
}

/**
 * Handles fatal uncaught exceptions occurring before the desktop workspace host
 * initializes: persists an emergency redacted NDJSON log, surfaces a native
 * error box (safe before `app` `ready` in Electron), and exits non-zero instead
 * of leaving a silent zero-window background process alive.
 */
export function createBootstrapFatalHandler(deps: BootstrapFatalHandlerDeps) {
  let handled = false;

  return {
    handle(error: unknown): boolean {
      if (handled) return false;
      handled = true;
      const logPath = appendBootstrapFatalLog(deps.logsDir, error, deps.now);
      const serialized = serializeBootstrapError(error);
      if (!deps.suppressDialog && deps.showErrorBox) {
        const detailLines = [
          serialized.message,
          '',
          logPath ? `Diagnostic log: ${logPath}` : `Logs folder: ${deps.logsDir}`,
        ];
        try {
          deps.showErrorBox('TideHand failed to start', detailLines.join('\n'));
        } catch {
          // Best-effort dialog; never block process exit.
        }
      }
      deps.exit(1);
      return true;
    },
  };
}

export interface MainProcessFaultGuardDeps {
  logsDir: string;
  processLog: {
    fatal: (msg: string, data?: unknown, ctx?: { errRef?: string }) => void;
    error: (msg: string, data?: unknown, ctx?: { errRef?: string }) => void;
  };
  getHost: () =>
    | {
        telemetry: {
          captureException: (
            error: unknown,
            meta: { mechanism: string; handled: boolean; level: 'fatal' | 'error'; errRef: string },
          ) => unknown;
        };
        diagnostics: { markExited: (code: number) => void };
      }
    | undefined;
  getStartAttempts: () => { markFailed: (kind: 'exception', code: string) => void } | undefined;
  resolveErrorCode: (error: unknown) => string;
  showErrorBox?: (title: string, content: string) => void;
  exit: (code: number) => void;
  suppressDialog?: boolean;
}

/**
 * Installs main-process `uncaughtException`, `unhandledRejection`, and `exit`
 * handlers. Exceptions thrown before the workspace host initializes are routed
 * through `createBootstrapFatalHandler` so startup failures never silently hang.
 */
export function installMainProcessFaultGuards(deps: MainProcessFaultGuardDeps): void {
  const bootstrapFatal = createBootstrapFatalHandler({
    logsDir: deps.logsDir,
    showErrorBox: deps.showErrorBox,
    exit: deps.exit,
    suppressDialog: deps.suppressDialog,
  });

  process.on('uncaughtException', (error) => {
    deps.processLog.fatal('Uncaught exception in main process', { error }, { errRef: 'process/UNCAUGHT_EXCEPTION' });
    const activeHost = deps.getHost();
    void activeHost?.telemetry.captureException(error, {
      mechanism: 'main.uncaught_exception',
      handled: false,
      level: 'fatal',
      errRef: 'process/UNCAUGHT_EXCEPTION',
    });
    deps.getStartAttempts()?.markFailed('exception', deps.resolveErrorCode(error));
    if (!activeHost) {
      bootstrapFatal.handle(error);
    }
  });

  process.on('unhandledRejection', (reason) => {
    deps.processLog.error(
      'Unhandled promise rejection in main process',
      { error: reason },
      { errRef: 'process/UNHANDLED_REJECTION' },
    );
    void deps.getHost()?.telemetry.captureException(reason, {
      mechanism: 'main.unhandled_rejection',
      handled: false,
      level: 'error',
      errRef: 'process/UNHANDLED_REJECTION',
    });
  });

  process.on('exit', (code) => {
    deps.getHost()?.diagnostics.markExited(code);
  });
}
