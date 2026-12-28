import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { formatHostError } from '@tidehand/i18n/errors';
import * as tar from 'tar';
import type { SecretBackend } from '../core/secrets';
import { createDiagnosticsService } from '../diagnostics';
import { registerStorageLayout, unregisterStorageLayout } from '../policy/storage-layout';
import { createHostIdentityService } from '../remote/identity';
import {
  createManualBackup,
  deleteBackup,
  listMigrationBackups,
  pruneOldBackups,
  restoreFromBackup,
  snapshotBeforeMigration,
  verifyBackupSnapshot,
} from './backup';
import { blobFilePath, ensureBlobStored, gcUnusedBlobs } from './backup-blobs';
import {
  resetBackupLocation,
  resolveActiveBackupDir,
  resolveBackupConfigPath,
  setBackupLocation,
  validateBackupDirectory,
} from './backup-location';
import { CURRENT_SCHEMA_VERSION, openWorkspace } from './sqlite';
import { collectWorkspaceStorageOverview, reclaimWorkspaceDatabaseSpace } from './storage-stats';
import {
  exportWorkspaceMigrationArchive,
  importWorkspaceMigrationArchive,
  inspectWorkspaceMigrationArchive,
} from './workspace-migration';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeXorSecretBackend(machineTag: string): SecretBackend {
  const key = createHash('sha256').update(machineTag).digest();
  const xor = (buf: Buffer) => Buffer.from(buf.map((b, i) => b ^ key[i % key.length]!));
  return {
    isAvailable: async () => true,
    encrypt: async (plaintext: string) => xor(Buffer.from(`${machineTag}:${plaintext}`, 'utf8')),
    decrypt: async (ciphertext: Buffer) => {
      const decoded = xor(ciphertext).toString('utf8');
      if (!decoded.startsWith(`${machineTag}:`)) {
        throw new Error('WRONG_MACHINE_KEYCHAIN');
      }
      return { result: decoded.slice(machineTag.length + 1), shouldReEncrypt: false };
    },
  };
}

