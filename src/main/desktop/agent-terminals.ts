import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { HostError, type Data, type HostResponse } from '../../shared/host';
import type { PtyOpenResult, PtyPushEvent } from '../../shared/terminals';

export const PTY_SCROLLBACK_MAX_BYTES = 256 * 1024;
export const PTY_BATCH_INTERVAL_MS = 16;
export const PTY_SIGKILL_GRACE_MS = 1_000;
const MIN_COLS = 2;
const MAX_COLS = 500;
const MIN_ROWS = 2;
const MAX_ROWS = 200;

export interface PtyProcessLike {
  readonly pid: number;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
  onData(listener: (data: string) => void): { dispose(): void } | void;
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): { dispose(): void } | void;
}

export interface NodePtyModuleLike {
  spawn(
    file: string,
    args: string[],
    options: {
      name?: string;
      cols?: number;
      rows?: number;
      cwd?: string;
      env?: Record<string, string>;
    },
  ): PtyProcessLike;
}

const STRIPPED_ENV_PREFIXES = ['ELECTRON_', 'TMUX', 'ZELLIJ', 'VSCODE_'];
const STRIPPED_ENV_EXACT = new Set(['GIT_ASKPASS']);

/**
 * Produces a clean user-shell environment for the interactive desktop PTY:
 * removes Electron, multiplexer, editor, and askpass variables while injecting
 * standard truecolor terminal metadata.
 */
export function sanitizePtyEnv(baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (STRIPPED_ENV_EXACT.has(key)) continue;
    if (STRIPPED_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) continue;
    out[key] = value;
  }
  out.TERM = 'xterm-256color';
  out.COLORTERM = 'truecolor';
  out.TERM_PROGRAM = 'TideHand';
  return out;
}

/**
 * Slices the trailing `maxBytes` (UTF-8) of `text` without splitting UTF-8
 * multibyte sequences or UTF-16 surrogate pairs.
 */
export function sliceUtf16SafeTail(text: string, maxBytes: number): string {
  if (!text || maxBytes <= 0) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const buf = Buffer.from(text, 'utf8');
  let offset = buf.length - maxBytes;
  // Advance past UTF-8 continuation bytes (10xxxxxx) to land on a clean code-point boundary.
  while (offset < buf.length && (buf[offset]! & 0xc0) === 0x80) {
    offset += 1;
  }
  let sliced = buf.subarray(offset).toString('utf8');
  // Guard against any lone trailing low surrogate at index 0.
  if (sliced.length > 0) {
    const first = sliced.charCodeAt(0);
    if (first >= 0xdc00 && first <= 0xdfff) {
      sliced = sliced.slice(1);
    }
  }
  return sliced;
}

/**
 * Bounded UTF-16-safe ring scrollback buffer (default 256 KiB) for replaying
 * interactive PTY output when the user reopens a workspace terminal drawer.
 */
export class PtyScrollbackRing {
  private readonly maxBytes: number;
  private chunks: Array<{ text: string; bytes: number }> = [];
  private totalBytes = 0;

  constructor(maxBytes = PTY_SCROLLBACK_MAX_BYTES) {
    this.maxBytes = Math.max(64, maxBytes);
  }

  append(text: string): void {
    if (!text) return;
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes >= this.maxBytes) {
      const trimmed = sliceUtf16SafeTail(text, this.maxBytes);
      this.chunks = trimmed ? [{ text: trimmed, bytes: Buffer.byteLength(trimmed, 'utf8') }] : [];
      this.totalBytes = this.chunks[0]?.bytes ?? 0;
      return;
    }
    this.chunks.push({ text, bytes });
    this.totalBytes += bytes;
    while (this.totalBytes > this.maxBytes && this.chunks.length > 0) {
      const overflow = this.totalBytes - this.maxBytes;
      const head = this.chunks[0]!;
      if (head.bytes <= overflow) {
        this.chunks.shift();
        this.totalBytes -= head.bytes;
      } else {
        const keepBytes = head.bytes - overflow;
        const trimmed = sliceUtf16SafeTail(head.text, keepBytes);
        const trimmedBytes = Buffer.byteLength(trimmed, 'utf8');
        this.totalBytes -= head.bytes - trimmedBytes;
        if (trimmed) {
          this.chunks[0] = { text: trimmed, bytes: trimmedBytes };
        } else {
          this.chunks.shift();
        }
        break;
      }
    }
  }

  read(): string {
    return this.chunks.map((c) => c.text).join('');
  }

  byteLength(): number {
    return this.totalBytes;
  }

  clear(): void {
    this.chunks = [];
    this.totalBytes = 0;
  }
}

