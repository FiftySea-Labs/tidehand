import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { z } from 'zod';
import { HostError, type Data, type Execution, type Store } from '../../shared/host';
import type { BackgroundTerminalSummary, BackgroundTerminalTail } from '../../shared/terminals';
import { assertTerminalPayloadShellGuards } from '../capabilities/macos-headless-chrome-guard';
import { limitProcessOutputDrain } from '../models/process';
import { shellReferencesDataRoot } from '../policy/data-root-shell-guard';
import { shellReferencesKeychain, trackShellCwdAfterPayload } from '../policy/keychain-shell-guard';
import { RUNTIME_TOKEN_SHELL_RE, SENSITIVE_SHELL_RE } from '../policy/sensitive-paths';
import { assessShellCommand } from '../policy/shell-guard';
import type { PrincipalAclPolicy } from '../remote/acl';
import {
  assertShellAccessAndWorkspace,
  authorizeAndResolveShellEnv,
  killChildProcessTree,
  matchesProjectProtectedShellPath,
  prepareShellExecution,
  redactShellOutput,
  type ShellApprovalRequest,
} from './shell-tool';
import { detectInteractiveShellOrRepl } from './terminal-interactive-guard';
import {
  buildSecretNeedles,
  computeTrailingPrefixHoldLen,
  extractLocalServiceUrls,
  extractTailLines,
  isTerminalStalled,
  sliceUtf8Tail,
  splitUtf8Chunks,
  TERMINAL_STALL_MS,
} from './terminal-service-urls';
import { defineBuiltinTool, parseToolArguments, type BuiltinToolSpec } from './tool-registry';
import { isExternalGroupChannel, isNativeGroupChatRun, isNonOwnerRun, isTrustedOwnerBypass } from './trusted-policy';
import type { Vault } from './vault';
import type { RedactableVaultSecret } from './vault-redactor';

export { detectInteractiveShellOrRepl, extractLocalServiceUrls, isTerminalStalled, TERMINAL_STALL_MS };

export const MAX_ACTIVE_TERMINALS_PER_RUN = 4;
export const MAX_ACTIVE_SERVICES_PER_SESSION = 4;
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
const MAX_STDIN_LINE_BUFFER_CHARS = 4_096;
const HTTP_SCHEME_HINT_RE = /https?:\/\//i;