test('backup-location: validates unsafe paths, blocks derived symlink escape, preserves snapshots on empty collision, and falls back for auto-backups', () => {
  const base = makeTempDir('th-backup-loc-');
  const userDataDir = join(base, 'UserData');
  const dataRoot = join(userDataDir, 'workspace');
  const assetsRoot = join(base, 'UserAssets');
  const customEmpty = join(base, 'ExternalEmpty');
  const customNonEmpty = join(base, 'ExternalNonEmpty');
  const symlinkTrap = join(base, 'SymlinkTrap');
  mkdirSync(dataRoot, { recursive: true });
  mkdirSync(assetsRoot, { recursive: true });
  mkdirSync(customEmpty, { recursive: true });
  mkdirSync(customNonEmpty, { recursive: true });
  mkdirSync(symlinkTrap, { recursive: true });
  writeFileSync(join(customNonEmpty, 'unrelated-note.txt'), 'keep me safe');
  writeFileSync(join(symlinkTrap, 'doc.txt'), 'non-empty');
  symlinkSync(dataRoot, join(symlinkTrap, 'TideHand Backups'));

  registerStorageLayout(dataRoot, { userAssetsRoot: assetsRoot });
  try {
    // Rejects unsafe/overlapping paths & derived subfolder symlink escape (CR P0-3).
    assert.equal(validateBackupDirectory(dataRoot, dataRoot).errorCode, 'BACKUP_PATH_OVERLAPS_DATA');
    assert.equal(validateBackupDirectory(dataRoot, join(dataRoot, 'nested')).errorCode, 'BACKUP_PATH_OVERLAPS_DATA');
    assert.equal(validateBackupDirectory(dataRoot, assetsRoot).errorCode, 'BACKUP_PATH_OVERLAPS_DATA');
    assert.equal(validateBackupDirectory(dataRoot, homedir()).errorCode, 'BACKUP_PATH_SYSTEM_DIR');
    assert.equal(validateBackupDirectory(dataRoot, '/').errorCode, 'BACKUP_PATH_SYSTEM_DIR');
    assert.equal(validateBackupDirectory(dataRoot, 'relative/path').errorCode, 'BACKUP_PATH_INVALID');
    assert.equal(validateBackupDirectory(dataRoot, symlinkTrap).valid, false);
    assert.equal(validateBackupDirectory(dataRoot, symlinkTrap).errorCode, 'BACKUP_PATH_INVALID');

    // Isolates non-empty folder inside `TideHand Backups/`.
    const nonEmptyCheck = validateBackupDirectory(dataRoot, customNonEmpty, { allowCreate: false });
    assert.equal(nonEmptyCheck.valid, true);
    assert.equal(nonEmptyCheck.willUseSubdir, true);
    assert.equal(nonEmptyCheck.resolvedDir, join(customNonEmpty, 'TideHand Backups'));

    // Empty folder is used directly without subfolder.
    const emptyCheck = validateBackupDirectory(dataRoot, customEmpty, { allowCreate: false });
    assert.equal(emptyCheck.valid, true);
    assert.equal(emptyCheck.willUseSubdir, false);
    assert.equal(emptyCheck.resolvedDir, customEmpty);

    // Pre-plant an empty collision folder with the exact snapshot ID at destination (CR P0-4):
    // move must replace the incomplete target instead of skipping and deleting source.
    const store = openWorkspace(dataRoot);
    const snap = createManualBackup(store.db!, dataRoot, CURRENT_SCHEMA_VERSION, { userDataDir });
    const targetSubdir = join(customNonEmpty, 'TideHand Backups');
    mkdirSync(join(targetSubdir, snap.id), { recursive: true });

    const moved = setBackupLocation(dataRoot, customNonEmpty, { mode: 'move', userDataDir });
    assert.equal(moved.movedCount, 1);
    assert.equal(moved.location.isCustom, true);
    assert.equal(moved.location.activeDir, targetSubdir);
    assert.equal(existsSync(resolveBackupConfigPath(dataRoot, userDataDir)), true);
    assert.equal(existsSync(join(customNonEmpty, 'unrelated-note.txt')), true);
    assert.equal(existsSync(join(targetSubdir, snap.id, 'workspace.sqlite')), true);
    assert.equal(
      listMigrationBackups(dataRoot, { userDataDir }).some((b) => b.id === snap.id),
      true,
    );

    // Simulate external disk disconnected by removing parent directory.
    const disconnectedParent = join(base, 'DisconnectedMount', 'DriveA');
    mkdirSync(disconnectedParent, { recursive: true });
    setBackupLocation(dataRoot, disconnectedParent, { mode: 'new_only', userDataDir });
    rmSync(join(base, 'DisconnectedMount'), { recursive: true, force: true });

    const manualState = resolveActiveBackupDir(dataRoot, { userDataDir });
    assert.equal(manualState.available, false);
    assert.equal(manualState.unavailableReason, 'BACKUP_DIR_UNAVAILABLE');
    assert.throws(
      () => createManualBackup(store.db!, dataRoot, CURRENT_SCHEMA_VERSION, { userDataDir }),
      /BACKUP_DIR_UNAVAILABLE/,
    );

    // Automatic pre-migration snapshot falls back to `<dataRoot>/backups` cleanly.
    const autoFallback = resolveActiveBackupDir(dataRoot, { userDataDir, fallbackToDefault: true });
    assert.equal(autoFallback.available, true);
    assert.equal(autoFallback.fallbackActive, true);
    const autoSnap = snapshotBeforeMigration(store.db!, dataRoot, CURRENT_SCHEMA_VERSION, { userDataDir });
    assert.equal(existsSync(join(dataRoot, 'backups', autoSnap.id, 'workspace.sqlite')), true);

    // Startup recovery window (`includeFallbackDefault: true`) discovers default fallback snapshot.
    const recoveryList = listMigrationBackups(dataRoot, { userDataDir, includeFallbackDefault: true });
    assert.equal(
      recoveryList.some((b) => b.id === autoSnap.id),
      true,
    );

    // Reset back to default.
    const resetRes = resetBackupLocation(dataRoot, { mode: 'new_only', userDataDir });
    assert.equal(resetRes.location.isCustom, false);
    store.close();
  } finally {
    unregisterStorageLayout(dataRoot);
    rmSync(base, { recursive: true, force: true });
  }
});

