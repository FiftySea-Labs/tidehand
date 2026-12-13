import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { z } from 'zod';
import { HostError, type Data, type Execution, type Store } from '../../shared/host';
import {
  buildDesktopInputShellBlockedDetails,
  detectDesktopInputShellBypass,
} from '../capabilities/desktop-input-guard';
import { limitProcessOutputDrain } from '../models/process';
import { shellReferencesDataRoot } from '../policy/data-root-shell-guard';
import { SENSITIVE_SHELL_RE } from '../policy/sensitive-paths';
import { assessShellCommand, type ShellSegment } from '../policy/shell-guard';
import { unwrapCommand } from '../policy/shell-guard/parser';
import type { PrincipalAclPolicy } from '../remote/acl';
import {
  assertShellAccessAndWorkspace,
  authorizeAndResolveShellEnv,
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
const MAX_REDACTION_CARRY_CHARS = 4_096;
const MAX_STDIN_LINE_BUFFER_CHARS = 4_096;

const toSet = (words: string) => new Set(words.split(' '));
const POSIX_SHELL_BINS = toSet('sh bash zsh dash fish ksh csh tcsh ash');
const WINDOWS_SHELL_BINS = toSet('cmd cmd.exe');
const POWERSHELL_BINS = toSet('powershell powershell.exe pwsh pwsh.exe');
const ALWAYS_REPL_BINS = toSet('irb pry iex ghci');
const POSIX_VALUE_FLAGS = toSet('-o +o --rcfile --init-file');
const PS_EXEC_FLAGS = toSet('-c -command -f -file -e -enc -encodedcommand');

type ReplSpec = {
  interactive: ReadonlySet<string>;
  exec: ReadonlySet<string>;
  valueFlags: ReadonlySet<string>;
  shortInteractive?: string;
  checkModule?: boolean;
};
const REPL_SPECS: Readonly<Record<string, ReplSpec>> = {
  node: {
    interactive: toSet('-i --interactive'),
    exec: toSet('-e --eval -p --print -v --version -h --help'),
    valueFlags: toSet(
      '-r --require --import --loader --experimental-loader --env-file --env-file-if-exists -C --conditions --input-type -e --eval -p --print',
    ),
  },
  python: {
    interactive: toSet('-i'),
    exec: toSet('-c -V --version -h --help'),
    valueFlags: toSet('-c -m -W -X --check-hash-based-pycs'),
    shortInteractive: 'i',
    checkModule: true,
  },
  ruby: {
    interactive: new Set(),
    exec: toSet('-e -v --version -h --help'),
    valueFlags: toSet('-e -I -r -C -E -F -K --encoding'),
  },
  perl: {
    interactive: new Set(),
    exec: toSet('-e -E -v -V --version -h --help'),
    valueFlags: toSet('-e -E -I -M -m -C -x'),
  },
  php: {
    interactive: toSet('-a --interactive'),
    exec: toSet('-r -f -v --version -h --help'),
    valueFlags: toSet('-r -f -d -c -B -R -F -E'),
  },
};

function findPositionalOperand(args: readonly string[], valueFlags: ReadonlySet<string>): string | undefined {
  let raw = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (raw) return arg;
    if (arg === '--') {
      raw = true;
      continue;
    }
    if (arg === '-') return '-';
    if (valueFlags.has(arg)) {
      i += 1;
      continue;
    }
    if (!arg.startsWith('-') && !arg.startsWith('+')) return arg;
  }
  return undefined;
}

/**
 * Detects bare interactive shells and REPLs (including `-i`, `--login` alone,
 * stdin `-`/`-s` modes, and nested `exec`/`-c` wrappers) so `terminal_start`
 * never auto-allows an unconstrained interactive interpreter without approval.
 */
