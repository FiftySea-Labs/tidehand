import assert from 'node:assert/strict';
import test from 'node:test';
import type { MobileBotSummary } from '../bots/botChatStore';
import type { MobileProjectSummary } from '../projects/projectClient';
import { interceptIncomingDeepLink } from '../../transport/pairIntentStore';
import {
  clearIncomingShareBatch,
  getIncomingShareBatch,
  isIncomingShareScreenActive,
  markIncomingShareScreenMounted,
  removeIncomingShareFile,
  resetIncomingShareScreenActiveForTests,
  selectIncomingShareBot,
  setIncomingShareBatch,
  type IncomingShareBatch,
} from './incomingShareStore';
import {
  computeNativeShareFingerprint,
  createNativeShareDeduplicator,
  prepareNativeShareBatch,
  resolveNativeShareNavigationAction,
} from './nativeShareBridge';
import {
  bindShareTargetsPrefsStorage,
  clearSharePinnedTargets,
  getSharePinnedTargets,
  getShareRecentTargets,
  hydrateShareTargetPreferences,
  importSharePinsFromSidebar,
  isShareTargetPinned,
  MAX_SHARE_PINNED_TARGETS_PER_HOST,
  moveShareTargetPin,
  partitionIncomingShareTargets,
  recordRecentShareTarget,
  resetSharePinnedTargetsForTests,
  setSharePinnedTargets,
  SHARE_PINNED_TARGETS_STORAGE_KEY,
  SHARE_RECENT_TARGETS_STORAGE_KEY,
  toggleShareTargetPin,
  type SharePrefsStorageLike,
} from './sharePinnedTargetsStore';

function makeProject(id: string, name: string, inboxDir?: string): MobileProjectSummary {
  return {
    id,
    version: 1,
    name,
    folderLabel: `~/Projects/${id}`,
    leadBotId: 'bot-lead',
    memberBotIds: ['bot-lead'],
    groupChatIds: [],
    flowIds: [],
    archived: false,
    lastActivityAt: 1_700_000_000_000,
    ...(inboxDir ? { inboxDir } : {}),
  };
}

function makeBot(id: string, name: string, workspaceLabel?: string): MobileBotSummary {
  return {
    id,
    name,
    ...(workspaceLabel ? { workspaceLabel } : {}),
  } as MobileBotSummary;
}

function createMemoryStorage(
  initial?: Record<string, string>,
  sync = true,
): {
  storage: SharePrefsStorageLike;
  map: Map<string, string>;
} {
  const map = new Map<string, string>(Object.entries(initial ?? {}));
  const storage: SharePrefsStorageLike = {
    getItem: async (key) => map.get(key) ?? null,
    ...(sync ? { getItemSync: (key: string) => map.get(key) ?? null } : {}),
    setItem: async (key, value) => {
      map.set(key, value);
    },
  };
  return { storage, map };
}

test('incoming share deep links never double-open `/incoming-share` across cold start, warm start, and re-share', () => {
  clearIncomingShareBatch();
  resetIncomingShareScreenActiveForTests();

  // iOS Share Extension `tidehand://dataUrl=...` defers navigation to NativeShareIntentBridge:
  // warm start suppresses Expo Router navigation (`''`), cold start boots `'/'`.
  assert.equal(interceptIncomingDeepLink('tidehand://dataUrl=tidehandShareKey#media', { initial: false }), '');
  assert.equal(interceptIncomingDeepLink('tidehand://dataUrl=tidehandShareKey#weburl'), '');
  assert.equal(interceptIncomingDeepLink('tidehand://dataUrl=tidehandShareKey#media', { initial: true }), '/');

  // Direct `tidehand://share?...` opens `/incoming-share` once when inactive.
  assert.equal(interceptIncomingDeepLink('tidehand://share?text=first', { initial: false }), '/incoming-share');
  assert.equal(getIncomingShareBatch()?.text, 'first');

  // When `/incoming-share` is already mounted, a warm-start `tidehand://share?...` updates in place.
  const unmount = markIncomingShareScreenMounted();
  assert.equal(isIncomingShareScreenActive(), true);
  assert.equal(interceptIncomingDeepLink('tidehand://share?text=second', { initial: false }), '');
  assert.equal(getIncomingShareBatch()?.text, 'second');

  // Cold-start `tidehand://share?...` still routes to `/incoming-share`.
  assert.equal(interceptIncomingDeepLink('tidehand://share?text=cold', { initial: true }), '/incoming-share');
  assert.equal(getIncomingShareBatch()?.text, 'cold');

  // Idempotent cleanup releases mount refcount cleanly.
  unmount();
  unmount();
  assert.equal(isIncomingShareScreenActive(), false);
  clearIncomingShareBatch();
});