export const terminalStartSchema = z.strictObject({
  command: z.string().trim().min(1).max(4000).describe('Shell command.'),
  cwd: z.string().trim().min(1).max(4096).optional().describe('Workspace subdir.'),
  allowNetwork: z.boolean().optional().describe('Allow network.'),
  vaultEnv: z
    .union([z.array(z.string()), z.record(z.string(), z.string())])
    .optional()
    .describe('Vault env keys or { ENV_VAR: vaultKey } map.'),
  waitMs: z.number().int().min(0).max(MAX_WAIT_MS).optional().describe('Initial wait ms (0-10000, default 500).'),
  keepAliveAfterRun: z
    .boolean()
    .optional()
    .describe('Keep background service alive after this turn ends until explicitly stopped or session closes.'),
  backgroundService: z.boolean().optional().describe('Alias for keepAliveAfterRun for long-lived local dev servers.'),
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
  approveShell?: (req: ShellApprovalRequest) => Promise<void>;
  principalPolicy?: PrincipalAclPolicy;
  dataRoot?: string;
}

export interface TerminalStartContext extends TerminalBaseContext {
  intent: () => void;
  approveShell: (req: ShellApprovalRequest) => Promise<void>;
  vault?: Vault;
  runSignal?: AbortSignal;
  options?: {
    computerUseEnabled?: boolean;
    beforeExecute?: () => Promise<void>;
    runSignal?: AbortSignal;
  };
}

export interface TerminalExecuteContext extends TerminalStartContext {
  name: string;
}

export interface TerminalChangeEvent {
  terminalId: string;
  botId?: string;
  sessionId?: string;
  reason: 'started' | 'output' | 'exited' | 'stopped';
}

export interface TerminalManagerOptions {
  maxActivePerRun?: number;
  maxActiveServicesPerSession?: number;
  maxTtlMs?: number;
  maxRingBytes?: number;
  maxRingChunks?: number;
  maxReadBytes?: number;
  sigkillGraceMs?: number;
  now?: () => number;
  onChanged?: (event: TerminalChangeEvent) => void;
}

export interface TerminalManager {
  start: (ctx: TerminalStartContext) => Promise<Data>;
  read: (ctx: TerminalBaseContext) => Promise<Data>;
  write: (ctx: TerminalBaseContext) => Promise<Data>;
  stop: (ctx: TerminalBaseContext) => Promise<Data>;
  execute: (ctx: TerminalExecuteContext) => Promise<Data>;
  listForUi: (filter?: { botId?: string; sessionId?: string }) => BackgroundTerminalSummary[];
  readTailForUi: (terminalId: string, maxLines?: number) => BackgroundTerminalTail;
  stopForUi: (terminalId: string) => Promise<{
    terminalId: string;
    stopped: boolean;
    exitCode: number | null;
    signal: NodeJS.Signals | null;
  }>;
  disposeForRun: (runId: string, options?: { force?: boolean }) => void;
  disposeForSession: (sessionId: string) => void;
  disposeForBot: (botId: string) => void;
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
  botId?: string;
  sessionId?: string;
  keepAliveAfterRun: boolean;
  command: string;
  cwd: string;
  realWorkspace: string;
  realCwd: string;
  trackedCwd: string;
  dataRoot?: string;
  runReadFilePaths?: string[];
  ownBotSandboxPath?: string;
  protectedImmutableDirs?: string[];
  sandboxed: boolean;
  sandboxEngine: 'macos-seatbelt' | 'none';
  allowNetwork: boolean;
  computerUseEnabled: boolean;
  requiresWriteApproval: boolean;
  stdinLineBuffer: string;
  startedAt: number;
  lastOutputAt: number;
  serviceUrls: string[];
  lastUrlProbeTail: string;
  urlLinePending: boolean;
  child: ChildProcess;
  running: boolean;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  stopped: boolean;
  spawnError?: Error;
  secrets: RedactableVaultSecret[];
  secretNeedles: string[];
  stdoutPending: string;
  stderrPending: string;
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

export function createTerminalManager(options: TerminalManagerOptions = {}): TerminalManager {
  const maxActivePerRun = options.maxActivePerRun ?? MAX_ACTIVE_TERMINALS_PER_RUN;
  const maxActiveServicesPerSession = options.maxActiveServicesPerSession ?? MAX_ACTIVE_SERVICES_PER_SESSION;
  const maxTtlMs = options.maxTtlMs ?? MAX_TERMINAL_TTL_MS;
  const maxRingBytes = options.maxRingBytes ?? MAX_RING_BYTES;
  const maxRingChunks = options.maxRingChunks ?? MAX_RING_CHUNKS;
  const maxReadBytes = options.maxReadBytes ?? MAX_READ_BYTES;
  const sigkillGraceMs = options.sigkillGraceMs ?? STOP_SIGKILL_GRACE_MS;
  const now = options.now ?? (() => Date.now());
  const maxChunkBytes = Math.max(256, Math.min(16 * 1024, Math.floor(maxRingBytes / 4), maxReadBytes));

  const sessions = new Map<string, TerminalSession>();
  const runAbortHooks = new Map<string, Array<{ signal: AbortSignal; listener: () => void }>>();

  function emitChange(session: TerminalSession, reason: TerminalChangeEvent['reason']): void {
    options.onChanged?.({
      terminalId: session.id,
      botId: session.botId,
      sessionId: session.sessionId,
      reason,
    });
  }

  function refreshServiceUrls(session: TerminalSession): boolean {
    const joined = session.chunks.map((c) => c.text).join('');
    const next = extractLocalServiceUrls(joined);
    if (next.length === session.serviceUrls.length && next.every((url, idx) => url === session.serviceUrls[idx])) {
      return false;
    }
    session.serviceUrls = next;
    return true;
  }

  function assertOwnerNotExternalGroup(
    execution: Execution,
    toolName: string,
    principalPolicy?: PrincipalAclPolicy,
  ): void {
    if (isNonOwnerRun(execution.run, principalPolicy) || isExternalGroupChannel(execution.run)) {
      throw new HostError('TOOL_NOT_AVAILABLE', { toolName });
    }
  }

  function activeCount(runId?: string): number {
    let count = 0;
    for (const session of sessions.values()) {
      if (session.running && (runId === undefined || session.runId === runId)) count += 1;
    }
    return count;
  }

  function notifyWaiters(session: TerminalSession): void {
    for (const wake of [...session.waiters]) wake();
  }

  function pushOutput(session: TerminalSession, stream: 'stdout' | 'stderr', rawText: string, flush = false): void {
    const pending = stream === 'stdout' ? session.stdoutPending : session.stderrPending;
    if (!rawText && (!flush || !pending)) return;
    // Live-redact secrets BEFORE storing chunks in the ring buffer.
    const redacted = redactShellOutput(pending + rawText, session.secrets);
    const holdLen =
      !flush && session.secretNeedles.length > 0 && redacted.length > 0
        ? computeTrailingPrefixHoldLen(redacted, session.secretNeedles)
        : 0;
    const toEmit = holdLen > 0 ? redacted.slice(0, redacted.length - holdLen) : redacted;
    const nextPending = holdLen > 0 ? redacted.slice(redacted.length - holdLen) : '';
    if (stream === 'stdout') session.stdoutPending = nextPending;
    else session.stderrPending = nextPending;
    if (!toEmit) return;
    let evictedAny = false;
    for (const piece of splitUtf8Chunks(toEmit, maxChunkBytes)) {
      const bytes = Buffer.byteLength(piece, 'utf8');
      session.chunks.push({ seq: session.nextSeq++, stream, text: piece, bytes });
      session.totalBytes += bytes;
      while (
        session.chunks.length > maxRingChunks ||
        (session.totalBytes > maxRingBytes && session.chunks.length > 0)
      ) {
        const evicted = session.chunks.shift();
        if (!evicted) break;
        session.totalBytes -= evicted.bytes;
        session.everDropped = true;
        evictedAny = true;
      }
    }
    session.lastOutputAt = now();
    const probe = session.lastUrlProbeTail + toEmit;
    const hasUrlScheme = HTTP_SCHEME_HINT_RE.test(probe);
    const completesPendingUrlLine = session.urlLinePending;
    if (hasUrlScheme) {
      session.urlLinePending = !toEmit.endsWith('\n') && !toEmit.endsWith('\r');
    } else if (session.urlLinePending && (toEmit.includes('\n') || toEmit.includes('\r'))) {
      session.urlLinePending = false;
    }
    session.lastUrlProbeTail = probe.length > 7 ? probe.slice(-7) : probe;
    const shouldRescanUrls = hasUrlScheme || completesPendingUrlLine || (evictedAny && session.serviceUrls.length > 0);
    const urlsChanged = shouldRescanUrls ? refreshServiceUrls(session) : false;
    notifyWaiters(session);
    if (urlsChanged) emitChange(session, 'output');
  }

  function scrubBufferedChunks(session: TerminalSession): void {
    pushOutput(session, 'stdout', '', true);
    pushOutput(session, 'stderr', '', true);
    if (session.chunks.length === 0) return;
    const joined = session.chunks.map((c) => c.text).join('');
    const redacted = redactShellOutput(joined, session.secrets);
    if (redacted === joined) return;
    const lastSeq = session.chunks[session.chunks.length - 1]!.seq;
    const slices = splitUtf8Chunks(redacted, maxChunkBytes);
    const startSeq = Math.max(1, lastSeq - Math.max(1, slices.length) + 1);
    let totalBytes = 0;
    session.chunks = slices.map((piece, i) => {
      const bytes = Buffer.byteLength(piece, 'utf8');
      totalBytes += bytes;
      return { seq: i === slices.length - 1 ? lastSeq : startSeq + i, stream: 'stdout', text: piece, bytes };
    });
    session.totalBytes = totalBytes;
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
    pushOutput(session, 'stdout', trailingStdout, true);
    const trailingStderr = session.stderrDecoder.end();
    pushOutput(session, 'stderr', trailingStderr, true);
    scrubBufferedChunks(session);

    // Wipe retained secret references only AFTER flushing and full-buffer redaction.
    session.secrets.length = 0;
    session.secretNeedles = [];
    refreshServiceUrls(session);
    notifyWaiters(session);
    emitChange(session, session.stopped ? 'stopped' : 'exited');
    pruneExitedForRun(session.runId);
  }

  function pruneExitedForRun(runId: string): void {
    const exited = [...sessions.values()].filter((s) => s.runId === runId && !s.running);
    if (exited.length <= MAX_RETAINED_EXITED_PER_RUN) return;
    exited.sort((a, b) => a.startedAt - b.startedAt);
    for (const oldest of exited.slice(0, exited.length - MAX_RETAINED_EXITED_PER_RUN)) sessions.delete(oldest.id);
  }

  function attachRunAbortHook(runId: string, signal: AbortSignal): void {
    const hooks = runAbortHooks.get(runId) ?? [];
    if (hooks.some((entry) => entry.signal === signal)) return;
    const listener = () => disposeForRun(runId);
    signal.addEventListener('abort', listener, { once: true });
    hooks.push({ signal, listener });
    runAbortHooks.set(runId, hooks);
  }

  function detachRunAbortHooks(runId: string): void {
    for (const { signal, listener } of runAbortHooks.get(runId) ?? []) signal.removeEventListener('abort', listener);
    runAbortHooks.delete(runId);
  }

  function getOwnedSession(runId: string, terminalId: string): TerminalSession {
    const session = sessions.get(terminalId);
    if (!session) throw new HostError('NOT_FOUND', { resource: 'terminal', terminalId });
    if (session.runId !== runId) {
      throw new HostError('FORBIDDEN', {
        resource: 'terminal',
        terminalId,
        reason: 'Terminal belongs to another run.',
      });
    }
    return session;
  }

  function readFromSession(session: TerminalSession, cursor: number) {
    const lastSeq = session.nextSeq - 1;
    const dropped =
      session.chunks.length > 0 ? cursor + 1 < session.chunks[0]!.seq : session.everDropped && cursor < lastSeq;
    const eligible = session.chunks.filter((chunk) => chunk.seq > cursor);
    const parts: string[] = [];
    let bytes = 0;
    let included = 0;
    let lastIncludedSeq: number | undefined;
    for (const chunk of eligible) {
      if (included > 0 && bytes + chunk.bytes > maxReadBytes) break;
      parts.push(chunk.text);
      bytes += chunk.bytes;
      included += 1;
      lastIncludedSeq = chunk.seq;
    }
    const nextCursor = lastIncludedSeq !== undefined ? lastIncludedSeq : dropped ? lastSeq : cursor;
    const joined = parts.join('');
    // Secondary pass ensures static token patterns or boundary-spanning secrets while running are scrubbed.
    return {
      output: joined ? redactShellOutput(joined, session.secrets) : '',
      cursor: nextCursor,
      hasMore: eligible.length > included,
      dropped,
    };
  }

  function collectTail(session: TerminalSession): string {
    if (session.chunks.length === 0 && !session.stdoutPending && !session.stderrPending) return '';
    const collected: string[] = [];
    let bytes = 0;
    for (let i = session.chunks.length - 1; i >= 0 && bytes < MAX_STOP_TAIL_BYTES; i -= 1) {
      const chunk = session.chunks[i]!;
      collected.push(chunk.text);
      bytes += chunk.bytes;
    }
    collected.reverse();
    if (session.stdoutPending) collected.push(session.stdoutPending);
    if (session.stderrPending) collected.push(session.stderrPending);
    return sliceUtf8Tail(redactShellOutput(collected.join(''), session.secrets), MAX_STOP_TAIL_BYTES);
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
        if (!session.running || signal.aborted) return finish();
        if (!hasNew()) return;
        if (settleMs <= 0) return finish();
        if (!settleTimer) {
          const delay = Math.min(settleMs, Math.max(0, deadline - Date.now()));
          if (delay <= 0) return finish();
          settleTimer = setTimeout(finish, delay);
          settleTimer.unref();
        }
      };
      session.waiters.add(onUpdate);
      signal.addEventListener('abort', finish, { once: true });
      deadlineTimer = setTimeout(finish, waitMs);
      deadlineTimer.unref();
      onUpdate();
    });
  }

  async function waitForSessionExit(session: TerminalSession, timeoutMs: number): Promise<void> {
    if (!session.running) return;
    await new Promise<void>((resolveWait) => {
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        session.waiters.delete(onUpdate);
        resolveWait();
      };
      const onUpdate = () => {
        if (!session.running) finish();
      };
      session.waiters.add(onUpdate);
      const timer = setTimeout(finish, timeoutMs);
      timer.unref();
      onUpdate();
    });
  }

  function assertActiveCap(runId: string, sessionId?: string, keepAliveAfterRun = false): void {
    if (activeCount(runId) >= maxActivePerRun) {
      throw new HostError('RATE_LIMITED', {
        field: 'terminal',
        limit: maxActivePerRun,
        reason: `At most ${maxActivePerRun} active background terminals are allowed per run.`,
      });
    }
    if (keepAliveAfterRun && sessionId) {
      let serviceCount = 0;
      for (const s of sessions.values()) {
        if (s.running && s.keepAliveAfterRun && s.sessionId === sessionId) serviceCount += 1;
      }
      if (serviceCount >= maxActiveServicesPerSession) {
        throw new HostError('RATE_LIMITED', {
          field: 'terminal',
          limit: maxActiveServicesPerSession,
          reason: `At most ${maxActiveServicesPerSession} active background services are allowed per session.`,
        });
      }
    }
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
    const botId = execution.run.request.executor.kind === 'bot' ? execution.run.request.executor.id : undefined;
    const sessionId = execution.run.request.target.sessionId ?? execution.run.request.target.groupSessionId;
    const keepAliveAfterRun = Boolean((parsed.keepAliveAfterRun || parsed.backgroundService) && sessionId);
    assertActiveCap(runId, sessionId, keepAliveAfterRun);

    const computerUseEnabled =
      startOpts?.computerUseEnabled ?? execution.prepared.metadata?.computerUseEnabled === true;
    const runReadFilePaths = Array.isArray(execution.prepared.metadata?.runReadFilePaths)
      ? (execution.prepared.metadata.runReadFilePaths as string[]).filter((p): p is string => typeof p === 'string')
      : undefined;
    const effectiveRunSignal = ctx.runSignal ?? startOpts?.runSignal ?? execution.signal;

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
      computerUseEnabled,
      access,
    });

    // Bare interactive shells / REPLs can execute arbitrary future stdin commands without
    // per-command start review; treat them as high-risk in `ask` and `workspace_auto` modes,
    // while aligning owner single-user `trusted` (Full access) mode with unsandboxed `run_shell`.
    const interactiveShellBin = detectInteractiveShellOrRepl(preparation.command, preparation.assessment.segments);
    const isInteractiveShell = Boolean(interactiveShellBin);
    if (interactiveShellBin && !preparation.trustedOwnerBypass) {
      const interactiveReason = `Interactive shell or REPL "${interactiveShellBin}" requires explicit approval`;
      preparation.assessment = {
        ...preparation.assessment,
        risk: 'dangerous_blocked',
        catastrophic: true,
        reasons: [...preparation.assessment.reasons, interactiveReason],
        catastrophicReasons: [...preparation.assessment.catastrophicReasons, interactiveReason],
        prefixKey: undefined,
        prefixLabel: undefined,
      };
      preparation.mustApprove = true;
    }

    const { env, resolvedVaultSecrets, scrubInjectedEnv } = await authorizeAndResolveShellEnv({
      preparation,
      execution,
      approveShell,
      vault,
      beforeExecute: startOpts?.beforeExecute,
    });

    if (effectiveRunSignal.aborted || execution.signal.aborted) {
      scrubInjectedEnv();
      resolvedVaultSecrets.length = 0;
      throw new HostError('RUN_CANCELLED');
    }

    try {
      assertActiveCap(runId, sessionId, keepAliveAfterRun);
    } catch (capError) {
      scrubInjectedEnv();
      resolvedVaultSecrets.length = 0;
      throw capError;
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
    const startedAt = now();
    const session: TerminalSession = {
      id: terminalId,
      runId,
      botId,
      sessionId,
      keepAliveAfterRun,
      command: preparation.command,
      cwd: preparation.displayCwd,
      realWorkspace: preparation.realWorkspace,
      realCwd: preparation.realCwd,
      trackedCwd: trackShellCwdAfterPayload(preparation.command, preparation.realCwd),
      dataRoot,
      runReadFilePaths,
      ...(access.ws.ownBotSandboxPath ? { ownBotSandboxPath: access.ws.ownBotSandboxPath } : {}),
      protectedImmutableDirs: [
        ...(access.ws.immutableDirs ?? []),
        ...(access.ws.secondaryWorkspaces ?? []).flatMap((sec) => sec.immutableDirs ?? []),
      ],
      sandboxed: preparation.plan.sandboxed,
      sandboxEngine: preparation.plan.engine,
      allowNetwork: preparation.allowNetwork,
      computerUseEnabled,
      requiresWriteApproval: isInteractiveShell && !preparation.trustedOwnerBypass,
      stdinLineBuffer: '',
      startedAt,
      lastOutputAt: startedAt,
      serviceUrls: [],
      lastUrlProbeTail: '',
      urlLinePending: false,
      child,
      running: true,
      exitCode: null,
      signal: null,
      timedOut: false,
      stopped: false,
      secrets: resolvedVaultSecrets,
      secretNeedles: buildSecretNeedles(resolvedVaultSecrets),
      stdoutPending: '',
      stderrPending: '',
      stdoutDecoder: new StringDecoder('utf8'),
      stderrDecoder: new StringDecoder('utf8'),
      chunks: [],
      totalBytes: 0,
      nextSeq: 1,
      everDropped: false,
      waiters: new Set(),
    };

    sessions.set(terminalId, session);
    attachRunAbortHook(runId, effectiveRunSignal);
    emitChange(session, 'started');

    const ttlTimer = setTimeout(() => {
      session.timedOut = true;
      terminateSessionProcess(session);
    }, maxTtlMs);
    ttlTimer.unref();
    session.ttlTimer = ttlTimer;

    child.stdout?.on('data', (chunk: Buffer) => pushOutput(session, 'stdout', session.stdoutDecoder.write(chunk)));
    child.stderr?.on('data', (chunk: Buffer) => pushOutput(session, 'stderr', session.stderrDecoder.write(chunk)));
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
    child.on('close', (code, sig) => flushAndFinalizeSession(session, code, sig));

    await waitForOutputOrExit(session, 0, parsed.waitMs ?? DEFAULT_START_WAIT_MS, execution.signal, OUTPUT_SETTLE_MS);

    if (effectiveRunSignal.aborted) {
      disposeForRun(runId, { force: true });
      throw new HostError('RUN_CANCELLED');
    }
    if (execution.signal.aborted) throw new HostError('RUN_CANCELLED');
    if (session.spawnError) {
      sessions.delete(terminalId);
      throw new HostError('TOOL_EXECUTION_FAILED', { reason: session.spawnError.message.slice(0, 200) });
    }

    const initial = readFromSession(session, 0);
    return {
      terminalId: session.id,
      running: session.running,
      keepAliveAfterRun: session.keepAliveAfterRun,
      serviceUrls: [...session.serviceUrls],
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
      const terminals = [...sessions.values()]
        .filter((s) => s.runId === runId)
        .sort((a, b) => a.startedAt - b.startedAt)
        .map((s) => ({
          terminalId: s.id,
          command: s.command,
          cwd: s.cwd,
          running: s.running,
          exitCode: s.exitCode,
          signal: s.signal,
          cursor: s.nextSeq - 1,
          startedAt: s.startedAt,
        }));
      return { terminals };
    }
    const session = getOwnedSession(runId, parsed.terminalId);
    const cursor = parsed.cursor ?? 0;
    const waitMs = parsed.waitMs ?? 0;
    if (waitMs > 0 && session.running && session.nextSeq - 1 <= cursor) {
      await waitForOutputOrExit(session, cursor, waitMs, execution.signal, 10);
      if (execution.signal.aborted) throw new HostError('RUN_CANCELLED');
    }
    const snap = readFromSession(session, cursor);
    return {
      terminalId: session.id,
      running: session.running,
      exitCode: session.exitCode,
      signal: session.signal,
      ...snap,
    };
  }

  async function write(ctx: TerminalBaseContext): Promise<Data> {
    const { store, execution, input, intent, approveShell, principalPolicy, dataRoot } = ctx;
    const access = assertShellAccessAndWorkspace(store, execution, TERMINAL_WRITE_SPEC.name, principalPolicy, dataRoot);
    const currentTrustedOwnerBypass = isTrustedOwnerBypass(access.ws.policy, {
      isGroupChannel: access.isGroupChannel,
      nonOwnerRun: access.nonOwner,
      isNativeGroupChat: isNativeGroupChatRun(execution.run),
      allowNonOwnerTrusted: principalPolicy?.capabilities.allowTrustedMode === true,
    });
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

    const effectiveDataRoot = dataRoot ?? session.dataRoot;
    const payloads = session.stdinLineBuffer ? [parsed.data, session.stdinLineBuffer + parsed.data] : [parsed.data];

    assertTerminalPayloadShellGuards(payloads, session.computerUseEnabled);

    // Hard zero-floor invariants across ALL permission tiers (including owner `trusted` mode):
    // terminal stdin may never reference runtime OAuth/ACP tokens, macOS Keychains, or
    // TideHand internal dataRoot when running unsandboxed.
    if (payloads.some((p) => RUNTIME_TOKEN_SHELL_RE.test(p))) {
      throw new HostError('SENSITIVE_PATH_BLOCKED', {
        reason: 'Terminal stdin cannot access protected runtime OAuth or ACP token files.',
      });
    }
    if (payloads.some((p) => shellReferencesKeychain(p, session.trackedCwd))) {
      throw new HostError('SENSITIVE_PATH_BLOCKED', {
        reason: 'Terminal stdin cannot access macOS Keychains.',
      });
    }
    const secondaryReadDirs = session.ownBotSandboxPath ? [session.ownBotSandboxPath] : undefined;
    const refsDataRoot = payloads.some((p) =>
      shellReferencesDataRoot(
        p,
        effectiveDataRoot,
        session.trackedCwd,
        session.realWorkspace,
        session.runReadFilePaths,
        secondaryReadDirs,
      ),
    );
    if (refsDataRoot) {
      throw new HostError('SENSITIVE_PATH_BLOCKED', {
        reason: 'Terminal stdin cannot access TideHand internal data storage or database files.',
      });
    }

    // Assess stdin command risk; require explicit approval (or reject if unapproved) for dangerous,
    // sensitive, project-protected (`.tidehand/` / `immutableDirs`), network-exfil, interactive-shell,
    // or post-downgrade unsandboxed writes.
    // Re-evaluating `currentTrustedOwnerBypass` on every write prevents TOCTOU bypass after a mid-run downgrade.
    const combinedPayload = payloads[payloads.length - 1]!;
    const touchesProjectProtectedPath = matchesProjectProtectedShellPath(
      combinedPayload,
      session.protectedImmutableDirs,
      session.ownBotSandboxPath,
    );
    const writeAssessment =
      combinedPayload.trim().length > 0 ? assessShellCommand(combinedPayload, session.realWorkspace) : undefined;
    const requiresProjectProtectedApproval =
      Boolean(writeAssessment) && touchesProjectProtectedPath && writeAssessment!.risk !== 'safe_readonly';
    if (combinedPayload.trim().length > 0 && (!currentTrustedOwnerBypass || requiresProjectProtectedApproval)) {
      const touchesSensitive = SENSITIVE_SHELL_RE.test(combinedPayload) || refsDataRoot || touchesProjectProtectedPath;
      const networkBlocked = writeAssessment!.hasNetworkIntent === true && !session.allowNetwork;
      const unsandboxedAfterDowngrade = !session.sandboxed && !currentTrustedOwnerBypass;
      if (
        requiresProjectProtectedApproval ||
        writeAssessment!.risk === 'dangerous_blocked' ||
        writeAssessment!.catastrophic ||
        touchesSensitive ||
        networkBlocked ||
        session.requiresWriteApproval ||
        unsandboxedAfterDowngrade
      ) {
        const extraReasons = [
          ...(requiresProjectProtectedApproval
            ? ['Terminal stdin references protected project metadata (.tidehand) or read-only source directory']
            : []),
          ...(refsDataRoot ? ['Terminal stdin references internal TideHand data directory'] : []),
          ...(touchesSensitive && !refsDataRoot && !requiresProjectProtectedApproval
            ? ['Terminal stdin references sensitive credential or system path']
            : []),
          ...(networkBlocked ? ['Terminal stdin attempts network access in offline terminal'] : []),
          ...(session.requiresWriteApproval && !currentTrustedOwnerBypass
            ? ['Interactive shell terminal stdin write requires explicit approval']
            : []),
          ...(unsandboxedAfterDowngrade
            ? ['Unsandboxed background terminal write requires approval under current permission policy']
            : []),
        ];
        if (!approveShell) {
          throw new HostError('TOOL_APPROVAL_REQUIRED', {
            toolName: TERMINAL_WRITE_SPEC.name,
            reason:
              extraReasons[0] ?? writeAssessment!.reasons[0] ?? 'Terminal stdin write requires explicit approval.',
          });
        }
        await approveShell({
          command: combinedPayload.slice(0, 1000),
          cwd: session.cwd,
          sandboxed: session.sandboxed,
          sandboxEngine: session.sandboxEngine,
          allowNetwork: session.allowNetwork,
          vaultEnv: [],
          assessment: {
            ...writeAssessment!,
            risk: 'dangerous_blocked',
            reasons: [...writeAssessment!.reasons, ...extraReasons],
            catastrophicReasons: writeAssessment!.catastrophic
              ? writeAssessment!.catastrophicReasons
              : [...writeAssessment!.catastrophicReasons, ...extraReasons],
            prefixKey: undefined,
            prefixLabel: undefined,
          },
        });
      }
    }

    // Track incomplete line fragments and stateful `cd` targets across consecutive writes.
    session.trackedCwd = trackShellCwdAfterPayload(combinedPayload, session.trackedCwd);
    const nlIdx = Math.max(combinedPayload.lastIndexOf('\n'), combinedPayload.lastIndexOf('\r'));
    session.stdinLineBuffer = (nlIdx >= 0 ? combinedPayload.slice(nlIdx + 1) : combinedPayload).slice(
      -MAX_STDIN_LINE_BUFFER_CHARS,
    );

    intent?.();

    const bytesWritten = Buffer.byteLength(parsed.data, 'utf8');
    await new Promise<void>((resolveWrite, rejectWrite) => {
      let settled = false;
      const done = (err?: Error | null) => {
        if (settled) return;
        settled = true;
        stdin.off('error', done);
        stdin.off('close', onClose);
        if (err)
          rejectWrite(
            new HostError('TOOL_EXECUTION_FAILED', { terminalId: session.id, reason: err.message.slice(0, 200) }),
          );
        else resolveWrite();
      };
      const onClose = () => done();
      stdin.once('error', done);
      stdin.once('close', onClose);
      try {
        if (parsed.eof) stdin.end(parsed.data, 'utf8', () => done());
        else stdin.write(parsed.data, 'utf8', (err) => done(err));
      } catch (error) {
        done(error instanceof Error ? error : new Error('Failed to write to terminal stdin.'));
      }
    });

    return { terminalId: session.id, ok: true, bytesWritten, eof: parsed.eof === true };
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
    scrubBufferedChunks(session);
    const tail = collectTail(session);
    session.secrets.length = 0;
    session.secretNeedles = [];
    return { terminalId: session.id, stopped: true, exitCode: session.exitCode, signal: session.signal, tail };
  }

  async function execute(ctx: TerminalExecuteContext): Promise<Data> {
    if (ctx.name === TERMINAL_START_SPEC.name) return start(ctx);
    if (ctx.name === TERMINAL_READ_SPEC.name) return read(ctx);
    if (ctx.name === TERMINAL_WRITE_SPEC.name) return write(ctx);
    if (ctx.name === TERMINAL_STOP_SPEC.name) return stop(ctx);
    throw new HostError('TOOL_NOT_AVAILABLE', { toolName: ctx.name });
  }

  function teardownSession(id: string, session: TerminalSession): void {
    session.stopped = true;
    if (session.ttlTimer) {
      clearTimeout(session.ttlTimer);
      session.ttlTimer = undefined;
    }
    if (session.running) terminateSessionProcess(session);
    else clearSessionTimers(session);
    session.secrets.length = 0;
    session.secretNeedles = [];
    notifyWaiters(session);
    sessions.delete(id);
    emitChange(session, 'stopped');
  }

  function listForUi(filter?: { botId?: string; sessionId?: string }): BackgroundTerminalSummary[] {
    const current = now();
    const items: BackgroundTerminalSummary[] = [];
    for (const s of sessions.values()) {
      if (filter?.botId && s.botId !== filter.botId) continue;
      if (filter?.sessionId && s.sessionId !== filter.sessionId) continue;
      items.push({
        terminalId: s.id,
        runId: s.runId,
        ...(s.botId ? { botId: s.botId } : {}),
        ...(s.sessionId ? { sessionId: s.sessionId } : {}),
        command: s.command,
        cwd: s.cwd,
        running: s.running,
        keepAliveAfterRun: s.keepAliveAfterRun,
        stalled: isTerminalStalled(s.running, s.lastOutputAt, current),
        exitCode: s.exitCode,
        signal: s.signal,
        startedAt: s.startedAt,
        lastOutputAt: s.lastOutputAt,
        serviceUrls: [...s.serviceUrls],
      });
    }
    return items.sort((a, b) => Number(b.running) - Number(a.running) || b.startedAt - a.startedAt);
  }

  function readTailForUi(terminalId: string, maxLines = 8): BackgroundTerminalTail {
    const session = sessions.get(terminalId);
    if (!session) throw new HostError('NOT_FOUND', { resource: 'terminal', terminalId });
    const tail = collectTail(session);
    const lines = extractTailLines(tail, maxLines);
    return {
      terminalId: session.id,
      command: session.command,
      cwd: session.cwd,
      running: session.running,
      stalled: isTerminalStalled(session.running, session.lastOutputAt, now()),
      exitCode: session.exitCode,
      signal: session.signal,
      startedAt: session.startedAt,
      lastOutputAt: session.lastOutputAt,
      serviceUrls: [...session.serviceUrls],
      tail,
      lines,
    };
  }

  async function stopForUi(terminalId: string) {
    const session = sessions.get(terminalId);
    if (!session) throw new HostError('NOT_FOUND', { resource: 'terminal', terminalId });
    session.stopped = true;
    if (session.running) {
      terminateSessionProcess(session);
      await waitForSessionExit(session, sigkillGraceMs + 500);
    }
    scrubBufferedChunks(session);
    session.secrets.length = 0;
    session.secretNeedles = [];
    emitChange(session, 'stopped');
    return {
      terminalId: session.id,
      stopped: true,
      exitCode: session.exitCode,
      signal: session.signal,
    };
  }

  function disposeForRun(runId: string, disposeOpts?: { force?: boolean }): void {
    detachRunAbortHooks(runId);
    for (const [id, session] of [...sessions.entries()]) {
      if (session.runId !== runId) continue;
      if (!disposeOpts?.force && session.keepAliveAfterRun && session.running) continue;
      teardownSession(id, session);
    }
  }

  function disposeForSession(sessionId: string): void {
    for (const [id, session] of [...sessions.entries()]) {
      if (session.sessionId === sessionId) teardownSession(id, session);
    }
  }

  function disposeForBot(botId: string): void {
    for (const [id, session] of [...sessions.entries()]) {
      if (session.botId === botId) teardownSession(id, session);
    }
  }

  function closeAll(): void {
    for (const runId of [...runAbortHooks.keys()]) detachRunAbortHooks(runId);
    for (const [id, session] of [...sessions.entries()]) teardownSession(id, session);
  }

  return {
    start,
    read,
    write,
    stop,
    execute,
    listForUi,
    readTailForUi,
    stopForUi,
    disposeForRun,
    disposeForSession,
    disposeForBot,
    closeAll,
    activeCount,
  };
}
