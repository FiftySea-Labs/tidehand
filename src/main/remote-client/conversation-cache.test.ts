import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { RemoteProtocolError, WorkspaceFrameCache, type KeyValueStorage } from '@tidehand/remote-protocol';
import {
  createRemoteConversationEtagCache,
  invokeHostWithConversationCache,
  persistRemoteCacheSlice,
} from './conversation-cache';
import {
  createDesktopRemoteClientStorage,
  createMemoryRemoteClientSecretVault,
  type RemoteClientSecretVault,
} from './storage';

function createMemoryKv(): KeyValueStorage {
  const store = new Map<string, string>();
  return {
    getItem(key) {
      return store.get(key) ?? null;
    },
    setItem(key, value) {
      store.set(key, value);
    },
    removeItem(key) {
      store.delete(key);
    },
  };
}

test('createRemoteConversationEtagCache negotiates transparent 304 for conversations.page and isolates per host', () => {
  const cache = createRemoteConversationEtagCache(() => 1_760_000_000_000);
  const input = { botId: 'bot-1', sessionId: 'sess-1', limit: 50 };

  // First call: cold miss, no ifNoneMatch injected.
  const firstPrep = cache.prepareInvoke('host-a', 'conversations.page', input);
  assert.equal(firstPrep.injectedEtag, false);
  assert.equal(firstPrep.outgoingInput.ifNoneMatch, undefined);

  const fullPage = {
    items: [{ id: 'm1', seq: 1, role: 'user', text: 'hello', createdAt: 100 }],
    hasMore: false,
    etag: 'etag-v1',
  };
  const firstRec = cache.reconcileResult('host-a', 'conversations.page', input, fullPage, firstPrep);
  assert.deepEqual(firstRec.value, fullPage);

  // Second call on host-a: injects ifNoneMatch and hydrates 304 back into full page.
  const secondPrep = cache.prepareInvoke('host-a', 'conversations.page', input);
  assert.equal(secondPrep.injectedEtag, true);
  assert.equal(secondPrep.outgoingInput.ifNoneMatch, 'etag-v1');

  const secondRec = cache.reconcileResult(
    'host-a',
    'conversations.page',
    input,
    { unchanged: true, etag: 'etag-v1' },
    secondPrep,
  );
  assert.deepEqual(secondRec.value, fullPage);
  assert.equal(secondRec.needsFullPageFallback, undefined);

  // Different host-b must never see host-a's ETag.
  const otherHostPrep = cache.prepareInvoke('host-b', 'conversations.page', input);
  assert.equal(otherHostPrep.injectedEtag, false);
  assert.equal(otherHostPrep.outgoingInput.ifNoneMatch, undefined);

  // clearHost wipes ETag state (e.g. revocation or ACL change).
  cache.clearHost('host-a');
  const afterClearPrep = cache.prepareInvoke('host-a', 'conversations.page', input);
  assert.equal(afterClearPrep.injectedEtag, false);
});

