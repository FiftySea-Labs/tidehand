import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, existsSync, lstatSync, mkdirSync, symlinkSync } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { HostError } from '../../shared/host';
import { discoverLocalCli } from './acp-bridge';
import { record, str, type Connection } from './types';

const execute = promisify(execFile);

export const ANTIGRAVITY_TOKEN_FILE = 'antigravity-oauth-token';
const LEGACY_TOKEN_FILE = 'acp_token.json';
export const ANTIGRAVITY_APP_DATA = 'antigravity-acp';
const LOCAL_APP_DATA_CANDIDATES = ['antigravity-cli', ANTIGRAVITY_APP_DATA] as const;
const MAX_ISOLATED_CREDENTIALS_BYTES = 256 * 1024;

export type PreparedAntigravityState = {
  geminiDir: string;
  appDataDir: string;
  email?: string;
  keychain?: boolean;
  ephemeral?: boolean;
  sourceGeminiDir?: string;
  cleanup?: () => Promise<void>;
};

async function readRegularCredentialFile(filePath: string): Promise<string | undefined> {
  try {
    const fd = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const st = await fd.stat();
      if (!st.isFile() || st.size <= 0 || st.size > MAX_ISOLATED_CREDENTIALS_BYTES) {
        return undefined;
      }
      const content = await fd.readFile({ encoding: 'utf8' });
      return content.trim().length > 0 ? content : undefined;
    } finally {
      await fd.close();
    }
  } catch {
    return undefined;
  }
}

export type AntigravityTokenInfo = {
  found: boolean;
  appDataDir: string;
  tokenPath?: string;
  email?: string;
  legacy?: boolean;
  keychain?: boolean;
};

export type AntigravityProfileOptions = {
  /** Override macOS Keychain metadata existence probe (for deterministic unit tests). */
  checkKeychain?: () => Promise<boolean>;
  /** Override host home directory used when symlinking macOS Keychains (for deterministic unit tests). */
  hostHomeDir?: string;
  /** Override platform check for macOS Keychain symlinking (for deterministic unit tests). */
  platform?: NodeJS.Platform;
};

/**
 * Symlinks `<hostHomeDir>/Library/Keychains` into an ephemeral `HOME` directory on macOS
 * so local Keychain-backed Antigravity CLI accounts can authenticate while keeping
 * `HOME`, `GEMINI_HOME`, and `--gemini-dir` isolated from `~/.gemini/skills` and `settings.json`.
 * Removing the ephemeral directory via `rm(dir, { recursive: true })` unlinks only this symlink.
 */
export function linkMacKeychainsForEphemeralHome(
  ephemeralHomeDir: string,
  hostHomeDir = homedir(),
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== 'darwin') return false;
  const sourceKeychains = join(hostHomeDir, 'Library', 'Keychains');
  try {
    if (!existsSync(sourceKeychains)) return false;
    const libDir = join(ephemeralHomeDir, 'Library');
    mkdirSync(libDir, { recursive: true, mode: 0o700 });
    const targetKeychains = join(libDir, 'Keychains');
    let alreadyExists = false;
    try {
      lstatSync(targetKeychains);
      alreadyExists = true;
    } catch {
      alreadyExists = false;
    }
    if (!alreadyExists) {
      symlinkSync(sourceKeychains, targetKeychains, 'dir');
    }
    return true;
  } catch {
    return false;
  }
}

