import { describe, expect, it } from 'vitest';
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

describe('activity-rail-config', () => {
  it('uses exact default order: bots, flows, projects, schedules, inbox', () => {
    expect(DEFAULT_VISIBLE_RAIL_DOMAINS).toEqual(['bots', 'flows', 'projects', 'schedules', 'inbox']);
    expect(resolveRailOverflowDomains(DEFAULT_VISIBLE_RAIL_DOMAINS)).toEqual(['runs', 'library']);
    expect(isDefaultRailLayout(DEFAULT_VISIBLE_RAIL_DOMAINS)).toBe(true);
  });

  it('persists custom rail order, sanitizes invalid entries, and clears storage when reset to default', () => {
    const storage = makeMemoryStorage();
    expect(readRailVisibleDomains(storage)).toEqual(DEFAULT_VISIBLE_RAIL_DOMAINS);

    writeRailVisibleDomains(['projects', 'bots', 'runs'], storage);
    expect(storage.getItem(RAIL_LAYOUT_STORAGE_KEY)).toBe(JSON.stringify({ visible: ['projects', 'bots', 'runs'] }));
    expect(readRailVisibleDomains(storage)).toEqual(['projects', 'bots', 'runs']);

    // Corrupt / partial invalid payload falls back cleanly.
    storage.setItem(RAIL_LAYOUT_STORAGE_KEY, JSON.stringify({ visible: ['flows', 'bogus', 'flows', 'library'] }));
    expect(readRailVisibleDomains(storage)).toEqual(['flows', 'library']);

    // Resetting to defaults removes storage key.
    writeRailVisibleDomains([...DEFAULT_VISIBLE_RAIL_DOMAINS], storage);
    expect(storage.getItem(RAIL_LAYOUT_STORAGE_KEY)).toBeNull();
  });

  it('supports drag reordering within visible rail and dragging overflow items into exact slots', () => {
    // Reorder visible item before target.
    expect(reorderRailDomain(DEFAULT_VISIBLE_RAIL_DOMAINS, 'inbox', 'flows', 'before')).toEqual([
      'bots',
      'inbox',
      'flows',
      'projects',
      'schedules',
    ]);

    // Reorder visible item after target.
    expect(reorderRailDomain(DEFAULT_VISIBLE_RAIL_DOMAINS, 'bots', 'projects', 'after')).toEqual([
      'flows',
      'projects',
      'bots',
      'schedules',
      'inbox',
    ]);

    // Drag overflow item directly between flows and projects.
    expect(reorderRailDomain(DEFAULT_VISIBLE_RAIL_DOMAINS, 'runs', 'flows', 'after')).toEqual([
      'bots',
      'flows',
      'runs',
      'projects',
      'schedules',
      'inbox',
    ]);
  });

  it('moves items in/out of More overflow and prevents emptying the primary rail', () => {
    const afterRemove = moveRailDomainToOverflow(DEFAULT_VISIBLE_RAIL_DOMAINS, 'schedules');
    expect(afterRemove).toEqual(['bots', 'flows', 'projects', 'inbox']);
    expect(resolveRailOverflowDomains(afterRemove)).toEqual(['schedules', 'runs', 'library']);

    // Never allow removing the last remaining rail icon.
    expect(moveRailDomainToOverflow(['bots'], 'bots')).toEqual(['bots']);

    // Move back into visible rail at end or explicit index.
    expect(moveRailDomainToVisible(afterRemove, 'library')).toEqual(['bots', 'flows', 'projects', 'inbox', 'library']);
    expect(moveRailDomainToVisible(afterRemove, 'runs', 1)).toEqual(['bots', 'runs', 'flows', 'projects', 'inbox']);
  });

  it('maps routes to active rail domain and intelligent Context List mode', () => {
    expect(resolveActiveRailDomain('home')).toBe('bots');
    expect(resolveActiveRailDomain('groups')).toBe('bots');
    expect(resolveActiveRailDomain('attention')).toBe('inbox');
    expect(resolveActiveRailDomain('projects')).toBe('projects');
    expect(resolveActiveRailDomain('settings')).toBe('settings');

    expect(resolveContextListMode('bots', ['bots', 'bot-1'])).toBe('docked');
    expect(resolveContextListMode('groups', ['groups', 'grp-1'])).toBe('docked');
    expect(resolveContextListMode('flows', ['flows', 'flow-1'])).toBe('docked');
    expect(resolveContextListMode('projects', ['projects'])).toBe('docked');
    expect(resolveContextListMode('projects', ['projects', 'proj-1'])).toBe('auto-collapsed');
    expect(resolveContextListMode('inbox', ['inbox'])).toBe('hidden');
    expect(resolveContextListMode('schedules', ['schedules'])).toBe('hidden');
    expect(resolveContextListMode('runs', ['runs'])).toBe('hidden');
    expect(resolveContextListMode('library', ['library'])).toBe('hidden');
    expect(resolveContextListMode('settings', ['settings', 'overview'])).toBe('hidden');
  });

  it('matches inline sidebar filter case-insensitively', () => {
    expect(matchesSidebarFilter('', ['Harbor'])).toBe(true);
    expect(matchesSidebarFilter('harb', ['Harbor', 'Weekly'])).toBe(true);
    expect(matchesSidebarFilter('WEEKLY', ['Harbor', 'Weekly planning'])).toBe(true);
    expect(matchesSidebarFilter('zzz', ['Harbor', 'Weekly planning'])).toBe(false);
  });
});