test('native share fingerprint deduplicator suppresses rapid duplicate emissions without blocking intentional re-share after clear', () => {
  const fp1 = computeNativeShareFingerprint({
    webUrl: ' https://tidehand.app/docs ',
    meta: { title: 'Docs' },
    files: [{ path: '/tmp/a.png', fileName: 'a.png', mimeType: 'image/png' }],
  });
  const fp1Same = computeNativeShareFingerprint({
    webUrl: 'https://tidehand.app/docs',
    meta: { title: 'Docs' },
    files: [{ path: 'file:///tmp/a.png', fileName: 'a.png', mimeType: 'image/png' }],
  });
  const fp2 = computeNativeShareFingerprint({
    webUrl: 'https://tidehand.app/other',
  });
  assert.ok(fp1);
  assert.equal(fp1, fp1Same);
  assert.notEqual(fp1, fp2);
  assert.equal(computeNativeShareFingerprint({ text: '   ', files: [] }), null);

  const dedup = createNativeShareDeduplicator({ ttlMs: 3000 });
  assert.equal(dedup.tryBegin(fp1, 1000), true);
  assert.equal(dedup.isInFlight(fp1), true);
  // Concurrent duplicate from AppState active while copying is blocked.
  assert.equal(dedup.tryBegin(fp1, 1050), false);

  dedup.finish(fp1, 1100);
  assert.equal(dedup.isInFlight(fp1), false);
  // Immediate post-finish duplicate within TTL is blocked.
  assert.equal(dedup.tryBegin(fp1, 2000), false);
  // After TTL expires, same payload is allowed again.
  assert.equal(dedup.tryBegin(fp1, 4500), true);
  dedup.finish(fp1, 4600);

  // Explicit clearCompleted (on user cancel/finish) immediately allows intentional re-share.
  dedup.clearCompleted();
  assert.equal(dedup.tryBegin(fp1, 4700), true);
  // Abort on transient error allows retry immediately.
  dedup.abort(fp1);
  assert.equal(dedup.tryBegin(fp1, 4750), true);

  // When iOS weburl payloads mirror webUrl into text, prefer the page title from meta.title.
  const webPrepared = prepareNativeShareBatch({
    payload: {
      webUrl: 'https://tidehand.app/guide',
      text: 'https://tidehand.app/guide',
      meta: { title: 'TideHand Guide' },
    },
  });
  assert.equal(webPrepared?.batch.url, 'https://tidehand.app/guide');
  assert.equal(webPrepared?.batch.text, 'TideHand Guide');
});

test('resolveNativeShareNavigationAction waits for cold boot & App Lock, stays when already on /incoming-share, and navigates once otherwise', () => {
  assert.equal(
    resolveNativeShareNavigationAction({
      hasPendingBatch: false,
      bootReady: true,
      appLocked: false,
      pathname: '/bots',
      isIncomingShareActive: false,
    }),
    'stay',
  );
  assert.equal(
    resolveNativeShareNavigationAction({
      hasPendingBatch: true,
      bootReady: false,
      appLocked: false,
      pathname: '/bots',
      isIncomingShareActive: false,
    }),
    'wait',
  );
  assert.equal(
    resolveNativeShareNavigationAction({
      hasPendingBatch: true,
      bootReady: true,
      appLocked: true,
      pathname: '/bots',
      isIncomingShareActive: false,
    }),
    'wait',
  );
  assert.equal(
    resolveNativeShareNavigationAction({
      hasPendingBatch: true,
      bootReady: true,
      appLocked: false,
      pathname: '/',
      isIncomingShareActive: false,
    }),
    'wait',
  );
  assert.equal(
    resolveNativeShareNavigationAction({
      hasPendingBatch: true,
      bootReady: true,
      appLocked: false,
      pathname: '/incoming-share',
      isIncomingShareActive: false,
    }),
    'stay',
  );
  assert.equal(
    resolveNativeShareNavigationAction({
      hasPendingBatch: true,
      bootReady: true,
      appLocked: false,
      pathname: '/bots',
      isIncomingShareActive: true,
    }),
    'stay',
  );
  assert.equal(
    resolveNativeShareNavigationAction({
      hasPendingBatch: true,
      bootReady: true,
      appLocked: false,
      pathname: '/bots/bot-1',
      isIncomingShareActive: false,
    }),
    'navigate',
  );
});

