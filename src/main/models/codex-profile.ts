import { lstat, mkdir, readlink, readdir, rm, stat, symlink, unlink, writeFile, rmdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { HostError } from '../../shared/host';
import type { Connection } from './types';

// Persist isolated Codex OAuth tokens inside each profile's CODEX_HOME (`auth.json`)
// instead of macOS Keychain, because TideHand isolates child HOME directories.
const ISOLATED_CODEX_CONFIG = 'cli_auth_credentials_store = "file"\n';

export function codexProfiles(root: string, localHome?: string) {
  const base =
    localHome ??
    (process.env.CODEX_HOME && isAbsolute(process.env.CODEX_HOME) ? process.env.CODEX_HOME : join(homedir(), '.codex'));
  const localAuth = join(base, 'auth.json');

  async function hasLocalAccount() {
    return stat(localAuth).then(
      (info) => info.isFile(),
      () => false,
    );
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
      const link = join(profile, 'auth.json');
      try {
        const info = await lstat(link);
        if (!info.isSymbolicLink() || (await readlink(link)) !== localAuth)
          throw new HostError('MODEL_ACCOUNT_CHANGED');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        try {
          await symlink(localAuth, link, 'file');
        } catch (failure) {
          if ((failure as NodeJS.ErrnoException).code !== 'EEXIST' || (await readlink(link)) !== localAuth)
            throw failure;
        }
      }
    } else {
      await writeFile(join(profile, 'config.toml'), ISOLATED_CODEX_CONFIG, { mode: 0o600 });
    }
    return profile;
  }

  async function forget(connection: Connection) {
    if (!connection.profileId) return;
    const profile = directory(connection);
    if (connection.authMode === 'local') {
      const link = join(profile, 'auth.json');
      const localLink = (await readlink(link).catch(() => undefined)) === localAuth;
      if (localLink) await unlink(link).catch(() => {});
      if ((await readdir(profile).catch(() => undefined))?.length === 0) await rmdir(profile).catch(() => {});
      return;
    }
    // Non-local profiles are TideHand-owned UUID directories; remove them completely.
    await rm(profile, { recursive: true, force: true }).catch(() => {});
  }

  return { prepare, forget, hasLocalAccount };
}
