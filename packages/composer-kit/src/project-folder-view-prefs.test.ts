import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clearProjectFolderViewPrefsForHost,
  getProjectFolderViewPrefsStorageKey,
  normalizeProjectFolderRelDir,
  parseProjectFolderViewPrefsBucket,
  patchProjectFolderViewPref,
  readProjectFolderViewPref,
  resolveEffectiveProjectCalendarMode,
  type SyncKeyValueStorageLike,
} from './project-folder-view-prefs';

function createMemoryStorage(): SyncKeyValueStorageLike & { dump(): Map<string, string> } {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
    dump: () => map,
  };
}

test('normalizeProjectFolderRelDir normalizes slashes and trims leading/trailing separators', () => {
  assert.equal(normalizeProjectFolderRelDir(''), '');
  assert.equal(normalizeProjectFolderRelDir('/'), '');
  assert.equal(normalizeProjectFolderRelDir('01-Daily/'), '01-Daily');
  assert.equal(normalizeProjectFolderRelDir('/01-Daily//2026\\12/'), '01-Daily/2026/12');
});

test('patchProjectFolderViewPref merges viewMode, calendarSubMode, and calendarDateField per host/project/folder', () => {
  const storage = createMemoryStorage();

  // Save calendar + timeline on folder A.
  patchProjectFolderViewPref(storage, 'local', 'proj-1', '01-Daily/', { viewMode: 'calendar' }, { nowMs: 100 });
  patchProjectFolderViewPref(storage, 'local', 'proj-1', '/01-Daily', { calendarSubMode: 'timeline' }, { nowMs: 200 });
  patchProjectFolderViewPref(storage, 'local', 'proj-1', '01-Daily', { calendarDateField: 'due' }, { nowMs: 300 });

  assert.deepEqual(readProjectFolderViewPref(storage, 'local', 'proj-1', '01-Daily'), {
    viewMode: 'calendar',
    calendarSubMode: 'timeline',
    calendarDateField: 'due',
    updatedAt: 300,
  });

  // Switching to list view preserves calendarSubMode and calendarDateField for when user returns to calendar.
  patchProjectFolderViewPref(storage, 'local', 'proj-1', '01-Daily', { viewMode: 'list' }, { nowMs: 400 });
  assert.deepEqual(readProjectFolderViewPref(storage, 'local', 'proj-1', '01-Daily'), {
    viewMode: 'list',
    calendarSubMode: 'timeline',
    calendarDateField: 'due',
    updatedAt: 400,
  });

  // Different folder, project, and host remain cleanly isolated.
  patchProjectFolderViewPref(storage, 'local', 'proj-1', '02-Notes', { viewMode: 'table' }, { nowMs: 500 });
  patchProjectFolderViewPref(storage, 'local', 'proj-2', '01-Daily', { viewMode: 'gallery' }, { nowMs: 600 });
  patchProjectFolderViewPref(
    storage,
    'host-remote-1',
    'proj-1',
    '01-Daily',
    { viewMode: 'calendar', calendarSubMode: 'month' },
    { nowMs: 700 },
  );

  assert.equal(readProjectFolderViewPref(storage, 'local', 'proj-1', '02-Notes')?.viewMode, 'table');
  assert.equal(readProjectFolderViewPref(storage, 'local', 'proj-2', '01-Daily')?.viewMode, 'gallery');
  assert.equal(readProjectFolderViewPref(storage, 'host-remote-1', 'proj-1', '01-Daily')?.calendarSubMode, 'month');

  // Clearing a remote host does not touch local host entries.
  clearProjectFolderViewPrefsForHost(storage, 'host-remote-1');
  assert.equal(readProjectFolderViewPref(storage, 'host-remote-1', 'proj-1', '01-Daily'), null);
  assert.equal(readProjectFolderViewPref(storage, 'local', 'proj-1', '01-Daily')?.calendarSubMode, 'timeline');
});

test('root folder (empty relDir) is supported independently from subdirectories', () => {
  const storage = createMemoryStorage();
  patchProjectFolderViewPref(storage, 'local', 'proj-1', '', { viewMode: 'calendar', calendarSubMode: 'timeline' });
  patchProjectFolderViewPref(storage, 'local', 'proj-1', '01-Daily', { viewMode: 'table' });

  assert.equal(readProjectFolderViewPref(storage, 'local', 'proj-1', '')?.viewMode, 'calendar');
  assert.equal(readProjectFolderViewPref(storage, 'local', 'proj-1', '/')?.calendarSubMode, 'timeline');
  assert.equal(readProjectFolderViewPref(storage, 'local', 'proj-1', '01-Daily')?.viewMode, 'table');
});

