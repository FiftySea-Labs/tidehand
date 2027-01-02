/**
 * Heap-capped isolated process client for `.xlsx` WASM operations (`projects-v9`).
 *
 * Manages a single lazy child process (`Electron.utilityProcess.fork` when registered by
 * the Desktop main entry after `app.whenReady()`, falling back cleanly to Node's
 * `child_process.fork` in Headless Server and unit tests — with zero static or dynamic
 * `require('electron')` calls so headless server bundles remain strictly Electron-free):
 * - `--max-old-space-size=192` V8 heap ceiling
 * - `30_000ms` per-request timeout (kills wedged worker and rejects with `SPREADSHEET_TIMEOUT`)
 * - `60_000ms` idle auto-reclaim timer returning 100% of WASM + V8 memory to the OS
 * - OOM / unexpected exit isolation rejecting only the in-flight call with `FILE_TOO_LARGE`
 *   while leaving the main process and queued sibling requests completely unaffected.
 */

import { fork as nodeFork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { HostError } from '../../../shared/host';
import type { SpreadsheetWorkerRequest, SpreadsheetWorkerResponse } from './spreadsheet-worker';

export const DEFAULT_SPREADSHEET_WORKER_HEAP_MB = 192;
export const DEFAULT_SPREADSHEET_REQUEST_TIMEOUT_MS = 30_000;
export const DEFAULT_SPREADSHEET_IDLE_TIMEOUT_MS = 60_000;

export interface UtilityProcessChildLike {
  readonly pid?: number;
  postMessage(message: unknown): void;
  on(event: 'message', listener: (message: unknown) => void): this;
  on(event: 'exit', listener: (code: number) => void): this;
  kill(): boolean;
}

export interface UtilityProcessModuleLike {
  fork(
    modulePath: string,
    args?: string[],
    options?: {
      execArgv?: string[];
      env?: NodeJS.ProcessEnv;
      serviceName?: string;
    },
  ): UtilityProcessChildLike;
}

export interface SpreadsheetTransportHandle {
  readonly pid: number | undefined;
  readonly kind: 'utilityProcess' | 'childProcess';
  send(message: SpreadsheetWorkerRequest): void;
  kill(): void;
  ref(): void;
  unref(): void;
}

export interface SpreadsheetProcessClientOptions {
  readonly maxOldSpaceSizeMb?: number;
  readonly requestTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly workerPath?: string;
  readonly utilityProcess?: UtilityProcessModuleLike;
  readonly isUtilityProcessReady?: () => boolean;
  readonly allowTestFaults?: boolean;
  readonly spawnTransport?: (params: {
    workerPath: string;
    execArgv: string[];
    env: NodeJS.ProcessEnv;
    onMessage: (message: unknown) => void;
    onExit: (code: number | null, signal: NodeJS.Signals | null) => void;
  }) => SpreadsheetTransportHandle;
}

type DistributiveOmitId<T> = T extends unknown ? Omit<T, 'id'> : never;
export type SpreadsheetWorkerRequestInput = DistributiveOmitId<SpreadsheetWorkerRequest>;

let registeredUtilityProcess: UtilityProcessModuleLike | undefined;
let registeredUtilityProcessReady: (() => boolean) | undefined;

/**
 * Registers Electron's `utilityProcess` launcher from the Desktop bootstrap without
 * introducing an `'electron'` dependency into shared domain or headless server bundles.
 */
export function registerSpreadsheetUtilityProcess(
  utilityProc: UtilityProcessModuleLike,
  isReady: () => boolean = () => true,
): void {
  registeredUtilityProcess = utilityProc;
  registeredUtilityProcessReady = isReady;
}

function resolveCurrentDir(): string {
  if (typeof __dirname === 'string' && __dirname) return __dirname;
  return join(process.cwd(), 'src/main/domains/projects');
}

export function resolveDefaultSpreadsheetWorkerPath(baseDir = resolveCurrentDir()): string {
  const builtCjs = join(baseDir, 'spreadsheet-worker.cjs');
  if (existsSync(builtCjs)) return builtCjs;
  return join(baseDir, 'spreadsheet-worker.ts');
}

export function extractLoaderExecArgv(execArgv: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < execArgv.length; i += 1) {
    const arg = execArgv[i]!;
    if (arg === '--import' || arg === '--loader' || arg === '--require' || arg === '-r') {
      const next = execArgv[i + 1];
      if (next) {
        out.push(arg, next);
        i += 1;
      }
    } else if (arg.startsWith('--import=') || arg.startsWith('--loader=') || arg.startsWith('--require=')) {
      out.push(arg);
    }
  }
  return out;
}

