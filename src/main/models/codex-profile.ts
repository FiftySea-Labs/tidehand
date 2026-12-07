import { execFile } from 'node:child_process';
import {
  copyFile,
  lstat,
  mkdir,
  readFile,
  readdir,
  readlink,
  rm,
  rmdir,
  stat,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { HostError } from '../../shared/host';
import type { Connection } from './types';

const execute = promisify(execFile);

// Persist isolated Codex OAuth tokens inside each profile's CODEX_HOME (`auth.json`)
// instead of macOS Keychain, because TideHand isolates child HOME directories.
const ISOLATED_CODEX_CONFIG = 'cli_auth_credentials_store = "file"\n';

export async function ensureFileCredentialsConfig(configPath: string): Promise<void> {
  const existing = await readFile(configPath, 'utf8').catch(() => '');
  if (/^\s*cli_auth_credentials_store\s*=/mu.test(existing)) return;
  // Prepend at the top of config.toml so the key stays in the TOML root table
  // even when existing user configuration contains `[section]` tables.
  await writeFile(configPath, `${ISOLATED_CODEX_CONFIG}${existing}`, { mode: 0o600 });
}

export function codexProfiles(root: string, localHome?: string) {
  const base =
    localHome ??
    (process.env.CODEX_HOME && isAbsolute(process.env.CODEX_HOME) ? process.env.CODEX_HOME : join(homedir(), '.codex'));
  const localAuth = join(base, 'auth.json');

  async function hasKeychainAccount(): Promise<boolean> {
    if (process.platform !== 'darwin' || localHome) return false;
    try {
      const { stdout } = await execute('/usr/bin/security', ['find-generic-password', '-s', 'Codex Auth', '-w'], {
        timeout: 2_000,
        env: { PATH: '/usr/bin:/bin' },
      });
      return stdout.trim().length > 0;
    } catch {
      return false;
    }
  }

  async function hasLocalAccount() {
    const hasFile = await stat(localAuth).then(
      (info) => info.isFile(),
      () => false,
    );
    if (hasFile) return true;
    return hasKeychainAccount();
  }

  function directory(connection: Connection) {
    if (!connection.profileId || !/^[0-9a-f-]{36}$/u.test(connection.profileId))
      throw new HostError('INVALID_MODEL_PROFILE');
    return join(root, connection.profileId);
  }

  async function prepare(connection: Connection) {
    const profile = directory(connection);
    if (connection.authMode === 'local' && !(await hasLocalAccount()))
      throw new HostError('MODEL_LOCAL_ACCOUNT_MISSING');
    await mkdir(profile, { recursive: true, mode: 0o700 });
    if (connection.authMode === 'local') {
      const hasFile = await stat(localAuth).then(
        (info) => info.isFile(),
        () => false,
      );
      if (hasFile) {
        const link = join(profile, 'auth.json');
        const copyMarker = join(profile, '.auth-copied');
        try {
          const info = await lstat(link);
          if (info.isSymbolicLink()) {
            if ((await readlink(link)) !== localAuth) throw new HostError('MODEL_ACCOUNT_CHANGED');
          } else {
            const isManagedCopy = await stat(copyMarker).then(
              (m) => m.isFile(),
              () => false,
            );
            if (!isManagedCopy) throw new HostError('MODEL_ACCOUNT_CHANGED');
            await copyFile(localAuth, link);
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          try {
            await symlink(localAuth, link, 'file');
          } catch (failure) {
            const code = (failure as NodeJS.ErrnoException).code;
            if (code === 'EPERM' || code === 'EACCES') {
              await copyFile(localAuth, link);
              await writeFile(copyMarker, '1\n', { mode: 0o600 });
            } else if (code !== 'EEXIST' || (await readlink(link)) !== localAuth) {
              throw failure;
            }
          }
        }
      }
    } else {
      await ensureFileCredentialsConfig(join(profile, 'config.toml'));
    }
    return profile;
  }

  async function forget(connection: Connection) {
    if (!connection.profileId) return;
    const profile = directory(connection);
    if (connection.authMode === 'local') {
      const link = join(profile, 'auth.json');
      const copyMarker = join(profile, '.auth-copied');
      const localLink = (await readlink(link).catch(() => undefined)) === localAuth;
      const isManagedCopy = await stat(copyMarker).then(
        (m) => m.isFile(),
        () => false,
      );
      if (localLink || isManagedCopy) await unlink(link).catch(() => {});
      if (isManagedCopy) await unlink(copyMarker).catch(() => {});
      if ((await readdir(profile).catch(() => undefined))?.length === 0) await rmdir(profile).catch(() => {});
      return;
    }
    // Non-local profiles are TideHand-owned UUID directories; remove them completely.
    await rm(profile, { recursive: true, force: true }).catch(() => {});
  }

  return { prepare, forget, hasLocalAccount };
}
