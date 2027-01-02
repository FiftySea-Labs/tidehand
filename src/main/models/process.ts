import { execFile, spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { access, mkdir, mkdtemp, readdir, realpath, rm, stat } from 'node:fs/promises';
import { closeSync, constants, openSync, readSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { promisify } from 'node:util';
import type { LogCorrelationContext } from '../../shared/diagnostics';
import { HostError, type Data } from '../../shared/host';
import { safeJsonStringify } from '../../shared/json-surrogate-sanitizer';
import { buildErrorRef } from '../diagnostics/error-ref';
import {
  createLogger,
  getLogContext,
  logProtocolTrace,
  withLogContext,
  withoutLogContext,
} from '../diagnostics/logger';
import { redactText } from '../diagnostics/redact';
import { createDiagnosticStream, type DiagnosticStream } from '../diagnostics/stderr-stream';
import { record } from './types';
import type { TrackProcess } from '../runtime/process-registry';

const modelProcLog = createLogger('models:process');
const modelStderrLog = createLogger('child:model', { stream: 'runtime', proc: 'child' });
const STDERR_WARN_RE =
  /\b(error|err|fail|failed|fatal|panic|exception|denied|unauthorized|forbidden|timeout|timed out)\b/i;
const NON_ERROR_JSON_STDERR_LEVELS = new Set(['trace', 'debug', 'info', 'warn', 'warning']);

/**
 * Classifies whether a child stderr line should be logged at `warn` level.
 * Structured JSON log lines whose `level` or `severity` is non-error
 * (`trace`/`debug`/`info`/`warn`/`warning`) are downgraded to `debug` even
 * when their message mentions words like `"error"` or `"timeout"`.
 */
export function shouldWarnStderrLine(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        const rawLevel =
          (typeof obj.level === 'string' && obj.level.trim()) ||
          (typeof obj.severity === 'string' && obj.severity.trim()) ||
          '';
        if (rawLevel && NON_ERROR_JSON_STDERR_LEVELS.has(rawLevel.toLowerCase())) {
          return false;
        }
      }
    } catch {
      // Fall through to plain-text pattern matching when the line is not valid JSON.
    }
  }
  return STDERR_WARN_RE.test(line);
}

/**
 * Caps how long a parent waits for stdio pipes to drain after a child exits.
 * Prevents `close` from hanging until the full command timeout when a detached
 * grandchild inherits the child's stdout/stderr descriptors.
 */
export function limitProcessOutputDrain(child: Pick<ChildProcess, 'once' | 'stdout' | 'stderr'>, drainMs = 250): void {
  let timer: NodeJS.Timeout | undefined;
  let closed = false;
  const clear = () => {
    closed = true;
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  child.once('close', clear);
  child.once('exit', () => {
    if (closed || timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      child.stdout?.destroy();
      child.stderr?.destroy();
    }, drainMs);
    timer.unref();
  });
}

export const MAX_INBOUND_FRAME = 64 * 1024 * 1024;
export const MAX_OUTBOUND_FRAME = 16 * 1024 * 1024;
const DEFAULT_TIMEOUT = 20_000;
export type Protocol = 'jsonrpc' | 'pi';
export type Notify = (data: Data) => void;
export type Request = (method: string, params: Data, id?: string | number) => Promise<Data>;
export type ProtocolClientOptions = {
  maxInboundFrame?: number;
  maxOutboundFrame?: number;
  /** Silently ignore non-JSON diagnostic lines emitted on stdout by ACP CLIs. */
  ignoreNonJsonLines?: boolean;
};

export function isNodeLauncher(path: string): boolean {
  let file: number | undefined;
  try {
    file = openSync(path, 'r');
    const buffer = Buffer.alloc(160);
    const length = readSync(file, buffer, 0, buffer.length, 0);
    const shebang = buffer.subarray(0, length).toString('utf8').split(/\r?\n/, 1)[0];
    return /^#!\s*(?:\/usr\/bin\/env\s+node|[^\s]*\/node)\s*$/.test(shebang);
  } catch {
    return false;
  } finally {
    if (file !== undefined) closeSync(file);
  }
}
const PROTOCOL_ERROR_DATA_KEYS = new Set([
  'errorName',
  'service',
  'status',
  'statusCode',
  'retryAfterMs',
  'retry_after_ms',
  'code',
  'type',
  'reason',
  'provider',
  'model',
]);