test('backup v2: deduplicates attachments, self-heals bit-rot blobs, enforces strict SHA256SUMS, restores v1 & v2 cleanly, and counts shared blobs once in budget', () => {
  const base = makeTempDir('th-backup-v2-');
  const userDataDir = join(base, 'UserData');
  const dataRoot = join(userDataDir, 'workspace');
  const assetsRoot = join(base, 'UserAssets');
  const externalBackupDir = join(base, 'ExternalBackups');
  mkdirSync(dataRoot, { recursive: true });
  mkdirSync(join(assetsRoot, 'skills', 'demo-skill'), { recursive: true });
  mkdirSync(join(assetsRoot, 'bots', 'bot-1'), { recursive: true });
  mkdirSync(join(dataRoot, 'attachments'), { recursive: true });
  mkdirSync(join(dataRoot, 'attachment-views', '11111111-1111-1111-1111-111111111111'), { recursive: true });
  mkdirSync(join(dataRoot, 'turn-changes', 'sess-1'), { recursive: true });
  mkdirSync(join(dataRoot, 'plugins', 'ext-1'), { recursive: true });
  mkdirSync(join(dataRoot, 'themes'), { recursive: true });

  registerStorageLayout(dataRoot, { userAssetsRoot: assetsRoot });
  try {
    const store = openWorkspace(dataRoot);
    const attId = '11111111-1111-1111-1111-111111111111';
    const attBytes = Buffer.from('binary-attachment-payload-v2-test');
    const attSha = createHash('sha256').update(attBytes).digest('hex');
    writeFileSync(join(dataRoot, 'attachments', attId), attBytes);
    writeFileSync(join(dataRoot, 'attachment-views', attId, 'photo.png'), 'stale-view');
    writeFileSync(join(assetsRoot, 'skills', 'demo-skill', 'SKILL.md'), '# Demo Skill');
    writeFileSync(join(assetsRoot, 'bots', 'bot-1', 'notes.md'), 'BOT workspace file');
    writeFileSync(join(dataRoot, 'turn-changes', 'sess-1', 'chg-1.json'), '{"ok":true}');
    writeFileSync(join(dataRoot, 'plugins', 'ext-1', 'manifest.json'), '{"id":"ext-1"}');
    writeFileSync(join(dataRoot, 'themes', 'custom.json'), '{"name":"Ocean"}');
    writeFileSync(join(dataRoot, 'appearance.json'), '{"mode":"dark"}');

    store.put('bots', { id: 'bot-1', name: 'Helper', workspacePath: join(assetsRoot, 'bots', 'bot-1') });
    store.put('attachments', { id: attId, name: 'photo.png', sha256: attSha, bytes: attBytes.length });
    store.put('skills', {
      id: 'skill-1',
      slug: 'demo-skill',
      root: join(assetsRoot, 'skills', 'demo-skill'),
      path: join(assetsRoot, 'skills', 'demo-skill', 'SKILL.md'),
    });

    setBackupLocation(dataRoot, externalBackupDir, { mode: 'new_only', userDataDir });

    const snap1 = createManualBackup(store.db!, dataRoot, CURRENT_SCHEMA_VERSION, {
      userDataDir,
      includeBotWorkspaces: false,
    });
    const snap2 = createManualBackup(store.db!, dataRoot, CURRENT_SCHEMA_VERSION, {
      userDataDir,
      includeBotWorkspaces: true,
    });

    assert.equal(snap1.formatVersion, 2);
    assert.equal(snap1.attachmentCount, 1);
    assert.equal(snap2.includesBotWorkspaces, true);
    assert.equal(snap2.verified, true);
    assert.equal(existsSync(blobFilePath(externalBackupDir, attSha)), true);

    // CR P1-3: same-length bit-rot blob in `_blobs/` is detected & self-healed by ensureBlobStored.
    const corruptSameLen = Buffer.from('Xinary-attachment-payload-v2-test');
    assert.equal(corruptSameLen.length, attBytes.length);
    writeFileSync(blobFilePath(externalBackupDir, attSha), corruptSameLen);
    assert.equal(verifyBackupSnapshot(externalBackupDir, snap2.id).ok, false);
    const healed = ensureBlobStored(externalBackupDir, join(dataRoot, 'attachments', attId), attSha);
    assert.equal(healed.deduplicated, false);
    assert.equal(verifyBackupSnapshot(externalBackupDir, snap2.id).ok, true);

    // CR P0-5: deleting or emptying SHA256SUMS or injecting an unverified file in v2 MUST fail verification.
    const sumsPath = join(externalBackupDir, snap1.id, 'SHA256SUMS');
    const origSums = readFileSync(sumsPath, 'utf8');
    rmSync(sumsPath);
    assert.equal(verifyBackupSnapshot(externalBackupDir, snap1.id).reason, 'CHECKSUM_MISSING');
    assert.throws(() => restoreFromBackup(dataRoot, snap1.id, { userDataDir }), /BACKUP_CORRUPT/);
    writeFileSync(sumsPath, '\n');
    assert.equal(verifyBackupSnapshot(externalBackupDir, snap1.id).reason, 'CHECKSUM_EMPTY');
    writeFileSync(sumsPath, origSums);
    writeFileSync(join(externalBackupDir, snap1.id, 'injected.txt'), 'evil');
    assert.equal(verifyBackupSnapshot(externalBackupDir, snap1.id).reason, 'CHECKSUM_COVERAGE_MISMATCH');
    rmSync(join(externalBackupDir, snap1.id, 'injected.txt'));
    // macOS Finder `.DS_Store` metadata file must not break snapshot checksum coverage.
    writeFileSync(join(externalBackupDir, snap1.id, '.DS_Store'), 'finder-meta');
    assert.equal(verifyBackupSnapshot(externalBackupDir, snap1.id).ok, true);
    rmSync(join(externalBackupDir, snap1.id, '.DS_Store'));

    // Plant a stale skill directory that should be cleanly replaced (archived to pre-restore) on restore (CR P1-2).
    mkdirSync(join(assetsRoot, 'skills', 'stale-skill'), { recursive: true });
    writeFileSync(join(assetsRoot, 'skills', 'stale-skill', 'SKILL.md'), '# Stale');

    // Wipe live assets & restore from verified snap2.
    store.close();
    rmSync(join(dataRoot, 'attachments', attId), { force: true });
    rmSync(join(assetsRoot, 'skills', 'demo-skill'), { recursive: true, force: true });
    rmSync(join(assetsRoot, 'bots', 'bot-1'), { recursive: true, force: true });
    rmSync(join(dataRoot, 'appearance.json'), { force: true });

    const restored = restoreFromBackup(dataRoot, snap2.id, { userDataDir });
    assert.equal(restored.restoredId, snap2.id);
    assert.equal(restored.restoredAttachments, 1);
    assert.equal(restored.restoredSkills, true);
    assert.equal(restored.restoredBotWorkspaces, true);
    assert.ok(restored.previousArchiveDir?.startsWith(join(dataRoot, 'backups', 'pre-restore-')));
    assert.deepEqual(readFileSync(join(dataRoot, 'attachments', attId)), attBytes);
    assert.equal(existsSync(join(dataRoot, 'attachment-views', attId)), false);
    assert.equal(readFileSync(join(assetsRoot, 'skills', 'demo-skill', 'SKILL.md'), 'utf8'), '# Demo Skill');
    assert.equal(existsSync(join(assetsRoot, 'skills', 'stale-skill')), false);
    assert.equal(readFileSync(join(assetsRoot, 'bots', 'bot-1', 'notes.md'), 'utf8'), 'BOT workspace file');
    assert.equal(readFileSync(join(dataRoot, 'appearance.json'), 'utf8'), '{"mode":"dark"}');

    // Legacy v1 snapshot compatibility: snapshot without formatVersion/SHA256SUMS restores cleanly.
    const v1Id = `manual-14-${Date.now()}-legacyv1`;
    const v1Dir = join(externalBackupDir, v1Id);
    mkdirSync(v1Dir, { recursive: true });
    writeFileSync(join(v1Dir, 'workspace.sqlite'), readFileSync(join(externalBackupDir, snap2.id, 'workspace.sqlite')));
    writeFileSync(
      join(v1Dir, 'manifest.json'),
      JSON.stringify({ version: 14, kind: 'manual', createdAt: Date.now(), artifactIds: [] }),
    );
    assert.equal(verifyBackupSnapshot(externalBackupDir, v1Id).ok, true);
    const restoredV1 = restoreFromBackup(dataRoot, v1Id, { userDataDir });
    assert.equal(restoredV1.restoredId, v1Id);

    // Dual byte-budget pruning preserves manual snapshots and GCs blobs on deletion.
    const reopened = openWorkspace(dataRoot);
    snapshotBeforeMigration(reopened.db!, dataRoot, CURRENT_SCHEMA_VERSION, { userDataDir });
    snapshotBeforeMigration(reopened.db!, dataRoot, CURRENT_SCHEMA_VERSION, { userDataDir });
    const pruned = pruneOldBackups(dataRoot, { userDataDir, maxAutoBudgetBytes: 1024 });
    assert.ok(pruned.removedBackups >= 1);
    const remaining = listMigrationBackups(dataRoot, { userDataDir });
    assert.equal(remaining.filter((b) => b.kind === 'migration').length, 1);
    assert.equal(remaining.filter((b) => b.kind === 'manual').length, 3);

    for (const item of remaining) {
      deleteBackup(dataRoot, item.id, { userDataDir });
    }
    assert.equal(gcUnusedBlobs(externalBackupDir).removedBlobs, 0);
    assert.equal(existsSync(blobFilePath(externalBackupDir, attSha)), false);
    reopened.close();
  } finally {
    unregisterStorageLayout(dataRoot);
    rmSync(base, { recursive: true, force: true });
  }
});

