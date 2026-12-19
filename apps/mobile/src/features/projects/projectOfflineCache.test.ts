import assert from 'node:assert/strict';
import test from 'node:test';
import { RemoteProtocolError, type EffectiveAclView, type KeyValueStorage } from '@tidehand/remote-protocol';
import { cachePinnedProjectFile, clearPinnedProjectFileCache, readCachedPinnedProjectFile } from './offlineCache';
import type { MobileProjectDetail, MobileProjectDirResponse, MobileProjectFileReadResult } from './projectClient';
import {
  createProjectOfflineCache,
  isExplicitProjectAccessOrNotFoundError,
  isOfflineOrTransportProjectError,
  PROJECT_CACHE_KEY_PREFIX,
  PROJECT_CACHE_MAX_FILE_BYTES,
  PROJECT_CACHE_TTL_MS,
  readFencedOfflineProjectFile,
  resolveProjectCacheFence,
  resolveProjectFileReadError,
  shouldWipeProjectCacheForAclTransition,
} from './projectOfflineCache';

function createMemoryKv(): KeyValueStorage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
    listKeys: () => [...map.keys()],
  };
}

function makeAcl(overrides: Partial<EffectiveAclView> = {}): EffectiveAclView {
  return {
    principalId: 'member-1',
    displayName: 'Member',
    preset: 'custom',
    aclVersion: 3,
    isOwner: false,
    botModes: { 'bot-1': 'chat_isolated' },
    flowModes: {},
    projectModes: { 'prj-1': 'collaborate' },
    capabilities: {
      canApproveTools: 'none',
      workspaceBrowseAndDiff: true,
      workspaceApplyUndo: false,
      artifactDownload: true,
      attachmentUpload: true,
      canSelectBotModel: false,
      canToggleSchedules: false,
    },
    ...overrides,
  };
}

function makeDetail(projectId: string, name = 'Research'): MobileProjectDetail {
  return {
    project: {
      id: projectId,
      version: 1,
      name,
      folderLabel: name,
      leadBotId: 'bot-1',
      memberBotIds: ['bot-1'],
      groupChatIds: [],
      flowIds: [],
      archived: false,
      lastActivityAt: 1000,
    },
    folderLabel: name,
    automations: [],
  };
}

function makeDir(relDir: string): MobileProjectDirResponse {
  return {
    relDir,
    entries: [],
    pinnedEntries: [],
    aiReadOnlyDir: false,
    truncated: false,
  };
}

function makeTextFile(relPath: string, content: string): MobileProjectFileReadResult {
  return {
    relPath,
    name: relPath.split('/').pop() ?? relPath,
    ext: '.md',
    size: content.length,
    mtimeMs: 1000,
    sha256: `sha-${relPath}`,
    content,
    capability: {
      relPath,
      tier: 'editable',
      editable: true,
      aiReadOnly: false,
    },
  };
}

test('projectOfflineCache enforces 512 KiB file cap, rejects binary blobs, and evicts oldest entries by LRU budget', async () => {
  const kv = createMemoryKv();
  let clock = 10_000;
  // Tight 2,400-byte total budget to deterministically exercise LRU eviction.
  const cache = createProjectOfflineCache({
    storage: kv,
    now: () => clock,
    maxBytes: 2_400,
  });

  const fence = resolveProjectCacheFence('host-1', makeAcl())!;
  assert.ok(fence);

  // Oversized text file (> 512 KiB) is rejected cleanly.
  const oversized = makeTextFile('huge.md', 'a'.repeat(PROJECT_CACHE_MAX_FILE_BYTES + 10));
  assert.equal(await cache.saveFile(fence, 'prj-1', oversized), false);

  // Binary file with dataUrl is never cached.
  const binaryFile: MobileProjectFileReadResult = {
    relPath: 'shot.png',
    name: 'shot.png',
    ext: '.png',
    size: 120,
    mtimeMs: 1000,
    binary: true,
    dataUrl: 'data:image/png;base64,AAAA',
    capability: { relPath: 'shot.png', tier: 'view_only', editable: false, aiReadOnly: false },
  };
  assert.equal(await cache.saveFile(fence, 'prj-1', binaryFile), false);

  // Save 3 text files under tight budget: oldest file gets evicted once budget overflows.
  clock += 100;
  assert.equal(await cache.saveFile(fence, 'prj-1', makeTextFile('a.md', 'A'.repeat(650))), true);
  clock += 100;
  assert.equal(await cache.saveFile(fence, 'prj-1', makeTextFile('b.md', 'B'.repeat(650))), true);
  clock += 100;
  assert.equal(await cache.saveFile(fence, 'prj-1', makeTextFile('c.md', 'C'.repeat(650))), true);

  assert.equal(await cache.readFile(fence, 'prj-1', 'a.md'), null);
  assert.ok(await cache.readFile(fence, 'prj-1', 'b.md'));
  assert.ok(await cache.readFile(fence, 'prj-1', 'c.md'));
});