test('setIncomingShareBatch returns superseded unclaimed batch and removeIncomingShareFile removes individual files safely', () => {
  clearIncomingShareBatch();
  const batchA: IncomingShareBatch = {
    id: 'batch-a',
    createdAt: 1000,
    files: [
      {
        id: 'f1',
        name: 'one.png',
        mimeType: 'image/png',
        uri: 'file:///a/one.png',
        isImage: true,
        isolatedDir: 'file:///a/',
      },
      {
        id: 'f2',
        name: 'two.pdf',
        mimeType: 'application/pdf',
        uri: 'file:///b/two.pdf',
        isImage: false,
        isolatedDir: 'file:///b/',
      },
    ],
  };
  assert.equal(setIncomingShareBatch(batchA), null);

  const removed1 = removeIncomingShareFile('batch-a', 'f1');
  assert.equal(removed1.emptied, false);
  assert.equal(removed1.removedFile?.id, 'f1');
  assert.equal(removed1.batch?.files.length, 1);

  const removed2 = removeIncomingShareFile('batch-a', 'f2');
  assert.equal(removed2.emptied, true);
  assert.equal(removed2.removedFile?.id, 'f2');
  assert.equal(getIncomingShareBatch(), null);

  // Superseded unclaimed batch is returned for cache cleanup.
  setIncomingShareBatch(batchA);
  const batchB: IncomingShareBatch = { id: 'batch-b', createdAt: 2000, text: 'new', files: [] };
  const superseded = setIncomingShareBatch(batchB);
  assert.equal(superseded?.id, 'batch-a');

  // Claimed batch handed off to a BOT is NOT returned as superseded.
  selectIncomingShareBot('batch-b', 'bot-1');
  const batchC: IncomingShareBatch = { id: 'batch-c', createdAt: 3000, text: 'later', files: [] };
  assert.equal(setIncomingShareBatch(batchC), null);
  clearIncomingShareBatch();
});

test('sharePinnedTargetsStore persists per-host pins, reorders, imports sidebar BOT pins, and tracks recent targets', async () => {
  resetSharePinnedTargetsForTests();
  const { storage, map } = createMemoryStorage();
  bindShareTargetsPrefsStorage(() => storage);

  assert.equal(toggleShareTargetPin('host-a', { kind: 'project', id: 'proj-inbox' }), true);
  assert.equal(toggleShareTargetPin('host-a', { kind: 'bot', id: 'bot-reader' }), true);
  assert.equal(toggleShareTargetPin('host-b', { kind: 'bot', id: 'bot-other' }), true);

  assert.equal(isShareTargetPinned('host-a', { kind: 'project', id: 'proj-inbox' }), true);
  assert.equal(isShareTargetPinned('host-b', { kind: 'project', id: 'proj-inbox' }), false);

  // Reorder within host-a.
  assert.equal(moveShareTargetPin('host-a', { kind: 'bot', id: 'bot-reader' }, 'up'), true);
  assert.deepEqual(getSharePinnedTargets('host-a'), [
    { kind: 'bot', id: 'bot-reader' },
    { kind: 'project', id: 'proj-inbox' },
  ]);
  // Out-of-bounds moves are no-ops.
  assert.equal(moveShareTargetPin('host-a', { kind: 'bot', id: 'bot-reader' }, 'up'), false);
  assert.equal(moveShareTargetPin('host-a', { kind: 'project', id: 'proj-inbox' }, 'down'), false);

  // Import writable BOT pins from sidebar without duplicating existing pins or importing flows/groups.
  const imported = importSharePinsFromSidebar(
    'host-a',
    [
      { kind: 'bot', id: 'bot-reader' },
      { kind: 'bot', id: 'bot-writer' },
      { kind: 'bot', id: 'bot-denied' },
      { kind: 'flow', id: 'flow-1' },
      { kind: 'group', id: 'grp-1' },
    ],
    new Set(['bot-reader', 'bot-writer']),
  );
  assert.equal(imported, 1);
  assert.deepEqual(getSharePinnedTargets('host-a'), [
    { kind: 'bot', id: 'bot-reader' },
    { kind: 'project', id: 'proj-inbox' },
    { kind: 'bot', id: 'bot-writer' },
  ]);

  // Recent targets keep most-recent first and deduplicate.
  recordRecentShareTarget('host-a', { kind: 'bot', id: 'bot-1' });
  recordRecentShareTarget('host-a', { kind: 'project', id: 'proj-2' });
  recordRecentShareTarget('host-a', { kind: 'bot', id: 'bot-1' });
  assert.deepEqual(getShareRecentTargets('host-a'), [
    { kind: 'bot', id: 'bot-1' },
    { kind: 'project', id: 'proj-2' },
  ]);

  // Wait a microtask for async persistence, then reload into a fresh store instance.
  await Promise.resolve();
  assert.ok(map.get(SHARE_PINNED_TARGETS_STORAGE_KEY));
  assert.ok(map.get(SHARE_RECENT_TARGETS_STORAGE_KEY));

  const savedSnapshot = Object.fromEntries(map.entries());
  resetSharePinnedTargetsForTests();
  const asyncMem = createMemoryStorage(savedSnapshot, false);
  bindShareTargetsPrefsStorage(() => asyncMem.storage);
  await hydrateShareTargetPreferences();
  assert.deepEqual(getSharePinnedTargets('host-a'), [
    { kind: 'bot', id: 'bot-reader' },
    { kind: 'project', id: 'proj-inbox' },
    { kind: 'bot', id: 'bot-writer' },
  ]);
  assert.deepEqual(getShareRecentTargets('host-a'), [
    { kind: 'bot', id: 'bot-1' },
    { kind: 'project', id: 'proj-2' },
  ]);

  // Enforce per-host max pin cap and clean clear.
  const overflow = Array.from({ length: MAX_SHARE_PINNED_TARGETS_PER_HOST + 10 }, (_, idx) => ({
    kind: 'bot' as const,
    id: `bot-${idx}`,
  }));
  setSharePinnedTargets('host-a', overflow);
  assert.equal(getSharePinnedTargets('host-a').length, MAX_SHARE_PINNED_TARGETS_PER_HOST);

  clearSharePinnedTargets('host-a');
  assert.deepEqual(getSharePinnedTargets('host-a'), []);
  assert.deepEqual(getSharePinnedTargets('host-b'), [{ kind: 'bot', id: 'bot-other' }]);
  resetSharePinnedTargetsForTests();
});

