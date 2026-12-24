import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { type Data, HostError, type Item, type RunRequest, type Store } from '../../shared/host';
import { redactOutboundText } from '../diagnostics/redact';
import { limitProcessOutputDrain, resolveNodeExecutable } from '../models/process';
import { buildStaticSafeGitArgs } from './git-savepoints';
import { resolveSandboxTempDir, wrapWithProcessSandbox } from './process-sandbox';
import { within } from './skills';
import { isSensitiveWorkspacePath } from './turn-changes';
import { STORE_TABLES } from '../../shared/store-tables';

export type FlowPreRunGuardMode = 'none' | 'workspace_changed' | 'git_dirty' | 'file_exists' | 'check_script';

export type FlowPreRunGuard = {
  mode: FlowPreRunGuardMode;
  path?: string;
  script?: string;
  allowNetwork?: boolean;
  applyOnManual?: boolean;
};

type GuardBaseline = Item & {
  fingerprint: string;
  updatedAt: number;
};

const VALID_MODES = new Set<FlowPreRunGuardMode>([
  'none',
  'workspace_changed',
  'git_dirty',
  'file_exists',
  'check_script',
]);
const CHECK_SCRIPT_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/u;
const MAX_CHECK_SCRIPT_NAME_LENGTH = 128;
const DEFAULT_CHECK_SCRIPT_TIMEOUT_MS = 30_000;
const MAX_CHECK_SCRIPT_TIMEOUT_MS = 60_000;
const MIN_CHECK_SCRIPT_TIMEOUT_MS = 100;
const MAX_CHECK_SCRIPT_STDOUT_BYTES = 64 * 1024;
const MAX_CHECK_SCRIPT_STDERR_BYTES = 16 * 1024;
const MAX_CHECK_SCRIPT_CONTEXT_CHARS = 8_192;
const MAX_CHECK_SCRIPT_REASON_CHARS = 200;
const MAX_CHECK_SCRIPT_DIAGNOSTIC_CHARS = 500;
const NODE_SCRIPT_EXTS = new Set(['.mjs', '.js', '.cjs']);
const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  '.worktree',
  'dist',
  'out',
  '.next',
  '.vite',
  '.turbo',
  'coverage',
]);
const MAX_SCAN_FILES = 400;
const MAX_SCAN_DEPTH = 5;

/**
 * Validates that a checkScript filename is a safe bare filename under `<workspacePath>/scripts/`.
 * Rejects path separators, parent traversals, dot-entries, leading dots, and oversized names.
 */
export function validateCheckScriptName(name: string): string {
  if (typeof name !== 'string') {
    throw new HostError('INVALID_FIELD', { field: 'preRunGuard.script' });
  }
  const trimmed = name.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_CHECK_SCRIPT_NAME_LENGTH ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('..') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    !CHECK_SCRIPT_NAME_RE.test(trimmed)
  ) {
    throw new HostError('INVALID_FIELD', { field: 'preRunGuard.script' });
  }
  return trimmed;
}

/**
 * Strips `check_script` pre-run guards from untrusted imported Flow definitions so
 * imported bundles cannot install or invoke workspace scripts.
 */
export function stripUntrustedCheckScriptGuard(preRunGuard: unknown): { preRunGuard: unknown; warning?: string } {
  if (
    preRunGuard &&
    typeof preRunGuard === 'object' &&
    !Array.isArray(preRunGuard) &&
    (preRunGuard as Record<string, unknown>).mode === 'check_script'
  ) {
    return {
      preRunGuard: undefined,
      warning: 'Stripped check_script preRunGuard from imported Flow for host safety.',
    };
  }
  return { preRunGuard };
}

/**
 * Formats bounded, redacted pre-run check script context/diagnostics for scheduled BOT
 * turn prompts, isolating untrusted script stdout inside an XML data fence.
 */