test('projectOfflineCache enforces strict ACL fence: aclVersion bump, principal switch, grant downgrade, TTL, and host wipe purge immediately', async () => {
  const kv = createMemoryKv();
  let clock = 50_000;
  const cache = createProjectOfflineCache({ storage: kv, now: () => clock });

  const aclV3 = makeAcl({ aclVersion: 3, projectModes: { 'prj-1': 'collaborate' } });
  const fenceV3 = resolveProjectCacheFence('host-1', aclV3)!;

  await cache.saveDetail(fenceV3, 'prj-1', makeDetail('prj-1'));
  await cache.saveDir(fenceV3, 'prj-1', '', makeDir(''));
  await cache.saveFile(fenceV3, 'prj-1', makeTextFile('secret-later.md', '# Confidential'));

  assert.equal((await cache.readDetail(fenceV3, 'prj-1'))?.project.name, 'Research');
  assert.equal((await cache.readFile(fenceV3, 'prj-1', 'secret-later.md'))?.content, '# Confidential');

  // 1. Reading under a bumped aclVersion immediately wipes persisted cache and returns null.
  const aclV4 = makeAcl({ aclVersion: 4, projectModes: { 'prj-1': 'collaborate' } });
  const fenceV4 = resolveProjectCacheFence('host-1', aclV4)!;
  assert.equal(await cache.readFile(fenceV4, 'prj-1', 'secret-later.md'), null);
  assert.equal(kv.map.has(`${PROJECT_CACHE_KEY_PREFIX}host-1`), false);

  // 2. reconcileAcl wipes immediately on grant downgrade even if aclVersion matched artificially.
  await cache.saveFile(fenceV4, 'prj-1', makeTextFile('notes.md', '# Notes'));
  const downgradedAcl = makeAcl({ aclVersion: 4, projectModes: { 'prj-1': 'view_only' } });
  assert.equal(shouldWipeProjectCacheForAclTransition(aclV4, downgradedAcl), true);
  assert.equal(await cache.reconcileAcl('host-1', downgradedAcl, aclV4), true);
  assert.equal(kv.map.has(`${PROJECT_CACHE_KEY_PREFIX}host-1`), false);

  // 3. Principal switch triggers immediate wipe.
  await cache.saveFile(fenceV4, 'prj-1', makeTextFile('notes.md', '# Notes'));
  const otherPrincipalAcl = makeAcl({ principalId: 'member-2', aclVersion: 4 });
  assert.equal(await cache.reconcileAcl('host-1', otherPrincipalAcl, aclV4), true);
  assert.equal(kv.map.has(`${PROJECT_CACHE_KEY_PREFIX}host-1`), false);

  // 4. 30-day TTL expires cached entries cleanly.
  await cache.saveDetail(fenceV4, 'prj-1', makeDetail('prj-1'));
  clock += PROJECT_CACHE_TTL_MS + 1;
  assert.equal(await cache.readDetail(fenceV4, 'prj-1'), null);
  assert.equal(kv.map.has(`${PROJECT_CACHE_KEY_PREFIX}host-1`), false);

  // 5. Host wipe clears immediately.
  await cache.saveDetail(fenceV4, 'prj-1', makeDetail('prj-1'));
  await cache.wipeHost('host-1');
  assert.equal(await cache.readDetail(fenceV4, 'prj-1'), null);
  assert.equal(kv.map.has(`${PROJECT_CACHE_KEY_PREFIX}host-1`), false);
});

