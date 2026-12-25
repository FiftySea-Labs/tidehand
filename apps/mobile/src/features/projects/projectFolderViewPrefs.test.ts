import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clearMobileProjectFolderViewPrefsForHost,
  createMobileFolderViewStorageAdapter,
  extractMobileProjectHostScope,
  readMobileProjectFolderViewPref,
  saveMobileProjectFolderViewPref,
} from './projectFolderViewPrefs';

function createFakeMmkvBacking() {
  const store = new Map<string, string>();
  return {
    store,
    getItemSync(key: string): string | null {
      return store.get(key) ?? null;
    },
    async setItem(key: string, value: string): Promise<void> {
      store.set(key, value);
    },
    async removeItem(key: string): Promise<void> {
      store.delete(key);
    },
  };
}

test('extractMobileProjectHostScope prefers explicit hostId, falls back to fenceKey prefix', () => {
  assert.equal(extractMobileProjectHostScope('host-a', 'host-b:owner:3'), 'host-a');
  assert.equal(extractMobileProjectHostScope(undefined, 'host-b:owner:3'), 'host-b');
  assert.equal(extractMobileProjectHostScope(undefined, undefined), 'default');
});

test('mobile folder view prefs persist viewMode, calendarSubMode, and calendarDateField across restarts', () => {
  const backing = createFakeMmkvBacking();
  const storageSession1 = createMobileFolderViewStorageAdapter(backing, new Map());

  saveMobileProjectFolderViewPref('host-1', 'proj-a', '01-Daily', { viewMode: 'calendar' }, storageSession1);
  saveMobileProjectFolderViewPref('host-1', 'proj-a', '01-Daily', { calendarSubMode: 'timeline' }, storageSession1);
  saveMobileProjectFolderViewPref('host-1', 'proj-a', '01-Daily', { calendarDateField: 'due' }, storageSession1);

  // Fresh memory mirror simulates cold app restart reading from MMKV backing.
  const storageSession2 = createMobileFolderViewStorageAdapter(backing, new Map());
  const loaded = readMobileProjectFolderViewPref('host-1', 'proj-a', '01-Daily', storageSession2);
  assert.equal(loaded?.viewMode, 'calendar');
  assert.equal(loaded?.calendarSubMode, 'timeline');
  assert.equal(loaded?.calendarDateField, 'due');

  // Unpairing host-1 clears its bucket cleanly.
  clearMobileProjectFolderViewPrefsForHost('host-1', storageSession2);
  assert.equal(readMobileProjectFolderViewPref('host-1', 'proj-a', '01-Daily', storageSession2), null);
  assert.equal(backing.store.size, 0);
});
