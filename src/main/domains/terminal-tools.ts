import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { z } from 'zod';
import { HostError, type Data, type Execution, type Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { limitProcessOutputDrain } from '../models/process';
import type { PrincipalAclPolicy } from '../remote/acl';
import {
  assertShellAccessAndWorkspace,
  authorizeAndResolveShellEnv,
  isShellAllowed,
  killChildProcessTree,
  prepareShellExecution,
  redactShellOutput,
  type ShellApprovalRequest,
} from './shell-tool';
import { defineBuiltinTool, parseToolArguments, type BuiltinToolSpec } from './tool-registry';
import { isExternalGroupChannel, isNonOwnerRun } from './trusted-policy';
import type { Vault } from './vault';
import type { RedactableVaultSecret } from './vault-redactor';

export const MAX_ACTIVE_TERMINALS_PER_RUN = 4;
export const MAX_TERMINAL_TTL_MS = 30 * 60_000;
export const MAX_RING_BYTES = 256 * 1024;
export const MAX_RING_CHUNKS = 256;
export const MAX_READ_BYTES = 64 * 1024;
export const MAX_WRITE_CHARS = 65_536;
export const DEFAULT_START_WAIT_MS = 500;
export const MAX_WAIT_MS = 10_000;
export const STOP_SIGKILL_GRACE_MS = 1_500;

const MAX_RETAINED_EXITED_PER_RUN = 32;
const MAX_STOP_TAIL_BYTES = 8 * 1024;
const OUTPUT_SETTLE_MS = 15;

export const terminalStartSchema = z.strictObject({
  command: z.string().trim().min(1).max(4000).describe('Shell command.'),
  cwd: z.string().trim().min(1).max(4096).optional().describe('Workspace subdir.'),
  allowNetwork: z.boolean().optional().describe('Allow network.'),
  vaultEnv: z
    .union([z.array(z.string()), z.record(z.string(), z.string())])
    .optional()
    .describe('Vault env keys or { ENV_VAR: vaultKey } map.'),
  waitMs: z.number().int().min(0).max(MAX_WAIT_MS).optional().describe('Initial wait ms (0-10000, default 500).'),
});

export const terminalReadSchema = z.strictObject({
  terminalId: z.string().trim().min(1).max(128).optional().describe('Terminal ID (omit to list).'),
  cursor: z.number().int().min(0).optional().describe('Last seen cursor (default 0).'),
  waitMs: z.number().int().min(0).max(MAX_WAIT_MS).optional().describe('Max wait ms for output (0-10000, default 0).'),
});

export const terminalWriteSchema = z.strictObject({
  terminalId: z.string().trim().min(1).max(128).describe('Terminal ID.'),
  data: z.string().max(MAX_WRITE_CHARS).describe('UTF-8 stdin data (max 65536 chars).'),
  eof: z.boolean().optional().describe('Close stdin after writing.'),
});

export const terminalStopSchema = z.strictObject({
  terminalId: z.string().trim().min(1).max(128).describe('Terminal ID.'),
});

export const TERMINAL_START_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'terminal_start',
  domain: 'workspace',
  description: 'Start a managed background terminal process in the workspace.',
  guidance:
    'Use for dev servers, watch tests, long builds, or interactive CLIs; read via terminal_read and stop via terminal_stop.',
  schema: terminalStartSchema,
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  approvalTier: 'L2_confirm',
  exposure: 'deferred',
});

export const TERMINAL_READ_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'terminal_read',
  domain: 'workspace',
  description: 'List run background terminals or read incremental output by cursor.',
  guidance: 'Omit terminalId to list terminals; pass cursor from previous read for incremental output.',
  schema: terminalReadSchema,
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

export const TERMINAL_WRITE_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'terminal_write',
  domain: 'workspace',
  description: 'Write UTF-8 data to a running background terminal stdin.',
  guidance: 'Set eof: true to close stdin after writing.',
  schema: terminalWriteSchema,
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  approvalTier: 'L2_confirm',
  exposure: 'deferred',
  maxInputChars: MAX_WRITE_CHARS + 4096,
});

export const TERMINAL_STOP_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'terminal_stop',
  domain: 'workspace',
  description: 'Stop a running background terminal process group and return tail output.',
  schema: terminalStopSchema,
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

