import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
  scrypt,
  type ScryptOptions,
} from 'node:crypto';
import {
  copyFileSync,
  createReadStream,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, normalize, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pipeline } from 'node:stream/promises';
import * as tar from 'tar';
import type {
  WorkspaceBackupCounts,
  WorkspaceMigrationExportResult,
  WorkspaceMigrationImportResult,
  WorkspaceMigrationInspectResult,
} from '../../shared/diagnostics';
import type { SecretBackend } from '../core/secrets';
import { resolveBotWorkspacesRoot, resolveManagedSkillsRoot, resolveUserAssetsRoot } from '../policy/storage-layout';
import { collectDatabaseEntityCounts } from './backup';
import { getVolumeFreeBytes, resolveDefaultBackupDir } from './backup-location';
import { CURRENT_SCHEMA_VERSION } from './sqlite';

const MIGRATION_FORMAT = 'tidehand-migration-v1';
const MIGRATION_FORMAT_VERSION = 1;
const MIGRATION_AAD = Buffer.from(MIGRATION_FORMAT, 'utf8');
const SCRYPT_N = 16_384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 32;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;
const MIN_SCRYPT_N = 16_384;
const MAX_SCRYPT_N = 65_536;
const MIN_SCRYPT_R = 1;
const MAX_SCRYPT_R = 16;
const MIN_SCRYPT_P = 1;
const MAX_SCRYPT_P = 4;
const MAX_MANIFEST_BYTES = 1024 * 1024; // 1 MiB cap for plaintext outer manifest
const MIN_PASSPHRASE_LENGTH = 8;
const SAFE_UUID_RE = /^[0-9a-f-]{36}$/;

const EXPORTED_DATA_CONFIGS = ['appearance.json', 'telemetry-preferences.json'] as const;
const EXPORTED_SUBDIRS = ['turn-changes', 'browser-screenshots', 'plugins', 'themes'] as const;

/**
 * Machine-bound secrets stored inside `secret_material` that MUST NEVER be exported
 * or imported across machines (prevents dual-host Relay identity collisions & key cloning).
 */
const DEVICE_BOUND_SECRET_EXACT = new Set(['remote-host-identity-seed', 'remote-webhook-seal-privkey']);
const DEVICE_BOUND_SECRET_PREFIXES = [
  'remote-relay-host-token-',
  'remote-relay-register-secret-',
  'remote-client-host-',
] as const;

const REMOTE_SETTINGS_SENSITIVE_KEYS = [
  'hostId',
  'hostSecret',
  'relayToken',
  'relayHostToken',
  'deviceSecret',
  'pairingCode',
  'ownerKey',
  'ownerPublicKey',
  'ownerPrivateKey',
  'ed25519PrivateKey',
  'ed25519PublicKey',
  'registrationProof',
  'machineId',
] as const;

interface MigrationManifest {
  format: typeof MIGRATION_FORMAT;
  formatVersion: number;
  createdAt: number;
  appVersion: string;
  schemaVersion: number;
  encrypted: boolean;
  kdf?: {
    algo: 'scrypt';
    N: number;
    r: number;
    p: number;
    salt: string;
  };
  iv?: string;
  authTag?: string;
  includesSecrets: boolean;
  includesBotWorkspaces: boolean;
  sourceUserAssetsRoot: string;
  sourceDataRoot: string;
  counts: WorkspaceBackupCounts;
  strippedDeviceBindings?: string[];
  payloadFile: 'payload.tar.gz' | 'payload.tar.gz.enc';
  payloadSha256: string;
}

interface PortableSecretEntry {
  id: string;
  value: string;
}

function deriveScryptKeyAsync(
  passphrase: string,
  salt: Buffer,
  keylen: number,
  options: ScryptOptions,
): Promise<Buffer> {
  return new Promise((resolvePromise, reject) => {
    scrypt(passphrase, salt, keylen, options, (err, derivedKey) => {
      if (err) reject(err);
      else resolvePromise(derivedKey);
    });
  });
}

function isPowerOfTwo(n: number): boolean {
  return Number.isInteger(n) && n > 0 && (n & (n - 1)) === 0;
}

export function isDeviceBoundSecretId(secretId: string): boolean {
  if (DEVICE_BOUND_SECRET_EXACT.has(secretId)) return true;
  return DEVICE_BOUND_SECRET_PREFIXES.some((prefix) => secretId.startsWith(prefix));
}

function measureDirBytes(dirPath: string): number {
  if (!existsSync(dirPath)) return 0;
  let total = 0;
  try {
    const st = lstatSync(dirPath);
    if (st.isSymbolicLink()) return 0;
    if (st.isFile()) return st.size;
    if (!st.isDirectory()) return 0;
    for (const entry of readdirSync(dirPath)) {
      total += measureDirBytes(join(dirPath, entry));
    }
  } catch {
    // Ignore unreadable entries.
  }
  return total;
}

function copyTreeSafe(srcDir: string, destDir: string): number {
  if (!existsSync(srcDir)) return 0;
  let copied = 0;
  try {
    const st = lstatSync(srcDir);
    if (st.isSymbolicLink() || !st.isDirectory()) return 0;
  } catch {
    return 0;
  }
  mkdirSync(destDir, { recursive: true, mode: 0o700 });
  for (const entry of readdirSync(srcDir)) {
    if (entry === '.DS_Store' || entry === 'Thumbs.db') continue;
    const src = join(srcDir, entry);
    const dest = join(destDir, entry);
    try {
      const st = lstatSync(src);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        copied += copyTreeSafe(src, dest);
      } else if (st.isFile()) {
        copyFileSync(src, dest);
        copied += 1;
      }
    } catch {
      // Skip transient files.
    }
  }
  return copied;
}

