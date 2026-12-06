import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AVATAR_SEEN_STORAGE_KEY,
  AVATAR_SEEN_TTL_MS,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  SIDEBAR_WIDTH_STORAGE_KEY,
  clampSidebarWidth,
  computeKeyboardSidebarWidth,
  persistAvatarSeenAt,
  readPersistedAvatarSeenAt,
  readStoredSidebarWidth,
  writeStoredSidebarWidth,
} from './shell-storage';

function createMemoryStorage() {
  const data = new Map<string, string>();
  return {
    getItem(key: string) {
      return data.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      data.set(key, value);
    },
    removeItem(key: string) {
      data.delete(key);
    },
  };
}

test('clampSidebarWidth bounds and rounds width values to [210, 420]', () => {
  assert.equal(clampSidebarWidth(100), SIDEBAR_MIN_WIDTH);
  assert.equal(clampSidebarWidth(999), SIDEBAR_MAX_WIDTH);
  assert.equal(clampSidebarWidth(275.6), 276);
});

test('readStoredSidebarWidth and writeStoredSidebarWidth round-trip and reset cleanly', () => {
  const storage = createMemoryStorage();
  assert.equal(readStoredSidebarWidth(storage), null);

  writeStoredSidebarWidth(310, storage);
  assert.equal(readStoredSidebarWidth(storage), 310);

  writeStoredSidebarWidth(900, storage);
  assert.equal(storage.getItem(SIDEBAR_WIDTH_STORAGE_KEY), String(SIDEBAR_MAX_WIDTH));
  assert.equal(readStoredSidebarWidth(storage), SIDEBAR_MAX_WIDTH);

  writeStoredSidebarWidth(null, storage);
  assert.equal(readStoredSidebarWidth(storage), null);
});

test('computeKeyboardSidebarWidth handles arrows, Home reset, and ignores unrelated keys', () => {
  assert.deepEqual(computeKeyboardSidebarWidth('ArrowLeft', SIDEBAR_DEFAULT_WIDTH), {
    handled: true,
    nextWidth: SIDEBAR_DEFAULT_WIDTH - 16,
  });
  assert.deepEqual(computeKeyboardSidebarWidth('ArrowRight', SIDEBAR_MAX_WIDTH), {
    handled: true,
    nextWidth: SIDEBAR_MAX_WIDTH,
  });
  assert.deepEqual(computeKeyboardSidebarWidth('Home', 300), {
    handled: true,
    nextWidth: null,
  });
  assert.deepEqual(computeKeyboardSidebarWidth('Tab', 300), {
    handled: false,
    nextWidth: 300,
  });
});

test('persistAvatarSeenAt and readPersistedAvatarSeenAt prune expired entries', () => {
  const storage = createMemoryStorage();
  const now = 10_000_000;
  const fresh = now - 1_000;
  const expired = now - AVATAR_SEEN_TTL_MS - 1;

  persistAvatarSeenAt(
    new Map([
      ['bot:fresh', fresh],
      ['bot:expired', expired],
    ]),
    now,
    storage,
  );

  const loaded = readPersistedAvatarSeenAt(now, storage);
  assert.equal(loaded.get('bot:fresh'), fresh);
  assert.equal(loaded.has('bot:expired'), false);

  storage.setItem(AVATAR_SEEN_STORAGE_KEY, JSON.stringify([fresh, expired]));
  assert.equal(readPersistedAvatarSeenAt(now, storage).size, 0);
});