function sanitizeProtocolErrorData(raw: unknown): Data | undefined {
  const obj = record(raw);
  const out: Data = {};
  for (const [key, value] of Object.entries(obj)) {
    if (!PROTOCOL_ERROR_DATA_KEYS.has(key)) continue;
    if (typeof value === 'string' && value.trim()) {
      out[key] = redactText(value.trim(), { maxLength: 256 });
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      out[key] = value;
    } else if (typeof value === 'boolean') {
      out[key] = value;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export class ProtocolError extends HostError {
  readonly protocolMessage?: string;

  constructor(
    readonly method: string,
    readonly protocolCode?: number,
    rawProtocolMessage?: string,
    readonly protocolData?: Data,
  ) {
    const safeMessage = rawProtocolMessage ? redactText(rawProtocolMessage, { maxLength: 512 }) : undefined;
    super('MODEL_PROTOCOL_ERROR', {
      method,
      ...(protocolCode !== undefined ? { protocolCode } : {}),
      ...(safeMessage ? { protocolMessage: safeMessage } : {}),
      ...(protocolData && Object.keys(protocolData).length > 0 ? { data: protocolData } : {}),
    });
    this.protocolMessage = safeMessage;
  }
}
export class ChildProcesses {
  private readonly children = new Set<ChildProcessWithoutNullStreams>();
  private closed = false;
  constructor(private readonly track?: TrackProcess) {}

  start(executable: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
    if (this.closed) throw new HostError('MODEL_HOST_CLOSED');
    // Only reuse the Electron binary with ELECTRON_RUN_AS_NODE in development mode;
    // packaged builds disable the runAsNode fuse for security.
    const bundledNode = !!process.versions.electron && process.defaultApp === true && isNodeLauncher(executable);
    const program = bundledNode ? process.execPath : executable;
    const parameters = bundledNode ? [executable, ...args] : args;
    const environment = bundledNode ? { ...env, ELECTRON_RUN_AS_NODE: '1' } : env;
    // Spawn outside any ambient AsyncLocalStorage turn context so pooled child
    // processes never permanently attribute later-turn events to the first turn.
    const child = withoutLogContext(() =>
      spawn(program, parameters, {
        cwd,
        env: environment,
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        detached: true,
      }),
    );
    this.track?.('model', child);
    this.children.add(child);
    withoutLogContext(() => {
      limitProcessOutputDrain(child);
      child.once('close', () => this.children.delete(child));
    });
    return child;
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.all(
      [...this.children].map(
        (child) =>
          new Promise<void>((resolve) => {
            child.once('close', () => resolve());
            terminate(child);
          }),
      ),
    );
  }
}

function stopGroup(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals) {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    child.kill(signal);
  }
}

export function terminate(child: ChildProcessWithoutNullStreams): void {
  try {
    child.stdin.end();
  } catch {
    // Ignore already closed stdin.
  }
  if (child.exitCode != null || child.signalCode != null) return;
  const termTimer = setTimeout(() => {
    if (child.exitCode == null && child.signalCode == null) stopGroup(child, 'SIGTERM');
  }, 150);
  termTimer.unref();
  const killTimer = setTimeout(() => {
    if (child.exitCode == null && child.signalCode == null) stopGroup(child, 'SIGKILL');
  }, 2_150);
  killTimer.unref();
  child.once('close', () => {
    clearTimeout(termTimer);
    clearTimeout(killTimer);
  });
}

export function mergePathEnv(preferredDirs: readonly string[], existingPath?: string): string {
  const seen = new Set<string>();
  const merged: string[] = [];
  const push = (dir: string | undefined) => {
    const trimmed = dir?.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    merged.push(trimmed);
  };
  for (const dir of preferredDirs) push(dir);
  if (existingPath) {
    for (const dir of existingPath.split(delimiter)) push(dir);
  }
  return merged.join(delimiter);
}

export function processEnv(
  dir: string,
  executable: string,
  values: NodeJS.ProcessEnv = {},
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const location = dirname(executable);
  const defaultPaths = [location, dirname(process.execPath), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'];
  if (basename(executable) === 'codex') defaultPaths.splice(1, 0, join(location, '..', 'codex-path'));
  const callerPaths = values.PATH ? values.PATH.split(delimiter).filter(Boolean) : [];
  // Keep `HOME: dir` for ephemeral CLI config isolation while anchoring Python/uv
  // package-manager stores to durable host user directories so `uv venv` never
  // creates symlinks pointing into a temporary session folder that gets deleted.
  const hostHome = homedir();
  const durableToolchainEnv: NodeJS.ProcessEnv = {
    UV_PYTHON_INSTALL_DIR: process.env.UV_PYTHON_INSTALL_DIR || join(hostHome, '.local', 'share', 'uv', 'python'),
    UV_CACHE_DIR: process.env.UV_CACHE_DIR || join(hostHome, '.cache', 'uv'),
    UV_TOOL_DIR: process.env.UV_TOOL_DIR || join(hostHome, '.local', 'share', 'uv', 'tools'),
    UV_TOOL_BIN_DIR: process.env.UV_TOOL_BIN_DIR || join(hostHome, '.local', 'bin'),
    PIP_CACHE_DIR:
      process.env.PIP_CACHE_DIR ||
      (platform === 'darwin' ? join(hostHome, 'Library', 'Caches', 'pip') : join(hostHome, '.cache', 'pip')),
  };
  const merged: NodeJS.ProcessEnv = {
    HOME: dir,
    TMPDIR: tmpdir(),
    LANG: 'en_US.UTF-8',
    NO_COLOR: '1',
    ...(platform === 'win32' ? { WSL_UTF8: '1' } : {}),
    ...durableToolchainEnv,
    ...values,
    PATH: mergePathEnv([...callerPaths, ...defaultPaths]),
  };
  // Strip ANTHROPIC_LOG so SDK debug lines never corrupt stdout stream-json / JSON-RPC frames.
  for (const key of Object.keys(merged)) {
    if (key.toUpperCase() === 'ANTHROPIC_LOG') {
      delete merged[key];
    }
  }
  return merged;
}

function developmentExecutable(command: string): string | undefined {
  if (process.versions.electron && !process.defaultApp) return undefined;
  const modules = resolve('node_modules');
  if (command === 'codex' && process.platform === 'darwin') {
    const packageName = 'codex-darwin-' + process.arch;
    const target = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
    return join(modules, '@openai', packageName, 'vendor', target + '-apple-darwin', 'bin', 'codex');
  }
  if (command === 'pi') return join(modules, '@earendil-works', 'pi-coding-agent', 'dist', 'bundle', 'cli.js');
  return undefined;
}

const execFileAsync = promisify(execFile);
const LOGIN_SHELL_FALLBACK_PATHS = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'];
let cachedLoginShellPaths: Promise<string[]> | undefined;

function compareSemverDirDesc(a: string, b: string): number {
  const parse = (name: string) =>
    name
      .replace(/^v/iu, '')
      .split('-')[0]!
      .split('.')
      .map((part) => Number.parseInt(part, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    if ((pb[i] ?? 0) !== (pa[i] ?? 0)) return (pb[i] ?? 0) - (pa[i] ?? 0);
  }
  return b.localeCompare(a);
}

async function nvmNodeBinDirs(home: string): Promise<string[]> {
  const nvmRoot = join(home, '.nvm', 'versions', 'node');
  try {
    const entries = await readdir(nvmRoot);
    return entries
      .filter((entry) => /^v?\d+\.\d+\.\d+/u.test(entry))
      .sort(compareSemverDirDesc)
      .map((entry) => join(nvmRoot, entry, 'bin'));
  } catch {
    return [];
  }
}

async function readLoginShellPaths(): Promise<string[]> {
  if (cachedLoginShellPaths) return cachedLoginShellPaths;
  cachedLoginShellPaths = (async () => {
    if (process.platform !== 'darwin') return [];
    try {
      const probe = execFileAsync('/bin/zsh', ['-lc', 'printf "\\nTIDEHAND_PATH=%s\\n" "$PATH"'], {
        timeout: 1_500,
        maxBuffer: 64 * 1024,
        cwd: homedir(),
        env: {
          HOME: homedir(),
          USER: process.env.USER,
          PATH: [...LOGIN_SHELL_FALLBACK_PATHS, process.env.PATH ?? ''].filter(Boolean).join(':'),
        },
      });
      limitProcessOutputDrain(probe.child);
      const { stdout } = await probe;
      const raw =
        stdout
          .split('\n')
          .findLast((line) => line.startsWith('TIDEHAND_PATH='))
          ?.slice(14) ?? '';
      return raw.split(delimiter).filter((dir) => isAbsolute(dir) && !dir.includes('\0'));
    } catch {
      return [];
    }
  })();
  return cachedLoginShellPaths;
}

async function verifyExecutableFile(candidate: string): Promise<string | undefined> {
  if (!isAbsolute(candidate)) return undefined;
  try {
    const resolved = await realpath(candidate);
    if (!(await stat(resolved)).isFile()) return undefined;
    await access(resolved, constants.X_OK);
    return resolved;
  } catch {
    return undefined;
  }
}

export type ResolveNodeOptions = {
  homeDir?: string;
  envPath?: string;
  execPath?: string;
  includeSystemDirs?: boolean;
  loadLoginPaths?: () => Promise<string[]>;
};

/**
 * Resolves a local `node` executable across standard system paths, Homebrew
 * keg-only formulas, common Node version managers (`nvm`, `volta`, `fnm`,
 * `asdf`, `mise`, `nodenv`), `process.env.PATH`, and macOS login-shell `PATH`.
 * Essential in packaged Electron builds where `runAsNode` is disabled and GUI
 * `PATH` omits shell-managed toolchains.
 */
export async function resolveNodeExecutable(options?: ResolveNodeOptions): Promise<string | undefined> {
  const home = options?.homeDir ?? homedir();
  const envPath = options?.envPath ?? process.env.PATH ?? '';
  const execPath = options?.execPath ?? process.execPath;
  const includeSystem = options?.includeSystemDirs !== false;
  const nvmBins = home ? await nvmNodeBinDirs(home) : [];

  const staticDirs: string[] = [
    ...(includeSystem ? ['/opt/homebrew/bin', '/usr/local/bin', dirname(execPath)] : []),
    ...(includeSystem
      ? [
          '/opt/homebrew/opt/node@24/bin',
          '/opt/homebrew/opt/node@22/bin',
          '/opt/homebrew/opt/node@20/bin',
          '/usr/local/opt/node@24/bin',
          '/usr/local/opt/node@22/bin',
          '/usr/local/opt/node@20/bin',
        ]
      : []),
    ...(home
      ? [
          join(home, '.nvm', 'current', 'bin'),
          ...nvmBins,
          join(home, '.volta', 'bin'),
          join(home, '.fnm', 'current', 'bin'),
          join(home, '.fnm', 'aliases', 'default', 'bin'),
          join(home, '.local', 'share', 'fnm', 'aliases', 'default', 'bin'),
          join(home, '.asdf', 'shims'),
          join(home, '.mise', 'shims'),
          join(home, '.local', 'share', 'mise', 'shims'),
          join(home, '.nodenv', 'shims'),
          join(home, '.local', 'bin'),
        ]
      : []),
    ...envPath.split(delimiter).filter(Boolean),
  ];

  const seen = new Set<string>();
  const probeDirs = async (dirs: readonly string[]): Promise<string | undefined> => {
    for (const dir of dirs) {
      const trimmed = dir.trim();
      if (!trimmed || !isAbsolute(trimmed) || seen.has(trimmed)) continue;
      seen.add(trimmed);
      const found = await verifyExecutableFile(join(trimmed, 'node'));
      if (found) return found;
    }
    return undefined;
  };

  const direct = await probeDirs(staticDirs);
  if (direct) return direct;

  const loginLoader = options?.loadLoginPaths ?? readLoginShellPaths;
  const loginDirs = await loginLoader().catch(() => []);
  return probeDirs(loginDirs);
}

export async function executablePath(explicit: string | undefined, command: string): Promise<string> {
  if (!explicit && command === 'node') {
    const resolvedNode = await resolveNodeExecutable();
    if (resolvedNode) return resolvedNode;
    throw new HostError('MODEL_RUNTIME_MISSING', { missingTool: 'node', command });
  }
  const development = developmentExecutable(command);
  const locations = ['/opt/homebrew/bin', '/usr/local/bin', dirname(process.execPath)];
  const candidates = explicit
    ? [explicit]
    : [...(development ? [development] : []), ...locations.map((dir) => join(dir, command))];
  for (const path of candidates) {
    try {
      if (!isAbsolute(path) || !(await stat(path)).isFile()) continue;
      await access(path, constants.X_OK);
      return path;
    } catch {
      // Keep checking the standard installation paths.
    }
  }
  throw new HostError('MODEL_RUNTIME_MISSING');
}

export async function workspace<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'tidehand-model-'));
  try {
    await mkdir(join(dir, 'work'), { mode: 0o700 });
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export class ProtocolClient {
  private counter = 0;
  private queue = Buffer.alloc(0);
  private pending = new Map<
    string,
    {
      method: string;
      resolve(data: Data): void;
      reject(error: unknown): void;
      timer?: NodeJS.Timeout;
      remainingMs: number;
      armedAt?: number;
      onTimeout(): void;
      logCtx?: LogCorrelationContext;
    }
  >();
  private activeHolds = new Set<{ methods?: ReadonlySet<string> }>();
  private failure?: HostError;
  private closing = false;
  private readonly stderrStream: DiagnosticStream;
  private readonly maxInboundFrame: number;
  private readonly maxOutboundFrame: number;
  private readonly ignoreNonJsonLines: boolean;
  private ignoredNonJsonLineCount = 0;
  private activeLogContext?: LogCorrelationContext;
  notify?: Notify;
  request?: Request;
  disconnect?: (error: HostError) => void;

  constructor(
    private child: ChildProcessWithoutNullStreams,
    private protocol: Protocol,
    options?: ProtocolClientOptions,
  ) {
    this.maxInboundFrame = options?.maxInboundFrame ?? MAX_INBOUND_FRAME;
    this.maxOutboundFrame = options?.maxOutboundFrame ?? MAX_OUTBOUND_FRAME;
    this.ignoreNonJsonLines = options?.ignoreNonJsonLines === true;
    this.activeLogContext = getLogContext();
    this.stderrStream = createDiagnosticStream({
      emit: (line) => {
        if (shouldWarnStderrLine(line)) {
          modelStderrLog.warn(line, { protocol: this.protocol, pid: child.pid }, this.activeLogContext);
        } else {
          modelStderrLog.debug(line, { protocol: this.protocol, pid: child.pid }, this.activeLogContext);
        }
      },
    });
    // Register stream and lifecycle listeners detached from any turn AsyncLocalStorage
    // scope; logs read `this.activeLogContext` dynamically so pooled clients cleanly
    // re-bind across turns without leaking an earlier turn's `runId`.
    withoutLogContext(() => {
      child.stdout.on('data', (data: Buffer) => {
        if (this.failure) return;
        try {
          this.receive(data);
        } catch (err) {
          this.queue = Buffer.alloc(0);
          const stderrTail = this.stderrStream.recentLines(5);
          const isFrameTooLarge = err instanceof HostError && err.code === 'MODEL_FRAME_TOO_LARGE';
          const failure = isFrameTooLarge
            ? new HostError('MODEL_FRAME_TOO_LARGE', { ...(err.details ?? {}), stderrTail })
            : new HostError('MODEL_PROTOCOL_ERROR', { stderrTail });
          modelProcLog.error(
            'Model protocol frame parse failure',
            { protocol: this.protocol, error: err, stderrTail },
            {
              ...this.activeLogContext,
              errRef: isFrameTooLarge ? 'model/FRAME_TOO_LARGE' : 'model/PROTOCOL_ERROR',
            },
          );
          this.fail(failure);
          this.close();
        }
      });
      child.stderr.on('data', (chunk: Buffer) => this.stderrStream.push(chunk));
      child.stderr.once('end', () => this.stderrStream.flush());
      child.stdin.on('error', (err) => {
        modelProcLog.warn(
          'Model stdin write error',
          { protocol: this.protocol, error: err },
          { ...this.activeLogContext, errRef: 'model/RUNTIME_DISCONNECTED' },
        );
        this.fail(new HostError('MODEL_RUNTIME_DISCONNECTED', { stderrTail: this.stderrStream.recentLines(5) }));
      });
      child.once('error', (err) => {
        modelProcLog.error(
          'Model child process error',
          { protocol: this.protocol, error: err },
          { ...this.activeLogContext, errRef: 'model/RUNTIME_MISSING' },
        );
        this.fail(new HostError('MODEL_RUNTIME_MISSING'));
      });
      child.once('close', (code, signal) => {
        this.stderrStream.flush();
        const stderrTail = this.stderrStream.recentLines(5);
        if (!this.closing && code !== 0 && code !== null) {
          modelProcLog.warn(
            'Model child process exited abnormally',
            { protocol: this.protocol, exitCode: code, signal, stderrTail },
            { ...this.activeLogContext, errRef: `model/EXIT_${code}` },
          );
        }
        this.fail(
          new HostError('MODEL_RUNTIME_DISCONNECTED', stderrTail.length ? { exitCode: code, stderrTail } : undefined),
        );
      });
    });
  }

  /** Re-binds or clears the active turn log correlation context (used by warm pools). */
  setActiveLogContext(ctx?: LogCorrelationContext): void {
    this.activeLogContext = ctx ? { ...ctx } : undefined;
  }

  recentStderr(limit = 10): string[] {
    return this.stderrStream.recentLines(limit);
  }

  ignoredStdoutLines(): number {
    return this.ignoredNonJsonLineCount;
  }

  isAlive(): boolean {
    return !this.failure && this.child.exitCode == null && this.child.signalCode == null;
  }

  private isMethodHeld(method: string): boolean {
    for (const token of this.activeHolds) {
      if (!token.methods || token.methods.has(method)) return true;
    }
    return false;
  }

  private syncPendingTimers(): void {
    if (this.failure) return;
    const now = Date.now();
    for (const entry of [...this.pending.values()]) {
      if (!Number.isFinite(entry.remainingMs)) continue;
      const held = this.isMethodHeld(entry.method);
      if (held) {
        if (entry.timer) {
          clearTimeout(entry.timer);
          entry.timer = undefined;
        }
        if (entry.armedAt !== undefined) {
          entry.remainingMs = Math.max(0, entry.remainingMs - Math.max(0, now - entry.armedAt));
          entry.armedAt = undefined;
        }
      } else if (!entry.timer) {
        if (entry.remainingMs <= 0) {
          entry.onTimeout();
        } else {
          entry.armedAt = now;
          entry.timer = setTimeout(entry.onTimeout, entry.remainingMs);
        }
      }
    }
  }

  /**
   * Suspends RPC timeout countdowns for active matching calls (or all pending calls
   * when `methods` is omitted) while host-side tool execution or approval waits are
   * pending, resuming with the remaining timeout budget once all matching holds release.
   */
  hold(methods?: readonly string[]): () => void {
    const token = { methods: methods && methods.length > 0 ? new Set(methods) : undefined };
    this.activeHolds.add(token);
    this.syncPendingTimers();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.activeHolds.delete(token);
      this.syncPendingTimers();
    };
  }

  private fail(error: HostError): void {
    if (this.failure) return;
    this.failure = error;
    this.activeHolds.clear();
    for (const entry of this.pending.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
    this.disconnect?.(error);
  }

  private receive(chunk: Buffer): void {
    this.queue = Buffer.concat([this.queue, chunk]);
    let end;
    while ((end = this.queue.indexOf(10)) !== -1) {
      if (end > this.maxInboundFrame) {
        throw new HostError('MODEL_FRAME_TOO_LARGE', { actualBytes: end, maxBytes: this.maxInboundFrame });
      }
      const raw = this.queue.subarray(0, end).toString('utf8').trim();
      this.queue = this.queue.subarray(end + 1);
      if (!raw) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (err) {
        if (this.ignoreNonJsonLines) {
          this.ignoredNonJsonLineCount += 1;
          continue;
        }
        throw err;
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        if (this.ignoreNonJsonLines) {
          this.ignoredNonJsonLineCount += 1;
          continue;
        }
        throw new HostError('MODEL_PROTOCOL_ERROR');
      }
      this.dispatch(record(parsed));
    }
    if (this.queue.length > this.maxInboundFrame) {
      throw new HostError('MODEL_FRAME_TOO_LARGE', { actualBytes: this.queue.length, maxBytes: this.maxInboundFrame });
    }
  }

  private dispatch(frame: Data): void {
    const runInContext = <T>(fn: () => T): T =>
      this.activeLogContext ? withLogContext(this.activeLogContext, fn) : fn();
    if (this.protocol === 'jsonrpc' && typeof frame.method === 'string' && frame.id != null) {
      const method = frame.method;
      const id = frame.id;
      void runInContext(() =>
        Promise.resolve()
          .then(
            () =>
              this.request?.(
                method,
                record(frame.params),
                typeof id === 'string' || typeof id === 'number' ? id : undefined,
              ) ?? {},
          )
          .then(
            (result) => this.write({ jsonrpc: '2.0', id, result }),
            () => this.write({ jsonrpc: '2.0', id, error: { code: -32000, message: 'Request refused' } }),
          )
          .catch(() => {}),
      );
      return;
    }
    const isResponse =
      this.protocol === 'pi' ? frame.type === 'response' : frame.result !== undefined || frame.error != null;
    if (!isResponse) {
      runInContext(() => this.notify?.(frame));
      return;
    }
    const id = String(frame.id);
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    if (entry.timer) clearTimeout(entry.timer);
    if (frame.error != null || frame.success === false) {
      const errObj = record(frame.error);
      const code = errObj.code;
      const msg =
        typeof frame.error === 'string'
          ? frame.error.slice(0, 512)
          : typeof errObj.message === 'string'
            ? errObj.message.slice(0, 512)
            : undefined;
      const protocolData = sanitizeProtocolErrorData(errObj.data);
      const protocolError = new ProtocolError(
        entry.method,
        typeof code === 'number' ? code : undefined,
        msg,
        protocolData,
      );
      modelProcLog.warn(
        'Model protocol error response',
        {
          protocol: this.protocol,
          method: entry.method,
          protocolCode: typeof code === 'number' ? code : undefined,
          protocolMessage: protocolError.protocolMessage,
          ...(protocolData ? { protocolData } : {}),
          stderrTail: this.stderrStream.recentLines(5),
        },
        { ...(entry.logCtx ?? this.activeLogContext), errRef: buildErrorRef(protocolError, this.protocol) },
      );
      entry.reject(protocolError);
    } else {
      entry.resolve(record(frame.result ?? frame.data));
    }
  }

  private write(frame: Data): void {
    if (this.failure) throw this.failure;
    const line = safeJsonStringify(frame) + '\n';
    const bytes = Buffer.byteLength(line);
    if (bytes > this.maxOutboundFrame) {
      throw new HostError('MODEL_FRAME_TOO_LARGE', { actualBytes: bytes, maxBytes: this.maxOutboundFrame });
    }
    this.child.stdin.write(line);
  }

  tell(method: string, params: Data = {}): void {
    this.write(this.protocol === 'pi' ? { type: method, ...params } : { jsonrpc: '2.0', method, params });
  }

  call(method: string, params: Data = {}, timeout = DEFAULT_TIMEOUT): Promise<Data> {
    const id = ++this.counter;
    const startedAt = Date.now();
    const logCtx = getLogContext();
    logProtocolTrace('models:protocol', `RPC -> ${method}`, { protocol: this.protocol, method, id }, logCtx);
    return new Promise((resolve, reject) => {
      const finishResolve = (value: Data) => {
        logProtocolTrace(
          'models:protocol',
          `RPC <- ${method} ok`,
          {
            protocol: this.protocol,
            method,
            id,
            durationMs: Date.now() - startedAt,
          },
          logCtx,
        );
        resolve(value);
      };
      const finishReject = (error: unknown) => {
        const code = error instanceof HostError ? error.code : 'RPC_ERROR';
        logProtocolTrace(
          'models:protocol',
          `RPC <- ${method} err`,
          {
            protocol: this.protocol,
            method,
            id,
            durationMs: Date.now() - startedAt,
            code,
          },
          logCtx,
        );
        reject(error);
      };
      const key = String(id);
      const onTimeout = () => {
        if (!this.pending.delete(key)) return;
        finishReject(new HostError('MODEL_PROTOCOL_TIMEOUT', { method }));
      };
      const held = this.isMethodHeld(method);
      const boundedTimeout = Number.isFinite(timeout) && timeout > 0;
      const entry = {
        method,
        resolve: finishResolve,
        reject: finishReject,
        timer: !boundedTimeout || held ? undefined : setTimeout(onTimeout, timeout),
        remainingMs: boundedTimeout ? timeout : Number.POSITIVE_INFINITY,
        armedAt: !boundedTimeout || held ? undefined : Date.now(),
        onTimeout,
        logCtx,
      };
      this.pending.set(key, entry);
      try {
        this.write(
          this.protocol === 'pi' ? { type: method, id: key, ...params } : { jsonrpc: '2.0', method, id, params },
        );
      } catch (error) {
        this.pending.delete(key);
        if (entry.timer) clearTimeout(entry.timer);
        finishReject(error);
      }
    });
  }

  close(): void {
    this.closing = true;
    this.fail(new HostError('MODEL_RUNTIME_DISCONNECTED'));
    terminate(this.child);
  }
}

export const DEFAULT_IDLE_TIMEOUT_MS = 180_000;

export function completion<T>(
  signal: AbortSignal,
  stop: () => void,
  timeout: number | null = DEFAULT_IDLE_TIMEOUT_MS,
  maxTimeout?: number,
) {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  let settled = false;
  let aborting = false;
  let holdCount = 0;
  let remainingTotalMs = maxTimeout;
  let idleArmedAt: number | undefined;
  let totalArmedAt: number | undefined;
  let stopTimer: NodeJS.Timeout | undefined;
  let idleTimer: NodeJS.Timeout | undefined;
  let totalTimer: NodeJS.Timeout | undefined;

  const cleanupTimers = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
    idleArmedAt = undefined;
    if (totalTimer) {
      clearTimeout(totalTimer);
      totalTimer = undefined;
    }
    totalArmedAt = undefined;
    if (stopTimer) {
      clearTimeout(stopTimer);
      stopTimer = undefined;
    }
  };

  const finishResolve = (value: T) => {
    if (settled) return;
    settled = true;
    cleanupTimers();
    resolve(value);
  };

  const finishReject = (error: unknown) => {
    if (settled) return;
    settled = true;
    cleanupTimers();
    reject(error);
  };

  const triggerTimeout = (timeoutKind: 'idle' | 'total', timeoutMs: number) => {
    if (settled) return;
    try {
      stop();
    } catch {
      /* Best-effort stop before settling timeout error. */
    }
    finishReject(new HostError('MODEL_PROTOCOL_TIMEOUT', { timeoutKind, timeoutMs }));
  };

  const IDLE_SLEEP_DRIFT_GRACE_MS = 30_000;

  const armIdleTimer = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
    idleArmedAt = undefined;
    if (settled || aborting || holdCount > 0 || timeout === null || !Number.isFinite(timeout) || timeout <= 0) return;
    idleArmedAt = Date.now();
    idleTimer = setTimeout(() => {
      const armedAt = idleArmedAt;
      idleTimer = undefined;
      idleArmedAt = undefined;
      if (settled || aborting || holdCount > 0) return;
      // Skip system sleep/suspend drift so waking a laptop after >3m lid close does not
      // immediately false-kill a live run with an idle timeout.
      if (armedAt !== undefined && Date.now() - armedAt > timeout + IDLE_SLEEP_DRIFT_GRACE_MS) {
        armIdleTimer();
        return;
      }
      triggerTimeout('idle', timeout);
    }, timeout);
  };

  const armTotalTimer = () => {
    if (totalTimer) {
      clearTimeout(totalTimer);
      totalTimer = undefined;
    }
    totalArmedAt = undefined;
    if (settled || aborting || holdCount > 0 || maxTimeout === undefined || remainingTotalMs === undefined) return;
    if (remainingTotalMs <= 0) {
      triggerTimeout('total', maxTimeout);
      return;
    }
    totalArmedAt = Date.now();
    totalTimer = setTimeout(() => triggerTimeout('total', maxTimeout), remainingTotalMs);
  };

  const pauseTotalTimer = () => {
    if (totalTimer) {
      clearTimeout(totalTimer);
      totalTimer = undefined;
    }
    if (totalArmedAt !== undefined && remainingTotalMs !== undefined) {
      const elapsed = Math.max(0, Date.now() - totalArmedAt);
      remainingTotalMs = Math.max(0, remainingTotalMs - elapsed);
      totalArmedAt = undefined;
    }
  };

  const abort = () => {
    if (settled || aborting) return;
    aborting = true;
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
    if (totalTimer) {
      clearTimeout(totalTimer);
      totalTimer = undefined;
    }
    totalArmedAt = undefined;
    stopTimer = setTimeout(() => finishReject(new HostError('MODEL_STOP_UNCONFIRMED')), 5_000);
    try {
      stop();
    } catch {
      finishReject(new HostError('MODEL_STOP_UNCONFIRMED'));
    }
  };

  const promise = new Promise<T>((good, bad) => {
    resolve = good;
    reject = bad;
  });
  void promise.catch(() => {});
  armIdleTimer();
  armTotalTimer();
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  return {
    promise,
    resolve: finishResolve,
    reject: finishReject,
    /**
     * Resets the inactivity watchdog when the runtime reports observable progress
     * (streaming tokens, reasoning updates, or turn lifecycle notifications).
     */
    touch() {
      armIdleTimer();
    },
    /**
     * Suspends both the inactivity watchdog and total run ceiling countdown while
     * host-side tool execution or user approval is pending, resuming both once
     * all active holds release.
     */
    hold() {
      if (holdCount === 0) {
        if (idleTimer) {
          clearTimeout(idleTimer);
          idleTimer = undefined;
        }
        pauseTotalTimer();
      }
      holdCount++;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        holdCount = Math.max(0, holdCount - 1);
        if (holdCount === 0) {
          armIdleTimer();
          armTotalTimer();
        }
      };
    },
    clear() {
      settled = true;
      cleanupTimers();
      signal.removeEventListener('abort', abort);
    },
  };
}