function normalizeResponseBytes(res: SpreadsheetWorkerResponse): SpreadsheetWorkerResponse {
  if (res.op === 'editCell' && res.result.status === 'ok' && res.result.applied) {
    const raw = res.result.afterBytes as unknown;
    let afterBytes: Uint8Array;
    if (raw instanceof Uint8Array) {
      afterBytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    } else if (ArrayBuffer.isView(raw)) {
      afterBytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    } else if (raw instanceof ArrayBuffer) {
      afterBytes = new Uint8Array(raw);
    } else if (
      raw &&
      typeof raw === 'object' &&
      (raw as { type?: unknown }).type === 'Buffer' &&
      Array.isArray((raw as { data?: unknown }).data)
    ) {
      afterBytes = Uint8Array.from((raw as { data: number[] }).data);
    } else {
      throw new HostError('FILE_NOT_EDITABLE', { reason: 'Worker returned invalid workbook bytes.' });
    }
    return {
      ...res,
      result: {
        ...res.result,
        afterBytes,
      },
    };
  }
  return res;
}

function spawnDefaultTransport(
  params: {
    workerPath: string;
    execArgv: string[];
    env: NodeJS.ProcessEnv;
    onMessage: (message: unknown) => void;
    onExit: (code: number | null, signal: NodeJS.Signals | null) => void;
  },
  utilityProc?: UtilityProcessModuleLike,
  isReady?: () => boolean,
): SpreadsheetTransportHandle {
  const effectiveUtility = utilityProc ?? registeredUtilityProcess;
  const ready = isReady ? isReady() : (registeredUtilityProcessReady?.() ?? true);

  if (effectiveUtility && ready) {
    const child = effectiveUtility.fork(params.workerPath, [], {
      execArgv: params.execArgv,
      env: params.env,
      serviceName: 'TideHand Spreadsheet Engine',
    });
    child.on('message', (msg) => params.onMessage(msg));
    child.on('exit', (code) => params.onExit(code, null));
    return {
      get pid() {
        return child.pid;
      },
      kind: 'utilityProcess',
      send(message) {
        child.postMessage(message);
      },
      kill() {
        child.kill();
      },
      ref() {
        // Electron UtilityProcess does not expose Node libuv ref/unref handles.
      },
      unref() {
        // Electron UtilityProcess lifecycle is managed by explicit idle kill & shutdown.
      },
    };
  }

  const child: ChildProcess = nodeFork(params.workerPath, [], {
    execArgv: params.execArgv,
    env: params.env,
    serialization: 'advanced',
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  child.on('message', (msg) => params.onMessage(msg));
  child.on('error', () => {
    // Process spawn/IPC errors surface deterministically through the exit handler.
  });
  child.on('exit', (code, signal) => params.onExit(code, signal));

  const ipcChannel = () => (child as ChildProcess & { channel?: { ref?: () => void; unref?: () => void } }).channel;

  return {
    get pid() {
      return child.pid;
    },
    kind: 'childProcess',
    send(message) {
      child.send(message);
    },
    kill() {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore kill failures when process has already exited.
      }
    },
    ref() {
      child.ref();
      ipcChannel()?.ref?.();
    },
    unref() {
      child.unref();
      ipcChannel()?.unref?.();
    },
  };
}

export interface SpreadsheetProcessClient {
  request<TReq extends SpreadsheetWorkerRequestInput>(
    input: TReq,
  ): Promise<Extract<SpreadsheetWorkerResponse, { op: TReq['op'] }>>;
  getActiveWorkerPid(): number | undefined;
  getActiveTransportKind(): 'utilityProcess' | 'childProcess' | undefined;
  shutdown(): void;
}

export function createSpreadsheetProcessClient(
  options: SpreadsheetProcessClientOptions = {},
): SpreadsheetProcessClient {
  const maxOldSpaceSizeMb = options.maxOldSpaceSizeMb ?? DEFAULT_SPREADSHEET_WORKER_HEAP_MB;
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_SPREADSHEET_REQUEST_TIMEOUT_MS;
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_SPREADSHEET_IDLE_TIMEOUT_MS;

  interface ActiveCall {
    readonly id: string;
    readonly worker: SpreadsheetTransportHandle;
    readonly timer: ReturnType<typeof setTimeout>;
    readonly resolve: (res: SpreadsheetWorkerResponse) => void;
    readonly reject: (err: Error) => void;
  }

  let activeWorker: SpreadsheetTransportHandle | null = null;
  let activeCall: ActiveCall | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  const intentionalKillWorkers = new WeakSet<SpreadsheetTransportHandle>();
  let dispatchTail: Promise<void> = Promise.resolve();

  function clearIdleTimer(): void {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function armIdleTimer(): void {
    clearIdleTimer();
    if (!activeWorker || activeCall) return;
    activeWorker.unref();
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (!activeWorker || activeCall) return;
      terminateWorker(true);
    }, idleTimeoutMs);
    idleTimer.unref?.();
  }

  function terminateWorker(intentional: boolean, target: SpreadsheetTransportHandle | null = activeWorker): void {
    if (!target) return;
    if (activeWorker === target) {
      clearIdleTimer();
      activeWorker = null;
    }
    if (intentional) {
      intentionalKillWorkers.add(target);
    }
    target.kill();
  }

  function ensureWorker(): SpreadsheetTransportHandle {
    if (activeWorker) return activeWorker;
    const workerPath = options.workerPath ?? resolveDefaultSpreadsheetWorkerPath();
    const loaderArgs = workerPath.endsWith('.ts') ? extractLoaderExecArgv(process.execArgv) : [];
    const execArgv = [...loaderArgs, `--max-old-space-size=${maxOldSpaceSizeMb}`];
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...(options.allowTestFaults ? { TIDEHAND_SPREADSHEET_WORKER_ALLOW_TEST_FAULTS: '1' } : {}),
    };

    let spawned: SpreadsheetTransportHandle | null = null;
    const onMessage = (raw: unknown) => {
      if (!activeCall || activeCall.worker !== spawned || !raw || typeof raw !== 'object') return;
      const msg = raw as SpreadsheetWorkerResponse;
      if (msg.id !== activeCall.id) return;
      const current = activeCall;
      activeCall = null;
      clearTimeout(current.timer);
      if (msg.op === 'unexpected_error') {
        current.reject(
          new HostError('FILE_NOT_EDITABLE', {
            reason: msg.message || 'Spreadsheet worker encountered an unexpected error.',
          }),
        );
      } else {
        try {
          current.resolve(normalizeResponseBytes(msg));
        } catch (err) {
          current.reject(err instanceof Error ? err : new Error(String(err)));
        }
      }
    };

    const onExit = (_code: number | null, _signal: NodeJS.Signals | null) => {
      const wasIntentional = spawned !== null && intentionalKillWorkers.has(spawned);
      if (spawned !== null && wasIntentional) {
        intentionalKillWorkers.delete(spawned);
      }
      if (activeWorker === spawned) {
        activeWorker = null;
        clearIdleTimer();
      }
      if (activeCall && activeCall.worker === spawned && !wasIntentional) {
        const current = activeCall;
        activeCall = null;
        clearTimeout(current.timer);
        current.reject(
          new HostError('FILE_TOO_LARGE', {
            reason: 'Spreadsheet engine exceeded memory limits.',
          }),
        );
      }
    };

    spawned = options.spawnTransport
      ? options.spawnTransport({ workerPath, execArgv, env, onMessage, onExit })
      : spawnDefaultTransport(
          { workerPath, execArgv, env, onMessage, onExit },
          options.utilityProcess,
          options.isUtilityProcessReady,
        );
    activeWorker = spawned;
    return spawned;
  }

  function executeSingleRequest(input: SpreadsheetWorkerRequestInput): Promise<SpreadsheetWorkerResponse> {
    return new Promise<SpreadsheetWorkerResponse>((resolve, reject) => {
      clearIdleTimer();
      let worker: SpreadsheetTransportHandle;
      try {
        worker = ensureWorker();
      } catch (err) {
        reject(
          new HostError('FILE_NOT_EDITABLE', {
            reason: err instanceof Error ? err.message : 'Unable to start spreadsheet engine process.',
          }),
        );
        return;
      }

      worker.ref();
      const id = randomUUID();
      const timer = setTimeout(() => {
        if (!activeCall || activeCall.id !== id) return;
        const timedOut = activeCall;
        activeCall = null;
        terminateWorker(true, worker);
        timedOut.reject(
          new HostError('SPREADSHEET_TIMEOUT', {
            reason: `Spreadsheet operation timed out after ${requestTimeoutMs}ms.`,
          }),
        );
      }, requestTimeoutMs);

      activeCall = { id, worker, timer, resolve, reject };
      const payload = { ...input, id } as SpreadsheetWorkerRequest;
      try {
        worker.send(payload);
      } catch {
        if (activeCall?.id === id) {
          activeCall = null;
          clearTimeout(timer);
        }
        terminateWorker(true, worker);
        reject(
          new HostError('FILE_TOO_LARGE', {
            reason: 'Spreadsheet engine exceeded memory limits.',
          }),
        );
      }
    }).finally(() => {
      armIdleTimer();
    });
  }

  const onParentExit = () => {
    terminateWorker(true);
  };
  process.once('exit', onParentExit);

  return {
    request<TReq extends SpreadsheetWorkerRequestInput>(
      input: TReq,
    ): Promise<Extract<SpreadsheetWorkerResponse, { op: TReq['op'] }>> {
      const next = dispatchTail.then(
        () => executeSingleRequest(input),
        () => executeSingleRequest(input),
      );
      dispatchTail = next.then(
        () => undefined,
        () => undefined,
      );
      return next as Promise<Extract<SpreadsheetWorkerResponse, { op: TReq['op'] }>>;
    },
    getActiveWorkerPid(): number | undefined {
      return activeWorker?.pid;
    },
    getActiveTransportKind(): 'utilityProcess' | 'childProcess' | undefined {
      return activeWorker?.kind;
    },
    shutdown(): void {
      process.removeListener('exit', onParentExit);
      if (activeCall) {
        const pending = activeCall;
        activeCall = null;
        clearTimeout(pending.timer);
        pending.reject(new HostError('SPREADSHEET_TIMEOUT', { reason: 'Spreadsheet engine shut down.' }));
      }
      terminateWorker(true);
    },
  };
}

let defaultSpreadsheetClient: SpreadsheetProcessClient | null = null;

export function getDefaultSpreadsheetProcessClient(): SpreadsheetProcessClient {
  if (!defaultSpreadsheetClient) {
    defaultSpreadsheetClient = createSpreadsheetProcessClient();
  }
  return defaultSpreadsheetClient;
}
