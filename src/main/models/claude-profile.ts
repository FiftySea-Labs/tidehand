import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, mkdir, open, readdir, rename, rm, writeFile } from 'node:fs/promises';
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
const MAX_SESSION_JSONL_BYTES = 64 * 1024 * 1024;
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

async function readRegularFileLimited(filePath: string, maxBytes: number): Promise<string | undefined> {
  try {
    const fd = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const st = await fd.stat();
      if (!st.isFile() || st.size <= 0 || st.size > maxBytes) return undefined;
      return await fd.readFile({ encoding: 'utf8' });
    } finally {
      await fd.close();
    }
  } catch {
    return undefined;
  }
}

async function locateClaudeSessionJsonl(
  configDir: string,
  sessionId: string,
  cwd?: string,
): Promise<{ filePath: string; raw: string } | undefined> {
  if (!SAFE_CLAUDE_SESSION_ID_RE.test(sessionId) || sessionId.includes('..')) return undefined;
  const projectsRoot = join(configDir, 'projects');
  const fileName = `${sessionId}.jsonl`;

  if (cwd) {
    const encodedCwd = cwd.replace(/[^A-Za-z0-9-]/gu, '-');
    const directPath = join(projectsRoot, encodedCwd, fileName);
    const raw = await readRegularFileLimited(directPath, MAX_SESSION_JSONL_BYTES);
    if (raw !== undefined) return { filePath: directPath, raw };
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
    const raw = await readRegularFileLimited(candidatePath, MAX_SESSION_JSONL_BYTES);
    if (raw !== undefined) return { filePath: candidatePath, raw };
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
 * Inspects a persisted Claude CLI `.jsonl` transcript before resuming or compacting.
 * When an interrupted run leaves trailing orphaned `tool_use` blocks without matching
 * `tool_result` entries in the trailing non-sidechain active turn (or a truncated trailing
 * JSON line), writes a `.bak` backup and atomically repairs the file in place so the warm
 * session KV cache can resume cleanly instead of failing with a refused-session error.
 */
export async function inspectAndRepairClaudeSessionJsonl(params: {
  configDir: string;
  sessionId: string;
  cwd?: string;
}): Promise<ClaudeSessionRepairResult> {
  const located = await locateClaudeSessionJsonl(params.configDir, params.sessionId, params.cwd);
  if (!located) return { status: 'not_found' };

  const { filePath } = located;
  return withSessionRepairLock(filePath, async () => {
    const raw = await readRegularFileLimited(filePath, MAX_SESSION_JSONL_BYTES);
    if (raw === undefined) return { status: 'not_found' };

    const lines = raw.split(/\r?\n/u);
    while (lines.length > 0 && lines[lines.length - 1]!.trim() === '') {
      lines.pop();
    }
    if (lines.length === 0) return { status: 'clean', filePath };

    const parsedLines = new Map<number, Record<string, unknown>>();
    let trailingCorruptStart: number | undefined;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!.trim();
      if (!line) continue;
      try {
        const value = JSON.parse(line);
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
          if (trailingCorruptStart === undefined) trailingCorruptStart = i;
          continue;
        }
        parsedLines.set(i, value as Record<string, unknown>);
        trailingCorruptStart = undefined;
      } catch {
        if (trailingCorruptStart === undefined) trailingCorruptStart = i;
      }
    }

    const effectiveEnd = trailingCorruptStart ?? lines.length;

    // Scope dangling tool_use inspection strictly to the trailing non-sidechain active turn
    // so historical cancelled turns and sidechain transcripts are never truncated.
    let trailingTurnStart = 0;
    for (let i = effectiveEnd - 1; i >= 0; i -= 1) {
      const parsed = parsedLines.get(i);
      if (!parsed || parsed.isSidechain === true) continue;
      const message = record(parsed.message ?? parsed);
      if (isHumanUserTurnLine(parsed, message)) {
        trailingTurnStart = i;
        break;
      }
    }

    const pendingToolUses = new Map<string, { line: number; messageId?: string }>();
    const resolvedToolUses = new Map<string, { useLine: number; resultLine: number }>();
    let sawInterveningHumanUser = false;
    for (let i = trailingTurnStart; i < effectiveEnd; i += 1) {
      const parsed = parsedLines.get(i);
      if (!parsed || parsed.isSidechain === true) continue;
      const message = record(parsed.message ?? parsed);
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
                pendingToolUses.set(toolId, { line: i, messageId });
              }
            }
          }
        }
        // Only clear pending tool_use entries when a genuinely distinct subsequent assistant
        // message (different message.id) or a response after an intervening human user turn
        // emits no tool_use; sibling streaming lines sharing message.id must not clear them.
        if (!sawToolUse) {
          for (const [toolId, entry] of pendingToolUses.entries()) {
            const distinctMessage =
              Boolean(messageId && entry.messageId && messageId !== entry.messageId) || sawInterveningHumanUser;
            if (distinctMessage) {
              pendingToolUses.delete(toolId);
            }
          }
        }
        sawInterveningHumanUser = false;
        continue;
      }

      if (i > trailingTurnStart && isHumanUserTurnLine(parsed, message)) {
        sawInterveningHumanUser = true;
      }

      if (!Array.isArray(content)) continue;
      for (const rawBlock of content) {
        const block = record(rawBlock);
        const blockType = str(block.type);
        if (blockType === 'tool_result') {
          const toolUseId = str(block.tool_use_id);
          if (toolUseId) {
            const pending = pendingToolUses.get(toolUseId);
            if (pending !== undefined) {
              pendingToolUses.delete(toolUseId);
              resolvedToolUses.set(toolUseId, { useLine: pending.line, resultLine: i });
            }
          }
        }
      }
    }

    if (pendingToolUses.size === 0 && trailingCorruptStart === undefined) {
      return { status: 'clean', filePath };
    }

    let truncateAt = trailingCorruptStart ?? lines.length;
    const danglingIds = new Set<string>(pendingToolUses.keys());
    for (const pending of pendingToolUses.values()) {
      if (pending.line < truncateAt) truncateAt = pending.line;
    }
    // Pull truncateAt back if slicing would orphan a resolved tool_use whose tool_result lies after truncateAt.
    let changed = true;
    while (changed) {
      changed = false;
      for (const [toolId, span] of resolvedToolUses.entries()) {
        if (span.resultLine >= truncateAt && span.useLine < truncateAt) {
          truncateAt = span.useLine;
          danglingIds.add(toolId);
          changed = true;
        }
      }
    }

    const danglingToolUseIds = [...danglingIds];
    if (truncateAt <= 0) {
      return { status: 'unrepairable', filePath, danglingToolUseIds };
    }

    const backupPath = `${filePath}.bak`;
    const repairedContent = `${lines.slice(0, truncateAt).join('\n')}\n`;
    const tmpPath = `${filePath}.tmp-${randomUUID()}`;
    let renamed = false;
    try {
      await writeFile(backupPath, raw, { encoding: 'utf8', mode: 0o600 });
      await writeFile(tmpPath, repairedContent, { encoding: 'utf8', mode: 0o600 });
      await rename(tmpPath, filePath);
      renamed = true;
      return {
        status: 'repaired',
        filePath,
        backupPath,
        removedLines: lines.length - truncateAt,
        danglingToolUseIds,
      };
    } catch (error) {
      // Leave the original file untouched if backup/temp write or rename fails;
      // never overwrite the live transcript with a non-atomic writeFile fallback.
      return {
        status: 'failed',
        filePath,
        backupPath,
        error: error instanceof Error ? error.message : String(error),
      };
    } finally {
      if (!renamed) {
        await rm(tmpPath, { force: true }).catch(() => {});
      }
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
