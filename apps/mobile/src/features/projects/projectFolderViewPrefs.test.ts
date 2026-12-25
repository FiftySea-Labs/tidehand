import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveEffectiveProjectCalendarMode } from '@tidehand/composer-kit';
import {
  clearMobileProjectFolderViewPrefsForHost,
  createMobileFolderViewStorageAdapter,
  extractMobileProjectHostScope,
  getMobileProjectFolderViewPrefsEpoch,
  readMobileProjectFolderViewPref,
  resolveCurrentMobileTimelineData,
  saveMobileProjectFolderViewPref,
  subscribeMobileProjectFolderViewPrefs,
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

test('mobile folder view prefs persist viewMode, calendarSubMode, and calendarDateField across restarts and bump epoch on revocation/clear', () => {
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

  // Unpairing or server-initiated host revocation clears bucket and notifies mounted subscribers.
  const epochBefore = getMobileProjectFolderViewPrefsEpoch();
  let notified = 0;
  const unsub = subscribeMobileProjectFolderViewPrefs(() => {
    notified += 1;
  });
  clearMobileProjectFolderViewPrefsForHost('host-1', storageSession2);
  unsub();

  assert.equal(notified, 1);
  assert.equal(getMobileProjectFolderViewPrefsEpoch(), epochBefore + 1);
  assert.equal(readMobileProjectFolderViewPref('host-1', 'proj-a', '01-Daily', storageSession2), null);
  assert.equal(backing.store.size, 0);
});

test('resolveCurrentMobileTimelineData rejects stale relDir payloads and pairs with effective calendar mode resolution', () => {
  const narrativeChapters = { relDir: '04-Chapters/', axisKind: 'narrative' as const, items: [] };
  const isoDaily = { relDir: '01-Daily', axisKind: 'iso_date' as const, items: [] };

  // Switching from 04-Chapters to 01-Daily drops stale narrative payload until 01-Daily loads.
  assert.equal(resolveCurrentMobileTimelineData(narrativeChapters, '01-Daily'), null);
  assert.equal(resolveCurrentMobileTimelineData(narrativeChapters, '/04-Chapters'), narrativeChapters);
  assert.equal(resolveCurrentMobileTimelineData(isoDaily, '01-Daily/'), isoDaily);
  assert.equal(resolveCurrentMobileTimelineData(null, '01-Daily'), null);

  // Effective mode honors saved preference on iso_date and forces timeline on narrative.
  assert.equal(resolveEffectiveProjectCalendarMode('timeline', isoDaily.axisKind), 'timeline');
  assert.equal(resolveEffectiveProjectCalendarMode('month', isoDaily.axisKind), 'month');
  assert.equal(resolveEffectiveProjectCalendarMode('month', narrativeChapters.axisKind), 'timeline');
});
