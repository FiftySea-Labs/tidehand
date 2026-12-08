import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, mkdir, open, rm, writeFile } from 'node:fs/promises';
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
