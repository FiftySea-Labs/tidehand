import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { registerStorageLayout, unregisterStorageLayout } from '../policy/storage-layout';
import type { SecretBackend } from '../core/secrets';
import {
  createManualBackup,
  deleteBackup,
  listMigrationBackups,
  pruneOldBackups,
  restoreFromBackup,
  snapshotBeforeMigration,
  verifyBackupSnapshot,
} from './backup';
import { blobFilePath, gcUnusedBlobs } from './backup-blobs';
import {
  resetBackupLocation,
  resolveActiveBackupDir,
  resolveBackupConfigPath,
  setBackupLocation,
  validateBackupDirectory,
} from './backup-location';
import { openWorkspace } from './sqlite';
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

test('backup-location: validates unsafe paths, isolates non-empty folders, moves snapshots, and falls back for auto-backups', () => {
  const base = makeTempDir('th-backup-loc-');
  const userDataDir = join(base, 'UserData');
  const dataRoot = join(userDataDir, 'workspace');
  const assetsRoot = join(base, 'UserAssets');
  const customEmpty = join(base, 'ExternalEmpty');
  const customNonEmpty = join(base, 'ExternalNonEmpty');
  mkdirSync(dataRoot, { recursive: true });
  mkdirSync(assetsRoot, { recursive: true });
  mkdirSync(customEmpty, { recursive: true });
  mkdirSync(customNonEmpty, { recursive: true });
  writeFileSync(join(customNonEmpty, 'unrelated-note.txt'), 'keep me safe');

  registerStorageLayout(dataRoot, { userAssetsRoot: assetsRoot });
  try {
    // Rejects unsafe/overlapping paths.
    assert.equal(validateBackupDirectory(dataRoot, dataRoot).errorCode, 'BACKUP_PATH_OVERLAPS_DATA');
    assert.equal(validateBackupDirectory(dataRoot, join(dataRoot, 'nested')).errorCode, 'BACKUP_PATH_OVERLAPS_DATA');
    assert.equal(validateBackupDirectory(dataRoot, assetsRoot).errorCode, 'BACKUP_PATH_OVERLAPS_DATA');
    assert.equal(validateBackupDirectory(dataRoot, homedir()).errorCode, 'BACKUP_PATH_SYSTEM_DIR');
    assert.equal(validateBackupDirectory(dataRoot, '/').errorCode, 'BACKUP_PATH_SYSTEM_DIR');
    assert.equal(validateBackupDirectory(dataRoot, 'relative/path').errorCode, 'BACKUP_PATH_INVALID');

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

    // Create a snapshot in default location, then switch with `mode: 'move'`.
    const store = openWorkspace(dataRoot);
    const snap = createManualBackup(store.db!, dataRoot, 25, { userDataDir });
    const moved = setBackupLocation(dataRoot, customNonEmpty, { mode: 'move', userDataDir });
    assert.equal(moved.movedCount, 1);
    assert.equal(moved.location.isCustom, true);
    assert.equal(moved.location.activeDir, join(customNonEmpty, 'TideHand Backups'));
    assert.equal(existsSync(resolveBackupConfigPath(dataRoot, userDataDir)), true);
    assert.equal(existsSync(join(customNonEmpty, 'unrelated-note.txt')), true);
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
    assert.throws(() => createManualBackup(store.db!, dataRoot, 25, { userDataDir }), /BACKUP_DIR_UNAVAILABLE/);

    // Automatic pre-migration snapshot falls back to `<dataRoot>/backups` cleanly.
    const autoFallback = resolveActiveBackupDir(dataRoot, { userDataDir, fallbackToDefault: true });
    assert.equal(autoFallback.available, true);
    assert.equal(autoFallback.fallbackActive, true);
    const autoSnap = snapshotBeforeMigration(store.db!, dataRoot, 25, { userDataDir });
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

test('backup v2: deduplicates attachments via _blobs, verifies SHA256SUMS, restores full assets, and prunes by budget + GC', () => {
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

    // Create 2 manual snapshots: first WITHOUT BOT workspaces, second WITH BOT workspaces.
    const snap1 = createManualBackup(store.db!, dataRoot, 25, { userDataDir, includeBotWorkspaces: false });
    const snap2 = createManualBackup(store.db!, dataRoot, 25, { userDataDir, includeBotWorkspaces: true });

    assert.equal(snap1.formatVersion, 2);
    assert.equal(snap1.attachmentCount, 1);
    assert.equal(snap1.includesBotWorkspaces, false);
    assert.equal(snap2.includesBotWorkspaces, true);
    assert.equal(snap2.verified, true);
    assert.equal(snap2.counts?.bots, 1);
    assert.equal(snap2.counts?.attachments, 1);
    assert.equal(existsSync(blobFilePath(externalBackupDir, attSha)), true);

    // Tamper check detects corrupt snapshot before touching live files.
    const tamperCopyId = snap1.id;
    writeFileSync(join(externalBackupDir, tamperCopyId, 'manifest.json'), '{"tampered":true}');
    assert.equal(verifyBackupSnapshot(externalBackupDir, tamperCopyId).ok, false);
    assert.throws(() => restoreFromBackup(dataRoot, tamperCopyId, { userDataDir }), /BACKUP_CORRUPT/);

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
    // `pre-restore-*` is strictly placed under `<dataRoot>/backups` (same volume, no EXDEV).
    assert.ok(restored.previousArchiveDir?.startsWith(join(dataRoot, 'backups', 'pre-restore-')));
    // Restored files verified on disk; stale view cleared.
    assert.deepEqual(readFileSync(join(dataRoot, 'attachments', attId)), attBytes);
    assert.equal(existsSync(join(dataRoot, 'attachment-views', attId)), false);
    assert.equal(readFileSync(join(assetsRoot, 'skills', 'demo-skill', 'SKILL.md'), 'utf8'), '# Demo Skill');
    assert.equal(readFileSync(join(assetsRoot, 'bots', 'bot-1', 'notes.md'), 'utf8'), 'BOT workspace file');
    assert.equal(readFileSync(join(dataRoot, 'appearance.json'), 'utf8'), '{"mode":"dark"}');

    // Dual byte-budget pruning keeps newest 1 auto backup even under tight budget, preserves manual backups, and GCs blobs.
    const reopened = openWorkspace(dataRoot);
    snapshotBeforeMigration(reopened.db!, dataRoot, 25, { userDataDir });
    snapshotBeforeMigration(reopened.db!, dataRoot, 25, { userDataDir });
    const pruned = pruneOldBackups(dataRoot, { userDataDir, maxAutoBudgetBytes: 1024 });
    assert.ok(pruned.removedBackups >= 1);
    const remaining = listMigrationBackups(dataRoot, { userDataDir });
    assert.equal(remaining.filter((b) => b.kind === 'migration').length, 1);
    assert.equal(remaining.filter((b) => b.kind === 'manual').length, 2);

    // Delete all snapshots -> GC removes unreferenced blob from `_blobs/`.
    for (const item of remaining) {
      deleteBackup(dataRoot, item.id, { userDataDir });
    }
    const gcAfter = gcUnusedBlobs(externalBackupDir);
    assert.equal(gcAfter.removedBlobs, 0); // Already GC'd by deleteBackup.
    assert.equal(existsSync(blobFilePath(externalBackupDir, attSha)), false);
    reopened.close();
  } finally {
    unregisterStorageLayout(dataRoot);
    rmSync(base, { recursive: true, force: true });
  }
});

test('storage-stats: computes storage breakdown and reclaims SQLite freelist space via VACUUM', () => {
  const base = makeTempDir('th-storage-stats-');
  const dataRoot = join(base, 'workspace');
  const assetsRoot = join(base, 'assets');
  mkdirSync(join(dataRoot, 'attachments'), { recursive: true });
  mkdirSync(join(dataRoot, 'model-runtimes'), { recursive: true });
  mkdirSync(join(assetsRoot, 'bots', 'b1'), { recursive: true });
  registerStorageLayout(dataRoot, { userAssetsRoot: assetsRoot });

  try {
    writeFileSync(join(dataRoot, 'attachments', randomUUID()), Buffer.alloc(64 * 1024, 1));
    writeFileSync(join(dataRoot, 'model-runtimes', 'model.bin'), Buffer.alloc(128 * 1024, 2));
    writeFileSync(join(assetsRoot, 'bots', 'b1', 'doc.txt'), Buffer.alloc(32 * 1024, 3));

    const store = openWorkspace(dataRoot);
    const bigText = 'x'.repeat(20_000);
    for (let i = 0; i < 40; i += 1) {
      store.put('messages', { id: `msg-${i}`, text: bigText });
    }
    for (let i = 0; i < 40; i += 1) {
      store.remove('messages', `msg-${i}`);
    }

    const overview = collectWorkspaceStorageOverview({ dataRoot, db: store.db });
    assert.ok(overview.databaseBytes > 0);
    assert.ok(overview.attachmentsBytes >= 64 * 1024);
    assert.ok(overview.runtimesBytes >= 128 * 1024);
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

test('workspace-migration: encrypted cross-machine round-trip re-encrypts secrets, rewrites paths, strips device bindings, and rejects bad passphrase', async () => {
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
      hostId: 'host-A-secret-id',
      relayHostToken: 'tok-A',
    });

    const cipherA = (await keychainA.encrypt('sk-live-secret-123')).toString('base64');
    storeA.put('secret_material', { id: 'provider-openai', value: cipherA });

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
    assert.equal(exported.includesBotWorkspaces, true);
    assert.equal(exported.counts?.bots, 1);

    // Inspect archive without passphrase -> reads manifest cleanly.
    const inspected = await inspectWorkspaceMigrationArchive(archiveEncrypted);
    assert.equal(inspected.valid, true);
    assert.equal(inspected.encrypted, true);
    assert.equal(inspected.includesSecrets, true);
    assert.equal(inspected.counts?.attachments, 1);

    // Wrong passphrase must fail with MIGRATION_INVALID_PASSPHRASE.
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

    // Correct passphrase imports cleanly on Machine B.
    const imported = await importWorkspaceMigrationArchive({
      archivePath: archiveEncrypted,
      dataRoot: machineBData,
      passphrase: 'correct-horse-battery',
      secretBackend: keychainB,
    });
    assert.equal(imported.imported, true);
    assert.equal(imported.requiresRestart, true);
    assert.equal(imported.restoredSecrets, 1);
    assert.equal(imported.skippedSecrets, 0);
    assert.equal(imported.restoredAttachments, 1);
    assert.equal(imported.restoredSkills, 1);
    assert.equal(imported.restoredBotWorkspaces, true);
    assert.ok(imported.strippedDeviceBindings.includes('remote_devices'));

    // Verify Machine B state: secret re-encrypted with keychainB, paths rewritten to machineBAssets, device bindings stripped!
    const storeB = openWorkspace(machineBData);
    const secretB = storeB.get<{ id: string; value: string }>('secret_material', 'provider-openai');
    assert.ok(secretB?.value);
    const decryptedB = await keychainB.decrypt(Buffer.from(secretB.value, 'base64'));
    assert.equal(decryptedB.result, 'sk-live-secret-123');

    const botB = storeB.get<{ id: string; workspacePath: string }>('bots', 'bot-alpha');
    assert.equal(botB?.workspacePath, join(machineBAssets, 'bots', 'bot-alpha'));
    const skillB = storeB.get<{ id: string; root: string; path: string }>('skills', 'sk-1');
    assert.equal(skillB?.root, join(machineBAssets, 'skills', 'my-skill'));
    assert.equal(skillB?.path, join(machineBAssets, 'skills', 'my-skill', 'SKILL.md'));

    assert.equal(storeB.list('remote_devices').length, 0);
    const remoteSettingsB = storeB.get<{
      id: string;
      enabled?: boolean;
      hostId?: string;
      relayHostToken?: string;
      relayUrl?: string;
    }>('remote_settings', 'default');
    assert.equal(remoteSettingsB?.enabled, false);
    assert.equal(remoteSettingsB?.hostId, undefined);
    assert.equal(remoteSettingsB?.relayHostToken, undefined);
    assert.equal(remoteSettingsB?.relayUrl, 'https://relay.example.com');

    assert.deepEqual(readFileSync(join(machineBData, 'attachments', attId)), attPayload);
    assert.equal(readFileSync(join(machineBAssets, 'skills', 'my-skill', 'SKILL.md'), 'utf8'), '# My Skill');
    assert.equal(readFileSync(join(machineBAssets, 'bots', 'bot-alpha', 'hello.txt'), 'utf8'), 'from machine A');
    storeB.close();

    // 2. Unencrypted portable export WITHOUT secrets strips secret_material completely.
    const portableRes = await exportWorkspaceMigrationArchive({
      db: storeA.db!,
      dataRoot: machineAData,
      destPath: archivePortable,
      appVersion: '0.1.39',
      includeSecrets: false,
      includeBotWorkspaces: false,
    });
    assert.equal(portableRes.encrypted, false);
    assert.equal(portableRes.includesSecrets, false);

    const machineCData = join(base, 'machine-c', 'workspace');
    mkdirSync(machineCData, { recursive: true });
    const importedC = await importWorkspaceMigrationArchive({
      archivePath: archivePortable,
      dataRoot: machineCData,
    });
    assert.equal(importedC.restoredSecrets, 0);
    const storeC = openWorkspace(machineCData);
    assert.equal(storeC.list('secret_material').length, 0);
    assert.equal(storeC.list('bots').length, 1);
    storeC.close();
    storeA.close();
  } finally {
    unregisterStorageLayout(machineAData);
    unregisterStorageLayout(machineBData);
    rmSync(base, { recursive: true, force: true });
  }
});