test('storage-stats: computes async storage breakdown excluding project user annotations from caches and reclaims SQLite freelist via VACUUM', async () => {
  const base = makeTempDir('th-storage-stats-');
  const dataRoot = join(base, 'workspace');
  const assetsRoot = join(base, 'assets');
  mkdirSync(join(dataRoot, 'attachments'), { recursive: true });
  mkdirSync(join(dataRoot, 'model-runtimes'), { recursive: true });
  mkdirSync(join(dataRoot, 'projects', 'prj-1', 'thumbs'), { recursive: true });
  mkdirSync(join(dataRoot, 'projects', 'prj-1', 'parsed'), { recursive: true });
  mkdirSync(join(assetsRoot, 'bots', 'b1'), { recursive: true });
  registerStorageLayout(dataRoot, { userAssetsRoot: assetsRoot });

  try {
    writeFileSync(join(dataRoot, 'attachments', randomUUID()), Buffer.alloc(64 * 1024, 1));
    writeFileSync(join(dataRoot, 'model-runtimes', 'model.bin'), Buffer.alloc(128 * 1024, 2));
    writeFileSync(join(dataRoot, 'projects', 'prj-1', 'thumbs', 't.jpg'), Buffer.alloc(16 * 1024, 4));
    // User annotations under `parsed/` must NOT be counted as rebuildable runtime cache (CR P2-2).
    writeFileSync(join(dataRoot, 'projects', 'prj-1', 'parsed', 'annotations.json'), Buffer.alloc(50 * 1024, 5));
    writeFileSync(join(assetsRoot, 'bots', 'b1', 'doc.txt'), Buffer.alloc(32 * 1024, 3));

    const store = openWorkspace(dataRoot);
    const bigText = 'x'.repeat(20_000);
    for (let i = 0; i < 40; i += 1) {
      store.put('messages', { id: `msg-${i}`, text: bigText });
    }
    for (let i = 0; i < 40; i += 1) {
      store.remove('messages', `msg-${i}`);
    }

    const overview = await collectWorkspaceStorageOverview({ dataRoot, db: store.db });
    assert.ok(overview.databaseBytes > 0);
    assert.ok(overview.attachmentsBytes >= 64 * 1024);
    assert.equal(overview.runtimesBytes, 128 * 1024 + 16 * 1024);
    assert.ok(overview.botWorkspacesBytes >= 32 * 1024);
    assert.equal(overview.segments.length, 5);

    const reclaimed = reclaimWorkspaceDatabaseSpace({ dataRoot, db: store.db! });
    assert.ok(reclaimed.beforeBytes > 0);
    assert.ok(reclaimed.afterBytes <= reclaimed.beforeBytes);
    assert.ok(reclaimed.reclaimedBytes > 0);
    store.close();
  } finally {
    unregisterStorageLayout(dataRoot);
    rmSync(base, { recursive: true, force: true });
  }
});

