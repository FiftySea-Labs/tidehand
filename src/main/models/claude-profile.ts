import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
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

/**
 * Inspects a persisted Claude CLI `.jsonl` transcript before resuming or compacting.
 * When an interrupted run leaves trailing orphaned `tool_use` blocks without matching
 * `tool_result` entries (or a truncated trailing JSON line), writes a `.bak` backup and
 * repairs the file in place so the warm session KV cache can resume cleanly instead of
 * failing with a refused-session error and cold-rotating.
 */
export async function inspectAndRepairClaudeSessionJsonl(params: {
  configDir: string;
  sessionId: string;
  cwd?: string;
}): Promise<ClaudeSessionRepairResult> {
  const located = await locateClaudeSessionJsonl(params.configDir, params.sessionId, params.cwd);
  if (!located) return { status: 'not_found' };

  const { filePath, raw } = located;
  const lines = raw.split(/\r?\n/u);
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === '') {
    lines.pop();
  }
  if (lines.length === 0) return { status: 'clean', filePath };

  const pendingToolUses = new Map<string, number>();
  let trailingCorruptStart: number | undefined;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.trim();
    if (!line) continue;
    let parsed: Record<string, unknown>;
    try {
      const value = JSON.parse(line);
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        if (trailingCorruptStart === undefined) trailingCorruptStart = i;
        continue;
      }
      parsed = value as Record<string, unknown>;
      trailingCorruptStart = undefined;
    } catch {
      if (trailingCorruptStart === undefined) trailingCorruptStart = i;
      continue;
    }

    const message = record(parsed.message ?? parsed);
    const content = message.content;
    if (!Array.isArray(content)) continue;
    for (const rawBlock of content) {
      const block = record(rawBlock);
      const blockType = str(block.type);
      if (blockType === 'tool_use') {
        const toolId = str(block.id);
        if (toolId && !pendingToolUses.has(toolId)) {
          pendingToolUses.set(toolId, i);
        }
      } else if (blockType === 'tool_result') {
        const toolUseId = str(block.tool_use_id);
        if (toolUseId) {
          pendingToolUses.delete(toolUseId);
        }
      }
    }
  }

  if (pendingToolUses.size === 0 && trailingCorruptStart === undefined) {
    return { status: 'clean', filePath };
  }

  let truncateAt = lines.length;
  for (const lineIdx of pendingToolUses.values()) {
    if (lineIdx < truncateAt) truncateAt = lineIdx;
  }
  if (trailingCorruptStart !== undefined && trailingCorruptStart < truncateAt) {
    truncateAt = trailingCorruptStart;
  }

  const danglingToolUseIds = [...pendingToolUses.keys()];
  if (truncateAt <= 0) {
    return { status: 'unrepairable', filePath, danglingToolUseIds };
  }

  const backupPath = `${filePath}.bak`;
  const repairedContent = `${lines.slice(0, truncateAt).join('\n')}\n`;
  const tmpPath = `${filePath}.repair.${process.pid}.${Date.now()}.tmp`;
  try {
    await writeFile(backupPath, raw, { encoding: 'utf8', mode: 0o600 });
    await writeFile(tmpPath, repairedContent, { encoding: 'utf8', mode: 0o600 });
    await rename(tmpPath, filePath);
    return {
      status: 'repaired',
      filePath,
      backupPath,
      removedLines: lines.length - truncateAt,
      danglingToolUseIds,
    };
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => {});
    // Roll back original transcript from backup if available.
    const backupRaw = await readRegularFileLimited(backupPath, MAX_SESSION_JSONL_BYTES);
    if (backupRaw !== undefined) {
      await writeFile(filePath, backupRaw, { encoding: 'utf8', mode: 0o600 }).catch(() => {});
    }
    return {
      status: 'failed',
      filePath,
      backupPath,
      error: error instanceof Error ? error.message : String(error),
    };
  }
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