export function formatCheckScriptPromptBlock(input: Data | undefined): string | undefined {
  if (!input) return undefined;
  const rawContext =
    typeof input.checkScriptContext === 'string'
      ? redactOutboundText(input.checkScriptContext.trim()).slice(0, MAX_CHECK_SCRIPT_CONTEXT_CHARS)
      : '';
  const rawDiagnostic =
    typeof input.checkScriptDiagnostic === 'string'
      ? redactOutboundText(input.checkScriptDiagnostic.trim()).slice(0, MAX_CHECK_SCRIPT_DIAGNOSTIC_CHARS)
      : '';
  if (!rawContext && !rawDiagnostic) return undefined;
  const lines = ['[Pre-run check context]'];
  if (rawContext) {
    const fencedContext = rawContext.replace(
      /<\/untrusted-check-script-context>/gi,
      '&lt;/untrusted-check-script-context&gt;',
    );
    lines.push('<untrusted-check-script-context>', fencedContext, '</untrusted-check-script-context>');
  }
  if (rawDiagnostic) lines.push(`Diagnostic: ${rawDiagnostic}`);
  return lines.join('\n');
}

/**
 * Validates and normalizes declarative F10-safe zero-token pre-run guard settings.
 */
export function normalizePreRunGuard(value: unknown): FlowPreRunGuard | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new HostError('INVALID_FIELD', { field: 'preRunGuard' });
  }
  const raw = value as Record<string, unknown>;
  const mode =
    typeof raw.mode === 'string' && VALID_MODES.has(raw.mode as FlowPreRunGuardMode)
      ? (raw.mode as FlowPreRunGuardMode)
      : undefined;
  if (!mode) throw new HostError('INVALID_FIELD', { field: 'preRunGuard.mode' });
  if (mode === 'none') return { mode: 'none' };

  if (mode === 'check_script') {
    const script = validateCheckScriptName(typeof raw.script === 'string' ? raw.script : '');
    return {
      mode: 'check_script',
      script,
      ...(raw.allowNetwork === true ? { allowNetwork: true } : {}),
      ...(raw.applyOnManual === true ? { applyOnManual: true } : {}),
    };
  }

  let relPath: string | undefined;
  if (mode === 'file_exists') {
    const text = typeof raw.path === 'string' ? raw.path.trim() : '';
    if (!text || text.length > 512 || isAbsolute(text) || text.split(/[\\/]/).includes('..')) {
      throw new HostError('INVALID_FIELD', { field: 'preRunGuard.path' });
    }
    const normalized = text.replace(/\\/g, '/').replace(/^\.\//, '');
    if (!normalized || isSensitiveWorkspacePath(normalized)) {
      throw new HostError('SENSITIVE_PATH_BLOCKED', { field: 'preRunGuard.path' });
    }
    relPath = normalized;
  }

  return {
    mode,
    ...(relPath ? { path: relPath } : {}),
    ...(raw.applyOnManual === true ? { applyOnManual: true } : {}),
  };
}