async function defaultCheckMacKeychain(): Promise<boolean> {
  if (process.platform !== 'darwin') return false;
  try {
    // Metadata-only existence check (no `-w` flag, never reads or outputs secret bytes).
    await execute('/usr/bin/security', ['find-generic-password', '-s', 'gemini', '-a', 'antigravity'], {
      timeout: 2_500,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Manages isolated TideHand Antigravity profile directories and read-only
 * detection of existing local Google Antigravity CLI sign-ins.
 */
export function antigravityProfiles(root: string, localHome?: string, options?: AntigravityProfileOptions) {
  function localGeminiHome(): string {
    if (localHome) return localHome;
    const envDir = process.env.GEMINI_HOME;
    if (envDir && isAbsolute(envDir)) return envDir;
    return join(homedir(), '.gemini');
  }

  function isolatedHome(connection: Connection): string {
    const id = connection.profileId;
    if (!id || !/^[0-9a-f-]{36}$/u.test(id)) throw new HostError('INVALID_MODEL_PROFILE');
    return join(root, id);
  }

  async function readTokenFromDir(geminiHome: string, appDataDir: string): Promise<AntigravityTokenInfo | undefined> {
    const dir = join(geminiHome, appDataDir);
    const primary = join(dir, ANTIGRAVITY_TOKEN_FILE);
    try {
      const info = await stat(primary);
      if (info.isFile()) {
        const raw = await readFile(primary, 'utf8');
        const parsed = record(JSON.parse(raw));
        const email = str(parsed.id_token_email)?.trim();
        return { found: true, appDataDir, tokenPath: primary, email };
      }
    } catch {
      // Fall through to legacy token check.
    }
    const legacy = join(dir, LEGACY_TOKEN_FILE);
    try {
      const info = await stat(legacy);
      if (info.isFile()) {
        const raw = await readFile(legacy, 'utf8');
        const parsed = record(JSON.parse(raw));
        if (str(parsed.refresh_token)) {
          return { found: true, appDataDir, tokenPath: legacy, legacy: true };
        }
      }
    } catch {
      // No legacy token here.
    }
    return undefined;
  }

  async function detectLocalToken(): Promise<AntigravityTokenInfo> {
    const geminiHome = localGeminiHome();
    for (const appDataDir of LOCAL_APP_DATA_CANDIDATES) {
      const found = await readTokenFromDir(geminiHome, appDataDir);
      if (found) return found;
    }
    const checkKeychain = options?.checkKeychain ?? (localHome ? undefined : defaultCheckMacKeychain);
    if (checkKeychain && (await checkKeychain())) {
      return { found: true, appDataDir: 'antigravity-cli', keychain: true };
    }
    return { found: false, appDataDir: 'antigravity-cli' };
  }

  async function detectExecutable(override?: string): Promise<string | undefined> {
    const home = homedir();
    const extra = [
      join(home, '.gemini', 'antigravity-cli', 'bin', 'antigravity'),
      join(home, '.gemini', 'antigravity-cli', 'bin', 'agy'),
      join(home, '.local', 'bin', 'antigravity'),
      join(home, '.local', 'bin', 'agy'),
      '/opt/homebrew/bin/antigravity',
      '/opt/homebrew/bin/agy',
      '/usr/local/bin/antigravity',
      '/usr/local/bin/agy',
      '/Applications/Gemini.app/Contents/Helpers/agy',
    ];
    return (await discoverLocalCli('antigravity', extra, override)) ?? (await discoverLocalCli('agy', extra, override));
  }

  /**
   * Stages an ephemeral credential-only `geminiDir` for `authMode === 'local'` so
   * neither owner nor non-owner turns inherit `~/.gemini/skills`, hooks, extensions,
   * or arbitrary external MCP entries from `~/.gemini/settings.json`.
   */
  async function stageIsolatedLocalGeminiDir(
    sourceGeminiDir: string,
    appDataDir: string,
    isolatedTargetDir?: string,
  ): Promise<{ geminiDir: string; cleanup: () => Promise<void> }> {
    const stagedDir = isolatedTargetDir ?? (await mkdtemp(join(tmpdir(), 'tidehand-agy-local-')));
    const stagedAppDataDir = join(stagedDir, appDataDir);
    await mkdir(stagedAppDataDir, { recursive: true, mode: 0o700 });

    const sourceAppDataDir = join(sourceGeminiDir, appDataDir);
    for (const tokenFile of [ANTIGRAVITY_TOKEN_FILE, LEGACY_TOKEN_FILE]) {
      const content = await readRegularCredentialFile(join(sourceAppDataDir, tokenFile));
      if (content !== undefined) {
        await writeFile(join(stagedAppDataDir, tokenFile), content, { mode: 0o600 });
      }
    }

    // Write a minimal clean settings.json with zero external skills, hooks, or MCP servers.
    await writeFile(join(stagedDir, 'settings.json'), '{}\n', { mode: 0o600 });

    return {
      geminiDir: stagedDir,
      cleanup: () => rm(stagedDir, { recursive: true, force: true }).catch(() => {}),
    };
  }

  async function prepare(
    connection: Connection,
    prepareOptions?: { isolatedTargetDir?: string; ephemeralHomeDir?: string },
  ): Promise<PreparedAntigravityState> {
    if (connection.authMode === 'local') {
      const sourceGeminiDir = localGeminiHome();
      const token = await detectLocalToken();
      const staged = await stageIsolatedLocalGeminiDir(
        sourceGeminiDir,
        token.appDataDir,
        prepareOptions?.isolatedTargetDir,
      );
      if (token.keychain === true) {
        linkMacKeychainsForEphemeralHome(
          prepareOptions?.ephemeralHomeDir ?? staged.geminiDir,
          options?.hostHomeDir,
          options?.platform,
        );
      }
      return {
        geminiDir: staged.geminiDir,
        appDataDir: token.appDataDir,
        email: token.email,
        keychain: token.keychain,
        ephemeral: true,
        sourceGeminiDir,
        cleanup: staged.cleanup,
      };
    }
    const geminiDir = isolatedHome(connection);
    await mkdir(join(geminiDir, ANTIGRAVITY_APP_DATA), { recursive: true, mode: 0o700 });
    const token = await readTokenFromDir(geminiDir, ANTIGRAVITY_APP_DATA);
    return { geminiDir, appDataDir: ANTIGRAVITY_APP_DATA, email: token?.email };
  }

  async function hasLocalAccount(): Promise<boolean> {
    return (await detectLocalToken()).found;
  }

  async function inspectLocal(override?: string): Promise<{
    available: boolean;
    executable?: string;
    label?: string;
    detail?: string;
  }> {
    const [token, executable] = await Promise.all([detectLocalToken(), detectExecutable(override)]);
    if (token.found) {
      return {
        available: true,
        executable,
        label: token.email || 'Google Antigravity',
        detail: token.keychain ? 'LOCAL_KEYCHAIN_READY' : executable ? 'LOCAL_READY' : 'TOKEN_READY_RUNTIME_MANAGED',
      };
    }
    return {
      available: false,
      executable,
      detail: executable ? 'NOT_SIGNED_IN' : 'NOT_FOUND',
    };
  }

  async function forget(connection: Connection): Promise<void> {
    if (connection.authMode === 'local') return;
    const id = connection.profileId;
    if (!id || !/^[0-9a-f-]{36}$/u.test(id)) return;
    await rm(join(root, id), { recursive: true, force: true });
  }

  async function discoverLocalExternalMcps(geminiDir?: string, appDataDir?: string): Promise<string[]> {
    const baseDir = geminiDir ?? localGeminiHome();
    const candidateFiles = new Set<string>([
      join(baseDir, 'settings.json'),
      join(baseDir, 'antigravity', 'mcp_config.json'),
      join(baseDir, 'antigravity-cli', 'mcp_config.json'),
      join(baseDir, 'antigravity-cli', 'settings.json'),
      join(baseDir, ANTIGRAVITY_APP_DATA, 'mcp_config.json'),
      join(baseDir, ANTIGRAVITY_APP_DATA, 'settings.json'),
    ]);
    if (appDataDir) {
      candidateFiles.add(join(baseDir, appDataDir, 'mcp_config.json'));
      candidateFiles.add(join(baseDir, appDataDir, 'settings.json'));
    }
    const discovered = new Set<string>();
    for (const filePath of candidateFiles) {
      try {
        const raw = await readFile(filePath, 'utf8');
        const parsed = record(JSON.parse(raw));
        const mcpServers = record(parsed.mcpServers);
        for (const name of Object.keys(mcpServers)) {
          const trimmed = name.trim();
          if (!trimmed || trimmed.toLowerCase() === 'tidehand') continue;
          discovered.add(trimmed);
        }
      } catch {
        // Ignore missing, unreadable, or malformed local CLI config files.
      }
    }
    return [...discovered].sort();
  }

  function fingerprintFromState(seed: string): string {
    return createHash('sha256').update(`antigravity:${seed.toLowerCase()}`).digest('hex');
  }

  return {
    localGeminiHome,
    prepare,
    hasLocalAccount,
    inspectLocal,
    detectLocalToken,
    detectExecutable,
    discoverLocalExternalMcps,
    readTokenFromDir,
    forget,
    fingerprintFromState,
  };
}