export const TERMINAL_TOOL_SPECS: readonly BuiltinToolSpec[] = [
  TERMINAL_START_SPEC,
  TERMINAL_READ_SPEC,
  TERMINAL_WRITE_SPEC,
  TERMINAL_STOP_SPEC,
];

export const TERMINAL_TOOL_NAMES: ReadonlySet<string> = new Set(TERMINAL_TOOL_SPECS.map((spec) => spec.name));

export interface TerminalBaseContext {
  store: Store;
  execution: Execution;
  input: Data;
  intent?: () => void;
  principalPolicy?: PrincipalAclPolicy;
  dataRoot?: string;
}

export interface TerminalStartContext extends TerminalBaseContext {
  intent: () => void;
  approveShell: (req: ShellApprovalRequest) => Promise<void>;
  vault?: Vault;
  options?: {
    computerUseEnabled?: boolean;
    beforeExecute?: () => Promise<void>;
  };
}

export interface TerminalExecuteContext extends TerminalStartContext {
  name: string;
}

export interface TerminalManagerOptions {
  maxActivePerRun?: number;
  maxTtlMs?: number;
  maxRingBytes?: number;
  maxRingChunks?: number;
  maxReadBytes?: number;
  sigkillGraceMs?: number;
}

export interface TerminalManager {
  start: (ctx: TerminalStartContext) => Promise<Data>;
  read: (ctx: TerminalBaseContext) => Promise<Data>;
  write: (ctx: TerminalBaseContext) => Promise<Data>;
  stop: (ctx: TerminalBaseContext) => Promise<Data>;
  execute: (ctx: TerminalExecuteContext) => Promise<Data>;
  disposeForRun: (runId: string) => void;
  closeAll: () => void;
  activeCount: (runId?: string) => number;
}

interface OutputChunk {
  seq: number;
  stream: 'stdout' | 'stderr';
  text: string;
  bytes: number;
}

interface TerminalSession {
  id: string;
  runId: string;
  command: string;
  cwd: string;
  startedAt: number;
  child: ChildProcess;
  running: boolean;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  stopped: boolean;
  spawnError?: Error;
  secrets: RedactableVaultSecret[];
  stdoutDecoder: StringDecoder;
  stderrDecoder: StringDecoder;
  chunks: OutputChunk[];
  totalBytes: number;
  nextSeq: number;
  everDropped: boolean;
  waiters: Set<() => void>;
  ttlTimer?: NodeJS.Timeout;
  killTimer?: NodeJS.Timeout;
}

/**
 * Splits a UTF-8 string into pieces each at most `maxBytes` bytes without breaking surrogate pairs.
 */
function splitUtf8Chunks(text: string, maxBytes: number): string[] {
  if (!text) return [];
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return [text];
  const parts: string[] = [];
  let start = 0;
  let bytes = 0;
  let i = 0;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    let step = 1;
    let charBytes: number;
    if (code <= 0x7f) {
      charBytes = 1;
    } else if (code <= 0x7ff) {
      charBytes = 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        step = 2;
        charBytes = 4;
      } else {
        charBytes = 3;
      }
    } else {
      charBytes = 3;
    }
    if (bytes + charBytes > maxBytes && i > start) {
      parts.push(text.slice(start, i));
      start = i;
      bytes = 0;
    }
    bytes += charBytes;
    i += step;
  }
  if (start < text.length) {
    parts.push(text.slice(start));
  }
  return parts;
}