/**
 * Resolves `spawn-helper` inside `@lydell/node-pty` (including `app.asar.unpacked`
 * in packaged macOS builds) and ensures executable permission bits (`0o755`) are set.
 */
export function ensureSpawnHelperExecutable(options?: {
  platform?: NodeJS.Platform;
  arch?: string;
  candidatePaths?: readonly string[];
}): string[] {
  const platform = options?.platform ?? process.platform;
  if (platform !== 'darwin') return [];
  const arch = options?.arch ?? process.arch;
  const candidates = new Set<string>(options?.candidatePaths ?? []);

  if (candidates.size === 0) {
    const anchor =
      typeof __filename === 'string' && __filename
        ? __filename
        : pathToFileURL(process.argv[1] || `${process.cwd()}/index.js`).href;
    const req = createRequire(anchor);
    const pkgNames = [`@lydell/node-pty-darwin-${arch}/package.json`, '@lydell/node-pty/package.json'];
    for (const pkgName of pkgNames) {
      try {
        const resolvedPkg = req.resolve(pkgName);
        const pkgDir = dirname(resolvedPkg);
        const unpackedDir = pkgDir.replace(/app\.asar([/\\])/u, 'app.asar.unpacked$1');
        for (const base of new Set([pkgDir, unpackedDir])) {
          candidates.add(join(base, 'prebuilds', `darwin-${arch}`, 'spawn-helper'));
          candidates.add(join(base, 'build', 'Release', 'spawn-helper'));
        }
      } catch {
        // Optional platform package may not be installed in all environments.
      }
    }
  }

  const ensured: string[] = [];
  for (const helperPath of candidates) {
    try {
      if (!existsSync(helperPath)) continue;
      const mode = statSync(helperPath).mode;
      if ((mode & 0o111) !== 0o111) {
        chmodSync(helperPath, 0o755);
      }
      ensured.push(helperPath);
    } catch {
      // Best-effort permission repair; spawn will surface any hard OS failure.
    }
  }
  return ensured;
}

function resolveDefaultLoginShell(platform = process.platform, env = process.env): { file: string; args: string[] } {
  if (platform === 'win32') {
    const comspec = env.ComSpec?.trim();
    return { file: comspec || 'powershell.exe', args: [] };
  }
  const preferred = env.SHELL?.trim();
  const shellPath = preferred && existsSync(preferred) ? preferred : platform === 'darwin' ? '/bin/zsh' : '/bin/bash';
  return { file: shellPath, args: ['-l'] };
}

function clampCols(cols?: number): number {
  if (typeof cols !== 'number' || !Number.isFinite(cols)) return 80;
  return Math.max(MIN_COLS, Math.min(MAX_COLS, Math.floor(cols)));
}

function clampRows(rows?: number): number {
  if (typeof rows !== 'number' || !Number.isFinite(rows)) return 24;
  return Math.max(MIN_ROWS, Math.min(MAX_ROWS, Math.floor(rows)));
}

async function defaultLoadNodePty(): Promise<NodePtyModuleLike | null> {
  try {
    const specifier = ['@lydell', 'node-pty'].join('/');
    const mod = (await import(specifier)) as Partial<NodePtyModuleLike> & { default?: Partial<NodePtyModuleLike> };
    const candidate = typeof mod.spawn === 'function' ? mod : mod.default;
    return candidate && typeof candidate.spawn === 'function' ? (candidate as NodePtyModuleLike) : null;
  } catch {
    return null;
  }
}

interface ActivePtySession {
  terminalId: string;
  botId: string;
  cwd: string;
  shell: string;
  cols: number;
  rows: number;
  pty: PtyProcessLike;
  ring: PtyScrollbackRing;
  seq: number;
  pendingChunks: string[];
  flushTimer?: NodeJS.Timeout;
  killTimer?: NodeJS.Timeout;
  exited: boolean;
  disposers: Array<{ dispose(): void }>;
}