test('wipeHost and reconcileAcl atomically purge pinned MD cache and invoke PDF disk cache cleanup callback', async () => {
  const kv = createMemoryKv();
  const wipedPdfHosts: string[] = [];
  const cache = createProjectOfflineCache({
    storage: kv,
    onWipeHost: async (hostId) => {
      wipedPdfHosts.push(hostId);
    },
  });

  try {
    const aclV3 = makeAcl({ aclVersion: 3, projectModes: { 'prj-1': 'collaborate' } });
    const fenceV3 = resolveProjectCacheFence('host-a', aclV3)!;
    const pinnedDoc = makeTextFile('01-Pinned/secret.md', '# Secret Pinned');

    // 1. Direct wipeHost (e.g. acl.updated, host revoke, unpair, clear cache) purges pinned cache + PDF hook.
    await cache.saveFile(fenceV3, 'prj-1', pinnedDoc);
    cachePinnedProjectFile('host-a', 'prj-1', pinnedDoc);
    assert.equal(readCachedPinnedProjectFile('host-a', 'prj-1', '01-Pinned/secret.md')?.content, '# Secret Pinned');

    await cache.wipeHost('host-a');
    assert.equal(readCachedPinnedProjectFile('host-a', 'prj-1', '01-Pinned/secret.md'), null);
    assert.deepEqual(wipedPdfHosts, ['host-a']);

    // 2. reconcileAcl on aclVersion bump purges pinned cache + PDF hook.
    await cache.saveFile(fenceV3, 'prj-1', pinnedDoc);
    cachePinnedProjectFile('host-a', 'prj-1', pinnedDoc);
    const aclV4 = makeAcl({ aclVersion: 4, projectModes: { 'prj-1': 'collaborate' } });
    assert.equal(await cache.reconcileAcl('host-a', aclV4, aclV3), true);
    assert.equal(readCachedPinnedProjectFile('host-a', 'prj-1', '01-Pinned/secret.md'), null);
    assert.deepEqual(wipedPdfHosts, ['host-a', 'host-a']);

    // 3. Cold-boot reconcileAcl (no prevAcl in memory, persisted doc has stale aclVersion) also purges both.
    const fenceV4 = resolveProjectCacheFence('host-a', aclV4)!;
    await cache.saveFile(fenceV4, 'prj-1', pinnedDoc);
    cachePinnedProjectFile('host-a', 'prj-1', pinnedDoc);
    const aclV5 = makeAcl({ aclVersion: 5, projectModes: { 'prj-1': 'collaborate' } });
    assert.equal(await cache.reconcileAcl('host-a', aclV5), true);
    assert.equal(readCachedPinnedProjectFile('host-a', 'prj-1', '01-Pinned/secret.md'), null);
    assert.deepEqual(wipedPdfHosts, ['host-a', 'host-a', 'host-a']);

    // 4. Grant downgrade purges pinned cache + PDF hook.
    const fenceV5 = resolveProjectCacheFence('host-a', aclV5)!;
    await cache.saveFile(fenceV5, 'prj-1', pinnedDoc);
    cachePinnedProjectFile('host-a', 'prj-1', pinnedDoc);
    const downgraded = makeAcl({ aclVersion: 5, projectModes: { 'prj-1': 'view_only' } });
    assert.equal(await cache.reconcileAcl('host-a', downgraded, aclV5), true);
    assert.equal(readCachedPinnedProjectFile('host-a', 'prj-1', '01-Pinned/secret.md'), null);
    assert.equal(wipedPdfHosts.length, 4);
  } finally {
    clearPinnedProjectFileCache();
  }
});

test('explicit ACL and not-found RPC errors never fall back to stale cache and purge cached copies', async () => {
  const kv = createMemoryKv();
  const cache = createProjectOfflineCache({ storage: kv });
  const acl = makeAcl({ aclVersion: 3, projectModes: { 'prj-1': 'collaborate' } });
  const fence = resolveProjectCacheFence('host-1', acl)!;

  try {
    const explicitCodes = [
      'FILE_NOT_FOUND',
      'PROJECT_ACCESS_DENIED',
      'ACL_DENIED',
      'ACL_FORBIDDEN',
      'FORBIDDEN',
      'RESOURCE_OUT_OF_SCOPE',
    ] as const;

    for (const code of explicitCodes) {
      const doc = makeTextFile(`restricted/${code}.md`, `# ${code}`);
      await cache.saveFile(fence, 'prj-1', doc);
      cachePinnedProjectFile('host-1', 'prj-1', doc);

      const err = Object.assign(new Error(`Host rejected: ${code}`), { code });
      assert.equal(isExplicitProjectAccessOrNotFoundError(err), true);
      assert.equal(isOfflineOrTransportProjectError(err), false);

      const outcome = await resolveProjectFileReadError({
        err,
        allowCacheFallback: true,
        cache,
        fence,
        hostId: 'host-1',
        projectId: 'prj-1',
        relPath: doc.relPath,
      });
      assert.deepEqual(outcome, { action: 'clear_and_alert' });
      assert.equal(await cache.readFile(fence, 'prj-1', doc.relPath), null);
      assert.equal(readCachedPinnedProjectFile('host-1', 'prj-1', doc.relPath), null);
    }

    // Genuine offline / transport errors fall back cleanly to the fenced offline cache.
    const allowedDoc = makeTextFile('notes/public.md', '# Public Notes');
    await cache.saveFile(fence, 'prj-1', allowedDoc);
    const offlineErr = new RemoteProtocolError('HOST_OFFLINE');
    assert.equal(isExplicitProjectAccessOrNotFoundError(offlineErr), false);
    assert.equal(isOfflineOrTransportProjectError(offlineErr), true);

    const fallbackOutcome = await resolveProjectFileReadError({
      err: offlineErr,
      allowCacheFallback: true,
      cache,
      fence,
      hostId: 'host-1',
      projectId: 'prj-1',
      relPath: allowedDoc.relPath,
    });
    assert.equal(fallbackOutcome.action, 'fallback');
    if (fallbackOutcome.action === 'fallback') {
      assert.equal(fallbackOutcome.file.content, '# Public Notes');
    }

    // Offline read with a bumped aclVersion fence refuses stale pinned cache and wipes it.
    cachePinnedProjectFile('host-1', 'prj-1', allowedDoc);
    const bumpedFence = resolveProjectCacheFence('host-1', makeAcl({ aclVersion: 4 }))!;
    const offlineReadAfterBump = await readFencedOfflineProjectFile({
      cache,
      fence: bumpedFence,
      projectId: 'prj-1',
      relPath: allowedDoc.relPath,
    });
    assert.equal(offlineReadAfterBump, null);
    assert.equal(readCachedPinnedProjectFile('host-1', 'prj-1', allowedDoc.relPath), null);
  } finally {
    clearPinnedProjectFileCache();
  }
});