function replaceDirectoryCleanly(
  srcDir: string,
  destDir: string,
  archiveBaseDir?: string,
  archiveLabel?: string,
): void {
  if (!existsSync(srcDir)) return;
  if (existsSync(destDir)) {
    if (archiveBaseDir && archiveLabel) {
      const archived = join(archiveBaseDir, `replaced-${archiveLabel}`);
      try {
        mkdirSync(archiveBaseDir, { recursive: true, mode: 0o700 });
        renameSync(destDir, archived);
      } catch {
        copyTreeSafe(destDir, archived);
        rmSync(destDir, { recursive: true, force: true });
      }
    } else {
      rmSync(destDir, { recursive: true, force: true });
    }
  }
  copyTreeSafe(srcDir, destDir);
}

async function hashFileStreaming(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  await new Promise<void>((resolvePromise, reject) => {
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolvePromise());
    stream.on('error', reject);
  });
  return hash.digest('hex');
}

function verifySqliteQuickCheck(sqlitePath: string): boolean {
  let probe: DatabaseSync | undefined;
  try {
    probe = new DatabaseSync(sqlitePath, { readOnly: true });
    const row = probe.prepare('PRAGMA quick_check').get() as Record<string, unknown> | undefined;
    return row ? Object.values(row)[0] === 'ok' : false;
  } catch {
    return false;
  } finally {
    try {
      probe?.close();
    } catch {
      // Ignore.
    }
  }
}

function sanitizeRemoteSettingsRecord(rawBody: string): { nextBody: string; stripped: boolean } {
  try {
    const parsed = JSON.parse(rawBody) as Record<string, unknown>;
    let stripped = false;
    for (const key of REMOTE_SETTINGS_SENSITIVE_KEYS) {
      if (key in parsed) {
        delete parsed[key];
        stripped = true;
      }
    }
    if (parsed.enabled === true) {
      parsed.enabled = false;
      stripped = true;
    }
    return { nextBody: JSON.stringify(parsed), stripped };
  } catch {
    return { nextBody: rawBody, stripped: false };
  }
}

function sanitizeDeviceBindingsInDb(stagedDb: DatabaseSync): string[] {
  const stripped: string[] = [];

  const remoteIdentityRes = stagedDb.prepare("DELETE FROM records WHERE scope = 'remote_identity'").run();
  if (Number(remoteIdentityRes.changes ?? 0) > 0) {
    stripped.push('remote_identity');
  }

  const remoteDevicesRes = stagedDb.prepare("DELETE FROM records WHERE scope = 'remote_devices'").run();
  if (Number(remoteDevicesRes.changes ?? 0) > 0) {
    stripped.push('remote_devices');
  }

  const remoteSettingsRows = stagedDb
    .prepare("SELECT id, body FROM records WHERE scope = 'remote_settings'")
    .all() as Array<{
    id?: unknown;
    body?: unknown;
  }>;
  let remoteSettingsChanged = false;
  const updateStmt = stagedDb.prepare("UPDATE records SET body = ? WHERE scope = 'remote_settings' AND id = ?");
  for (const row of remoteSettingsRows) {
    if (typeof row.id !== 'string' || typeof row.body !== 'string') continue;
    const res = sanitizeRemoteSettingsRecord(row.body);
    if (res.stripped) {
      updateStmt.run(res.nextBody, row.id);
      remoteSettingsChanged = true;
    }
  }
  if (remoteSettingsChanged) {
    stripped.push('remote_settings.hostIdentity');
  }
  return stripped;
}

function rewritePathPrefix(candidate: unknown, sourceRoot: string, destRoot: string): string | undefined {
  if (typeof candidate !== 'string' || !candidate.trim() || !sourceRoot.trim()) return undefined;
  const normSource = normalize(sourceRoot).replace(/[/\\]+$/, '');
  const normDest = normalize(destRoot).replace(/[/\\]+$/, '');
  const normCand = normalize(candidate);
  const caseInsensitive = process.platform === 'darwin' || process.platform === 'win32';
  const cmpSource = caseInsensitive ? normSource.toLowerCase() : normSource;
  const cmpCand = caseInsensitive ? normCand.toLowerCase() : normCand;

  if (cmpCand === cmpSource) return normDest;
  if (cmpCand.startsWith(`${cmpSource}/`) || cmpCand.startsWith(`${cmpSource}\\`)) {
    const tail = normCand.slice(normSource.length + 1);
    return join(normDest, tail);
  }
  return undefined;
}

function rewriteMachinePathsInDb(stagedDb: DatabaseSync, sourceAssetsRoot: string, destAssetsRoot: string): void {
  if (!sourceAssetsRoot || !destAssetsRoot) return;
  if (normalize(sourceAssetsRoot) === normalize(destAssetsRoot)) return;

  const updateStmt = stagedDb.prepare('UPDATE records SET body = ? WHERE scope = ? AND id = ?');

  for (const scope of ['skills', 'bots'] as const) {
    const rows = stagedDb.prepare('SELECT id, body FROM records WHERE scope = ?').all(scope) as Array<{
      id?: unknown;
      body?: unknown;
    }>;
    for (const row of rows) {
      if (typeof row.id !== 'string' || typeof row.body !== 'string') continue;
      try {
        const parsed = JSON.parse(row.body) as Record<string, unknown>;
        let changed = false;
        if (scope === 'skills') {
          const nextRoot = rewritePathPrefix(parsed.root, sourceAssetsRoot, destAssetsRoot);
          if (nextRoot) {
            parsed.root = nextRoot;
            changed = true;
          }
          const nextPath = rewritePathPrefix(parsed.path, sourceAssetsRoot, destAssetsRoot);
          if (nextPath) {
            parsed.path = nextPath;
            changed = true;
          }
        } else if (scope === 'bots') {
          const nextWs = rewritePathPrefix(parsed.workspacePath, sourceAssetsRoot, destAssetsRoot);
          if (nextWs) {
            parsed.workspacePath = nextWs;
            changed = true;
          }
        }
        if (changed) {
          updateStmt.run(JSON.stringify(parsed), scope, row.id);
        }
      } catch {
        // Skip malformed rows.
      }
    }
  }
}

