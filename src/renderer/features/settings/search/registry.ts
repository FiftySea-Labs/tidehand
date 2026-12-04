import { enDesktopCatalog } from '@tidehand/i18n/desktop';
import { isSettingsPlaceId, SETTINGS_PLACES } from '../../../../shared/settings-places';
import aiSearchModule from './catalog/ai.search';
import connectionsSearchModule from './catalog/connections.search';
import preferencesSearchModule from './catalog/preferences.search';
import systemSearchModule from './catalog/system.search';
import type { SettingSearchEntry, SettingSearchModule } from './types';

/**
 * Authoritative list of declarative Settings search modules.
 * Adding a new setting only requires declaring an entry in its domain module
 * and tagging the corresponding DOM container with `data-setting-target`.
 */
export const SETTINGS_SEARCH_MODULES: readonly SettingSearchModule[] = [
  preferencesSearchModule,
  aiSearchModule,
  connectionsSearchModule,
  systemSearchModule,
].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));

export const SETTINGS_SEARCH_ENTRIES: readonly SettingSearchEntry[] = SETTINGS_SEARCH_MODULES.flatMap(
  (mod) => mod.entries,
);

const SAFE_ANCHOR_RE = /^[A-Za-z0-9._-]{1,96}$/;

/**
 * Validates registry integrity for CI tests: unique IDs, valid SettingsPlaceIds,
 * valid anchor formats, valid i18n keys, and coverage across every Settings place.
 */
export function validateSettingsSearchRegistry(): string[] {
  const errors: string[] = [];
  const seenIds = new Set<string>();
  const coveredPlaces = new Set<string>();

  for (const entry of SETTINGS_SEARCH_ENTRIES) {
    if (seenIds.has(entry.id)) {
      errors.push(`duplicate setting search id: ${entry.id}`);
    }
    seenIds.add(entry.id);
    if (!isSettingsPlaceId(entry.placeId)) {
      errors.push(`invalid placeId "${entry.placeId}" on entry ${entry.id}`);
    } else {
      coveredPlaces.add(entry.placeId);
    }
    if (!SAFE_ANCHOR_RE.test(entry.anchorId)) {
      errors.push(`invalid anchorId "${entry.anchorId}" on entry ${entry.id}`);
    }
    if (entry.fallbackAnchorId && !SAFE_ANCHOR_RE.test(entry.fallbackAnchorId)) {
      errors.push(`invalid fallbackAnchorId "${entry.fallbackAnchorId}" on entry ${entry.id}`);
    }
    if (!Object.hasOwn(enDesktopCatalog, entry.titleKey)) {
      errors.push(`missing titleKey "${entry.titleKey}" on entry ${entry.id}`);
    }
    if (!Object.hasOwn(enDesktopCatalog, entry.sectionKey)) {
      errors.push(`missing sectionKey "${entry.sectionKey}" on entry ${entry.id}`);
    }
    if (entry.descriptionKey && !Object.hasOwn(enDesktopCatalog, entry.descriptionKey)) {
      errors.push(`missing descriptionKey "${entry.descriptionKey}" on entry ${entry.id}`);
    }
    for (const synKey of entry.synonymKeys ?? []) {
      if (!Object.hasOwn(enDesktopCatalog, synKey)) {
        errors.push(`missing synonymKey "${synKey}" on entry ${entry.id}`);
      }
    }
  }

  for (const place of SETTINGS_PLACES) {
    if (!coveredPlaces.has(place.id)) {
      errors.push(`settings place "${place.id}" has zero registered search entries`);
    }
  }

  return errors;
}
