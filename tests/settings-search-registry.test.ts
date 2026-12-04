import assert from 'node:assert/strict';
import test from 'node:test';
import { parseTideHandDeepLink } from '../src/main/desktop/deep-link';
import {
  SETTINGS_SEARCH_ENTRIES,
  validateSettingsSearchRegistry,
} from '../src/renderer/features/settings/search/registry';
import { isValidSettingsRoutePath, SETTINGS_PLACE_IDS } from '../src/shared/settings-places';

test('settings search registry passes completeness, uniqueness, and i18n key validation', () => {
  const errors = validateSettingsSearchRegistry();
  assert.deepEqual(errors, []);
  assert.ok(SETTINGS_SEARCH_ENTRIES.length >= 40);
  assert.ok(SETTINGS_PLACE_IDS.includes('overview'));
});

test('settings route validator accepts overview and safe target query params while rejecting invalid params', () => {
  assert.equal(isValidSettingsRoutePath('settings/overview'), true);
  assert.equal(isValidSettingsRoutePath('settings/general?target=general.keepRunningInBackground'), true);
  assert.equal(isValidSettingsRoutePath('settings/models?focus=conn-1&action=focus_credential'), true);
  assert.equal(isValidSettingsRoutePath('settings/general?unknown=1'), false);
  assert.equal(isValidSettingsRoutePath('settings/general?target=../../etc/passwd'), false);
  assert.equal(isValidSettingsRoutePath('settings/nonexistent'), false);
});

test('deep link parser routes tidehand://settings and tidehand://settings/overview cleanly', () => {
  assert.deepEqual(parseTideHandDeepLink('tidehand://settings'), { kind: 'navigate', path: 'settings/overview' });
  assert.deepEqual(parseTideHandDeepLink('tidehand://settings/overview'), {
    kind: 'navigate',
    path: 'settings/overview',
  });
  assert.deepEqual(parseTideHandDeepLink('tidehand://settings/general'), {
    kind: 'navigate',
    path: 'settings/general',
  });
});
