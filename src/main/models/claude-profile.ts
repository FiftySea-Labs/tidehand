import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, chmod, copyFile, mkdir, open, readdir, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { HostError } from '../../shared/host';
import { discoverLocalCli } from './acp-bridge';
import { processEnv, type ChildProcesses } from './process';
import { buildModelProxyEnv } from './proxy-env';
import { record, str, type Connection } from './types';

const execute = promisify(execFile);
const MAX_ISOLATED_CREDENTIALS_BYTES = 256 * 1024;
const JSONL_STREAM_CHUNK_BYTES = 256 * 1024;
const MAX_PROJECT_DIRS_SCAN = 256;
const SAFE_CLAUDE_SESSION_ID_RE = /^[A-Za-z0-9._-]{1,128}$/u;

export type ClaudeSessionRepairResult =
  | { status: 'not_found' }
  | { status: 'clean'; filePath: string }
  | {
      status: 'repaired';
      filePath: string;
      backupPath: string;
      removedLines: number;
      danglingToolUseIds: string[];
    }
  | {
      status: 'unrepairable';
      filePath: string;
      danglingToolUseIds: string[];
    }
  | {
      status: 'failed';
      filePath: string;
      backupPath?: string;
      error: string;
    };

async function isRegularNonEmptyFile(filePath: string): Promise<boolean> {
  try {
    const fd = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const st = await fd.stat();
      return st.isFile() && st.size > 0;
    } finally {
      await fd.close();
    }
  } catch {
    return false;
  }
}

async function locateClaudeSessionJsonl(
  configDir: string,
  sessionId: string,
  cwd?: string,
): Promise<string | undefined> {
  if (!SAFE_CLAUDE_SESSION_ID_RE.test(sessionId) || sessionId.includes('..')) return undefined;
  const projectsRoot = join(configDir, 'projects');
  const fileName = `${sessionId}.jsonl`;

  if (cwd) {
    const encodedCwd = cwd.replace(/[^A-Za-z0-9-]/gu, '-');
    const directPath = join(projectsRoot, encodedCwd, fileName);
    if (await isRegularNonEmptyFile(directPath)) return directPath;
  }

  let entries: string[];
  try {
    entries = await readdir(projectsRoot);
  } catch {
    return undefined;
  }
  for (const dirName of entries.slice(0, MAX_PROJECT_DIRS_SCAN)) {
    if (!dirName || dirName === '.' || dirName === '..') continue;
    const candidatePath = join(projectsRoot, dirName, fileName);
    if (await isRegularNonEmptyFile(candidatePath)) return candidatePath;
  }
  return undefined;
}

const sessionRepairLocks = new Map<string, Promise<void>>();

async function withSessionRepairLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
  const previous = sessionRepairLocks.get(filePath) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = previous.then(() => current);
  sessionRepairLocks.set(filePath, chained);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (sessionRepairLocks.get(filePath) === chained) {
      sessionRepairLocks.delete(filePath);
    }
  }
}

function isHumanUserTurnLine(parsed: Record<string, unknown>, message: Record<string, unknown>): boolean {
  const role = str(message.role) ?? str(parsed.type);
  if (role !== 'user') return false;
  const content = message.content;
  if (typeof content === 'string') return content.trim().length > 0;
  if (!Array.isArray(content) || content.length === 0) return false;
  return content.some((rawBlock) => str(record(rawBlock).type) !== 'tool_result');
}

/**
 * Inspects a persisted Claude CLI `.jsonl` transcript in a single streaming pass before
 * resuming or compacting. Tracks exact UTF-8 byte offsets and retains parsed state only
 * for the trailing active human turn so arbitrarily large transcripts never trigger V8
 * string allocation limits or OOM. When an interrupted run leaves trailing orphaned
 * `tool_use` blocks without matching `tool_result` entries (or a truncated trailing JSON
 * line), copies a `.bak` backup and truncates safely in place.
 */
