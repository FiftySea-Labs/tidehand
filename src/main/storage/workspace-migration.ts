import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID, scryptSync } from 'node:crypto';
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
const MIN_PASSPHRASE_LENGTH = 8;
const SAFE_UUID_RE = /^[0-9a-f-]{36}$/;

const EXPORTED_DATA_CONFIGS = ['appearance.json', 'telemetry-preferences.json'] as const;
const EXPORTED_SUBDIRS = ['turn-changes', 'browser-screenshots', 'plugins', 'themes'] as const;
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
  const cmpSource = process.platform === 'win32' ? normSource.toLowerCase() : normSource;
  const cmpCand = process.platform === 'win32' ? normCand.toLowerCase() : normCand;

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

/**
 * Exports a complete cross-machine workspace migration archive (`.thbackup`).
 * Streams tar + gzip (+ optional AES-256-GCM encryption) directly to disk with bounded memory.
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

  const freeBytes = getVolumeFreeBytes(dirname(options.destPath));
  const dbSize = existsSync(join(options.dataRoot, 'workspace.sqlite'))
    ? statSync(join(options.dataRoot, 'workspace.sqlite')).size
    : 0;
  if (freeBytes !== null && dbSize > 0 && freeBytes < Math.ceil(dbSize * 1.5)) {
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

    // 2. Open staged DB to decrypt secrets (if requested) and sanitize machine-bound records.
    const stagedDb = new DatabaseSync(stagedSqlitePath);
    let decryptedSecretCount = 0;
    let exportStrippedBindings: string[] = [];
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
        writeFileSync(
          join(payloadDir, 'secrets-portable.json'),
          JSON.stringify({ version: 1, entries: portableSecrets }),
          { encoding: 'utf8', mode: 0o600 },
        );
      }

      // Always remove machine-bound Keychain ciphertexts from SQLite copy.
      stagedDb.prepare("DELETE FROM records WHERE scope = 'secret_material'").run();
      exportStrippedBindings = sanitizeDeviceBindingsInDb(stagedDb);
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
    let ivHex: string | undefined;
    let authTagB64: string | undefined;

    if (encrypted) {
      payloadFile = 'payload.tar.gz.enc';
      const salt = randomBytes(16);
      const iv = randomBytes(12);
      const key = scryptSync(passphrase, salt, SCRYPT_KEYLEN, {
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
      ivHex = iv.toString('base64');
      rmSync(payloadTarGz, { force: true });
    } else {
      renameSync(payloadTarGz, join(outerDir, payloadFile));
    }

    const payloadSha256 = await hashFileStreaming(join(outerDir, payloadFile));

    const manifest: MigrationManifest = {
      format: MIGRATION_FORMAT,
      formatVersion: MIGRATION_FORMAT_VERSION,
      createdAt: Date.now(),
      appVersion: options.appVersion,
      schemaVersion,
      encrypted,
      ...(kdfMeta ? { kdf: kdfMeta } : {}),
      ...(ivHex ? { iv: ivHex } : {}),
      ...(authTagB64 ? { authTag: authTagB64 } : {}),
      includesSecrets: includeSecrets && decryptedSecretCount >= 0,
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
      includesSecrets: includeSecrets,
      includesBotWorkspaces: includeBotWorkspaces,
      counts,
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

/**
 * Inspects a `.thbackup` migration archive by reading only `migration-manifest.json`.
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
          const chunks: Buffer[] = [];
          entry.on('data', (chunk: Buffer) => chunks.push(chunk));
          entry.on('end', () => {
            manifestJson = Buffer.concat(chunks).toString('utf8');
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

  if (unsafeEntry || !manifestJson) {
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

/**
 * Validates and imports a `.thbackup` cross-machine migration archive into `dataRoot`.
 * Archives live SQLite into `<dataRoot>/backups/pre-restore-*`, re-encrypts portable secrets
 * using destination Keychain (`secretBackend`), rewrites `userAssetsRoot` absolute paths,
 * and strips device-bound pairings. Caller must prompt for app restart.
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

    // 3. Decrypt payload if encrypted.
    let decryptedTarGz = payloadDiskPath;
    if (manifest.encrypted) {
      const passphrase = options.passphrase ?? '';
      if (!passphrase) throw new Error('MIGRATION_PASSPHRASE_REQUIRED');
      if (!manifest.kdf?.salt || !manifest.iv || !manifest.authTag) {
        throw new Error('MIGRATION_CORRUPT');
      }
      const key = scryptSync(passphrase, Buffer.from(manifest.kdf.salt, 'base64'), SCRYPT_KEYLEN, {
        N: manifest.kdf.N ?? SCRYPT_N,
        r: manifest.kdf.r ?? SCRYPT_R,
        p: manifest.kdf.p ?? SCRYPT_P,
        maxmem: SCRYPT_MAXMEM,
      });
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(manifest.iv, 'base64'));
      decipher.setAAD(MIGRATION_AAD);
      decipher.setAuthTag(Buffer.from(manifest.authTag, 'base64'));
      decryptedTarGz = join(workDir, 'payload.tar.gz');
      try {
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

    // 5. Rewrite source machine paths, re-sanitize device bindings, and re-encrypt portable secrets.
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

    // 6. Archive current live SQLite on `<dataRoot>` volume before replacing.
    mkdirSync(options.dataRoot, { recursive: true, mode: 0o700 });
    const currentSqlite = join(options.dataRoot, 'workspace.sqlite');
    let previousArchiveDir: string | undefined;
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
        }
      }
    } else {
      for (const suffix of ['-wal', '-shm']) {
        rmSync(`${currentSqlite}${suffix}`, { force: true });
      }
    }

    // 7. Atomically promote restored SQLite.
    const stagingPromote = join(options.dataRoot, `.workspace.import.${randomUUID().slice(0, 8)}.sqlite`);
    try {
      copyFileSync(stagedSqlitePath, stagingPromote);
      renameSync(stagingPromote, currentSqlite);
    } catch (err) {
      rmSync(stagingPromote, { force: true });
      throw err;
    }

    // 8. Restore artifacts, attachments (clearing stale hardlink views), skills, subdirs, configs, optional bots.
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
      copyTreeSafe(skillsUnpacked, destSkills);
      try {
        restoredSkills = readdirSync(skillsUnpacked).filter((n) => !n.startsWith('.')).length;
      } catch {
        restoredSkills = 0;
      }
    }

    for (const subdir of EXPORTED_SUBDIRS) {
      const src = join(unpackedDir, subdir);
      if (existsSync(src)) copyTreeSafe(src, join(options.dataRoot, subdir));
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
      copyTreeSafe(botsUnpacked, resolveBotWorkspacesRoot(options.dataRoot));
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
