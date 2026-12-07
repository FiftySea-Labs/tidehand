import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { TrackProcess } from '../runtime/process-registry';
import { HostError, type Data } from '../../shared/host';
import { createLogger } from '../diagnostics/logger';
import { redactText } from '../diagnostics/redact';
import { createDiagnosticStream, type DiagnosticStream } from '../diagnostics/stderr-stream';
import { buildMcpJsonRpcHostError } from './mcp-errors';

const mcpStdioLog = createLogger('mcp:stdio');
const mcpStderrLog = createLogger('child:mcp', { stream: 'runtime', proc: 'child' });
const STDERR_WARN_RE = /\b(error|err|fail|failed|fatal|panic|exception|denied|unauthorized|forbidden|timeout)\b/i;

type Pending = {
  method: string;
  resolve(result: Data): void;
  reject(error: HostError): void;
  timer: NodeJS.Timeout;
  cleanup?: () => void;
};
const DEFAULT_MAX_FRAME_BYTES = 16 * 1024 * 1024;
const INITIALIZE_TIMEOUT_MS = 60_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const MAX_IGNORED_NON_JSON_LINES = 200;
const UNHEALTHY_CONSECUTIVE_TIMEOUTS = 2;

export class StdioConnection {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, Pending>();
  private readonly controller = new AbortController();
  private readonly externalSignal?: AbortSignal;
  private readonly maxFrameBytes: number;
  private readonly stderrStream: DiagnosticStream;
  private readonly commandName: string;
  private nextId = 1;
  private ignoredNonJsonLines = 0;
  private consecutiveTimeouts = 0;
  private buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  directoryVersion = 0;