export async function inspectAndRepairClaudeSessionJsonl(params: {
  configDir: string;
  sessionId: string;
  cwd?: string;
}): Promise<ClaudeSessionRepairResult> {
  const filePath = await locateClaudeSessionJsonl(params.configDir, params.sessionId, params.cwd);
  if (!filePath) return { status: 'not_found' };

  return withSessionRepairLock(filePath, async () => {
    let readFd: Awaited<ReturnType<typeof open>>;
    try {
      readFd = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch {
      return { status: 'not_found' };
    }

    const pendingToolUses = new Map<string, { line: number; byteOffset: number; messageId?: string }>();
    const resolvedToolUses = new Map<string, { useLine: number; useByteOffset: number; resultLine: number }>();
    let trailingCorrupt: { line: number; byteOffset: number } | undefined;
    let totalNonBlankLines = 0;
    let lastNonBlankLineIndex = -1;
    let lastNonBlankEndOffset = 0;

    const processLine = (lineIdx: number, lineStartOffset: number, lineEndOffset: number, rawLine: Buffer) => {
      const trimmed = rawLine.toString('utf8').trim();
      if (!trimmed) return;
      totalNonBlankLines += 1;
      lastNonBlankLineIndex = lineIdx;
      lastNonBlankEndOffset = lineEndOffset;

      let value: unknown;
      try {
        value = JSON.parse(trimmed);
      } catch {
        if (trailingCorrupt === undefined) trailingCorrupt = { line: lineIdx, byteOffset: lineStartOffset };
        return;
      }
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        if (trailingCorrupt === undefined) trailingCorrupt = { line: lineIdx, byteOffset: lineStartOffset };
        return;
      }
      trailingCorrupt = undefined;
      const parsed = value as Record<string, unknown>;
      if (parsed.isSidechain === true) return;

      const message = record(parsed.message ?? parsed);
      // Scope dangling tool_use inspection strictly to the trailing non-sidechain active turn
      // so historical cancelled turns and sidechain transcripts are never truncated.
      if (isHumanUserTurnLine(parsed, message)) {
        pendingToolUses.clear();
        resolvedToolUses.clear();
        return;
      }

      const role = str(message.role) ?? str(parsed.type);
      const content = message.content;

      if (role === 'assistant') {
        const messageId = str(message.id);
        let sawToolUse = false;
        if (Array.isArray(content)) {
          for (const rawBlock of content) {
            const block = record(rawBlock);
            if (str(block.type) === 'tool_use') {
              sawToolUse = true;
              const toolId = str(block.id);
              if (toolId && !pendingToolUses.has(toolId)) {
                pendingToolUses.set(toolId, { line: lineIdx, byteOffset: lineStartOffset, messageId });
              }
            }
          }
        }
        // Only clear pending tool_use entries when a genuinely distinct subsequent assistant
        // message (different message.id) emits no tool_use; sibling streaming lines sharing
        // message.id must not clear them.
        if (!sawToolUse) {
          for (const [toolId, entry] of pendingToolUses.entries()) {
            if (Boolean(messageId && entry.messageId && messageId !== entry.messageId)) {
              pendingToolUses.delete(toolId);
            }
          }
        }
        return;
      }

      if (!Array.isArray(content)) return;
      for (const rawBlock of content) {
        const block = record(rawBlock);
        if (str(block.type) === 'tool_result') {
          const toolUseId = str(block.tool_use_id);
          if (toolUseId) {
            const pending = pendingToolUses.get(toolUseId);
            if (pending !== undefined) {
              pendingToolUses.delete(toolUseId);
              resolvedToolUses.set(toolUseId, {
                useLine: pending.line,
                useByteOffset: pending.byteOffset,
                resultLine: lineIdx,
              });
            }
          }
        }
      }
    };

    try {
      const st = await readFd.stat();
      if (!st.isFile() || st.size <= 0) {
        return { status: 'not_found' };
      }

      let lineIdx = 0;
      let lineStartOffset = 0;
      let carryParts: Buffer[] = [];
      let carryLen = 0;

      const stream = readFd.createReadStream({ highWaterMark: JSONL_STREAM_CHUNK_BYTES, autoClose: false });
      for await (const rawChunk of stream) {
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        let pos = 0;
        let nlIdx: number;
        while ((nlIdx = chunk.indexOf(0x0a, pos)) !== -1) {
          const segment = chunk.subarray(pos, nlIdx + 1);
          let lineBuf: Buffer;
          if (carryParts.length > 0) {
            carryParts.push(segment);
            lineBuf = Buffer.concat(carryParts, carryLen + segment.length);
            carryParts = [];
            carryLen = 0;
          } else {
            lineBuf = segment;
          }
          const lineEndOffset = lineStartOffset + lineBuf.length;
          processLine(lineIdx, lineStartOffset, lineEndOffset, lineBuf);
          lineIdx += 1;
          lineStartOffset = lineEndOffset;
          pos = nlIdx + 1;
        }
        if (pos < chunk.length) {
          const tail = Buffer.from(chunk.subarray(pos));
          carryParts.push(tail);
          carryLen += tail.length;
        }
      }
      if (carryParts.length > 0) {
        const finalBuf = carryParts.length === 1 ? carryParts[0]! : Buffer.concat(carryParts, carryLen);
        processLine(lineIdx, lineStartOffset, lineStartOffset + finalBuf.length, finalBuf);
      }
    } catch (error) {
      return {
        status: 'failed',
        filePath,
        error: error instanceof Error ? error.message : String(error),
      };
    } finally {
      await readFd.close().catch(() => {
        // Best-effort close on stream exit.
      });
    }

    if (totalNonBlankLines === 0) return { status: 'clean', filePath };
    if (pendingToolUses.size === 0 && trailingCorrupt === undefined) {
      return { status: 'clean', filePath };
    }

    const effectiveLineCount = lastNonBlankLineIndex + 1;
    let truncateLine = trailingCorrupt ? trailingCorrupt.line : effectiveLineCount;
    let truncateByteOffset = trailingCorrupt ? trailingCorrupt.byteOffset : lastNonBlankEndOffset;
    const danglingIds = new Set<string>(pendingToolUses.keys());
    for (const pending of pendingToolUses.values()) {
      if (pending.line < truncateLine) {
        truncateLine = pending.line;
        truncateByteOffset = pending.byteOffset;
      }
    }
    // Pull truncateLine back if slicing would orphan a resolved tool_use whose tool_result lies after truncateLine.
    let changed = true;
    while (changed) {
      changed = false;
      for (const [toolId, span] of resolvedToolUses.entries()) {
        if (span.resultLine >= truncateLine && span.useLine < truncateLine) {
          truncateLine = span.useLine;
          truncateByteOffset = span.useByteOffset;
          danglingIds.add(toolId);
          changed = true;
        }
      }
    }

    const danglingToolUseIds = [...danglingIds];
    if (truncateLine <= 0 || truncateByteOffset <= 0) {
      return { status: 'unrepairable', filePath, danglingToolUseIds };
    }

    const backupPath = `${filePath}.bak`;
    try {
      await copyFile(filePath, backupPath);
      await chmod(backupPath, 0o600).catch(() => {
        // Best-effort mode restriction on backup file.
      });
      const writeFd = await open(filePath, constants.O_RDWR | constants.O_NOFOLLOW);
      try {
        await writeFd.truncate(truncateByteOffset);
        await writeFd.sync();
      } finally {
        await writeFd.close();
      }
      return {
        status: 'repaired',
        filePath,
        backupPath,
        removedLines: effectiveLineCount - truncateLine,
        danglingToolUseIds,
      };
    } catch (error) {
      // Leave the original file untouched if backup copy or truncation fails.
      return {
        status: 'failed',
        filePath,
        backupPath,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });
}

export type ClaudeLoginStatus = {
  loggedIn: boolean;
  email?: string;
  accountId?: string;
  subscriptionType?: string;
  planDisplayName?: string;
  notSubscription?: boolean;
};

export function claudeProfiles(root: string, localHome?: string) {
  const localConfigDir = () => {
    const envDir = process.env.CLAUDE_CONFIG_DIR;
    if (envDir && isAbsolute(envDir)) return envDir;
    return localHome ?? join(homedir(), '.claude');
  };

  function profileDir(connection: Connection): string {
    if (connection.authMode === 'local') return localConfigDir();
    const id = connection.profileId;
    if (!id || !/^[0-9a-f-]{36}$/u.test(id)) throw new HostError('MODEL_AUTH_REQUIRED');
    return join(root, id);
  }

  async function detectExecutable(override?: string): Promise<string | undefined> {
    const home = homedir();
    return discoverLocalCli(
      'claude',
      [
        join(home, '.claude', 'local', 'claude'),
        join(home, '.local', 'bin', 'claude'),
        '/opt/homebrew/bin/claude',
        '/usr/local/bin/claude',
      ],
      override,
    );
  }

  async function readCliStatus(
    binary: string,
    configDir: string,
    signal?: AbortSignal,
    extraEnv?: Record<string, string>,
    isLocal = false,
  ): Promise<ClaudeLoginStatus> {
    const proxyEnv = await buildModelProxyEnv({ targetUrl: 'https://claude.ai' });
    const realHome = homedir();
    const shouldSetConfigDir =
      !isLocal || Boolean(process.env.CLAUDE_CONFIG_DIR && isAbsolute(process.env.CLAUDE_CONFIG_DIR));
    const env = processEnv(realHome, binary, {
      ...proxyEnv,
      ...(extraEnv ?? {}),
      ...(shouldSetConfigDir ? { CLAUDE_CONFIG_DIR: configDir } : {}),
    });
    try {
      const { stdout } = await execute(binary, ['auth', 'status', '--json'], {
        cwd: realHome,
        env,
        timeout: 8_000,
        signal,
      });
      const parsed = record(JSON.parse(stdout.trim() || '{}'));
      const loggedIn = parsed.loggedIn === true || parsed.authenticated === true;
      const authMethod = str(parsed.authMethod)?.toLowerCase();
      const notSubscription = authMethod === 'api_key' || authMethod === 'apikey';
      return {
        loggedIn: loggedIn && !notSubscription,
        email: str(parsed.email),
        accountId: str(parsed.accountId) ?? str(parsed.orgId),
        subscriptionType: str(parsed.subscriptionType) ?? str(parsed.plan),
        planDisplayName: str(parsed.planDisplayName),
        notSubscription,
      };
    } catch {
      return { loggedIn: false };
    }
  }

  async function inspectLocal(
    override?: string,
    resolveFallbackBinary?: () => Promise<string | undefined>,
  ): Promise<{ available: boolean; executable?: string; label?: string; detail?: string }> {
    const configDir = localConfigDir();
    const binary = (await detectExecutable(override)) ?? (await resolveFallbackBinary?.());
    if (!binary) {
      const hasDir = await access(configDir).then(
        () => true,
        () => false,
      );
      return { available: false, detail: hasDir ? 'CLI_MISSING' : 'NOT_FOUND' };
    }
    const status = await readCliStatus(binary, configDir, undefined, undefined, true);
    if (status.loggedIn) {
      const label =
        [status.email, status.planDisplayName ?? status.subscriptionType].filter(Boolean).join(' · ') || 'Claude Code';
      return { available: true, executable: binary, label };
    }
    return {
      available: false,
      executable: binary,
      detail: status.notSubscription ? 'NOT_SUBSCRIPTION' : 'NOT_SIGNED_IN',
    };
  }

  async function prepare(connection: Connection): Promise<string> {
    const dir = profileDir(connection);
    if (connection.authMode !== 'local') {
      await mkdir(dir, { recursive: true, mode: 0o700 });
    }
    return dir;
  }

  /**
   * Stages an ephemeral, credential-only Claude config directory for non-owner shared runs
   * so Owner's `~/.claude` or subscription profile (projects, history, plugins, CLAUDE.md,
   * settings) is never exposed. Rejects symlinks, non-regular files, and oversized files.
   */
  async function prepareIsolatedConfigDir(
    connection: Connection,
    targetDir: string,
    options?: { readKeychainCredentials?: () => Promise<string | undefined> },
  ): Promise<string> {
    await mkdir(targetDir, { recursive: true, mode: 0o700 });
    const sourceDir = profileDir(connection);
    const credPath = join(sourceDir, '.credentials.json');
    let credentialsRaw: string | undefined;
    try {
      const fd = await open(credPath, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const st = await fd.stat();
        if (st.isFile() && st.size > 0 && st.size <= MAX_ISOLATED_CREDENTIALS_BYTES) {
          const content = await fd.readFile({ encoding: 'utf8' });
          if (content.trim().length > 0) {
            credentialsRaw = content;
          }
        }
      } finally {
        await fd.close();
      }
    } catch {
      // Source .credentials.json absent, symlinked, or unreadable; check local keychain fallback below.
    }
    if (!credentialsRaw && connection.authMode === 'local' && options?.readKeychainCredentials) {
      try {
        const keychainRaw = await options.readKeychainCredentials();
        if (
          keychainRaw &&
          keychainRaw.trim().length > 0 &&
          Buffer.byteLength(keychainRaw, 'utf8') <= MAX_ISOLATED_CREDENTIALS_BYTES
        ) {
          credentialsRaw = keychainRaw;
        }
      } catch {
        // Keychain entry unavailable.
      }
    }
    if (credentialsRaw) {
      await writeFile(join(targetDir, '.credentials.json'), credentialsRaw, { mode: 0o600 });
    }
    return targetDir;
  }

  async function forget(connection: Connection): Promise<void> {
    if (connection.authMode === 'local') return;
    const id = connection.profileId;
    if (!id || !/^[0-9a-f-]{36}$/u.test(id)) return;
    await rm(join(root, id), { recursive: true, force: true });
  }

  function fingerprintFromStatus(status: ClaudeLoginStatus, fallbackSeed: string): string {
    const seed = status.accountId ?? status.email?.toLowerCase() ?? fallbackSeed;
    return createHash('sha256').update(`claude:${seed}`).digest('hex');
  }

  async function startCliLogin(
    processes: ChildProcesses,
    connection: Connection,
    binary: string,
    signal: AbortSignal,
    options?: { onAuthUrl?: (url: string) => void },
  ): Promise<{ ok: boolean; authUrl?: string; reason?: string }> {
    const configDir = await prepare(connection);
    const proxyEnv = await buildModelProxyEnv({ targetUrl: 'https://claude.ai' });
    const realHome = homedir();
    const child = processes.start(
      binary,
      ['auth', 'login', '--claudeai'],
      configDir,
      processEnv(realHome, binary, {
        ...proxyEnv,
        CLAUDE_CONFIG_DIR: configDir,
        DISABLE_AUTOUPDATER: '1',
      }),
    );
    let authUrl: string | undefined;
    const abort = () => {
      child.kill('SIGTERM');
    };
    signal.addEventListener('abort', abort, { once: true });
    try {
      const code = await new Promise<number | null>((resolve, reject) => {
        const scan = (chunk: Buffer | string) => {
          const match = String(chunk).match(/https:\/\/(?:claude\.ai|console\.anthropic\.com)\/[^\s"'<>]+/u);
          if (match && !authUrl) {
            authUrl = match[0];
            options?.onAuthUrl?.(authUrl);
          }
        };
        child.stdout?.on('data', scan);
        child.stderr?.on('data', scan);
        child.once('error', reject);
        child.once('close', (exitCode) => resolve(exitCode));
      });
      if (signal.aborted) return { ok: false, reason: 'MODEL_LOGIN_CANCELLED' };
      return code === 0 ? { ok: true, authUrl } : { ok: false, authUrl, reason: 'MODEL_AUTH_FAILED' };
    } finally {
      signal.removeEventListener('abort', abort);
    }
  }

  return {
    localConfigDir,
    profileDir,
    detectExecutable,
    readCliStatus,
    inspectLocal,
    prepare,
    prepareIsolatedConfigDir,
    forget,
    fingerprintFromStatus,
    startCliLogin,
  };
}