test('LRU eviction caps per-host entries at maxEntries while retaining newest folders', () => {
  const storage = createMemoryStorage();
  for (let i = 1; i <= 5; i += 1) {
    patchProjectFolderViewPref(
      storage,
      'local',
      'proj-1',
      `dir-${i}`,
      { viewMode: 'table' },
      { nowMs: i * 100, maxEntries: 3 },
    );
  }
  assert.equal(readProjectFolderViewPref(storage, 'local', 'proj-1', 'dir-1'), null);
  assert.equal(readProjectFolderViewPref(storage, 'local', 'proj-1', 'dir-2'), null);
  assert.equal(readProjectFolderViewPref(storage, 'local', 'proj-1', 'dir-3')?.viewMode, 'table');
  assert.equal(readProjectFolderViewPref(storage, 'local', 'proj-1', 'dir-4')?.viewMode, 'table');
  assert.equal(readProjectFolderViewPref(storage, 'local', 'proj-1', 'dir-5')?.viewMode, 'table');
});

test('corrupt JSON, invalid enum fields, and throwing storage degrade safely', () => {
  const storage = createMemoryStorage();
  const key = getProjectFolderViewPrefsStorageKey('local');
  storage.setItem(key, '{bad json');
  assert.equal(readProjectFolderViewPref(storage, 'local', 'proj-1', '01-Daily'), null);

  storage.setItem(
    key,
    JSON.stringify({
      version: 1,
      entries: {
        'proj-1::01-Daily': {
          viewMode: 'invalid-view',
          calendarSubMode: 'timeline',
          calendarDateField: 'bad field!',
          updatedAt: 123,
        },
        'proj-1::empty': { viewMode: 'bogus', updatedAt: 123 },
      },
    }),
  );
  const parsed = parseProjectFolderViewPrefsBucket(storage.getItem(key));
  assert.deepEqual(parsed, {
    'proj-1::01-Daily': { calendarSubMode: 'timeline', updatedAt: 123 },
  });

  const brokenStorage: SyncKeyValueStorageLike = {
    getItem() {
      throw new Error('denied');
    },
    setItem() {
      throw new Error('quota');
    },
    removeItem() {
      throw new Error('denied');
    },
  };
  assert.equal(readProjectFolderViewPref(brokenStorage, 'local', 'proj-1', '01-Daily'), null);
  assert.equal(patchProjectFolderViewPref(brokenStorage, 'local', 'proj-1', '01-Daily', { viewMode: 'list' }), null);
  assert.doesNotThrow(() => clearProjectFolderViewPrefsForHost(brokenStorage, 'local'));
});

test('resolveEffectiveProjectCalendarMode honors explicit choice on iso_date and forces timeline on narrative', () => {
  assert.equal(resolveEffectiveProjectCalendarMode('auto', 'iso_date'), 'month');
  assert.equal(resolveEffectiveProjectCalendarMode('month', 'iso_date'), 'month');
  assert.equal(resolveEffectiveProjectCalendarMode('timeline', 'iso_date'), 'timeline');
  assert.equal(resolveEffectiveProjectCalendarMode('timeline', undefined), 'timeline');
  assert.equal(resolveEffectiveProjectCalendarMode('auto', 'narrative'), 'timeline');
  assert.equal(resolveEffectiveProjectCalendarMode('month', 'narrative'), 'timeline');
});

test('parsed-bucket cache stays coherent across writes, clears, and external raw storage mutations', () => {
  const storage = createMemoryStorage();
  patchProjectFolderViewPref(storage, 'local', 'proj-1', '01-Daily', { viewMode: 'calendar' }, { nowMs: 100 });
  const first = readProjectFolderViewPref(storage, 'local', 'proj-1', '01-Daily');
  const second = readProjectFolderViewPref(storage, 'local', 'proj-1', '01-Daily');
  assert.equal(first, second); // Reuses parsed bucket entry without re-parsing JSON.

  // External raw mutation invalidates cached bucket immediately.
  const key = getProjectFolderViewPrefsStorageKey('local');
  storage.setItem(
    key,
    JSON.stringify({
      version: 1,
      entries: { 'proj-1::01-Daily': { viewMode: 'table', updatedAt: 200 } },
    }),
  );
  assert.equal(readProjectFolderViewPref(storage, 'local', 'proj-1', '01-Daily')?.viewMode, 'table');

  clearProjectFolderViewPrefsForHost(storage, 'local');
  assert.equal(readProjectFolderViewPref(storage, 'local', 'proj-1', '01-Daily'), null);
});