function detectInteractiveSegment(bin: string, args: readonly string[], depth: number): string | undefined {
  const lower = bin.toLowerCase();
  if (lower === 'exec') {
    let idx = 0;
    while (idx < args.length && args[idx]!.startsWith('-') && args[idx]!.length > 1) {
      if (args[idx] === '--') {
        idx += 1;
        break;
      }
      idx += args[idx] === '-a' ? 2 : 1;
    }
    const inner = unwrapCommand(args.slice(idx));
    return inner.bin && depth < 3 ? detectInteractiveSegment(inner.bin, inner.args, depth + 1) : undefined;
  }
  if (POSIX_SHELL_BINS.has(lower)) {
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!;
      if (arg === '--') break;
      if (arg === '-i' || arg === '--interactive' || arg === '-s' || (/^-[A-Za-z]+$/.test(arg) && /[is]/.test(arg)))
        return lower;
      if (arg === '-c' || (/^-[A-Za-z]+$/.test(arg) && arg.includes('c'))) {
        let nextIdx = i + 1;
        while (nextIdx < args.length && (args[nextIdx] === '--' || args[nextIdx] === '-')) nextIdx += 1;
        const inner = args[nextIdx]?.trim();
        return !inner || depth >= 3
          ? lower
          : detectInteractiveShellOrRepl(inner, assessShellCommand(inner).segments, depth + 1);
      }
      if (POSIX_VALUE_FLAGS.has(arg)) i += 1;
    }
    const op = findPositionalOperand(args, POSIX_VALUE_FLAGS);
    return !op || op === '-' ? lower : undefined;
  }
  if (WINDOWS_SHELL_BINS.has(lower)) {
    for (let i = 0; i < args.length; i += 1) {
      const flag = args[i]!.toLowerCase();
      if (flag === '/k') return lower;
      if (flag === '/c') {
        const inner = args
          .slice(i + 1)
          .join(' ')
          .trim();
        return !inner || depth >= 3
          ? lower
          : detectInteractiveShellOrRepl(inner, assessShellCommand(inner).segments, depth + 1);
      }
    }
    return lower;
  }
  if (POWERSHELL_BINS.has(lower)) {
    let hasExec = false;
    for (let i = 0; i < args.length; i += 1) {
      const flag = args[i]!.toLowerCase();
      if (flag === '-noexit') return lower;
      if (PS_EXEC_FLAGS.has(flag)) {
        const next = args[i + 1];
        if (!next || next === '-') return lower;
        hasExec = true;
        if ((flag === '-c' || flag === '-command') && depth < 3) {
          const nested = detectInteractiveShellOrRepl(next, assessShellCommand(next).segments, depth + 1);
          if (nested) return nested;
        }
        i += 1;
      }
    }
    const op = hasExec ? 'ok' : findPositionalOperand(args, new Set());
    return !op || op === '-' ? lower : undefined;
  }
  if (ALWAYS_REPL_BINS.has(lower)) return lower;
  const base = lower.replace(/\.exe$/, '');
  const replKey = base === 'nodejs' ? 'node' : (/^(python|ruby|perl|php)\d*(?:\.\d+)*$/.exec(base)?.[1] ?? base);
  const spec = REPL_SPECS[replKey];
  if (!spec) return undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--') break;
    if (
      spec.interactive.has(arg) ||
      (spec.shortInteractive && /^-[A-Za-z]+$/.test(arg) && arg.includes(spec.shortInteractive))
    )
      return lower;
    if (spec.checkModule && arg === '-m') {
      const mod = args[i + 1]?.trim().toLowerCase();
      return !mod || mod === 'code' ? lower : undefined;
    }
    if (spec.exec.has(arg)) return undefined;
    if (spec.valueFlags.has(arg)) i += 1;
  }
  const op = findPositionalOperand(args, spec.valueFlags);
  return !op || op === '-' ? lower : undefined;
}

export function detectInteractiveShellOrRepl(
  _command: string,
  segments: readonly ShellSegment[],
  depth = 0,
): string | undefined {
  for (const seg of segments) {
    const matched = seg.bin ? detectInteractiveSegment(seg.bin, seg.args, depth) : undefined;
    if (matched) return matched;
  }
  return undefined;
}