test('workspace-migration: strips real host identity & relay secrets, blocks malicious KDF/newer-schema/symlink/tamper archives, and re-encrypts provider secrets', async () => {
  const base = makeTempDir('th-migration-');
  const machineAData = join(base, 'machine-a', 'workspace');
  const machineAAssets = join(base, 'machine-a-assets');
  const machineBData = join(base, 'machine-b', 'workspace');
  const machineBAssets = join(base, 'machine-b-assets');
  const archiveEncrypted = join(base, 'transfer-encrypted.thbackup');
  const archivePortable = join(base, 'transfer-portable.thbackup');

  mkdirSync(join(machineAData, 'attachments'), { recursive: true });
  mkdirSync(join(machineAAssets, 'skills', 'my-skill'), { recursive: true });
  mkdirSync(join(machineAAssets, 'bots', 'bot-alpha'), { recursive: true });
  mkdirSync(machineBData, { recursive: true });
  mkdirSync(machineBAssets, { recursive: true });

  registerStorageLayout(machineAData, { userAssetsRoot: machineAAssets });
  registerStorageLayout(machineBData, { userAssetsRoot: machineBAssets });

  const keychainA = makeXorSecretBackend('machine-A');
  const keychainB = makeXorSecretBackend('machine-B');

  try {
    const storeA = openWorkspace(machineAData);
    const attId = '22222222-2222-2222-2222-222222222222';
    const attPayload = Buffer.from('cross-machine-image-bytes');
    writeFileSync(join(machineAData, 'attachments', attId), attPayload);
    writeFileSync(join(machineAAssets, 'skills', 'my-skill', 'SKILL.md'), '# My Skill');
    writeFileSync(join(machineAAssets, 'bots', 'bot-alpha', 'hello.txt'), 'from machine A');
    writeFileSync(join(machineAData, 'appearance.json'), '{"themeId":"stone"}');

    // Create a REAL HostIdentity on Machine A (populates `remote_identity` + `remote-host-identity-seed` + `remote-webhook-seal-privkey`).
    const vaultA = {
      get: async (id: string) => {
        const rec = storeA.get<{ id: string; value?: string }>('secret_material', id);
        if (!rec?.value) return undefined;
        return (await keychainA.decrypt(Buffer.from(rec.value, 'base64'))).result;
      },
      set: async (id: string, value: string) => {
        const enc = (await keychainA.encrypt(value)).toString('base64');
        storeA.put('secret_material', { id, value: enc });
      },
    };
    const identityA = await createHostIdentityService(storeA, vaultA).ensure();
    await vaultA.set('remote-relay-host-token-deadbeef12345678', 'host-token-machine-A');
    await vaultA.set('remote-relay-register-secret-deadbeef12345678', 'reg-secret-machine-A');
    await vaultA.set('provider-openai', 'sk-live-secret-123');

    storeA.put('bots', {
      id: 'bot-alpha',
      name: 'Alpha',
      workspacePath: join(machineAAssets, 'bots', 'bot-alpha'),
    });
    storeA.put('skills', {
      id: 'sk-1',
      slug: 'my-skill',
      root: join(machineAAssets, 'skills', 'my-skill'),
      path: join(machineAAssets, 'skills', 'my-skill', 'SKILL.md'),
    });
    storeA.put('attachments', { id: attId, name: 'pic.png', bytes: attPayload.length });
    storeA.put('remote_devices', { id: 'dev-1', deviceId: 'dev-1', status: 'paired' });
    storeA.put('remote_settings', {
      id: 'default',
      enabled: true,
      relayUrl: 'https://relay.example.com',
    });

    // 1. Encrypted export WITH secrets & BOT workspaces.
    const exported = await exportWorkspaceMigrationArchive({
      db: storeA.db!,
      dataRoot: machineAData,
      destPath: archiveEncrypted,
      appVersion: '0.1.39',
      includeSecrets: true,
      passphrase: 'correct-horse-battery',
      includeBotWorkspaces: true,
      secretBackend: keychainA,
    });
    assert.equal(exported.saved, true);
    assert.equal(exported.encrypted, true);
    assert.equal(exported.includesSecrets, true);

    const inspected = await inspectWorkspaceMigrationArchive(archiveEncrypted);
    assert.equal(inspected.valid, true);
    assert.equal(inspected.encrypted, true);
    assert.equal(inspected.includesSecrets, true);

    await assert.rejects(
      () =>
        importWorkspaceMigrationArchive({
          archivePath: archiveEncrypted,
          dataRoot: machineBData,
          passphrase: 'wrong-passphrase-123',
          secretBackend: keychainB,
        }),
      /MIGRATION_INVALID_PASSPHRASE/,
    );

    const imported = await importWorkspaceMigrationArchive({
      archivePath: archiveEncrypted,
      dataRoot: machineBData,
      passphrase: 'correct-horse-battery',
      secretBackend: keychainB,
    });
    assert.equal(imported.imported, true);
    assert.equal(imported.restoredSecrets, 1); // ONLY provider-openai, NOT host seed/webhook/relay tokens!
    assert.ok(imported.strippedDeviceBindings.includes('remote_identity'));
    assert.ok(imported.strippedDeviceBindings.includes('remote_devices'));
    assert.ok(imported.strippedDeviceBindings.includes('remote_host_secrets'));

    // Verify Machine B gets a brand-new host identity & public key (CR P0-2)!
    const storeB = openWorkspace(machineBData);
    const vaultB = {
      get: async (id: string) => {
        const rec = storeB.get<{ id: string; value?: string }>('secret_material', id);
        if (!rec?.value) return undefined;
        return (await keychainB.decrypt(Buffer.from(rec.value, 'base64'))).result;
      },
      set: async (id: string, value: string) => {
        const enc = (await keychainB.encrypt(value)).toString('base64');
        storeB.put('secret_material', { id, value: enc });
      },
    };
    assert.equal(await vaultB.get('provider-openai'), 'sk-live-secret-123');
    assert.equal(await vaultB.get('remote-relay-host-token-deadbeef12345678'), undefined);
    assert.equal(await vaultB.get('remote-relay-register-secret-deadbeef12345678'), undefined);
    assert.equal(await vaultB.get('remote-host-identity-seed'), undefined);
    assert.equal(storeB.list('remote_identity').length, 0);
    const identityB = await createHostIdentityService(storeB, vaultB).ensure();
    assert.notEqual(identityB.hostId, identityA.hostId);
    assert.notEqual(identityB.hostPubKeyB64u, identityA.hostPubKeyB64u);

    // Paths rewritten cleanly to machineBAssets.
    const botB = storeB.get<{ id: string; workspacePath: string }>('bots', 'bot-alpha');
    assert.equal(botB?.workspacePath, join(machineBAssets, 'bots', 'bot-alpha'));
    const skillB = storeB.get<{ id: string; root: string; path: string }>('skills', 'sk-1');
    assert.equal(skillB?.root, join(machineBAssets, 'skills', 'my-skill'));
    assert.equal(storeB.list('remote_devices').length, 0);
    storeB.close();

    // 2. Unencrypted portable export WITHOUT secrets strips remote_identity & secret_material.
    await exportWorkspaceMigrationArchive({
      db: storeA.db!,
      dataRoot: machineAData,
      destPath: archivePortable,
      appVersion: '0.1.39',
      includeSecrets: false,
      includeBotWorkspaces: false,
    });
    const machineCData = join(base, 'machine-c', 'workspace');
    mkdirSync(machineCData, { recursive: true });
    await importWorkspaceMigrationArchive({ archivePath: archivePortable, dataRoot: machineCData });
    const storeC = openWorkspace(machineCData);
    assert.equal(storeC.list('secret_material').length, 0);
    assert.equal(storeC.list('remote_identity').length, 0);
    storeC.close();

    // 3. Adversarial archives: malicious KDF params (CR P0-6), newer schema, symlink escape, and SHA256 tamper.
    const makeCustomArchive = async (
      name: string,
      manifestMutator: (m: Record<string, unknown>) => void,
      corruptPayload = false,
    ) => {
      const stage = makeTempDir('th-adv-');
      try {
        await tar.extract({ file: archiveEncrypted, cwd: stage });
        const mPath = join(stage, 'migration-manifest.json');
        const m = JSON.parse(readFileSync(mPath, 'utf8')) as Record<string, unknown>;
        manifestMutator(m);
        writeFileSync(mPath, JSON.stringify(m));
        if (corruptPayload) {
          writeFileSync(join(stage, 'payload.tar.gz.enc'), Buffer.from('corrupted'));
        }
        const out = join(base, name);
        await tar.create({ gzip: false, cwd: stage, file: out }, ['migration-manifest.json', 'payload.tar.gz.enc']);
        return out;
      } finally {
        rmSync(stage, { recursive: true, force: true });
      }
    };

    const badKdfArchive = await makeCustomArchive('bad-kdf.thbackup', (m) => {
      m.kdf = { algo: 'scrypt', N: 3, r: 8, p: 100_000, salt: Buffer.alloc(16).toString('base64') };
    });
    await assert.rejects(
      () =>
        importWorkspaceMigrationArchive({
          archivePath: badKdfArchive,
          dataRoot: machineCData,
          passphrase: 'correct-horse-battery',
        }),
      /^Error: MIGRATION_CORRUPT$/,
    );

    const newerSchemaArchive = await makeCustomArchive('newer-schema.thbackup', (m) => {
      m.schemaVersion = CURRENT_SCHEMA_VERSION + 99;
    });
    assert.equal((await inspectWorkspaceMigrationArchive(newerSchemaArchive)).errorCode, 'MIGRATION_NEWER_SCHEMA');
    await assert.rejects(
      () =>
        importWorkspaceMigrationArchive({
          archivePath: newerSchemaArchive,
          dataRoot: machineCData,
          passphrase: 'correct-horse-battery',
        }),
      /^Error: MIGRATION_NEWER_SCHEMA$/,
    );

    const tamperedArchive = await makeCustomArchive('tampered.thbackup', () => {}, true);
    await assert.rejects(
      () =>
        importWorkspaceMigrationArchive({
          archivePath: tamperedArchive,
          dataRoot: machineCData,
          passphrase: 'correct-horse-battery',
        }),
      /^Error: MIGRATION_CORRUPT$/,
    );

    // Symlink inside inner payload.tar.gz must be rejected with MIGRATION_UNSAFE_ARCHIVE.
    const symlinkStage = makeTempDir('th-sym-');
    const symlinkPayloadDir = join(symlinkStage, 'payload');
    const symlinkOuterDir = join(symlinkStage, 'outer');
    mkdirSync(symlinkPayloadDir, { recursive: true });
    mkdirSync(symlinkOuterDir, { recursive: true });
    symlinkSync('/etc/passwd', join(symlinkPayloadDir, 'evil-link'));
    await tar.create({ gzip: true, cwd: symlinkPayloadDir, file: join(symlinkOuterDir, 'payload.tar.gz') }, [
      'evil-link',
    ]);
    const sha = createHash('sha256')
      .update(readFileSync(join(symlinkOuterDir, 'payload.tar.gz')))
      .digest('hex');
    writeFileSync(
      join(symlinkOuterDir, 'migration-manifest.json'),
      JSON.stringify({
        format: 'tidehand-migration-v1',
        formatVersion: 1,
        createdAt: Date.now(),
        appVersion: '0.1.39',
        schemaVersion: CURRENT_SCHEMA_VERSION,
        encrypted: false,
        includesSecrets: false,
        includesBotWorkspaces: false,
        sourceUserAssetsRoot: machineAAssets,
        sourceDataRoot: machineAData,
        counts: { bots: 0, sessions: 0, messages: 0, memories: 0, attachments: 0, skills: 0 },
        payloadFile: 'payload.tar.gz',
        payloadSha256: sha,
      }),
    );
    const symlinkArchive = join(base, 'symlink-escape.thbackup');
    await tar.create({ gzip: false, cwd: symlinkOuterDir, file: symlinkArchive }, [
      'migration-manifest.json',
      'payload.tar.gz',
    ]);
    rmSync(symlinkStage, { recursive: true, force: true });

    await assert.rejects(
      () => importWorkspaceMigrationArchive({ archivePath: symlinkArchive, dataRoot: machineCData }),
      /^Error: MIGRATION_UNSAFE_ARCHIVE$/,
    );

    storeA.close();
  } finally {
    unregisterStorageLayout(machineAData);
    unregisterStorageLayout(machineBData);
    rmSync(base, { recursive: true, force: true });
  }
});