test('createRemoteConversationEtagCache negotiates transparent 304 for conversations.openBot and handles fallback', () => {
  const cache = createRemoteConversationEtagCache(() => 1_760_000_000_000);
  const openInput = { botId: 'bot-1', includeArchived: true, limit: 50 };

  // Cold composite bot hydration populates both lastActiveSession and page ETag.
  const prep1 = cache.prepareInvoke('host-a', 'conversations.openBot', openInput);
  assert.equal(prep1.injectedEtag, false);
  const fullOpen = {
    sessions: [{ id: 'sess-1', botId: 'bot-1', title: 'Main', archived: false, updatedAt: 200 }],
    activeSessionId: 'sess-1',
    etag: 'etag-open-1',
    page: {
      items: [{ id: 'm1', seq: 1, role: 'assistant', text: 'cached reply', createdAt: 200 }],
      hasMore: false,
    },
    activeRuns: [],
    latestFailedRun: null,
    turnChanges: [],
    controlActions: [],
  };
  cache.reconcileResult('host-a', 'conversations.openBot', openInput, fullOpen, prep1);

  // Reopening bot-1 without explicit sessionId automatically sends lastActiveSession's ETag.
  const prep2 = cache.prepareInvoke('host-a', 'conversations.openBot', openInput);
  assert.equal(prep2.injectedEtag, true);
  assert.equal(prep2.outgoingInput.ifNoneMatch, 'etag-open-1');
  assert.equal(prep2.outgoingInput.ifNoneMatchSessionId, 'sess-1');

  const notModified = {
    sessions: fullOpen.sessions,
    activeSessionId: 'sess-1',
    page: null,
    pageUnchanged: true,
    etag: 'etag-open-1',
    activeRuns: [],
    latestFailedRun: null,
    turnChanges: [],
    controlActions: [],
  };
  const rec2 = cache.reconcileResult('host-a', 'conversations.openBot', openInput, notModified, prep2);
  assert.equal(rec2.needsFullPageFallback, undefined);
  assert.equal(rec2.hydratedFrom304, true);
  assert.equal((rec2.value as unknown as { etag?: string }).etag, 'etag-open-1');
  assert.deepEqual((rec2.value as unknown as { page: { items: unknown[] } }).page.items, fullOpen.page.items);

  // If cache was cleared mid-flight before a 304 arrived, reconcile signals needsFullPageFallback.
  cache.clearHost('host-a');
  const recMiss = cache.reconcileResult('host-a', 'conversations.openBot', openInput, notModified, prep2);
  assert.deepEqual(recMiss.needsFullPageFallback, { botId: 'bot-1', sessionId: 'sess-1', limit: 50 });
});

test('persistRemoteCacheSlice retains current BOT and Flow avatar choices on list refresh', async () => {
  const cache = new WorkspaceFrameCache(createMemoryKv(), () => 1_760_000_000_000);
  const bot = {
    id: 'b',
    name: 'Editor',
    dedicatedPrincipalId: 'member:me',
    avatar: { kind: 'preset', id: 'panda', tone: 'ink' },
  };
  const flow = { id: 'f', name: 'Calendar', avatar: { kind: 'emoji', version: 2, emoji: '📅', tone: 'cobalt' } };
  await persistRemoteCacheSlice(cache, 'home', 'bots.list', {}, [bot]);
  await persistRemoteCacheSlice(cache, 'home', 'flows.list', {}, [flow]);
  const doc = await cache.read('home');
  assert.deepEqual(doc?.bots[0]?.avatar, bot.avatar);
  assert.equal(doc?.bots[0]?.dedicatedPrincipalId, bot.dedicatedPrincipalId);
  assert.deepEqual(doc?.flows[0]?.avatar, flow.avatar);
});