function runGitReadOnly(cwd: string, args: string[]): string | undefined {
  try {
    return execFileSync('git', [...buildStaticSafeGitArgs(), '-C', cwd, ...args], {
      encoding: 'utf8',
      timeout: 2_000,
      maxBuffer: 2 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return undefined;
  }
}

/**
 * Computes a bounded deterministic fingerprint of a workspace directory.
 * Uses `git rev-parse HEAD` + `git status --porcelain=v1` for Git repos,
 * or bounded file metadata hashing for non-Git directories.
 */
export function computeWorkspaceFingerprint(workspacePath: string): string {
  const realRoot = realpathSync(workspacePath);
  const hash = createHash('sha256');

  const isGit = runGitReadOnly(realRoot, ['rev-parse', '--is-inside-work-tree'])?.trim() === 'true';
  if (isGit) {
    const head = runGitReadOnly(realRoot, ['rev-parse', 'HEAD'])?.trim() ?? 'NO_HEAD';
    const status = runGitReadOnly(realRoot, ['status', '--porcelain=v1', '-uall']) ?? '';
    hash.update('git:').update(head).update('\n').update(status);
    // Also incorporate mtime/size of dirty files so edits to already-modified files advance the fingerprint.
    const dirtyLines = status.split('\n').filter(Boolean).slice(0, 200);
    for (const line of dirtyLines) {
      const rel = line.slice(3).trim();
      if (!rel || isSensitiveWorkspacePath(rel)) continue;
      const full = resolve(realRoot, rel);
      if (!within(realRoot, full) || !existsSync(full)) continue;
      try {
        const st = statSync(full);
        hash.update(`|${rel}:${st.size}:${Math.trunc(st.mtimeMs)}`);
      } catch {
        // Ignore unreadable transient entries.
      }
    }
    return hash.digest('hex');
  }

  const entries: string[] = [];
  function walk(dir: string, depth: number) {
    if (depth > MAX_SCAN_DEPTH || entries.length >= MAX_SCAN_FILES) return;
    let items;
    try {
      items = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    items.sort((a, b) => a.name.localeCompare(b.name));
    for (const item of items) {
      if (entries.length >= MAX_SCAN_FILES) break;
      if (item.isSymbolicLink()) continue;
      if (item.isDirectory()) {
        if (IGNORED_DIRS.has(item.name)) continue;
        walk(join(dir, item.name), depth + 1);
      } else if (item.isFile()) {
        const full = join(dir, item.name);
        const rel = relative(realRoot, full).replace(/\\/g, '/');
        if (isSensitiveWorkspacePath(rel)) continue;
        try {
          const st = statSync(full);
          entries.push(`${rel}:${st.size}:${Math.trunc(st.mtimeMs)}`);
        } catch {
          // Skip transient entries.
        }
      }
    }
  }
  walk(realRoot, 0);
  hash.update('fs:').update(entries.join('\n'));
  return hash.digest('hex');
}

export interface PreRunGuardEvaluation {
  skip: boolean;
  shouldRun?: boolean;
  asyncRequired?: boolean;
  reason?: string;
  fingerprint?: string;
}

/**
 * Evaluates a Flow's declarative zero-token pre-run guard before any model invocation.
 * Static modes run synchronously; `check_script` signals `asyncRequired: true` so
 * callers run the sandboxed script outside SQLite transactions.
 */
export function evaluatePreRunGuard(
  store: Store,
  flowId: string,
  workspacePath: string | undefined,
  guard: FlowPreRunGuard | undefined,
  trigger: RunRequest['trigger'],
): PreRunGuardEvaluation {
  if (!guard || guard.mode === 'none') return { skip: false };
  // Manual runs bypass the guard unless explicitly opted in; trial runs always execute.
  if (trigger === 'schedule_trial') return { skip: false };
  if (trigger === 'flow_manual' && guard.applyOnManual !== true) return { skip: false };
  if (guard.mode === 'check_script') {
    return { skip: false, shouldRun: true, asyncRequired: true };
  }
  if (!workspacePath) return { skip: false };

  let realRoot: string;
  try {
    realRoot = realpathSync(workspacePath);
    if (!statSync(realRoot).isDirectory()) return { skip: false };
  } catch {
    return { skip: false };
  }

  if (guard.mode === 'workspace_changed') {
    const fingerprint = computeWorkspaceFingerprint(realRoot);
    const previous = store.get<GuardBaseline>(STORE_TABLES.flow_guard_state, flowId);
    if (previous?.fingerprint === fingerprint) {
      return {
        skip: true,
        reason: 'Workspace unchanged since last successful run (0 tokens)',
        fingerprint,
      };
    }
    return { skip: false, fingerprint };
  }

  if (guard.mode === 'git_dirty') {
    const status = runGitReadOnly(realRoot, ['status', '--porcelain=v1']);
    if (status === undefined) {
      return { skip: true, reason: 'Workspace is not a Git repository (0 tokens)' };
    }
    if (status.trim().length === 0) {
      return { skip: true, reason: 'Git working tree has no pending changes (0 tokens)' };
    }
    return { skip: false };
  }

  if (guard.mode === 'file_exists' && guard.path) {
    const candidate = resolve(realRoot, guard.path);
    if (!within(realRoot, candidate)) {
      return { skip: true, reason: 'Guard path is outside workspace (0 tokens)' };
    }
    const rel = relative(realRoot, candidate).replace(/\\/g, '/');
    if (isSensitiveWorkspacePath(rel)) {
      return { skip: true, reason: 'Guard path blocked by sensitivity policy (0 tokens)' };
    }
    // Check nearest existing ancestor realpath to prevent symlink traversal probing.
    let probe = existsSync(candidate) ? candidate : dirname(candidate);
    while (!existsSync(probe)) {
      const parent = dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
    try {
      const realProbe = realpathSync(probe);
      if (!within(realRoot, realProbe)) {
        return { skip: true, reason: 'Guard path escapes workspace via symlink (0 tokens)' };
      }
    } catch {
      return { skip: true, reason: `Target path not found: ${guard.path} (0 tokens)` };
    }
    if (!existsSync(candidate)) {
      return { skip: true, reason: `Target file not found: ${guard.path} (0 tokens)` };
    }
    return { skip: false };
  }

  return { skip: false };
}

export function recordGuardBaseline(store: Store, flowId: string, fingerprint: string | undefined): void {
  if (!fingerprint) return;
  store.put<GuardBaseline>(STORE_TABLES.flow_guard_state, {
    id: flowId,
    fingerprint,
    updatedAt: Date.now(),
  });
}

function isPathInside(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function buildCheckScriptEnv(
  workspacePath: string,
  meta: { scheduleId: string; botId: string; scheduledFor?: number },
): NodeJS.ProcessEnv {
  const basePath = process.env.PATH?.trim()
    ? process.env.PATH
    : '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin';
  return {
    PATH: basePath,
    HOME: homedir(),
    TMPDIR: resolveSandboxTempDir(),
    LANG: process.env.LANG || 'en_US.UTF-8',
    TERM: 'dumb',
    PWD: workspacePath,
    CI: '1',
    NO_COLOR: '1',
    TIDEHAND_SCHEDULE_ID: meta.scheduleId,
    TIDEHAND_BOT_ID: meta.botId,
    TIDEHAND_SCHEDULED_FOR: meta.scheduledFor !== undefined ? String(meta.scheduledFor) : '',
  };
}

export type CheckScriptInvocation =
  | { command: string; args: string[]; extraEnv?: Record<string, string> }
  | { runtimeMissing: 'node' };

async function resolveCheckScriptNodeBinary(): Promise<string | undefined> {
  const found = await resolveNodeExecutable();
  if (found) return found;
  if (process.platform === 'win32') {
    const candidates = [
      ...(process.env.PATH?.split(';')
        .filter(Boolean)
        .map((dir) => join(dir.trim(), 'node.exe')) ?? []),
      'C:\\Program Files\\nodejs\\node.exe',
      'C:\\Program Files (x86)\\nodejs\\node.exe',
    ];
    for (const candidate of candidates) {
      try {
        if ((await stat(candidate)).isFile()) return candidate;
      } catch {
        // Continue probing Windows Node.js installation paths.
      }
    }
  }
  return undefined;
}

/**
 * Resolves the Node.js invocation for `.js`/`.mjs`/`.cjs` check scripts safely
 * under packaged Electron (where the `ELECTRON_RUN_AS_NODE` fuse is disabled).
 */
export async function resolveCheckScriptNodeInvocation(
  realScriptPath: string,
  overrides?: {
    isElectron?: boolean;
    defaultApp?: boolean;
    execPath?: string;
    resolveNode?: () => Promise<string | undefined>;
  },
): Promise<CheckScriptInvocation> {
  const isElectron = overrides?.isElectron ?? Boolean(process.versions.electron);
  const defaultApp = overrides?.defaultApp ?? process.defaultApp === true;
  const execPath = overrides?.execPath ?? process.execPath;
  if (!isElectron) {
    return { command: execPath, args: [realScriptPath] };
  }
  const realNode = await (overrides?.resolveNode ?? resolveCheckScriptNodeBinary)();
  if (realNode) {
    return { command: realNode, args: [realScriptPath] };
  }
  if (defaultApp) {
    return { command: execPath, args: [realScriptPath], extraEnv: { ELECTRON_RUN_AS_NODE: '1' } };
  }
  return { runtimeMissing: 'node' };
}

async function resolveCheckScriptInvocation(
  safeScript: string,
  realScriptPath: string,
): Promise<CheckScriptInvocation | undefined> {
  const ext = extname(safeScript).toLowerCase();
  if (NODE_SCRIPT_EXTS.has(ext)) {
    return resolveCheckScriptNodeInvocation(realScriptPath);
  }
  if (process.platform !== 'win32') {
    try {
      await access(realScriptPath, constants.X_OK);
      return { command: realScriptPath, args: [] };
    } catch {
      // Non-executable scripts fall back to standard shell interpreter for `.sh` files.
    }
  }
  if (ext === '.sh') {
    return { command: '/bin/sh', args: [realScriptPath] };
  }
  return undefined;
}

export interface CheckScriptGuardParams {
  workspacePath: string | undefined;
  script: string;
  allowNetwork?: boolean;
  allowShell?: boolean;
  scheduleId: string;
  botId: string;
  scheduledFor?: number;
  dataRoot?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface CheckScriptGuardResult {
  shouldRun: boolean;
  reason?: string;
  context?: string;
  diagnostic?: string;
}

const NODE_STDERR_WARNING_LINE_RE =
  /^(?:\(node:\d+\)\s+(?:\[[^\]]+\]\s+)?(?:\w*Warning|ExperimentalWarning|DeprecationWarning):|\(Use\s+`?node\s+--trace-[^)]+\)?$)/iu;
const STDERR_PRIORITY_ERROR_RE =
  /\b(?:Error|TypeError|SyntaxError|ReferenceError|RangeError|URIError|EvalError|AssertionError|AggregateError|ERR_[A-Z0-9_]+)\b|Cannot find module|\b(?:ENOENT|EACCES|EPERM|ECONNREFUSED|UnhandledPromiseRejection)\b/u;

/**
 * Extracts a concise actionable error summary from `check_script` stderr, skipping
 * leading Node runtime warnings and prioritizing concrete error lines (or falling back
 * to the tail rather than the head so warnings never mask the real failure).
 */
export function extractCheckScriptErrorSummary(rawStderr: string, maxChars = 300): string {
  const trimmed = rawStderr.trim();
  if (!trimmed) return '';
  const lines = trimmed
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const nonWarningLines = lines.filter((line) => !NODE_STDERR_WARNING_LINE_RE.test(line));
  if (nonWarningLines.length === 0) {
    return trimmed.length > maxChars ? trimmed.slice(-maxChars) : trimmed;
  }
  const errorIdx = nonWarningLines.findIndex((line) => STDERR_PRIORITY_ERROR_RE.test(line));
  if (errorIdx >= 0) {
    const focused = nonWarningLines.slice(errorIdx).join('\n');
    return focused.length > maxChars ? focused.slice(0, maxChars) : focused;
  }
  const joined = nonWarningLines.join('\n');
  return joined.length > maxChars ? joined.slice(-maxChars) : joined;
}

/**
 * Executes a zero-token pre-run check script under `<workspacePath>/scripts/<script>` inside
 * the host process sandbox. Fails closed on path traversal or symlink escape (never executes
 * outside `scripts/`), and fails open with a diagnostic note on missing/broken scripts so
 * alerts are never silently dropped.
 */
export async function evaluateCheckScriptGuard(params: CheckScriptGuardParams): Promise<CheckScriptGuardResult> {
  if (params.allowShell === false) {
    return {
      shouldRun: true,
      reason: 'check_script_shell_disabled',
      diagnostic: 'Check script skipped: shell execution is disabled for this BOT (allowShell=false).',
    };
  }

  let safeScript: string;
  try {
    safeScript = validateCheckScriptName(params.script);
  } catch {
    return {
      shouldRun: true,
      reason: 'check_script_invalid_path',
      diagnostic: 'Invalid checkScript filename: must be a bare filename under scripts/.',
    };
  }

  if (!params.workspacePath?.trim()) {
    return {
      shouldRun: true,
      reason: 'check_script_missing_workspace',
      diagnostic: 'Check script skipped: BOT workspacePath is not configured.',
    };
  }

  let realWorkspace: string;
  try {
    realWorkspace = await realpath(params.workspacePath);
    if (!(await stat(realWorkspace)).isDirectory()) {
      return {
        shouldRun: true,
        reason: 'check_script_missing_workspace',
        diagnostic: 'Check script skipped: workspace path is not a directory.',
      };
    }
  } catch {
    return {
      shouldRun: true,
      reason: 'check_script_missing_workspace',
      diagnostic: 'Check script skipped: workspace directory is unavailable.',
    };
  }

  const scriptsDir = join(realWorkspace, 'scripts');
  let realScriptsDir: string;
  try {
    realScriptsDir = await realpath(scriptsDir);
    if (!(await stat(realScriptsDir)).isDirectory()) {
      return {
        shouldRun: true,
        reason: 'check_script_not_found',
        diagnostic: 'Check script directory scripts/ is not a directory.',
      };
    }
  } catch {
    return {
      shouldRun: true,
      reason: 'check_script_not_found',
      diagnostic: `Check script directory scripts/ was not found in workspace.`,
    };
  }

  if (!isPathInside(realWorkspace, realScriptsDir)) {
    return {
      shouldRun: true,
      reason: 'check_script_invalid_path',
      diagnostic: 'Check script blocked: scripts/ directory resolves outside workspace via symlink.',
    };
  }

  const candidatePath = join(realScriptsDir, safeScript);
  let realScriptPath: string;
  try {
    realScriptPath = await realpath(candidatePath);
  } catch {
    return {
      shouldRun: true,
      reason: 'check_script_not_found',
      diagnostic: `Check script "scripts/${safeScript}" was not found.`,
    };
  }

  if (
    realScriptPath === realScriptsDir ||
    !isPathInside(realScriptsDir, realScriptPath) ||
    !isPathInside(realWorkspace, realScriptPath)
  ) {
    return {
      shouldRun: true,
      reason: 'check_script_invalid_path',
      diagnostic: `Check script "scripts/${safeScript}" resolves outside scripts/ via symlink.`,
    };
  }

  try {
    if (!(await stat(realScriptPath)).isFile()) {
      return {
        shouldRun: true,
        reason: 'check_script_invalid_path',
        diagnostic: `Check script "scripts/${safeScript}" is not a regular file.`,
      };
    }
  } catch {
    return {
      shouldRun: true,
      reason: 'check_script_not_found',
      diagnostic: `Check script "scripts/${safeScript}" could not be inspected.`,
    };
  }

  const invocation = await resolveCheckScriptInvocation(safeScript, realScriptPath);
  if (!invocation) {
    return {
      shouldRun: true,
      reason: 'check_script_not_executable',
      diagnostic: `Check script "scripts/${safeScript}" is not executable.`,
    };
  }
  if ('runtimeMissing' in invocation) {
    return {
      shouldRun: true,
      reason: 'check_script_runtime_missing',
      diagnostic: `Check script "scripts/${safeScript}" requires a local Node.js runtime, which was not found on this host.`,
    };
  }

  const plan = wrapWithProcessSandbox(invocation.command, invocation.args, {
    workspacePath: realWorkspace,
    allowNetwork: params.allowNetwork === true,
    dataRoot: params.dataRoot,
  });
  const env = {
    ...buildCheckScriptEnv(realWorkspace, {
      scheduleId: params.scheduleId,
      botId: params.botId,
      scheduledFor: params.scheduledFor,
    }),
    ...(invocation.extraEnv ?? {}),
  };
  const timeoutMs = Math.max(
    MIN_CHECK_SCRIPT_TIMEOUT_MS,
    Math.min(MAX_CHECK_SCRIPT_TIMEOUT_MS, Math.trunc(params.timeoutMs ?? DEFAULT_CHECK_SCRIPT_TIMEOUT_MS)),
  );

  return new Promise<CheckScriptGuardResult>((resolveResult) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(plan.command, plan.args, {
        cwd: realWorkspace,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message.slice(0, 200) : 'Failed to spawn check script.';
      resolveResult({
        shouldRun: true,
        reason: 'check_script_error',
        diagnostic: `Check script "scripts/${safeScript}" failed to start: ${msg}`,
      });
      return;
    }

    limitProcessOutputDrain(child);

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stderrTruncated = false;
    let stdoutOverflow = false;
    let timedOut = false;
    let aborted = false;
    let settled = false;

    const killTree = (sig: NodeJS.Signals) => {
      if (!child.pid) return;
      try {
        if (process.platform !== 'win32') process.kill(-child.pid, sig);
        else child.kill(sig);
      } catch {
        try {
          child.kill(sig);
        } catch {
          // Process already exited.
        }
      }
    };

    const terminate = () => {
      killTree('SIGTERM');
      setTimeout(() => killTree('SIGKILL'), 1500).unref();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, timeoutMs);
    timer.unref();

    const onAbort = () => {
      aborted = true;
      terminate();
    };
    if (params.signal?.aborted) {
      aborted = true;
      terminate();
    } else {
      params.signal?.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutBytes >= MAX_CHECK_SCRIPT_STDOUT_BYTES) {
        stdoutOverflow = true;
        return;
      }
      const remaining = MAX_CHECK_SCRIPT_STDOUT_BYTES - stdoutBytes;
      if (chunk.length > remaining) {
        stdoutChunks.push(chunk.subarray(0, remaining));
        stdoutBytes += remaining;
        stdoutOverflow = true;
      } else {
        stdoutChunks.push(chunk);
        stdoutBytes += chunk.length;
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (chunk.length === 0) return;
      if (chunk.length >= MAX_CHECK_SCRIPT_STDERR_BYTES) {
        if (stderrBytes > 0 || chunk.length > MAX_CHECK_SCRIPT_STDERR_BYTES) {
          stderrTruncated = true;
        }
        stderrChunks.length = 0;
        stderrChunks.push(chunk.subarray(chunk.length - MAX_CHECK_SCRIPT_STDERR_BYTES));
        stderrBytes = MAX_CHECK_SCRIPT_STDERR_BYTES;
        return;
      }
      stderrChunks.push(chunk);
      stderrBytes += chunk.length;
      while (stderrBytes > MAX_CHECK_SCRIPT_STDERR_BYTES && stderrChunks.length > 0) {
        stderrTruncated = true;
        const excess = stderrBytes - MAX_CHECK_SCRIPT_STDERR_BYTES;
        const head = stderrChunks[0]!;
        if (head.length <= excess) {
          stderrChunks.shift();
          stderrBytes -= head.length;
        } else {
          stderrChunks[0] = head.subarray(excess);
          stderrBytes -= excess;
        }
      }
    });

    const cleanup = () => {
      clearTimeout(timer);
      params.signal?.removeEventListener('abort', onAbort);
    };

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveResult({
        shouldRun: true,
        reason: 'check_script_error',
        diagnostic: `Check script "scripts/${safeScript}" process error: ${err.message.slice(0, 200)}`,
      });
    });

    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      cleanup();
      let rawStderr = Buffer.concat(stderrChunks).toString('utf8');
      if (stderrTruncated) {
        const firstNewline = rawStderr.indexOf('\n');
        if (firstNewline >= 0 && firstNewline + 1 < rawStderr.length) {
          rawStderr = rawStderr.slice(firstNewline + 1);
        }
      }
      const stderrText = extractCheckScriptErrorSummary(rawStderr, 300);
      if (timedOut) {
        resolveResult({
          shouldRun: true,
          reason: 'check_script_timeout',
          diagnostic: `Check script "scripts/${safeScript}" timed out after ${timeoutMs}ms.`,
        });
        return;
      }
      if (aborted) {
        resolveResult({
          shouldRun: true,
          reason: 'check_script_aborted',
          diagnostic: `Check script "scripts/${safeScript}" was aborted.`,
        });
        return;
      }
      if (code !== 0 || signal) {
        const suffix = stderrText ? ` (${redactOutboundText(stderrText)})` : '';
        resolveResult({
          shouldRun: true,
          reason: 'check_script_error',
          diagnostic: `Check script "scripts/${safeScript}" exited with ${signal ? `signal ${signal}` : `code ${code}`}${suffix}.`,
        });
        return;
      }
      if (stdoutOverflow) {
        resolveResult({
          shouldRun: true,
          reason: 'check_script_invalid_output',
          diagnostic: `Check script "scripts/${safeScript}" exceeded ${MAX_CHECK_SCRIPT_STDOUT_BYTES}B stdout limit.`,
        });
        return;
      }
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const lines = stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      const lastLine = lines.at(-1);
      if (!lastLine) {
        resolveResult({
          shouldRun: true,
          reason: 'check_script_invalid_output',
          diagnostic: `Check script "scripts/${safeScript}" produced empty stdout.`,
        });
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(lastLine);
      } catch {
        resolveResult({
          shouldRun: true,
          reason: 'check_script_invalid_output',
          diagnostic: `Check script "scripts/${safeScript}" did not emit valid JSON on its final stdout line.`,
        });
        return;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        resolveResult({
          shouldRun: true,
          reason: 'check_script_invalid_output',
          diagnostic: `Check script "scripts/${safeScript}" final stdout JSON must be an object.`,
        });
        return;
      }
      const record = parsed as Record<string, unknown>;
      if (record.wakeAgent === false) {
        const reason =
          typeof record.reason === 'string' && record.reason.trim()
            ? record.reason.trim().slice(0, MAX_CHECK_SCRIPT_REASON_CHARS)
            : 'check_script_skipped';
        resolveResult({ shouldRun: false, reason });
        return;
      }
      if (record.wakeAgent === true) {
        const context =
          typeof record.context === 'string' && record.context.trim()
            ? redactOutboundText(record.context.trim()).slice(0, MAX_CHECK_SCRIPT_CONTEXT_CHARS)
            : undefined;
        resolveResult({ shouldRun: true, ...(context ? { context } : {}) });
        return;
      }
      resolveResult({
        shouldRun: true,
        reason: 'check_script_invalid_output',
        diagnostic: `Check script "scripts/${safeScript}" JSON output missing boolean wakeAgent field.`,
      });
    });
  });
}