function buildSecretNeedles(secrets: readonly RedactableVaultSecret[]): string[] {
  const seen = new Set<string>();
  for (const { value } of secrets) {
    if (!value) continue;
    const trimmed = value.trim();
    if (value.length >= 4) seen.add(value);
    if (trimmed.length >= 4) seen.add(trimmed);
    if (trimmed.length >= 6) {
      try {
        const enc = encodeURIComponent(trimmed);
        if (enc.length >= 6) seen.add(enc);
      } catch {
        // Ignore malformed surrogate sequences.
      }
      const b64 = Buffer.from(trimmed, 'utf8').toString('base64');
      if (b64.length >= 8) seen.add(b64);
    }
  }
  return [...seen];
}

function computeTrailingPrefixHoldLen(text: string, needles: readonly string[]): number {
  let hold = 0;
  const len = text.length;
  for (const needle of needles) {
    const maxK = Math.min(len, needle.length - 1, MAX_REDACTION_CARRY_CHARS);
    if (maxK <= hold) continue;
    const first = needle.charCodeAt(0);
    for (let k = maxK; k > hold; k -= 1) {
      if (text.charCodeAt(len - k) === first && text.endsWith(needle.slice(0, k))) {
        hold = k;
        break;
      }
    }
  }
  if (
    hold > 0 &&
    hold < len &&
    text.charCodeAt(len - hold - 1) >= 0xd800 &&
    text.charCodeAt(len - hold - 1) <= 0xdbff
  ) {
    hold += 1;
  }
  return hold;
}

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
  realWorkspace: string;
  realCwd: string;
  dataRoot?: string;
  runReadFilePaths?: string[];
  sandboxed: boolean;
  sandboxEngine: 'macos-seatbelt' | 'none';
  allowNetwork: boolean;
  computerUseEnabled: boolean;
  requiresWriteApproval: boolean;
  stdinLineBuffer: string;
  startedAt: number;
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

/**
 * Splits a UTF-8 string into pieces each at most `maxBytes` bytes without breaking surrogate pairs.
 */