function isSafeArchiveEntryPath(entryPath: string): boolean {
  if (!entryPath) return false;
  const cleaned = entryPath.replaceAll('\\', '/');
  if (cleaned.startsWith('/') || isAbsolute(cleaned)) return false;
  const segments = cleaned.split('/');
  return !segments.some((seg) => seg === '..');
}

function estimateExportPayloadBytes(dataRoot: string, includeBotWorkspaces: boolean): number {
  let bytes = 0;
  for (const suffix of ['', '-wal']) {
    const p = join(dataRoot, `workspace.sqlite${suffix}`);
    if (existsSync(p)) {
      try {
        bytes += statSync(p).size;
      } catch {
        // Ignore.
      }
    }
  }
  bytes += measureDirBytes(join(dataRoot, 'artifacts'));
  bytes += measureDirBytes(join(dataRoot, 'attachments'));
  bytes += measureDirBytes(resolveManagedSkillsRoot(dataRoot));
  for (const subdir of EXPORTED_SUBDIRS) {
    bytes += measureDirBytes(join(dataRoot, subdir));
  }
  if (includeBotWorkspaces) {
    bytes += measureDirBytes(resolveBotWorkspacesRoot(dataRoot));
  }
  return Math.max(bytes, 1024 * 1024);
}

/**
 * Exports a complete cross-machine workspace migration archive (`.thbackup`).
 * Streams tar + gzip (+ optional async scrypt / AES-256-GCM encryption) directly to disk.
 */