function sliceUtf8Tail(text: string, maxBytes: number): string {
  if (!text || Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const buf = Buffer.from(text, 'utf8');
  let offset = buf.length - maxBytes;
  // Advance past UTF-8 continuation bytes (10xxxxxx) to land on a clean character boundary.
  while (offset < buf.length && (buf[offset]! & 0xc0) === 0x80) {
    offset += 1;
  }
  return buf.subarray(offset).toString('utf8');
}

export function createTerminalManager(options: TerminalManagerOptions = {}): TerminalManager {
  const maxActivePerRun = options.maxActivePerRun ?? MAX_ACTIVE_TERMINALS_PER_RUN;
  const maxTtlMs = options.maxTtlMs ?? MAX_TERMINAL_TTL_MS;
  const maxRingBytes = options.maxRingBytes ?? MAX_RING_BYTES;
  const maxRingChunks = options.maxRingChunks ?? MAX_RING_CHUNKS;
  const maxReadBytes = options.maxReadBytes ?? MAX_READ_BYTES;
  const sigkillGraceMs = options.sigkillGraceMs ?? STOP_SIGKILL_GRACE_MS;
  const maxChunkBytes = Math.max(256, Math.min(16 * 1024, Math.floor(maxRingBytes / 4), maxReadBytes));

  const sessions = new Map<string, TerminalSession>();
  const runAbortHooks = new Map<string, Array<{ signal: AbortSignal; listener: () => void }>>();

  function assertOwnerNotExternalGroup(
    execution: Execution,
    toolName: string,
    principalPolicy?: PrincipalAclPolicy,
  ): void {
    if (isNonOwnerRun(execution.run, principalPolicy) || isExternalGroupChannel(execution.run)) {
      throw new HostError('TOOL_NOT_AVAILABLE', { toolName });
    }
  }

  function assertShellEnabled(store: Store, execution: Execution, toolName: string): void {
    const entityTable = execution.run.request.executor.kind === 'bot' ? STORE_TABLES.bots : STORE_TABLES.flows;
    const entity = store.get<{ id: string; allowShell?: boolean }>(entityTable, execution.run.request.executor.id);
    if (!isShellAllowed(execution.run.request.executor.kind, entity)) {
      throw new HostError('SHELL_DISABLED', {
        toolName,
        currentState: { allowShell: false },
        requiredState: { allowShell: true },
        reason: 'Shell execution is disabled for this executor.',
        next: 'Call open_settings_link({ scope: "executor_inspector", section: "shell" }) so the user can enable Shell Execution.',
        suggestedLink: {
          scope: 'executor_inspector',
          section: 'shell',
          reason: 'Enable Shell Execution in the inspector.',
        },
      });
    }
  }

  function activeCount(runId?: string): number {
    let count = 0;
    for (const session of sessions.values()) {
      if (!session.running) continue;
      if (runId !== undefined && session.runId !== runId) continue;
      count += 1;
    }
    return count;
  }

  function notifyWaiters(session: TerminalSession): void {
    if (session.waiters.size === 0) return;
    for (const wake of [...session.waiters]) {
      wake();
    }
  }

  function pushOutput(session: TerminalSession, stream: 'stdout' | 'stderr', rawText: string): void {
    if (!rawText) return;
    // Live-redact secrets BEFORE storing chunks in the ring buffer.
    const redacted = redactShellOutput(rawText, session.secrets);
    if (!redacted) return;
    const slices = splitUtf8Chunks(redacted, maxChunkBytes);
    for (const piece of slices) {
      const bytes = Buffer.byteLength(piece, 'utf8');
      const chunk: OutputChunk = {
        seq: session.nextSeq++,
        stream,
        text: piece,
        bytes,
      };
      session.chunks.push(chunk);
      session.totalBytes += bytes;
      while (
        session.chunks.length > maxRingChunks ||
        (session.totalBytes > maxRingBytes && session.chunks.length > 0)
      ) {
        const evicted = session.chunks.shift();
        if (!evicted) break;
        session.totalBytes -= evicted.bytes;
        session.everDropped = true;
      }
    }
    notifyWaiters(session);
  }

  function clearSessionTimers(session: TerminalSession): void {
    if (session.ttlTimer) {
      clearTimeout(session.ttlTimer);
      session.ttlTimer = undefined;
    }
    if (session.killTimer) {
      clearTimeout(session.killTimer);
      session.killTimer = undefined;
    }
  }

  function terminateSessionProcess(session: TerminalSession): void {
    if (!session.running) return;
    killChildProcessTree(session.child, 'SIGTERM');
    if (!session.killTimer) {
      const timer = setTimeout(() => {
        session.killTimer = undefined;
        if (session.running) {
          killChildProcessTree(session.child, 'SIGKILL');
        }
      }, sigkillGraceMs);
      timer.unref();
      session.killTimer = timer;
    }
  }

  function flushAndFinalizeSession(
    session: TerminalSession,
    exitCode: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    if (!session.running) return;
    session.running = false;
    session.exitCode = exitCode;
    session.signal = signal;
    clearSessionTimers(session);

    const trailingStdout = session.stdoutDecoder.end();
    if (trailingStdout) pushOutput(session, 'stdout', trailingStdout);
    const trailingStderr = session.stderrDecoder.end();
    if (trailingStderr) pushOutput(session, 'stderr', trailingStderr);

    // Wipe retained secret references once the process exits and output is flushed.
    session.secrets.length = 0;
    notifyWaiters(session);
    pruneExitedForRun(session.runId);
  }

  function pruneExitedForRun(runId: string): void {
    const exited: TerminalSession[] = [];
    for (const session of sessions.values()) {
      if (session.runId === runId && !session.running) {
        exited.push(session);
      }
    }
    if (exited.length <= MAX_RETAINED_EXITED_PER_RUN) return;
    exited.sort((a, b) => a.startedAt - b.startedAt);
    const excess = exited.length - MAX_RETAINED_EXITED_PER_RUN;
    for (let i = 0; i < excess; i += 1) {
      const oldest = exited[i];
      if (oldest) sessions.delete(oldest.id);
    }
  }

  function attachRunAbortHook(runId: string, signal: AbortSignal): void {
    const hooks = runAbortHooks.get(runId) ?? [];
    if (hooks.some((entry) => entry.signal === signal)) return;
    const listener = () => {
      disposeForRun(runId);
    };
    signal.addEventListener('abort', listener, { once: true });
    hooks.push({ signal, listener });
    runAbortHooks.set(runId, hooks);
  }

  function detachRunAbortHooks(runId: string): void {
    const hooks = runAbortHooks.get(runId);
    if (!hooks) return;
    for (const { signal, listener } of hooks) {
      signal.removeEventListener('abort', listener);
    }
    runAbortHooks.delete(runId);
  }

  function getOwnedSession(runId: string, terminalId: string): TerminalSession {
    const session = sessions.get(terminalId);
    if (!session) {
      throw new HostError('NOT_FOUND', { resource: 'terminal', terminalId });
    }
    if (session.runId !== runId) {
      throw new HostError('FORBIDDEN', {
        resource: 'terminal',
        terminalId,
        reason: 'Terminal belongs to another run.',
      });
    }
    return session;
  }

  function readFromSession(
    session: TerminalSession,
    cursor: number,
  ): { output: string; cursor: number; hasMore: boolean; dropped: boolean } {
    const lastSeq = session.nextSeq - 1;
    const dropped =
      session.chunks.length > 0 ? cursor + 1 < session.chunks[0]!.seq : session.everDropped && cursor < lastSeq;

    const eligible = session.chunks.filter((chunk) => chunk.seq > cursor);
    const parts: string[] = [];
    let bytes = 0;
    let included = 0;
    let lastIncludedSeq: number | undefined;

    for (const chunk of eligible) {
      if (included > 0 && bytes + chunk.bytes > maxReadBytes) {
        break;
      }
      parts.push(chunk.text);
      bytes += chunk.bytes;
      included += 1;
      lastIncludedSeq = chunk.seq;
    }

    const hasMore = eligible.length > included;
    const nextCursor = lastIncludedSeq !== undefined ? lastIncludedSeq : dropped ? lastSeq : cursor;
    const joined = parts.join('');
    // Secondary pass ensures static token patterns or boundary-spanning secrets while running are scrubbed.
    const output = joined ? redactShellOutput(joined, session.secrets) : '';
    return {
      output,
      cursor: nextCursor,
      hasMore,
      dropped,
    };
  }

  function collectTail(session: TerminalSession): string {
    if (session.chunks.length === 0) return '';
    const collected: string[] = [];
    let bytes = 0;
    for (let i = session.chunks.length - 1; i >= 0; i -= 1) {
      const chunk = session.chunks[i]!;
      collected.push(chunk.text);
      bytes += chunk.bytes;
      if (bytes >= MAX_STOP_TAIL_BYTES) break;
    }
    collected.reverse();
    return sliceUtf8Tail(collected.join(''), MAX_STOP_TAIL_BYTES);
  }

  async function waitForOutputOrExit(
    session: TerminalSession,
    afterCursor: number,
    waitMs: number,
    signal: AbortSignal,
    settleMs: number,
  ): Promise<void> {
    if (waitMs <= 0 || !session.running || signal.aborted) return;
    const hasNew = () => session.nextSeq - 1 > afterCursor;
    if (hasNew() && settleMs <= 0) return;

    const deadline = Date.now() + waitMs;

    await new Promise<void>((resolveWait) => {
      let finished = false;
      let deadlineTimer: NodeJS.Timeout | undefined;
      let settleTimer: NodeJS.Timeout | undefined;

      const finish = () => {
        if (finished) return;
        finished = true;
        if (deadlineTimer) clearTimeout(deadlineTimer);
        if (settleTimer) clearTimeout(settleTimer);
        session.waiters.delete(onUpdate);
        signal.removeEventListener('abort', finish);
        resolveWait();
      };

      const onUpdate = () => {
        if (!session.running || signal.aborted) {
          finish();
          return;
        }
        if (hasNew()) {
          if (settleMs <= 0) {
            finish();
            return;
          }
          if (!settleTimer) {
            const remaining = Math.max(0, deadline - Date.now());
            const delay = Math.min(settleMs, remaining);
            if (delay <= 0) {
              finish();
              return;
            }
            settleTimer = setTimeout(finish, delay);
            settleTimer.unref();
          }
        }
      };

      session.waiters.add(onUpdate);
      signal.addEventListener('abort', finish, { once: true });
      deadlineTimer = setTimeout(finish, waitMs);
      deadlineTimer.unref();

      // Re-check immediately in case state changed synchronously before listeners attached.
      onUpdate();
    });
  }

  async function waitForSessionExit(session: TerminalSession, timeoutMs: number): Promise<void> {
    if (!session.running) return;
    await new Promise<void>((resolveWait) => {
      let finished = false;
      let timer: NodeJS.Timeout | undefined;

      const finish = () => {
        if (finished) return;
        finished = true;
        if (timer) clearTimeout(timer);
        session.waiters.delete(onUpdate);
        resolveWait();
      };

      const onUpdate = () => {
        if (!session.running) finish();
      };

      session.waiters.add(onUpdate);
      timer = setTimeout(finish, timeoutMs);
      timer.unref();
      onUpdate();
    });
  }

  async function start(ctx: TerminalStartContext): Promise<Data> {
    const { store, execution, input, intent, approveShell, principalPolicy, dataRoot, vault, options: startOpts } = ctx;
    const access = assertShellAccessAndWorkspace(store, execution, TERMINAL_START_SPEC.name, principalPolicy, dataRoot);
    const parsed = parseToolArguments(
      TERMINAL_START_SPEC.name,
      terminalStartSchema,
      input,
      TERMINAL_START_SPEC.inputSchema,
    );
    const runId = execution.run.id;

    if (activeCount(runId) >= maxActivePerRun) {
      throw new HostError('RATE_LIMITED', {
        field: 'terminal',
        limit: maxActivePerRun,
        reason: `At most ${maxActivePerRun} active background terminals are allowed per run.`,
      });
    }

    const preparation = await prepareShellExecution({
      store,
      execution,
      toolName: TERMINAL_START_SPEC.name,
      command: parsed.command,
      cwd: parsed.cwd,
      allowNetwork: parsed.allowNetwork,
      vaultEnv: parsed.vaultEnv,
      principalPolicy,
      dataRoot,
      vault,
      computerUseEnabled: startOpts?.computerUseEnabled,
      access,
    });

    const { env, resolvedVaultSecrets, scrubInjectedEnv } = await authorizeAndResolveShellEnv({
      preparation,
      execution,
      approveShell,
      vault,
      beforeExecute: startOpts?.beforeExecute,
    });

    if (execution.signal.aborted) {
      scrubInjectedEnv();
      resolvedVaultSecrets.length = 0;
      throw new HostError('RUN_CANCELLED');
    }

    if (activeCount(runId) >= maxActivePerRun) {
      scrubInjectedEnv();
      resolvedVaultSecrets.length = 0;
      throw new HostError('RATE_LIMITED', {
        field: 'terminal',
        limit: maxActivePerRun,
        reason: `At most ${maxActivePerRun} active background terminals are allowed per run.`,
      });
    }

    intent();

    let child: ChildProcess;
    try {
      child = spawn(preparation.plan.command, preparation.plan.args, {
        cwd: preparation.realCwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });
    } catch (error) {
      scrubInjectedEnv();
      resolvedVaultSecrets.length = 0;
      throw new HostError('TOOL_EXECUTION_FAILED', {
        reason: error instanceof Error ? error.message.slice(0, 200) : 'Failed to spawn background terminal.',
      });
    } finally {
      // Scrub temporary env map references immediately after spawning the child process.
      scrubInjectedEnv();
    }

    limitProcessOutputDrain(child);
    child.stdin?.on('error', () => {
      // Ignore EPIPE if child exits before stdin buffer drains.
    });

    const terminalId = `term_${randomBytes(6).toString('hex')}`;
    const session: TerminalSession = {
      id: terminalId,
      runId,
      command: preparation.command,
      cwd: preparation.displayCwd,
      startedAt: Date.now(),
      child,
      running: true,
      exitCode: null,
      signal: null,
      timedOut: false,
      stopped: false,
      secrets: resolvedVaultSecrets,
      stdoutDecoder: new StringDecoder('utf8'),
      stderrDecoder: new StringDecoder('utf8'),
      chunks: [],
      totalBytes: 0,
      nextSeq: 1,
      everDropped: false,
      waiters: new Set(),
    };

    sessions.set(terminalId, session);
    attachRunAbortHook(runId, execution.signal);

    const ttlTimer = setTimeout(() => {
      session.timedOut = true;
      terminateSessionProcess(session);
    }, maxTtlMs);
    ttlTimer.unref();
    session.ttlTimer = ttlTimer;

    child.stdout?.on('data', (chunk: Buffer) => {
      pushOutput(session, 'stdout', session.stdoutDecoder.write(chunk));
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      pushOutput(session, 'stderr', session.stderrDecoder.write(chunk));
    });

    child.once('exit', () => {
      if (session.killTimer) {
        clearTimeout(session.killTimer);
        session.killTimer = undefined;
      }
    });

    child.on('error', (err) => {
      session.spawnError = err;
      flushAndFinalizeSession(session, null, null);
    });

    child.on('close', (code, sig) => {
      flushAndFinalizeSession(session, code, sig);
    });

    const waitMs = parsed.waitMs ?? DEFAULT_START_WAIT_MS;
    await waitForOutputOrExit(session, 0, waitMs, execution.signal, OUTPUT_SETTLE_MS);

    if (execution.signal.aborted) {
      disposeForRun(runId);
      throw new HostError('RUN_CANCELLED');
    }

    if (session.spawnError) {
      sessions.delete(terminalId);
      throw new HostError('TOOL_EXECUTION_FAILED', {
        reason: session.spawnError.message.slice(0, 200),
      });
    }

    const initial = readFromSession(session, 0);
    return {
      terminalId: session.id,
      running: session.running,
      exitCode: session.exitCode,
      signal: session.signal,
      output: initial.output,
      cursor: initial.cursor,
      hasMore: initial.hasMore,
      truncated: initial.hasMore || initial.dropped,
      dropped: initial.dropped,
      sandboxed: preparation.plan.sandboxed,
      sandboxEngine: preparation.plan.engine,
      risk: preparation.assessment.risk,
      cwd: preparation.displayCwd,
      ...(preparation.requestedVaultEnv.length > 0 ? { vaultEnv: preparation.requestedVaultEnv } : {}),
    };
  }

  async function read(ctx: TerminalBaseContext): Promise<Data> {
    const { execution, input, principalPolicy } = ctx;
    assertOwnerNotExternalGroup(execution, TERMINAL_READ_SPEC.name, principalPolicy);
    const parsed = parseToolArguments(
      TERMINAL_READ_SPEC.name,
      terminalReadSchema,
      input,
      TERMINAL_READ_SPEC.inputSchema,
    );
    const runId = execution.run.id;

    if (!parsed.terminalId) {
      const owned = [...sessions.values()]
        .filter((session) => session.runId === runId)
        .sort((a, b) => a.startedAt - b.startedAt)
        .map((session) => ({
          terminalId: session.id,
          command: session.command,
          cwd: session.cwd,
          running: session.running,
          exitCode: session.exitCode,
          signal: session.signal,
          cursor: session.nextSeq - 1,
          startedAt: session.startedAt,
        }));
      return { terminals: owned };
    }

    const session = getOwnedSession(runId, parsed.terminalId);
    const cursor = parsed.cursor ?? 0;
    const waitMs = parsed.waitMs ?? 0;

    if (waitMs > 0 && session.running && session.nextSeq - 1 <= cursor) {
      await waitForOutputOrExit(session, cursor, waitMs, execution.signal, 10);
      if (execution.signal.aborted) {
        throw new HostError('RUN_CANCELLED');
      }
    }

    const snap = readFromSession(session, cursor);
    return {
      terminalId: session.id,
      running: session.running,
      exitCode: session.exitCode,
      signal: session.signal,
      output: snap.output,
      cursor: snap.cursor,
      hasMore: snap.hasMore,
      dropped: snap.dropped,
    };
  }

  async function write(ctx: TerminalBaseContext): Promise<Data> {
    const { store, execution, input, intent, principalPolicy } = ctx;
    assertOwnerNotExternalGroup(execution, TERMINAL_WRITE_SPEC.name, principalPolicy);
    assertShellEnabled(store, execution, TERMINAL_WRITE_SPEC.name);
    const parsed = parseToolArguments(
      TERMINAL_WRITE_SPEC.name,
      terminalWriteSchema,
      input,
      TERMINAL_WRITE_SPEC.inputSchema,
    );

    const session = getOwnedSession(execution.run.id, parsed.terminalId);
    const stdin = session.child.stdin;
    if (!session.running || !stdin || stdin.destroyed || stdin.writableEnded) {
      throw new HostError('INVALID_STATE', {
        terminalId: parsed.terminalId,
        reason: 'Terminal is no longer running or stdin is already closed.',
      });
    }

    intent?.();

    const bytesWritten = Buffer.byteLength(parsed.data, 'utf8');
    await new Promise<void>((resolveWrite, rejectWrite) => {
      let settled = false;
      const done = (err?: Error | null) => {
        if (settled) return;
        settled = true;
        stdin.off('error', onStdinError);
        stdin.off('close', onStdinClose);
        if (err) {
          rejectWrite(
            new HostError('TOOL_EXECUTION_FAILED', {
              terminalId: session.id,
              reason: err.message.slice(0, 200),
            }),
          );
          return;
        }
        resolveWrite();
      };
      const onStdinError = (err: Error) => done(err);
      const onStdinClose = () => done();
      stdin.once('error', onStdinError);
      stdin.once('close', onStdinClose);

      try {
        if (parsed.eof) {
          stdin.end(parsed.data, 'utf8', () => done());
        } else {
          stdin.write(parsed.data, 'utf8', (err) => done(err));
        }
      } catch (error) {
        done(error instanceof Error ? error : new Error('Failed to write to terminal stdin.'));
      }
    });

    return {
      terminalId: session.id,
      ok: true,
      bytesWritten,
      eof: parsed.eof === true,
    };
  }

  async function stop(ctx: TerminalBaseContext): Promise<Data> {
    const { execution, input, intent, principalPolicy } = ctx;
    assertOwnerNotExternalGroup(execution, TERMINAL_STOP_SPEC.name, principalPolicy);
    const parsed = parseToolArguments(
      TERMINAL_STOP_SPEC.name,
      terminalStopSchema,
      input,
      TERMINAL_STOP_SPEC.inputSchema,
    );

    const session = getOwnedSession(execution.run.id, parsed.terminalId);
    intent?.();
    session.stopped = true;

    if (session.running) {
      terminateSessionProcess(session);
      await waitForSessionExit(session, sigkillGraceMs + 500);
    }

    session.secrets.length = 0;
    const tail = collectTail(session);

    return {
      terminalId: session.id,
      stopped: true,
      exitCode: session.exitCode,
      signal: session.signal,
      tail,
    };
  }

  async function execute(ctx: TerminalExecuteContext): Promise<Data> {
    switch (ctx.name) {
      case TERMINAL_START_SPEC.name:
        return start(ctx);
      case TERMINAL_READ_SPEC.name:
        return read(ctx);
      case TERMINAL_WRITE_SPEC.name:
        return write(ctx);
      case TERMINAL_STOP_SPEC.name:
        return stop(ctx);
      default:
        throw new HostError('TOOL_NOT_AVAILABLE', { toolName: ctx.name });
    }
  }

  function disposeForRun(runId: string): void {
    detachRunAbortHooks(runId);
    for (const [id, session] of [...sessions.entries()]) {
      if (session.runId !== runId) continue;
      session.stopped = true;
      if (session.ttlTimer) {
        clearTimeout(session.ttlTimer);
        session.ttlTimer = undefined;
      }
      if (session.running) {
        terminateSessionProcess(session);
      } else {
        clearSessionTimers(session);
      }
      session.secrets.length = 0;
      notifyWaiters(session);
      sessions.delete(id);
    }
  }

  function closeAll(): void {
    const runIds = new Set<string>([...runAbortHooks.keys()]);
    for (const session of sessions.values()) {
      runIds.add(session.runId);
    }
    for (const runId of runIds) {
      disposeForRun(runId);
    }
  }

  return {
    start,
    read,
    write,
    stop,
    execute,
    disposeForRun,
    closeAll,
    activeCount,
  };
}