function splitUtf8Chunks(text: string, maxBytes: number): string[] {
  if (!text) return [];
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return [text];
  const parts: string[] = [];
  let start = 0;
  let bytes = 0;
  for (let i = 0; i < text.length; ) {
    const code = text.charCodeAt(i);
    const isSurrogate =
      code >= 0xd800 &&
      code <= 0xdbff &&
      i + 1 < text.length &&
      text.charCodeAt(i + 1) >= 0xdc00 &&
      text.charCodeAt(i + 1) <= 0xdfff;
    const step = isSurrogate ? 2 : 1;
    const charBytes = isSurrogate ? 4 : code <= 0x7f ? 1 : code <= 0x7ff ? 2 : 3;
    if (bytes + charBytes > maxBytes && i > start) {
      parts.push(text.slice(start, i));
      start = i;
      bytes = 0;
    }
    bytes += charBytes;
    i += step;
  }
  if (start < text.length) parts.push(text.slice(start));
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
      }
    }
    notifyWaiters(session);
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
    notifyWaiters(session);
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

  function assertActiveCap(runId: string): void {
    if (activeCount(runId) >= maxActivePerRun) {
      throw new HostError('RATE_LIMITED', {
        field: 'terminal',
        limit: maxActivePerRun,
        reason: `At most ${maxActivePerRun} active background terminals are allowed per run.`,
      });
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
    assertActiveCap(runId);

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
    // per-command start review; treat them as high-risk and NEVER auto-allow them even in
    // `workspace_auto` or `trusted` mode.
    const interactiveShellBin = detectInteractiveShellOrRepl(preparation.command, preparation.assessment.segments);
    const isInteractiveShell = Boolean(interactiveShellBin);
    if (interactiveShellBin) {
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

    if (activeCount(runId) >= maxActivePerRun) {
      scrubInjectedEnv();
      resolvedVaultSecrets.length = 0;
      assertActiveCap(runId);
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
      realWorkspace: preparation.realWorkspace,
      realCwd: preparation.realCwd,
      dataRoot,
      runReadFilePaths,
      sandboxed: preparation.plan.sandboxed,
      sandboxEngine: preparation.plan.engine,
      allowNetwork: preparation.allowNetwork,
      computerUseEnabled,
      requiresWriteApproval: isInteractiveShell,
      stdinLineBuffer: '',
      startedAt: Date.now(),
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
      disposeForRun(runId);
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
    assertShellAccessAndWorkspace(store, execution, TERMINAL_WRITE_SPEC.name, principalPolicy, dataRoot);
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

    // Enforce desktop-input guard before writing to terminal stdin when computer use is disabled.
    if (!session.computerUseEnabled) {
      for (const payload of payloads) {
        const bypassMatch = detectDesktopInputShellBypass(payload);
        if (bypassMatch)
          throw new HostError('DESKTOP_INPUT_SHELL_BLOCKED', buildDesktopInputShellBlockedDetails(bypassMatch));
      }
    }

    // Hard self-protection invariant: unsandboxed terminal stdin may never reference TideHand dataRoot.
    const refsDataRoot = payloads.some((p) =>
      shellReferencesDataRoot(p, effectiveDataRoot, session.realCwd, session.realWorkspace, session.runReadFilePaths),
    );
    if (!session.sandboxed && refsDataRoot) {
      throw new HostError('SENSITIVE_PATH_BLOCKED', {
        reason: 'Terminal stdin cannot access TideHand internal data storage or database files.',
      });
    }

    // Assess stdin command risk; require explicit approval (or reject if unapproved) for dangerous,
    // sensitive, network-exfil, or interactive-shell writes.
    const combinedPayload = payloads[payloads.length - 1]!;
    if (combinedPayload.trim().length > 0) {
      const writeAssessment = assessShellCommand(combinedPayload, session.realWorkspace);
      const touchesSensitive = SENSITIVE_SHELL_RE.test(combinedPayload) || refsDataRoot;
      const networkBlocked = writeAssessment.hasNetworkIntent === true && !session.allowNetwork;
      if (
        writeAssessment.risk === 'dangerous_blocked' ||
        writeAssessment.catastrophic ||
        touchesSensitive ||
        networkBlocked ||
        session.requiresWriteApproval
      ) {
        const extraReasons = [
          ...(refsDataRoot ? ['Terminal stdin references internal TideHand data directory'] : []),
          ...(touchesSensitive && !refsDataRoot
            ? ['Terminal stdin references sensitive credential or system path']
            : []),
          ...(networkBlocked ? ['Terminal stdin attempts network access in offline terminal'] : []),
          ...(session.requiresWriteApproval
            ? ['Interactive shell terminal stdin write requires explicit approval']
            : []),
        ];
        if (!approveShell) {
          throw new HostError('TOOL_APPROVAL_REQUIRED', {
            toolName: TERMINAL_WRITE_SPEC.name,
            reason: extraReasons[0] ?? writeAssessment.reasons[0] ?? 'Terminal stdin write requires explicit approval.',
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
            ...writeAssessment,
            risk: 'dangerous_blocked',
            reasons: [...writeAssessment.reasons, ...extraReasons],
            catastrophicReasons: writeAssessment.catastrophic
              ? writeAssessment.catastrophicReasons
              : [...writeAssessment.catastrophicReasons, ...extraReasons],
            prefixKey: undefined,
            prefixLabel: undefined,
          },
        });
      }
    }

    // Track incomplete line fragments so chunked stdin payloads cannot split sensitive commands across writes.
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

  function disposeForRun(runId: string): void {
    detachRunAbortHooks(runId);
    for (const [id, session] of [...sessions.entries()]) {
      if (session.runId !== runId) continue;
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
    }
  }

  function closeAll(): void {
    const runIds = new Set<string>([...runAbortHooks.keys(), ...[...sessions.values()].map((s) => s.runId)]);
    for (const runId of runIds) disposeForRun(runId);
  }

  return { start, read, write, stop, execute, disposeForRun, closeAll, activeCount };
}