test('persistRemoteCacheSlice saves conversations.list, conversations.openBot, conversations.page, and groupChats.messages.page', async () => {
  const workspaceCache = new WorkspaceFrameCache(createMemoryKv(), () => 1_760_000_000_000);
  await workspaceCache.saveSkeleton('host-a', {
    bots: [{ id: 'bot-1', name: 'Helper' }],
  });

  await persistRemoteCacheSlice(
    workspaceCache,
    'host-a',
    'conversations.list',
    { botId: 'bot-1', includeArchived: true },
    [
      { id: 'sess-1', botId: 'bot-1', title: 'Alpha', pinned: true, archived: false, updatedAt: 1000 },
      { id: 'sess-2', botId: 'bot-1', title: 'Archived', archived: true, updatedAt: 500 },
    ],
    () => 1_760_000_000_000,
  );

  await persistRemoteCacheSlice(
    workspaceCache,
    'host-a',
    'conversations.openBot',
    { botId: 'bot-1', includeArchived: true, limit: 50 },
    {
      sessions: [{ id: 'sess-1', botId: 'bot-1', title: 'Alpha', pinned: true, archived: false, updatedAt: 1000 }],
      activeSessionId: 'sess-1',
      page: {
        items: [
          { id: 'm1', seq: 10, role: 'user', text: 'hi', createdAt: 900 },
          { id: 'm2', seq: 11, role: 'assistant', text: 'hello!', createdAt: 950 },
        ],
      },
    },
    () => 1_760_000_000_000,
  );

  await persistRemoteCacheSlice(
    workspaceCache,
    'host-a',
    'groupChats.messages.page',
    { groupChatId: 'grp-1', groupSessionId: 'gsess-1', limit: 80 },
    {
      items: [
        { id: 'gm1', seq: 3, sender: { kind: 'user', displayName: 'Alex' }, text: 'team update', createdAt: 1200 },
      ],
    },
    () => 1_760_000_000_000,
  );

  const doc = await workspaceCache.read('host-a');
  assert.ok(doc);
  assert.equal(doc.conversationsByBot['bot-1']?.length, 1);
  assert.equal(doc.conversationsByBot['bot-1']?.[0]?.id, 'sess-1');
  assert.equal(doc.recentSessions.length, 1);
  assert.equal(doc.recentSessions[0]?.lastSeq, 11);
  assert.equal(doc.recentSessions[0]?.messages.length, 2);
  assert.equal(doc.recentGroupSessions.length, 1);
  assert.equal(doc.recentGroupSessions[0]?.messages[0]?.text, 'team update');
});