test('partitionIncomingShareTargets deduplicates pinned targets when idle, drops stale pins, and sorts pinned-first during search', () => {
  const projects = [
    makeProject('p1', 'Alpha Reading', 'inbox'),
    makeProject('p2', 'Beta Notes'),
    makeProject('p3', 'Gamma Archive'),
  ];
  const bots = [
    makeBot('b1', 'Atlas Researcher', 'research'),
    makeBot('b2', 'Beacon Notes'),
    makeBot('b3', 'Clio Summarizer'),
  ];

  const idle = partitionIncomingShareTargets({
    projects,
    bots,
    pinnedRefs: [
      { kind: 'bot', id: 'b3' },
      { kind: 'project', id: 'p2' },
      { kind: 'project', id: 'deleted-proj' },
      { kind: 'bot', id: 'revoked-bot' },
    ],
    recentRefs: [
      { kind: 'project', id: 'p3' },
      { kind: 'bot', id: 'b2' },
    ],
    query: '',
  });

  assert.equal(idle.isSearching, false);
  // Stale pins filtered out; user order preserved.
  assert.deepEqual(
    idle.pinnedItems.map((item) => `${item.kind}:${item.id}`),
    ['bot:b3', 'project:p2'],
  );
  // Pinned items deduplicated from lists below; recent targets bubble to top of unpinned lists.
  assert.deepEqual(
    idle.projects.map((p) => p.id),
    ['p3', 'p1'],
  );
  assert.deepEqual(
    idle.bots.map((b) => b.id),
    ['b2', 'b1'],
  );

  // Search view keeps matching pinned items visible in lists and ranks pinned matches first.
  const searchNotes = partitionIncomingShareTargets({
    projects,
    bots,
    pinnedRefs: [
      { kind: 'project', id: 'p2' },
      { kind: 'bot', id: 'b2' },
    ],
    query: 'notes',
  });
  assert.equal(searchNotes.isSearching, true);
  assert.deepEqual(
    searchNotes.projects.map((p) => p.id),
    ['p2'],
  );
  assert.deepEqual(
    searchNotes.bots.map((b) => b.id),
    ['b2'],
  );
  assert.equal(searchNotes.pinnedKeySet.has('project:p2'), true);
});