test('diagnostics RPC authorization guards & localized host error mapping (CR P1-6 & P1-9)', async () => {
  const base = makeTempDir('th-diag-auth-');
  const userDataDir = join(base, 'UserData');
  const dataRoot = join(userDataDir, 'workspace');
  const pickedDir = join(base, 'PickedDir');
  mkdirSync(dataRoot, { recursive: true });
  mkdirSync(pickedDir, { recursive: true });

  const store = openWorkspace(dataRoot);
  const diag = createDiagnosticsService({
    root: dataRoot,
    userDataDir,
    logDir: join(base, 'logs'),
    crashDumpsDir: join(base, 'dumps'),
    store,
    appVersion: '0.1.39',
    isPackaged: false,
    hooks: {
      saveZipFile: async () => ({ saved: false }),
      openPath: async () => true,
      openExternalUrl: async () => true,
      copyToClipboard: () => true,
      pickDirectory: async () => pickedDir,
      pickMigrationArchive: async () => join(base, 'never-picked.thbackup'),
    },
  });

  try {
    // Rejects arbitrary unpicked backup dir and migration archive path.
    assert.throws(
      () => diag.handlers['diagnostics.setBackupLocation']!({ dirPath: pickedDir, mode: 'new_only' }),
      /BACKUP_PATH_NOT_AUTHORIZED/,
    );
    await assert.rejects(
      async () =>
        diag.handlers['diagnostics.importMigrationArchive']!({ archivePath: join(base, 'unpicked.thbackup') }),
      /MIGRATION_PATH_NOT_AUTHORIZED/,
    );

    // Picking authorizes once and clears BOTH paired keys after consumption.
    const picked = (await diag.handlers['diagnostics.pickBackupLocation']!({})) as {
      canceled: boolean;
      resolvedPath?: string;
    };
    assert.equal(picked.canceled, false);
    assert.equal(picked.resolvedPath, pickedDir);
    const updated = diag.handlers['diagnostics.setBackupLocation']!({ dirPath: pickedDir, mode: 'new_only' }) as {
      location: { activeDir: string };
    };
    assert.equal(updated.location.activeDir, pickedDir);
    assert.throws(
      () => diag.handlers['diagnostics.setBackupLocation']!({ dirPath: pickedDir, mode: 'new_only' }),
      /BACKUP_PATH_NOT_AUTHORIZED/,
    );

    // Every new error code maps to a specific localized message (never generic fallback).
    const genericZh = formatHostError('UNKNOWN_DUMMY_CODE_XYZ', 'zh-CN').message;
    const genericEn = formatHostError('UNKNOWN_DUMMY_CODE_XYZ', 'en').message;
    for (const code of [
      'BACKUP_INSUFFICIENT_SPACE',
      'BACKUP_CORRUPT',
      'BACKUP_DIR_UNAVAILABLE',
      'BACKUP_PATH_OVERLAPS_DATA',
      'BACKUP_PATH_SYSTEM_DIR',
      'BACKUP_PATH_NOT_AUTHORIZED',
      'RECLAIM_INSUFFICIENT_SPACE',
      'MIGRATION_INVALID_PASSPHRASE',
      'MIGRATION_NEWER_SCHEMA',
      'MIGRATION_UNSAFE_ARCHIVE',
      'MIGRATION_CORRUPT',
      'MIGRATION_PATH_NOT_AUTHORIZED',
    ]) {
      assert.notEqual(formatHostError(code, 'zh-CN').message, genericZh, `Missing zh-CN error mapping for ${code}`);
      assert.notEqual(formatHostError(code, 'en').message, genericEn, `Missing en error mapping for ${code}`);
    }
  } finally {
    await diag.close();
    store.close();
    rmSync(base, { recursive: true, force: true });
  }
});