test('createDesktopRemoteClientStorage encrypts workspace cache at rest with AES-256-GCM and fails closed without keychain', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-cache-enc-'));
  try {
    const secrets = createMemoryRemoteClientSecretVault();
    const storage = createDesktopRemoteClientStorage({ userDataDir: dir, secrets });

    await storage.workspaceCache.saveSkeleton('host-enc', {
      bots: [{ id: 'bot-1', name: 'SecretBot' }],
    });
    await storage.workspaceCache.saveSessionSnapshot('host-enc', {
      botId: 'bot-1',
      sessionId: 'sess-1',
      lastSeq: 1,
      updatedAt: 1_760_000_000_000,
      messages: [{ id: 'm1', role: 'user', text: 'super-confidential-message-payload', createdAt: 1_760_000_000_000 }],
    });

    // Verify both meta and pages files on disk are AES-256-GCM ciphertext (zero plaintext leakage).
    const metaRaw = readFileSync(storage.cacheFilePath('host-enc'), 'utf8');
    const pagesRaw = readFileSync(join(storage.cacheDir, 'host-enc.pages.json'), 'utf8');
    assert.ok(metaRaw.includes('"enc":"aes-256-gcm"'));
    assert.ok(pagesRaw.includes('"enc":"aes-256-gcm"'));
    assert.equal(metaRaw.includes('SecretBot'), false);
    assert.equal(pagesRaw.includes('super-confidential-message-payload'), false);

    // Reading back via workspaceCache decrypts transparently.
    const doc = await storage.workspaceCache.read('host-enc');
    assert.equal(doc?.bots[0]?.name, 'SecretBot');
    assert.equal(doc?.recentSessions[0]?.messages[0]?.text, 'super-confidential-message-payload');

    // Legacy plaintext file remains readable and upgrades to AES-256-GCM ciphertext on next write.
    const legacyPath = storage.cacheFilePath('host-legacy');
    mkdirSync(dirname(legacyPath), { recursive: true });
    writeFileSync(
      legacyPath,
      JSON.stringify({
        v: 2,
        schemaRev: 3,
        hostId: 'host-legacy',
        savedAt: Date.now(),
        writeId: 1,
        bots: [{ id: 'bot-old', name: 'LegacyBot' }],
        botGroups: [],
        flowGroups: [],
        sidebarPrefs: null,
        groupChats: [],
        flows: [],
        schedules: [],
        hostMeta: null,
        inboxSnapshot: null,
      }),
      'utf8',
    );
    const legacyDoc = await storage.workspaceCache.read('host-legacy');
    assert.equal(legacyDoc?.bots[0]?.name, 'LegacyBot');
    await storage.workspaceCache.saveSkeleton('host-legacy', {
      bots: [{ id: 'bot-old', name: 'UpgradedBot' }],
    });
    const upgradedRaw = readFileSync(legacyPath, 'utf8');
    assert.ok(upgradedRaw.includes('"enc":"aes-256-gcm"'));
    assert.equal(upgradedRaw.includes('UpgradedBot'), false);

    // Cross-host AAD transplant must fail decryption and self-heal by deleting the transplanted file.
    const transplantedPath = join(storage.cacheDir, 'host-other.pages.json');
    writeFileSync(transplantedPath, pagesRaw, 'utf8');
    const transplantedDoc = await storage.workspaceCache.readPages('host-other');
    assert.equal(transplantedDoc, null);
    assert.equal(existsSync(transplantedPath), false);

    // Corrupted/tampered encrypted envelope (even with pretty-printed whitespace) must self-heal.
    const corruptPath = join(storage.cacheDir, 'host-corrupt.pages.json');
    writeFileSync(corruptPath, '{ "v": 2, "enc": "aes-256-gcm", "iv": "bad", "ct": "broken" }', 'utf8');
    assert.equal(await storage.workspaceCache.readPages('host-corrupt'), null);
    assert.equal(existsSync(corruptPath), false);

    // Transiently locked keychain must preserve intact ciphertext on disk and recover after unlock.
    let locked = false;
    const toggleVault: RemoteClientSecretVault = {
      async get(id) {
        if (locked) throw new Error('KEYCHAIN_LOCKED');
        return secrets.get(id);
      },
      async set(id, value) {
        if (locked) throw new Error('KEYCHAIN_LOCKED');
        return secrets.set(id, value);
      },
      async remove(id) {
        return secrets.remove(id);
      },
    };
    const lockableDir = join(dir, 'lockable');
    const lockableStorage = createDesktopRemoteClientStorage({ userDataDir: lockableDir, secrets: toggleVault });
    await lockableStorage.workspaceCache.saveSkeleton('host-lock', {
      bots: [{ id: 'b1', name: 'ProtectedBot' }],
    });
    const lockFile = lockableStorage.cacheFilePath('host-lock');
    assert.equal(existsSync(lockFile), true);

    locked = true;
    // New storage instance simulates fresh launch while keychain is locked.
    const lockedReader = createDesktopRemoteClientStorage({ userDataDir: lockableDir, secrets: toggleVault });
    assert.equal(await lockedReader.workspaceCache.read('host-lock'), null);
    assert.equal(existsSync(lockFile), true, 'intact ciphertext must not be deleted when keychain is locked');

    locked = false;
    assert.equal((await lockedReader.workspaceCache.read('host-lock'))?.bots[0]?.name, 'ProtectedBot');

    const binding = { hostId: 'host-session', hostPubKey: 'fake-key', deviceId: 'phone', pairedAt: 123 };
    const access = {
      isOwner: true,
      principalId: 'self',
      aclVersion: 7,
    } as import('@tidehand/remote-protocol').EffectiveAclView;
    const sessions = storage.workspaceCache.sessions.restore(binding, access)!;
    const item = {
      kind: 'bot' as const,
      entityId: 'b',
      sessionId: 's',
      title: 'Directory sample title',
      entityName: 'Test',
      purpose: 'chat',
    };
    await sessions.capture('sessions.overview', {}, { schemaVersion: 1, items: [item] }, sessions.epoch);
    await sessions.capture(
      'conversations.page',
      { botId: 'b', sessionId: 's' },
      { items: [{ id: 'u', role: 'user', seq: 1, text: 'Cached page message' }] },
      sessions.epoch,
    );
    await sessions.flush();
    locked = true;
    const lockedSessions = createDesktopRemoteClientStorage({
      userDataDir: dir,
      secrets: toggleVault,
    }).workspaceCache.sessions.restore(binding, access)!;
    assert.equal(await lockedSessions.overview(false), null);
    locked = false;
    assert.equal((await lockedSessions.overview(false))?.items[0]?.title, item.title);
    const file = join(storage.cacheDir, 'host-session.sessions.json');
    const raw = readFileSync(file, 'utf8');
    assert.ok(raw.includes('"enc":"aes-256-gcm"'));
    assert.ok(!raw.includes(item.title));
    assert.ok(!readFileSync(join(storage.cacheDir, 'host-session.pages.json'), 'utf8').includes('Cached page message'));
    const reopened = createDesktopRemoteClientStorage({ userDataDir: dir, secrets }).workspaceCache.sessions.restore(
      binding,
      access,
    )!;
    assert.equal((await reopened.overview(false))?.items[0]?.title, item.title);
    assert.equal((await reopened.preview(item, false))?.messages[0]?.text, 'Cached page message');
    writeFileSync(
      file,
      JSON.stringify({ format: 1, rows: {}, indexes: {}, pages: {}, names: {}, scope: sessions.scope }),
    );
    assert.equal(
      await createDesktopRemoteClientStorage({ userDataDir: dir, secrets })
        .workspaceCache.sessions.restore(binding, access)
        ?.overview(false),
      null,
    );

    // Unavailable keychain fails closed (never writes plaintext cache to disk).
    const brokenVault: RemoteClientSecretVault = {
      async get() {
        throw new Error('KEYCHAIN_LOCKED');
      },
      async set() {
        throw new Error('KEYCHAIN_LOCKED');
      },
      async remove() {},
    };
    const failClosedStorage = createDesktopRemoteClientStorage({
      userDataDir: join(dir, 'closed'),
      secrets: brokenVault,
    });
    await failClosedStorage.workspaceCache.saveSkeleton('host-closed', {
      bots: [{ id: 'b', name: 'ShouldNotPersistPlaintext' }],
    });
    assert.equal(await failClosedStorage.workspaceCache.read('host-closed'), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('invokeHostWithConversationCache fences in-flight RPCs across host wipe/ACL bump and clears empty sessions on disk', async () => {
  const kv = createMemoryKv();
  let pageWriteCount = 0;
  const countedKv: KeyValueStorage = {
    getItem: (k) => kv.getItem(k),
    setItem: (k, v) => {
      if (k.includes('workspace-pages')) pageWriteCount += 1;
      kv.setItem(k, v);
    },
    removeItem: (k) => kv.removeItem(k),
  };
  const workspaceCache = new WorkspaceFrameCache(countedKv, () => 1_760_000_000_000);
  const etagCache = createRemoteConversationEtagCache(() => 1_760_000_000_000);
  await workspaceCache.saveSkeleton('host-1', { bots: [{ id: 'bot-1', name: 'Helper' }] });

  // 1. Seed initial conversations.openBot, then verify 304 skips redundant page snapshot write.
  const fullOpen = {
    sessions: [{ id: 'sess-1', botId: 'bot-1', title: 'Main', updatedAt: 100 }],
    activeSessionId: 'sess-1',
    etag: 'etag-1',
    page: { items: [{ id: 'm1', seq: 1, role: 'user', text: 'hello', createdAt: 100 }], hasMore: false },
    activeRuns: [],
    latestFailedRun: null,
    turnChanges: [],
    controlActions: [],
  };
  await invokeHostWithConversationCache({
    hostId: 'host-1',
    action: 'conversations.openBot',
    input: { botId: 'bot-1', includeArchived: true, limit: 50 },
    invokeRpc: async () => fullOpen,
    etagCache,
    workspaceCache,
    isHostRegistered: () => true,
    isFenceIntact: () => true,
  });
  await new Promise((r) => setTimeout(r, 10));
  const writesAfterCold = pageWriteCount;

  await invokeHostWithConversationCache({
    hostId: 'host-1',
    action: 'conversations.openBot',
    input: { botId: 'bot-1', includeArchived: true, limit: 50 },
    invokeRpc: async () => ({
      sessions: fullOpen.sessions,
      activeSessionId: 'sess-1',
      page: null,
      pageUnchanged: true,
      etag: 'etag-1',
      activeRuns: [],
      latestFailedRun: null,
      turnChanges: [],
      controlActions: [],
    }),
    etagCache,
    workspaceCache,
    isHostRegistered: () => true,
    isFenceIntact: () => true,
  });
  await new Promise((r) => setTimeout(r, 10));
  // Only conversationsByBot save runs (1 write), NOT an extra saveSessionSnapshot (would be +2 writes).
  assert.equal(pageWriteCount - writesAfterCold, 1);

  // 2. Empty sessions list from conversations.openBot must clear stale conversationsByBot[bot-1].
  await persistRemoteCacheSlice(
    workspaceCache,
    'host-1',
    'conversations.openBot',
    { botId: 'bot-1', includeArchived: true, limit: 50 },
    { sessions: [], activeSessionId: null, page: null },
  );
  const afterEmpty = await workspaceCache.readPages('host-1');
  assert.equal(afterEmpty?.conversationsByBot['bot-1']?.length ?? 0, 0);

  // 3. In-flight RPC returning AFTER wipeHost/revocation must reject with HOST_OFFLINE and never resurrect disk cache.
  let releaseRevokedRpc: (() => void) | undefined;
  let registered = true;
  let fenceIntact = true;
  const inflight = invokeHostWithConversationCache({
    hostId: 'host-1',
    action: 'conversations.page',
    input: { botId: 'bot-1', sessionId: 'sess-1', limit: 50 },
    invokeRpc: async () => {
      await new Promise<void>((resolve) => {
        releaseRevokedRpc = resolve;
      });
      return {
        items: [{ id: 'revoked-m1', seq: 1, role: 'assistant', text: 'must not resurrect', createdAt: 300 }],
        etag: 'etag-revoked',
      };
    },
    etagCache,
    workspaceCache,
    isHostRegistered: () => registered,
    isFenceIntact: () => fenceIntact,
  });

  // Wipe host mid-flight.
  registered = false;
  fenceIntact = false;
  etagCache.clearHost('host-1');
  await workspaceCache.wipeHost('host-1');

  releaseRevokedRpc?.();
  await assert.rejects(inflight, (err: unknown) => err instanceof RemoteProtocolError && err.code === 'HOST_OFFLINE');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(await workspaceCache.readPages('host-1'), null);

  // 4. In-flight RPC returning AFTER ACL epoch bump must not pollute ETag or disk cache.
  let releaseAclRpc: (() => void) | undefined;
  registered = true;
  fenceIntact = true;
  const aclInflight = invokeHostWithConversationCache({
    hostId: 'host-1',
    action: 'conversations.page',
    input: { botId: 'bot-1', sessionId: 'sess-1', limit: 50 },
    invokeRpc: async () => {
      await new Promise<void>((resolve) => {
        releaseAclRpc = resolve;
      });
      return {
        items: [{ id: 'stale-acl-m1', seq: 1, role: 'assistant', text: 'old acl payload', createdAt: 400 }],
        etag: 'etag-stale-acl',
      };
    },
    etagCache,
    workspaceCache,
    isHostRegistered: () => registered,
    isFenceIntact: () => fenceIntact,
  });

  fenceIntact = false;
  etagCache.clearHost('host-1');
  await workspaceCache.wipeHost('host-1');

  releaseAclRpc?.();
  await aclInflight;
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(await workspaceCache.readPages('host-1'), null);
  assert.equal(
    etagCache.prepareInvoke('host-1', 'conversations.page', { botId: 'bot-1', sessionId: 'sess-1', limit: 50 })
      .injectedEtag,
    false,
  );
});