export interface DesktopPtyManagerOptions {
  loadNodePty?: () => Promise<NodePtyModuleLike | null>;
  ensureSpawnHelper?: () => void;
  batchIntervalMs?: number;
  sigkillGraceMs?: number;
  scrollbackMaxBytes?: number;
  env?: NodeJS.ProcessEnv;
  onPushEvent?: (event: PtyPushEvent) => void;
}

/**
 * Interactive desktop user PTY terminal manager (strictly isolated from AI tools).
 * Maintains at most one interactive login shell per BOT workspace with lazy
 * creation, 16ms output batching, 256 KiB UTF-16-safe ring scrollback replay,
 * and clean `SIGHUP -> 1s -> SIGKILL` shutdown.
 */
export function createDesktopPtyManager(options: DesktopPtyManagerOptions = {}) {
  const loadNodePty = options.loadNodePty ?? defaultLoadNodePty;
  const batchIntervalMs = options.batchIntervalMs ?? PTY_BATCH_INTERVAL_MS;
  const sigkillGraceMs = options.sigkillGraceMs ?? PTY_SIGKILL_GRACE_MS;
  const scrollbackMaxBytes = options.scrollbackMaxBytes ?? PTY_SCROLLBACK_MAX_BYTES;
  const sessionsByBot = new Map<string, ActivePtySession>();
  const openingByBot = new Map<string, Promise<PtyOpenResult>>();
  const closeGenerationByBot = new Map<string, number>();
  let globalCloseGeneration = 0;
  let helperChecked = false;

  function currentCloseGen(botId: string): number {
    return (closeGenerationByBot.get(botId) ?? 0) + globalCloseGeneration;
  }

  function reuseSession(existing: ActivePtySession, cols: number, rows: number): PtyOpenResult {
    flushBatch(existing);
    if (existing.cols !== cols || existing.rows !== rows) {
      existing.cols = cols;
      existing.rows = rows;
      try {
        existing.pty.resize(cols, rows);
      } catch {
        // Ignore resize errors on closing PTYs.
      }
    }
    return {
      terminalId: existing.terminalId,
      botId: existing.botId,
      cwd: existing.cwd,
      shell: existing.shell,
      cols: existing.cols,
      rows: existing.rows,
      seq: existing.seq,
      scrollback: existing.ring.read(),
      reused: true,
    };
  }

  function flushBatch(session: ActivePtySession): void {
    if (session.flushTimer) {
      clearTimeout(session.flushTimer);
      session.flushTimer = undefined;
    }
    if (session.pendingChunks.length === 0) return;
    const data = session.pendingChunks.join('');
    session.pendingChunks = [];
    session.ring.append(data);
    session.seq += 1;
    options.onPushEvent?.({
      kind: 'data',
      terminalId: session.terminalId,
      botId: session.botId,
      seq: session.seq,
      data,
    });
  }

  function scheduleFlush(session: ActivePtySession): void {
    if (session.flushTimer) return;
    if (batchIntervalMs <= 0) {
      flushBatch(session);
      return;
    }
    session.flushTimer = setTimeout(() => {
      session.flushTimer = undefined;
      flushBatch(session);
    }, batchIntervalMs);
    session.flushTimer.unref?.();
  }

  function terminateSession(session: ActivePtySession, forceKill = false): void {
    flushBatch(session);
    if (session.killTimer) {
      clearTimeout(session.killTimer);
      session.killTimer = undefined;
    }
    if (session.exited) return;
    try {
      session.pty.kill(forceKill ? 'SIGKILL' : 'SIGHUP');
    } catch {
      // Ignore errors when PTY already exited.
    }
    if (!forceKill && !session.exited) {
      session.killTimer = setTimeout(() => {
        session.killTimer = undefined;
        if (!session.exited) {
          try {
            session.pty.kill('SIGKILL');
          } catch {
            // Ignore errors if PTY exited right before SIGKILL.
          }
        }
      }, sigkillGraceMs);
      session.killTimer.unref?.();
    }
  }

  function resolveCwd(requestedCwd?: string): string {
    if (requestedCwd && requestedCwd.trim()) {
      const resolved = resolve(requestedCwd.trim());
      if (existsSync(resolved)) {
        try {
          if (statSync(resolved).isDirectory()) return resolved;
        } catch {
          // Fall back to home directory when stat fails.
        }
      }
    }
    return homedir();
  }

  async function open(params: { botId: string; cwd?: string; cols?: number; rows?: number }): Promise<PtyOpenResult> {
    const botId = params.botId.trim();
    if (!botId) throw new HostError('INVALID_FIELD', { field: 'botId' });
    const cols = clampCols(params.cols);
    const rows = clampRows(params.rows);

    const existing = sessionsByBot.get(botId);
    if (existing && !existing.exited) {
      return reuseSession(existing, cols, rows);
    }

    const inFlight = openingByBot.get(botId);
    if (inFlight) {
      await inFlight;
      const opened = sessionsByBot.get(botId);
      if (opened && !opened.exited) {
        return reuseSession(opened, cols, rows);
      }
      throw new HostError('TERMINAL_PTY_CLOSED', { botId });
    }

    const openGen = currentCloseGen(botId);
    const openPromise = (async (): Promise<PtyOpenResult> => {
      const ptyMod = await loadNodePty();
      if (currentCloseGen(botId) !== openGen) {
        throw new HostError('TERMINAL_PTY_CLOSED', { botId });
      }
      if (!ptyMod) {
        throw new HostError('TERMINAL_PTY_UNAVAILABLE', {
          reason: 'Interactive PTY backend (@lydell/node-pty) is not available in this runtime.',
        });
      }
      if (!helperChecked) {
        helperChecked = true;
        (options.ensureSpawnHelper ?? (() => ensureSpawnHelperExecutable()))();
      }
      if (currentCloseGen(botId) !== openGen) {
        throw new HostError('TERMINAL_PTY_CLOSED', { botId });
      }

      const cwd = resolveCwd(params.cwd);
      const shell = resolveDefaultLoginShell(process.platform, options.env ?? process.env);
      const env = sanitizePtyEnv(options.env ?? process.env);

      let proc: PtyProcessLike;
      try {
        proc = ptyMod.spawn(shell.file, shell.args, {
          name: 'xterm-256color',
          cols,
          rows,
          cwd,
          env,
        });
      } catch (error) {
        throw new HostError('TERMINAL_PTY_UNAVAILABLE', {
          reason: error instanceof Error ? error.message.slice(0, 200) : 'Failed to spawn interactive PTY shell.',
        });
      }

      // Guard against close() / closeAll() arriving concurrently during spawn.
      if (currentCloseGen(botId) !== openGen) {
        try {
          proc.kill('SIGKILL');
        } catch {
          // Ignore kill errors if the aborted PTY already exited.
        }
        throw new HostError('TERMINAL_PTY_CLOSED', { botId });
      }

      const session: ActivePtySession = {
        terminalId: `pty_${randomBytes(6).toString('hex')}`,
        botId,
        cwd,
        shell: shell.file,
        cols,
        rows,
        pty: proc,
        ring: new PtyScrollbackRing(scrollbackMaxBytes),
        seq: 0,
        pendingChunks: [],
        exited: false,
        disposers: [],
      };
      sessionsByBot.set(botId, session);

      const dataSub = proc.onData((chunk) => {
        if (session.exited) return;
        session.pendingChunks.push(chunk);
        scheduleFlush(session);
      });
      if (dataSub) session.disposers.push(dataSub);

      const exitSub = proc.onExit(({ exitCode, signal }) => {
        if (session.exited) return;
        flushBatch(session);
        session.exited = true;
        if (session.killTimer) {
          clearTimeout(session.killTimer);
          session.killTimer = undefined;
        }
        for (const d of session.disposers) {
          try {
            d.dispose();
          } catch {
            // Ignore listener disposal errors.
          }
        }
        session.disposers = [];
        if (sessionsByBot.get(botId) === session) {
          sessionsByBot.delete(botId);
        }
        options.onPushEvent?.({
          kind: 'exit',
          terminalId: session.terminalId,
          botId: session.botId,
          exitCode: typeof exitCode === 'number' ? exitCode : null,
          signal: typeof signal === 'number' ? signal : null,
        });
      });
      if (exitSub) session.disposers.push(exitSub);

      return {
        terminalId: session.terminalId,
        botId: session.botId,
        cwd: session.cwd,
        shell: session.shell,
        cols: session.cols,
        rows: session.rows,
        seq: session.seq,
        scrollback: '',
        reused: false,
      };
    })();

    openingByBot.set(botId, openPromise);
    try {
      return await openPromise;
    } finally {
      if (openingByBot.get(botId) === openPromise) {
        openingByBot.delete(botId);
      }
    }
  }

  function write(params: { botId: string; data: string }): { ok: true } {
    const session = sessionsByBot.get(params.botId.trim());
    if (!session || session.exited) {
      throw new HostError('NOT_FOUND', { resource: 'pty', botId: params.botId });
    }
    session.pty.write(params.data);
    return { ok: true };
  }

  function resize(params: { botId: string; cols: number; rows: number }): { ok: true; cols: number; rows: number } {
    const session = sessionsByBot.get(params.botId.trim());
    if (!session || session.exited) {
      return { ok: true, cols: clampCols(params.cols), rows: clampRows(params.rows) };
    }
    const cols = clampCols(params.cols);
    const rows = clampRows(params.rows);
    session.cols = cols;
    session.rows = rows;
    try {
      session.pty.resize(cols, rows);
    } catch {
      // Ignore resize errors if PTY exited concurrently.
    }
    return { ok: true, cols, rows };
  }

  function close(params: { botId: string }): { ok: true; closed: boolean } {
    const botId = params.botId.trim();
    closeGenerationByBot.set(botId, (closeGenerationByBot.get(botId) ?? 0) + 1);
    const hadOpening = openingByBot.delete(botId);
    const session = sessionsByBot.get(botId);
    if (!session) return { ok: true, closed: hadOpening };
    sessionsByBot.delete(botId);
    terminateSession(session, false);
    return { ok: true, closed: true };
  }

  async function reset(params: { botId: string; cwd?: string; cols?: number; rows?: number }): Promise<PtyOpenResult> {
    close({ botId: params.botId });
    return open(params);
  }

  function closeAll(): void {
    globalCloseGeneration += 1;
    openingByBot.clear();
    for (const [botId, session] of [...sessionsByBot.entries()]) {
      sessionsByBot.delete(botId);
      terminateSession(session, false);
    }
  }

  function activeCount(): number {
    return sessionsByBot.size;
  }

  async function handleIpcAction(
    action: string,
    rawInput: unknown,
    resolveBotWorkspaceCwd?: (botId: string) => string | undefined,
  ): Promise<HostResponse | undefined> {
    if (!action.startsWith('pty.')) return undefined;
    const input: Data = rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput) ? (rawInput as Data) : {};
    const botId = typeof input.botId === 'string' ? input.botId.trim() : '';
    try {
      if (action === 'pty.open') {
        const cwd =
          typeof input.cwd === 'string' && input.cwd.trim() ? input.cwd.trim() : resolveBotWorkspaceCwd?.(botId);
        const value = await open({
          botId,
          cwd,
          cols: typeof input.cols === 'number' ? input.cols : undefined,
          rows: typeof input.rows === 'number' ? input.rows : undefined,
        });
        return { ok: true, value };
      }
      if (action === 'pty.write') {
        const data = typeof input.data === 'string' ? input.data : '';
        return { ok: true, value: write({ botId, data }) };
      }
      if (action === 'pty.resize') {
        return {
          ok: true,
          value: resize({
            botId,
            cols: typeof input.cols === 'number' ? input.cols : 80,
            rows: typeof input.rows === 'number' ? input.rows : 24,
          }),
        };
      }
      if (action === 'pty.close') {
        return { ok: true, value: close({ botId }) };
      }
      if (action === 'pty.reset') {
        const cwd =
          typeof input.cwd === 'string' && input.cwd.trim() ? input.cwd.trim() : resolveBotWorkspaceCwd?.(botId);
        const value = await reset({
          botId,
          cwd,
          cols: typeof input.cols === 'number' ? input.cols : undefined,
          rows: typeof input.rows === 'number' ? input.rows : undefined,
        });
        return { ok: true, value };
      }
      return { ok: false, error: { code: 'ACTION_UNAVAILABLE' } };
    } catch (error) {
      if (error instanceof HostError) {
        return { ok: false, error: { code: error.code, details: error.details } };
      }
      return { ok: false, error: { code: 'APPLICATION_ERROR' } };
    }
  }

  return {
    open,
    write,
    resize,
    close,
    reset,
    closeAll,
    activeCount,
    handleIpcAction,
  };
}

export type DesktopPtyManager = ReturnType<typeof createDesktopPtyManager>;
