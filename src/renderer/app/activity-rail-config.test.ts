import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_VISIBLE_RAIL_DOMAINS,
  RAIL_LAYOUT_STORAGE_KEY,
  isDefaultRailLayout,
  matchesSidebarFilter,
  moveRailDomainToOverflow,
  moveRailDomainToVisible,
  readRailVisibleDomains,
  reorderRailDomain,
  resolveActiveRailDomain,
  resolveContextListMode,
  resolveRailOverflowDomains,
  writeRailVisibleDomains,
} from './activity-rail-config';

function makeMemoryStorage() {
  const store = new Map<string, string>();
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
  };
}

test('activity-rail-config uses exact default order: sessions, bots, flows, projects, schedules, inbox', () => {
  assert.deepEqual(DEFAULT_VISIBLE_RAIL_DOMAINS, ['sessions', 'bots', 'flows', 'projects', 'schedules', 'inbox']);
  assert.deepEqual(resolveRailOverflowDomains(DEFAULT_VISIBLE_RAIL_DOMAINS), ['runs', 'library']);
  assert.equal(isDefaultRailLayout(DEFAULT_VISIBLE_RAIL_DOMAINS), true);
});

test('activity-rail-config migrates legacy v1 rail layouts by prepending sessions before bots and clears v1 on reset', () => {
  const storage = makeMemoryStorage();
  storage.setItem('tidehand.railLayout.v1', JSON.stringify({ visible: ['projects', 'bots', 'inbox'] }));
  assert.deepEqual(readRailVisibleDomains(storage), ['projects', 'sessions', 'bots', 'inbox']);

  // Resetting to defaults must clear both v2 and legacy v1 so reload stays on defaults.
  writeRailVisibleDomains([...DEFAULT_VISIBLE_RAIL_DOMAINS], storage);
  assert.equal(storage.getItem('tidehand.railLayout.v1'), null);
  assert.equal(storage.getItem(RAIL_LAYOUT_STORAGE_KEY), null);
  assert.deepEqual(readRailVisibleDomains(storage), DEFAULT_VISIBLE_RAIL_DOMAINS);
});

test('activity-rail-config persists custom rail order, sanitizes invalid entries, and clears storage on default', () => {
  const storage = makeMemoryStorage();
  assert.deepEqual(readRailVisibleDomains(storage), DEFAULT_VISIBLE_RAIL_DOMAINS);

  writeRailVisibleDomains(['projects', 'bots', 'runs'], storage);
  assert.equal(storage.getItem(RAIL_LAYOUT_STORAGE_KEY), JSON.stringify({ visible: ['projects', 'bots', 'runs'] }));
  assert.deepEqual(readRailVisibleDomains(storage), ['projects', 'bots', 'runs']);

  storage.setItem(RAIL_LAYOUT_STORAGE_KEY, JSON.stringify({ visible: ['flows', 'bogus', 'flows', 'library'] }));
  assert.deepEqual(readRailVisibleDomains(storage), ['flows', 'library']);

  writeRailVisibleDomains([...DEFAULT_VISIBLE_RAIL_DOMAINS], storage);
  assert.equal(storage.getItem(RAIL_LAYOUT_STORAGE_KEY), null);
});

test('activity-rail-config supports drag reordering within visible rail and dragging overflow items into slots', () => {
  assert.deepEqual(reorderRailDomain(DEFAULT_VISIBLE_RAIL_DOMAINS, 'inbox', 'flows', 'before'), [
    'sessions',
    'bots',
    'inbox',
    'flows',
    'projects',
    'schedules',
  ]);

  assert.deepEqual(reorderRailDomain(DEFAULT_VISIBLE_RAIL_DOMAINS, 'bots', 'projects', 'after'), [
    'sessions',
    'flows',
    'projects',
    'bots',
    'schedules',
    'inbox',
  ]);

  assert.deepEqual(reorderRailDomain(DEFAULT_VISIBLE_RAIL_DOMAINS, 'runs', 'flows', 'after'), [
    'sessions',
    'bots',
    'flows',
    'runs',
    'projects',
    'schedules',
    'inbox',
  ]);
});

test('activity-rail-config moves items in/out of More overflow and prevents emptying the primary rail', () => {
  const afterRemove = moveRailDomainToOverflow(DEFAULT_VISIBLE_RAIL_DOMAINS, 'schedules');
  assert.deepEqual(afterRemove, ['sessions', 'bots', 'flows', 'projects', 'inbox']);
  assert.deepEqual(resolveRailOverflowDomains(afterRemove), ['schedules', 'runs', 'library']);

  assert.deepEqual(moveRailDomainToOverflow(['bots'], 'bots'), ['bots']);

  assert.deepEqual(moveRailDomainToVisible(afterRemove, 'library'), [
    'sessions',
    'bots',
    'flows',
    'projects',
    'inbox',
    'library',
  ]);
  assert.deepEqual(moveRailDomainToVisible(afterRemove, 'runs', 1), [
    'sessions',
    'runs',
    'bots',
    'flows',
    'projects',
    'inbox',
  ]);
});

test('activity-rail-config maps routes to active rail domain and intelligent Context List mode', () => {
  assert.equal(resolveActiveRailDomain('sessions'), 'sessions');
  assert.equal(resolveActiveRailDomain('home'), 'bots');
  assert.equal(resolveActiveRailDomain('groups'), 'bots');
  assert.equal(resolveActiveRailDomain('attention'), 'inbox');
  assert.equal(resolveActiveRailDomain('projects'), 'projects');
  assert.equal(resolveActiveRailDomain('settings'), 'settings');

  assert.equal(resolveContextListMode('sessions', ['sessions']), 'docked');
  assert.equal(resolveContextListMode('bots', ['bots', 'bot-1']), 'docked');
  assert.equal(resolveContextListMode('groups', ['groups', 'grp-1']), 'docked');
  assert.equal(resolveContextListMode('flows', ['flows', 'flow-1']), 'docked');
  assert.equal(resolveContextListMode('projects', ['projects']), 'docked');
  assert.equal(resolveContextListMode('projects', ['projects', 'proj-1']), 'auto-collapsed');
  assert.equal(resolveContextListMode('inbox', ['inbox']), 'hidden');
  assert.equal(resolveContextListMode('schedules', ['schedules']), 'hidden');
  assert.equal(resolveContextListMode('runs', ['runs']), 'hidden');
  assert.equal(resolveContextListMode('library', ['library']), 'hidden');
  assert.equal(resolveContextListMode('settings', ['settings', 'overview']), 'hidden');
});

test('activity-rail-config matches inline sidebar filter case-insensitively', () => {
  assert.equal(matchesSidebarFilter('', ['Harbor']), true);
  assert.equal(matchesSidebarFilter('harb', ['Harbor', 'Weekly']), true);
  assert.equal(matchesSidebarFilter('WEEKLY', ['Harbor', 'Weekly planning']), true);
  assert.equal(matchesSidebarFilter('zzz', ['Harbor', 'Weekly planning']), false);
});