export async function exportWorkspaceMigrationArchive(options: {
  db: DatabaseSync;
  dataRoot: string;
  destPath: string;
  appVersion: string;
  includeSecrets: boolean;
  passphrase?: string;
  includeBotWorkspaces?: boolean;
  secretBackend?: SecretBackend;
}): Promise<WorkspaceMigrationExportResult> {
  const includeSecrets = options.includeSecrets === true;
  const includeBotWorkspaces = options.includeBotWorkspaces === true;
  const passphrase = options.passphrase ?? '';

  if (includeSecrets && passphrase.length < MIN_PASSPHRASE_LENGTH) {
    throw new Error('MIGRATION_PASSPHRASE_TOO_SHORT');
  }
  const encrypted = passphrase.length > 0;
  if (encrypted && passphrase.length < MIN_PASSPHRASE_LENGTH) {
    throw new Error('MIGRATION_PASSPHRASE_TOO_SHORT');
  }

  // Pre-check disk headroom on BOTH destination volume and temp staging volume.
  const estimatedBytes = estimateExportPayloadBytes(options.dataRoot, includeBotWorkspaces);
  const destFreeBytes = getVolumeFreeBytes(dirname(options.destPath));
  if (destFreeBytes !== null && destFreeBytes < Math.ceil(estimatedBytes * 1.25)) {
    throw new Error('BACKUP_INSUFFICIENT_SPACE');
  }
  const tmpFreeBytes = getVolumeFreeBytes(tmpdir());
  if (tmpFreeBytes !== null && tmpFreeBytes < Math.ceil(estimatedBytes * 2)) {
    throw new Error('BACKUP_INSUFFICIENT_SPACE');
  }

  const workDir = mkdtempSync(join(tmpdir(), 'tidehand-mig-export-'));
  try {
    const payloadDir = join(workDir, 'payload');
    const outerDir = join(workDir, 'outer');
    mkdirSync(payloadDir, { recursive: true, mode: 0o700 });
    mkdirSync(outerDir, { recursive: true, mode: 0o700 });

    // 1. Snapshot live SQLite via VACUUM INTO.
    const stagedSqlitePath = join(payloadDir, 'workspace.sqlite');
    options.db.prepare('VACUUM INTO ?').run(stagedSqlitePath);

    const versionRow = options.db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
    const schemaVersion =
      typeof versionRow?.user_version === 'number' ? versionRow.user_version : CURRENT_SCHEMA_VERSION;
    const counts = collectDatabaseEntityCounts(options.db);

    // 2. Open staged DB to decrypt non-device-bound secrets (if requested) and sanitize machine-bound records.
    const stagedDb = new DatabaseSync(stagedSqlitePath);
    let decryptedSecretCount = 0;
    let exportStrippedBindings: string[] = [];
    let strippedDeviceSecrets = false;
    try {
      if (includeSecrets) {
        if (!options.secretBackend || !(await options.secretBackend.isAvailable())) {
          throw new Error('KEYCHAIN_UNAVAILABLE');
        }
        const secretRows = stagedDb
          .prepare("SELECT id, body FROM records WHERE scope = 'secret_material'")
          .all() as Array<{
          id?: unknown;
          body?: unknown;
        }>;
        const portableSecrets: PortableSecretEntry[] = [];
        for (const row of secretRows) {
          if (typeof row.id !== 'string' || typeof row.body !== 'string') continue;
          if (isDeviceBoundSecretId(row.id)) {
            strippedDeviceSecrets = true;
            continue;
          }
          try {
            const parsed = JSON.parse(row.body) as { value?: unknown };
            if (typeof parsed.value !== 'string' || !parsed.value) continue;
            const decrypted = await options.secretBackend.decrypt(Buffer.from(parsed.value, 'base64'));
            portableSecrets.push({ id: row.id, value: decrypted.result });
          } catch {
            // Skip unreadable legacy secret entry rather than aborting entire export.
          }
        }
        decryptedSecretCount = portableSecrets.length;
        if (portableSecrets.length > 0) {
          writeFileSync(
            join(payloadDir, 'secrets-portable.json'),
            JSON.stringify({ version: 1, entries: portableSecrets }),
            { encoding: 'utf8', mode: 0o600 },
          );
        }
      }

      // Always remove machine-bound Keychain ciphertexts and host identity/pairing records from SQLite copy.
      stagedDb.prepare("DELETE FROM records WHERE scope = 'secret_material'").run();
      exportStrippedBindings = sanitizeDeviceBindingsInDb(stagedDb);
      if (strippedDeviceSecrets && !exportStrippedBindings.includes('remote_host_secrets')) {
        exportStrippedBindings.push('remote_host_secrets');
      }
      stagedDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } finally {
      stagedDb.close();
    }

    // 3. Copy indexed artifacts and chat attachments.
    const artifactsSrc = join(options.dataRoot, 'artifacts');
    if (existsSync(artifactsSrc)) {
      const destArtifacts = join(payloadDir, 'artifacts');
      mkdirSync(destArtifacts, { mode: 0o700 });
      const rows = options.db.prepare("SELECT id FROM records WHERE scope='artifacts'").all() as Array<{
        id?: unknown;
      }>;
      for (const row of rows) {
        const id = typeof row.id === 'string' ? row.id : '';
        if (!SAFE_UUID_RE.test(id)) continue;
        const src = join(artifactsSrc, id);
        if (existsSync(src) && lstatSync(src).isFile()) {
          copyFileSync(src, join(destArtifacts, id));
        }
      }
    }

    const attachmentsSrc = join(options.dataRoot, 'attachments');
    if (existsSync(attachmentsSrc)) {
      const destAttachments = join(payloadDir, 'attachments');
      mkdirSync(destAttachments, { mode: 0o700 });
      const rows = options.db.prepare("SELECT id FROM records WHERE scope='attachments'").all() as Array<{
        id?: unknown;
      }>;
      for (const row of rows) {
        const id = typeof row.id === 'string' ? row.id : '';
        if (!SAFE_UUID_RE.test(id)) continue;
        const src = join(attachmentsSrc, id);
        if (existsSync(src) && lstatSync(src).isFile()) {
          copyFileSync(src, join(destAttachments, id));
        }
      }
    }

    // 4. Copy managed skills, turn-changes, screenshots, plugins, themes, configs, and optional BOT workspaces.
    copyTreeSafe(resolveManagedSkillsRoot(options.dataRoot), join(payloadDir, 'skills'));
    for (const subdir of EXPORTED_SUBDIRS) {
      copyTreeSafe(join(options.dataRoot, subdir), join(payloadDir, subdir));
    }
    for (const file of EXPORTED_DATA_CONFIGS) {
      const src = join(options.dataRoot, file);
      if (existsSync(src) && lstatSync(src).isFile()) {
        const destDir = join(payloadDir, 'configs', 'data');
        mkdirSync(destDir, { recursive: true, mode: 0o700 });
        copyFileSync(src, join(destDir, file));
      }
    }
    if (includeBotWorkspaces) {
      copyTreeSafe(resolveBotWorkspacesRoot(options.dataRoot), join(payloadDir, 'bots'));
    }

    // 5. Stream payload into `payload.tar.gz`.
    const payloadTarGz = join(workDir, 'payload.tar.gz');
    const payloadEntries = readdirSync(payloadDir);
    await tar.create(
      {
        gzip: { level: 6 },
        cwd: payloadDir,
        file: payloadTarGz,
        portable: true,
      },
      payloadEntries,
    );

    // Immediately wipe unencrypted staged payload directory (especially secrets-portable.json).
    rmSync(payloadDir, { recursive: true, force: true });

    let payloadFile: 'payload.tar.gz' | 'payload.tar.gz.enc' = 'payload.tar.gz';
    let kdfMeta: MigrationManifest['kdf'];
    let ivB64: string | undefined;
    let authTagB64: string | undefined;

    if (encrypted) {
      payloadFile = 'payload.tar.gz.enc';
      const salt = randomBytes(16);
      const iv = randomBytes(12);
      const key = await deriveScryptKeyAsync(passphrase, salt, SCRYPT_KEYLEN, {
        N: SCRYPT_N,
        r: SCRYPT_R,
        p: SCRYPT_P,
        maxmem: SCRYPT_MAXMEM,
      });
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(MIGRATION_AAD);

      const encryptedOut = join(outerDir, payloadFile);
      await pipeline(createReadStream(payloadTarGz), cipher, createWriteStream(encryptedOut, { mode: 0o600 }));
      authTagB64 = cipher.getAuthTag().toString('base64');
      kdfMeta = { algo: 'scrypt', N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, salt: salt.toString('base64') };
      ivB64 = iv.toString('base64');
      rmSync(payloadTarGz, { force: true });
    } else {
      renameSync(payloadTarGz, join(outerDir, payloadFile));
    }

    const payloadSha256 = await hashFileStreaming(join(outerDir, payloadFile));
    const actuallyIncludedSecrets = includeSecrets && decryptedSecretCount > 0;

    const manifest: MigrationManifest = {
      format: MIGRATION_FORMAT,
      formatVersion: MIGRATION_FORMAT_VERSION,
      createdAt: Date.now(),
      appVersion: options.appVersion,
      schemaVersion,
      encrypted,
      ...(kdfMeta ? { kdf: kdfMeta } : {}),
      ...(ivB64 ? { iv: ivB64 } : {}),
      ...(authTagB64 ? { authTag: authTagB64 } : {}),
      includesSecrets: actuallyIncludedSecrets,
      includesBotWorkspaces: includeBotWorkspaces,
      sourceUserAssetsRoot: resolveUserAssetsRoot(options.dataRoot),
      sourceDataRoot: resolve(options.dataRoot),
      counts,
      strippedDeviceBindings: exportStrippedBindings,
      payloadFile,
      payloadSha256,
    };
    writeFileSync(join(outerDir, 'migration-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });

    // 6. Stream outer `.thbackup` archive cleanly to destination path.
    mkdirSync(dirname(options.destPath), { recursive: true, mode: 0o700 });
    const stagingDest = `${options.destPath}.${randomUUID().slice(0, 8)}.tmp`;
    try {
      await tar.create(
        {
          gzip: false,
          cwd: outerDir,
          file: stagingDest,
          portable: true,
        },
        ['migration-manifest.json', payloadFile],
      );
      renameSync(stagingDest, options.destPath);
    } catch (err) {
      rmSync(stagingDest, { force: true });
      throw err;
    }

    const totalBytes = statSync(options.destPath).size;
    return {
      saved: true,
      path: options.destPath,
      totalBytes,
      encrypted,
      includesSecrets: actuallyIncludedSecrets,
      includesBotWorkspaces: includeBotWorkspaces,
      counts,
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

/**
 * Inspects a `.thbackup` migration archive by reading only `migration-manifest.json`
 * (strictly bounded to 1 MiB).
 */
export async function inspectWorkspaceMigrationArchive(archivePath: string): Promise<WorkspaceMigrationInspectResult> {
  if (!existsSync(archivePath) || !lstatSync(archivePath).isFile()) {
    return {
      valid: false,
      errorCode: 'MIGRATION_FILE_NOT_FOUND',
      encrypted: false,
      includesSecrets: false,
      includesBotWorkspaces: false,
    };
  }
  const archiveBytes = statSync(archivePath).size;
  let manifestJson = '';
  let unsafeEntry = false;
  let manifestTooLarge = false;

  try {
    await tar.list({
      file: archivePath,
      onReadEntry: (entry) => {
        const p = entry.path.replace(/^\.\//, '');
        if (!isSafeArchiveEntryPath(p)) {
          unsafeEntry = true;
          entry.resume();
          return;
        }
        if (p === 'migration-manifest.json' && entry.type === 'File') {
          if (typeof entry.size === 'number' && entry.size > MAX_MANIFEST_BYTES) {
            manifestTooLarge = true;
            entry.resume();
            return;
          }
          const chunks: Buffer[] = [];
          let totalRead = 0;
          entry.on('data', (chunk: Buffer) => {
            totalRead += chunk.length;
            if (totalRead > MAX_MANIFEST_BYTES) {
              manifestTooLarge = true;
              return;
            }
            chunks.push(chunk);
          });
          entry.on('end', () => {
            if (!manifestTooLarge) {
              manifestJson = Buffer.concat(chunks).toString('utf8');
            }
          });
        } else {
          entry.resume();
        }
      },
    });
  } catch {
    return {
      path: archivePath,
      valid: false,
      errorCode: 'MIGRATION_INVALID_ARCHIVE',
      encrypted: false,
      includesSecrets: false,
      includesBotWorkspaces: false,
      archiveBytes,
    };
  }

  if (unsafeEntry || manifestTooLarge || !manifestJson) {
    return {
      path: archivePath,
      valid: false,
      errorCode: unsafeEntry ? 'MIGRATION_UNSAFE_ARCHIVE' : 'MIGRATION_INVALID_ARCHIVE',
      encrypted: false,
      includesSecrets: false,
      includesBotWorkspaces: false,
      archiveBytes,
    };
  }

  try {
    const manifest = JSON.parse(manifestJson) as Partial<MigrationManifest>;
    if (manifest.format !== MIGRATION_FORMAT || manifest.formatVersion !== MIGRATION_FORMAT_VERSION) {
      return {
        path: archivePath,
        valid: false,
        errorCode: 'MIGRATION_UNSUPPORTED_FORMAT',
        encrypted: false,
        includesSecrets: false,
        includesBotWorkspaces: false,
        archiveBytes,
      };
    }
    if (typeof manifest.schemaVersion === 'number' && manifest.schemaVersion > CURRENT_SCHEMA_VERSION) {
      return {
        path: archivePath,
        valid: false,
        errorCode: 'MIGRATION_NEWER_SCHEMA',
        formatVersion: manifest.formatVersion,
        schemaVersion: manifest.schemaVersion,
        createdAt: manifest.createdAt,
        appVersion: manifest.appVersion,
        encrypted: Boolean(manifest.encrypted),
        includesSecrets: Boolean(manifest.includesSecrets),
        includesBotWorkspaces: Boolean(manifest.includesBotWorkspaces),
        archiveBytes,
        counts: manifest.counts,
      };
    }
    return {
      path: archivePath,
      valid: true,
      formatVersion: manifest.formatVersion,
      schemaVersion: manifest.schemaVersion,
      createdAt: manifest.createdAt,
      appVersion: manifest.appVersion,
      encrypted: Boolean(manifest.encrypted),
      includesSecrets: Boolean(manifest.includesSecrets),
      includesBotWorkspaces: Boolean(manifest.includesBotWorkspaces),
      archiveBytes,
      counts: manifest.counts,
    };
  } catch {
    return {
      path: archivePath,
      valid: false,
      errorCode: 'MIGRATION_INVALID_ARCHIVE',
      encrypted: false,
      includesSecrets: false,
      includesBotWorkspaces: false,
      archiveBytes,
    };
  }
}

function validateAndDecodeKdfParams(manifest: Partial<MigrationManifest>): {
  N: number;
  r: number;
  p: number;
  salt: Buffer;
  iv: Buffer;
  authTag: Buffer;
} {
  const kdf = manifest.kdf;
  if (kdf?.algo !== 'scrypt' || typeof kdf.salt !== 'string') {
    throw new Error('MIGRATION_CORRUPT');
  }
  const N = Number(kdf.N);
  const r = Number(kdf.r);
  const p = Number(kdf.p);
  if (
    !isPowerOfTwo(N) ||
    N < MIN_SCRYPT_N ||
    N > MAX_SCRYPT_N ||
    !Number.isInteger(r) ||
    r < MIN_SCRYPT_R ||
    r > MAX_SCRYPT_R ||
    !Number.isInteger(p) ||
    p < MIN_SCRYPT_P ||
    p > MAX_SCRYPT_P
  ) {
    throw new Error('MIGRATION_CORRUPT');
  }
  if (typeof manifest.iv !== 'string' || typeof manifest.authTag !== 'string') {
    throw new Error('MIGRATION_CORRUPT');
  }
  const salt = Buffer.from(kdf.salt, 'base64');
  const iv = Buffer.from(manifest.iv, 'base64');
  const authTag = Buffer.from(manifest.authTag, 'base64');
  if (salt.length < 16 || salt.length > 64 || iv.length !== 12 || authTag.length !== 16) {
    throw new Error('MIGRATION_CORRUPT');
  }
  return { N, r, p, salt, iv, authTag };
}

/**
 * Validates and imports a `.thbackup` cross-machine migration archive into `dataRoot`.
 * Validates untrusted KDF parameters strictly, decrypts asynchronously, archives live
 * data into `<dataRoot>/backups/pre-restore-*`, re-encrypts non-device-bound portable
 * secrets using destination Keychain (`secretBackend`), rewrites `userAssetsRoot`
 * absolute paths, and strips device-bound identities & pairings.
 */
export async function importWorkspaceMigrationArchive(options: {
  archivePath: string;
  dataRoot: string;
  passphrase?: string;
  secretBackend?: SecretBackend;
}): Promise<WorkspaceMigrationImportResult> {
  if (!existsSync(options.archivePath) || !lstatSync(options.archivePath).isFile()) {
    throw new Error('MIGRATION_FILE_NOT_FOUND');
  }

  const archiveSize = statSync(options.archivePath).size;
  const tmpFree = getVolumeFreeBytes(tmpdir());
  if (tmpFree !== null && archiveSize > 0 && tmpFree < Math.ceil(archiveSize * 2)) {
    throw new Error('BACKUP_INSUFFICIENT_SPACE');
  }
  const dataFree = getVolumeFreeBytes(options.dataRoot);
  if (dataFree !== null && archiveSize > 0 && dataFree < Math.ceil(archiveSize * 1.5)) {
    throw new Error('BACKUP_INSUFFICIENT_SPACE');
  }

  const workDir = mkdtempSync(join(tmpdir(), 'tidehand-mig-import-'));
  try {
    const outerDir = join(workDir, 'outer');
    const unpackedDir = join(workDir, 'unpacked');
    mkdirSync(outerDir, { recursive: true, mode: 0o700 });
    mkdirSync(unpackedDir, { recursive: true, mode: 0o700 });

    // 1. Extract outer container safely (allow ONLY manifest + payload file).
    let unsafeOuter = false;
    const allowedOuter = new Set(['migration-manifest.json', 'payload.tar.gz', 'payload.tar.gz.enc']);
    await tar.extract({
      file: options.archivePath,
      cwd: outerDir,
      preserveOwner: false,
      filter: (entryPath, entry) => {
        const clean = entryPath.replace(/^\.\//, '');
        if (
          !isSafeArchiveEntryPath(clean) ||
          !allowedOuter.has(clean) ||
          (entry as { type?: string }).type !== 'File'
        ) {
          unsafeOuter = true;
          return false;
        }
        return true;
      },
    });
    if (unsafeOuter || !existsSync(join(outerDir, 'migration-manifest.json'))) {
      throw new Error(unsafeOuter ? 'MIGRATION_UNSAFE_ARCHIVE' : 'MIGRATION_INVALID_ARCHIVE');
    }
    const manifestStat = statSync(join(outerDir, 'migration-manifest.json'));
    if (manifestStat.size > MAX_MANIFEST_BYTES) {
      throw new Error('MIGRATION_INVALID_ARCHIVE');
    }

    const manifest = JSON.parse(
      readFileSync(join(outerDir, 'migration-manifest.json'), 'utf8'),
    ) as Partial<MigrationManifest>;
    if (manifest.format !== MIGRATION_FORMAT || manifest.formatVersion !== MIGRATION_FORMAT_VERSION) {
      throw new Error('MIGRATION_UNSUPPORTED_FORMAT');
    }
    if (typeof manifest.schemaVersion === 'number' && manifest.schemaVersion > CURRENT_SCHEMA_VERSION) {
      throw new Error('MIGRATION_NEWER_SCHEMA');
    }
    const payloadFile = manifest.payloadFile;
    if (payloadFile !== 'payload.tar.gz' && payloadFile !== 'payload.tar.gz.enc') {
      throw new Error('MIGRATION_INVALID_ARCHIVE');
    }
    const payloadDiskPath = join(outerDir, payloadFile);
    if (!existsSync(payloadDiskPath)) {
      throw new Error('MIGRATION_CORRUPT');
    }

    // 2. Verify payload SHA256 before decrypting or unpacking.
    const actualSha = await hashFileStreaming(payloadDiskPath);
    if (!manifest.payloadSha256 || actualSha !== manifest.payloadSha256) {
      throw new Error('MIGRATION_CORRUPT');
    }

    // 3. Validate KDF parameters and decrypt payload asynchronously if encrypted.
    let decryptedTarGz = payloadDiskPath;
    if (manifest.encrypted) {
      const passphrase = options.passphrase ?? '';
      if (!passphrase) throw new Error('MIGRATION_PASSPHRASE_REQUIRED');
      const { N, r, p, salt, iv, authTag } = validateAndDecodeKdfParams(manifest);
      let key: Buffer;
      try {
        key = await deriveScryptKeyAsync(passphrase, salt, SCRYPT_KEYLEN, {
          N,
          r,
          p,
          maxmem: SCRYPT_MAXMEM,
        });
      } catch {
        throw new Error('MIGRATION_CORRUPT');
      }
      decryptedTarGz = join(workDir, 'payload.tar.gz');
      try {
        const decipher = createDecipheriv('aes-256-gcm', key, iv);
        decipher.setAAD(MIGRATION_AAD);
        decipher.setAuthTag(authTag);
        await pipeline(createReadStream(payloadDiskPath), decipher, createWriteStream(decryptedTarGz, { mode: 0o600 }));
      } catch {
        throw new Error('MIGRATION_INVALID_PASSPHRASE');
      }
    }

    // 4. Safely extract payload tar.gz (reject path traversal, symlinks, devices).
    let unsafePayload = false;
    await tar.extract({
      file: decryptedTarGz,
      cwd: unpackedDir,
      preserveOwner: false,
      filter: (entryPath, entry) => {
        const clean = entryPath.replace(/^\.\//, '');
        const type = (entry as { type?: string }).type;
        if (!isSafeArchiveEntryPath(clean) || (type !== 'File' && type !== 'Directory')) {
          unsafePayload = true;
          return false;
        }
        return true;
      },
    });
    if (unsafePayload) {
      throw new Error('MIGRATION_UNSAFE_ARCHIVE');
    }

    const stagedSqlitePath = join(unpackedDir, 'workspace.sqlite');
    if (!existsSync(stagedSqlitePath) || !verifySqliteQuickCheck(stagedSqlitePath)) {
      throw new Error('MIGRATION_CORRUPT');
    }

    // 5. Rewrite source machine paths, re-sanitize device bindings, and re-encrypt non-device-bound portable secrets.
    let restoredSecrets = 0;
    let skippedSecrets = 0;
    const strippedDeviceBindings: string[] = ['remote_client_pairings', 'app_lock'];
    if (Array.isArray(manifest.strippedDeviceBindings)) {
      for (const s of manifest.strippedDeviceBindings) {
        if (typeof s === 'string' && !strippedDeviceBindings.includes(s)) strippedDeviceBindings.push(s);
      }
    }
    const destAssetsRoot = resolveUserAssetsRoot(options.dataRoot);

    const stagedDb = new DatabaseSync(stagedSqlitePath);
    try {
      const dbStripped = sanitizeDeviceBindingsInDb(stagedDb);
      for (const s of dbStripped) {
        if (!strippedDeviceBindings.includes(s)) strippedDeviceBindings.push(s);
      }
      if (typeof manifest.sourceUserAssetsRoot === 'string') {
        rewriteMachinePathsInDb(stagedDb, manifest.sourceUserAssetsRoot, destAssetsRoot);
      }

      const portableSecretsPath = join(unpackedDir, 'secrets-portable.json');
      if (existsSync(portableSecretsPath)) {
        const parsed = JSON.parse(readFileSync(portableSecretsPath, 'utf8')) as {
          entries?: PortableSecretEntry[];
        };
        const entries = Array.isArray(parsed.entries) ? parsed.entries : [];
        const canEncrypt = Boolean(options.secretBackend && (await options.secretBackend.isAvailable()));
        const upsertSecret = stagedDb.prepare(
          `INSERT INTO records (scope, id, body) VALUES ('secret_material', ?, ?)
           ON CONFLICT (scope, id) DO UPDATE SET body = excluded.body`,
        );
        for (const entry of entries) {
          if (!entry || typeof entry.id !== 'string' || typeof entry.value !== 'string') continue;
          // Defensively filter machine-bound host identity/relay secrets even on import.
          if (isDeviceBoundSecretId(entry.id)) {
            if (!strippedDeviceBindings.includes('remote_host_secrets')) {
              strippedDeviceBindings.push('remote_host_secrets');
            }
            continue;
          }
          if (!canEncrypt || !options.secretBackend) {
            skippedSecrets += 1;
            continue;
          }
          try {
            const encryptedBuf = await options.secretBackend.encrypt(entry.value);
            upsertSecret.run(entry.id, JSON.stringify({ id: entry.id, value: encryptedBuf.toString('base64') }));
            restoredSecrets += 1;
          } catch {
            skippedSecrets += 1;
          }
        }
      }
      stagedDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } finally {
      stagedDb.close();
    }

    // 6. Stage SQLite on `<dataRoot>` volume FIRST before archiving live DB.
    mkdirSync(options.dataRoot, { recursive: true, mode: 0o700 });
    const currentSqlite = join(options.dataRoot, 'workspace.sqlite');
    const stagingPromote = join(options.dataRoot, `.workspace.import.${randomUUID().slice(0, 8)}.sqlite`);
    try {
      copyFileSync(stagedSqlitePath, stagingPromote);
    } catch (err) {
      rmSync(stagingPromote, { force: true });
      throw err;
    }

    // 7. Archive current live SQLite on `<dataRoot>` volume and atomically promote with rollback safety.
    let previousArchiveDir: string | undefined;
    const archivedSqliteSuffixes: string[] = [];
    if (existsSync(currentSqlite)) {
      previousArchiveDir = join(
        resolveDefaultBackupDir(options.dataRoot),
        `pre-restore-${Date.now()}-${randomUUID().slice(0, 8)}`,
      );
      mkdirSync(previousArchiveDir, { recursive: true, mode: 0o700 });
      for (const suffix of ['', '-wal', '-shm']) {
        const candidate = `${currentSqlite}${suffix}`;
        if (existsSync(candidate) && lstatSync(candidate).isFile()) {
          renameSync(candidate, join(previousArchiveDir, `workspace.sqlite${suffix}`));
          archivedSqliteSuffixes.push(suffix);
        }
      }
    } else {
      for (const suffix of ['-wal', '-shm']) {
        rmSync(`${currentSqlite}${suffix}`, { force: true });
      }
    }

    try {
      renameSync(stagingPromote, currentSqlite);
    } catch (err) {
      rmSync(stagingPromote, { force: true });
      if (previousArchiveDir) {
        for (const suffix of archivedSqliteSuffixes) {
          const archived = join(previousArchiveDir, `workspace.sqlite${suffix}`);
          if (existsSync(archived)) {
            try {
              renameSync(archived, `${currentSqlite}${suffix}`);
            } catch {
              // Best-effort rollback.
            }
          }
        }
      }
      throw err;
    }

    // 8. Restore artifacts, attachments, skills, subdirs, configs, and optional bots (clean replacement).
    const artifactsUnpacked = join(unpackedDir, 'artifacts');
    if (existsSync(artifactsUnpacked)) {
      const destArtifacts = join(options.dataRoot, 'artifacts');
      mkdirSync(destArtifacts, { recursive: true, mode: 0o700 });
      for (const name of readdirSync(artifactsUnpacked)) {
        if (!SAFE_UUID_RE.test(name)) continue;
        const src = join(artifactsUnpacked, name);
        if (lstatSync(src).isFile()) copyFileSync(src, join(destArtifacts, name));
      }
    }

    let restoredAttachments = 0;
    const attachmentsUnpacked = join(unpackedDir, 'attachments');
    if (existsSync(attachmentsUnpacked)) {
      const destAttachments = join(options.dataRoot, 'attachments');
      const destViews = join(options.dataRoot, 'attachment-views');
      mkdirSync(destAttachments, { recursive: true, mode: 0o700 });
      for (const name of readdirSync(attachmentsUnpacked)) {
        if (!SAFE_UUID_RE.test(name)) continue;
        const src = join(attachmentsUnpacked, name);
        if (!lstatSync(src).isFile()) continue;
        copyFileSync(src, join(destAttachments, name));
        rmSync(join(destViews, name), { recursive: true, force: true });
        restoredAttachments += 1;
      }
    }

    let restoredSkills = 0;
    const skillsUnpacked = join(unpackedDir, 'skills');
    if (existsSync(skillsUnpacked) && lstatSync(skillsUnpacked).isDirectory()) {
      const destSkills = resolveManagedSkillsRoot(options.dataRoot);
      replaceDirectoryCleanly(skillsUnpacked, destSkills, previousArchiveDir, 'skills');
      try {
        restoredSkills = readdirSync(skillsUnpacked).filter((n) => !n.startsWith('.')).length;
      } catch {
        restoredSkills = 0;
      }
    }

    for (const subdir of EXPORTED_SUBDIRS) {
      const src = join(unpackedDir, subdir);
      if (existsSync(src)) replaceDirectoryCleanly(src, join(options.dataRoot, subdir), previousArchiveDir, subdir);
    }

    const configsData = join(unpackedDir, 'configs', 'data');
    if (existsSync(configsData)) {
      for (const file of EXPORTED_DATA_CONFIGS) {
        const src = join(configsData, file);
        if (existsSync(src) && lstatSync(src).isFile()) {
          copyFileSync(src, join(options.dataRoot, file));
        }
      }
    }

    let restoredBotWorkspaces = false;
    const botsUnpacked = join(unpackedDir, 'bots');
    if (manifest.includesBotWorkspaces && existsSync(botsUnpacked) && lstatSync(botsUnpacked).isDirectory()) {
      replaceDirectoryCleanly(botsUnpacked, resolveBotWorkspacesRoot(options.dataRoot), previousArchiveDir, 'bots');
      restoredBotWorkspaces = true;
    }

    return {
      imported: true,
      requiresRestart: true,
      restoredSecrets,
      skippedSecrets,
      restoredAttachments,
      restoredSkills,
      restoredBotWorkspaces,
      strippedDeviceBindings,
      previousArchiveDir,
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

export function formatMigrationArchiveFileName(nowMs = Date.now()): string {
  const date = new Date(nowMs).toISOString().slice(0, 10);
  return `TideHand-workspace-${date}.thbackup`;
}