  constructor(
    command: string,
    args: string[],
    cwd: string,
    env: NodeJS.ProcessEnv,
    signal?: AbortSignal,
    track?: TrackProcess,
    maxFrameBytes = DEFAULT_MAX_FRAME_BYTES,
  ) {
    if (signal?.aborted) throw new HostError('RUN_CANCELLED');
    this.externalSignal = signal;
    this.maxFrameBytes = maxFrameBytes;
    this.commandName = command.split('/').at(-1) ?? command;
    this.stderrStream = createDiagnosticStream({
      emit: (line) => {
        if (STDERR_WARN_RE.test(line)) mcpStderrLog.warn(line, { command: this.commandName });
        else mcpStderrLog.debug(line, { command: this.commandName });
      },
    });
    this.child = spawn(command, args, { cwd, env, shell: false, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    track?.('mcp', this.child);
    this.child.stdout.on('data', (data: Buffer) => this.ingest(data));
    this.child.stderr.on('data', (chunk: Buffer) => this.stderrStream.push(chunk));
    this.child.stderr.once('end', () => this.stderrStream.flush());
    this.child.once('error', (err) => {
      mcpStdioLog.error(
        'MCP stdio process failed to start',
        { command: command.split('/').at(-1), error: err },
        { errRef: 'mcp/START_FAILED' },
      );
      this.stop('MCP_START_FAILED');
    });
    this.child.once('exit', (code, exitSignal) => {
      this.stderrStream.flush();
      const stderrTail = this.stderrStream.recentLines(5);
      if (code !== 0 && code !== null) {
        mcpStdioLog.warn(
          'MCP stdio process exited abnormally',
          { command: command.split('/').at(-1), exitCode: code, signal: exitSignal, stderrTail },
          { errRef: `mcp/STDIO_EXIT_${code}` },
        );
      }
      this.stop('MCP_DISCONNECTED');
    });
    this.child.stdin.once('error', () => this.stop('MCP_DISCONNECTED'));
    signal?.addEventListener('abort', this.abort, { once: true });
  }

  private abort = () => {
    this.stop('RUN_CANCELLED');
  };

  get isAlive(): boolean {
    return (
      !this.controller.signal.aborted &&
      this.child.exitCode === null &&
      this.child.signalCode === null &&
      !this.child.stdin.destroyed
    );
  }

  get isUnhealthy(): boolean {
    return this.consecutiveTimeouts >= UNHEALTHY_CONSECUTIVE_TIMEOUTS;
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  private recentStderrDetails(): Data | undefined {
    this.stderrStream.flush();
    const stderrTail = this.stderrStream.recentLines(8);
    if (!stderrTail.length) return undefined;
    const summary = redactText(stderrTail.join('\n'), { maxLength: 800 });
    return { stderrTail, ...(summary ? { message: summary } : {}) };
  }

  private ingest(data: Buffer) {
    this.buffer = Buffer.concat([this.buffer, data]);
    for (;;) {
      const end = this.buffer.indexOf(10);
      if (end < 0) {
        if (this.buffer.length > this.maxFrameBytes) this.stop('MCP_INVALID_FRAME');
        break;
      }
      if (end > this.maxFrameBytes) {
        this.stop('MCP_INVALID_FRAME');
        break;
      }
      const frame = this.buffer.subarray(0, end);
      this.buffer = this.buffer.subarray(end + 1);
      let decoded: string;
      try {
        decoded = new TextDecoder('utf-8', { fatal: true }).decode(frame).replace(/\r$/u, '');
      } catch {
        this.stop('MCP_INVALID_FRAME');
        break;
      }
      const trimmed = decoded.trim();
      if (!trimmed) continue;
      if (!trimmed.startsWith('{')) {
        this.ignoredNonJsonLines++;
        mcpStderrLog.debug(redactText(trimmed, { maxLength: 240 }), {
          command: this.commandName,
          stream: 'stdout-noise',
        });
        if (this.ignoredNonJsonLines > MAX_IGNORED_NON_JSON_LINES) {
          this.stop('MCP_INVALID_FRAME');
          break;
        }
        continue;
      }
      let body: unknown;
      try {
        body = JSON.parse(trimmed);
      } catch {
        this.ignoredNonJsonLines++;
        mcpStderrLog.debug(redactText(trimmed, { maxLength: 240 }), {
          command: this.commandName,
          stream: 'stdout-noise',
        });
        if (this.ignoredNonJsonLines > MAX_IGNORED_NON_JSON_LINES) {
          this.stop('MCP_INVALID_FRAME');
          break;
        }
        continue;
      }
      if (!body || typeof body !== 'object' || Array.isArray(body) || (body as Data).jsonrpc !== '2.0') {
        this.ignoredNonJsonLines++;
        mcpStderrLog.debug(redactText(trimmed, { maxLength: 240 }), {
          command: this.commandName,
          stream: 'stdout-noise',
        });
        if (this.ignoredNonJsonLines > MAX_IGNORED_NON_JSON_LINES) {
          this.stop('MCP_INVALID_FRAME');
          break;
        }
        continue;
      }
      try {
        this.receive(body as Data);
      } catch {
        this.stop('MCP_INVALID_FRAME');
        break;
      }
    }
  }

  private receive(frame: Data) {
    if (frame.jsonrpc !== '2.0') throw new HostError('MCP_INVALID_FRAME');
    if (typeof frame.method === 'string') {
      if (frame.method === 'notifications/tools/list_changed' && frame.id === undefined) this.directoryVersion++;
      else if (typeof frame.id === 'string' || typeof frame.id === 'number') {
        this.write({ jsonrpc: '2.0', id: frame.id, error: { code: -32601, message: 'Method not available' } });
      }
      return;
    }
    if (typeof frame.id !== 'number') return;
    const pending = this.pending.get(frame.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    pending.cleanup?.();
    this.pending.delete(frame.id);
    this.consecutiveTimeouts = 0;
    if (frame.error) {
      const errRec =
        frame.error && typeof frame.error === 'object' && !Array.isArray(frame.error)
          ? (frame.error as Record<string, unknown>)
          : undefined;
      const rpcCode = typeof errRec?.code === 'number' ? errRec.code : undefined;
      const protocolMessage =
        typeof errRec?.message === 'string' ? redactText(errRec.message, { maxLength: 512 }) : undefined;
      const stderrTail = this.stderrStream.recentLines(5);
      mcpStdioLog.warn(
        'MCP JSON-RPC error response',
        {
          method: pending.method,
          rpcCode,
          protocolMessage,
          stderrTail,
        },
        { errRef: rpcCode !== undefined ? `mcp/JSONRPC_${rpcCode}` : 'mcp/PROTOCOL_ERROR' },
      );
      pending.reject(
        buildMcpJsonRpcHostError({
          method: pending.method,
          rpcCode,
          message: protocolMessage,
          stderrTail,
        }),
      );
      return;
    }
    if (!frame.result || typeof frame.result !== 'object' || Array.isArray(frame.result)) {
      pending.reject(
        new HostError(
          pending.method === 'tools/call' ? 'MCP_RESULT_UNKNOWN' : 'MCP_INVALID_FRAME',
          pending.method === 'tools/call' ? { needsVerification: true } : undefined,
        ),
      );
      return;
    }
    pending.resolve(frame.result as Data);
  }

  private write(frame: Data) {
    const encoded = JSON.stringify(frame);
    if (Buffer.byteLength(encoded) > this.maxFrameBytes) throw new HostError('MCP_FRAME_TOO_LARGE');
    if (this.controller.signal.aborted || this.child.stdin.destroyed) throw new HostError('MCP_DISCONNECTED');
    this.child.stdin.write(encoded + '\n');
  }

  notify(method: string, params?: Data) {
    this.write({ jsonrpc: '2.0', method, params });
  }

  request(method: string, params?: Data, timeout?: number, signal?: AbortSignal) {
    if (signal?.aborted) {
      return Promise.reject(new HostError('RUN_CANCELLED'));
    }
    const effectiveTimeout = timeout ?? (method === 'initialize' ? INITIALIZE_TIMEOUT_MS : DEFAULT_REQUEST_TIMEOUT_MS);
    return new Promise<Data>((resolve, reject) => {
      const id = this.nextId++;
      let onAbort: (() => void) | undefined;
      const cleanup = () => {
        if (onAbort && signal) {
          signal.removeEventListener('abort', onAbort);
          onAbort = undefined;
        }
      };
      const timer = setTimeout(() => {
        cleanup();
        this.pending.delete(id);
        this.consecutiveTimeouts++;
        if (method !== 'initialize') {
          try {
            this.notify('notifications/cancelled', { requestId: id, reason: 'Request deadline' });
          } catch {
            // Transport already closed during cancellation.
          }
        }
        const stderrDetails = this.recentStderrDetails();
        const details: Data = {
          ...(method === 'tools/call' ? { needsVerification: true } : {}),
          ...(stderrDetails ?? {}),
        };
        reject(
          new HostError(
            method === 'tools/call' ? 'MCP_RESULT_UNKNOWN' : 'MCP_TIMEOUT',
            Object.keys(details).length ? details : undefined,
          ),
        );
        // Only terminate the child immediately on initialize timeout, or when idle
        // after consecutive timeouts; never kill concurrent sibling requests in flight.
        if (method === 'initialize' || (this.pending.size === 0 && this.isUnhealthy)) {
          this.stop('MCP_TIMEOUT');
        }
      }, effectiveTimeout);
      if (signal) {
        onAbort = () => {
          if (!this.pending.has(id)) return;
          clearTimeout(timer);
          cleanup();
          this.pending.delete(id);
          if (method !== 'initialize') {
            try {
              this.notify('notifications/cancelled', { requestId: id, reason: 'Client cancelled' });
            } catch {
              // Transport already closed during cancellation.
            }
          }
          reject(new HostError('RUN_CANCELLED'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
      this.pending.set(id, { method, resolve, reject, timer, cleanup });
      try {
        this.write({ jsonrpc: '2.0', id, method, params });
      } catch (error) {
        clearTimeout(timer);
        cleanup();
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  stop(reason = 'MCP_DISCONNECTED') {
    if (this.controller.signal.aborted) return;
    this.controller.abort();
    this.externalSignal?.removeEventListener('abort', this.abort);
    const stderrDetails = reason === 'RUN_CANCELLED' ? undefined : this.recentStderrDetails();
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.cleanup?.();
      const details: Data = {
        ...(pending.method === 'tools/call' ? { needsVerification: true } : {}),
        ...(stderrDetails ?? {}),
      };
      pending.reject(
        new HostError(
          pending.method === 'tools/call' ? 'MCP_RESULT_UNKNOWN' : reason,
          Object.keys(details).length ? details : undefined,
        ),
      );
    }
    this.pending.clear();
    this.buffer = Buffer.alloc(0);
    this.child.stdin.end();
    const pid = this.child.pid;
    if (pid && this.child.exitCode === null && this.child.signalCode === null) {
      try {
        process.kill(-pid, 'SIGTERM');
      } catch {
        this.child.kill('SIGTERM');
      }
      const timer = setTimeout(() => {
        if (this.child.exitCode !== null || this.child.signalCode !== null) return;
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          this.child.kill('SIGKILL');
        }
      }, 500);
      timer.unref();
    }
  }
}
