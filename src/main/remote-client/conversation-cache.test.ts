import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { WorkspaceFrameCache, type KeyValueStorage } from '@tidehand/remote-protocol';
import { createRemoteConversationEtagCache, persistRemoteCacheSlice } from './conversation-cache';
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
  assert.deepEqual((rec2.value as unknown as { page: { items: unknown[] } }).page.items, fullOpen.page.items);

  // If cache was cleared mid-flight before a 304 arrived, reconcile signals needsFullPageFallback.
  cache.clearHost('host-a');
  const recMiss = cache.reconcileResult('host-a', 'conversations.openBot', openInput, notModified, prep2);
  assert.deepEqual(recMiss.needsFullPageFallback, { botId: 'bot-1', sessionId: 'sess-1', limit: 50 });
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

    // Legacy plaintext file remains readable and upgrades on write.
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
