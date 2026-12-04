import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { parseTideHandDeepLink } from '../src/main/desktop/deep-link';
import {
  SETTINGS_SEARCH_ENTRIES,
  validateSettingsSearchRegistry,
} from '../src/renderer/features/settings/search/registry';
import {
  buildSettingsRoutePath,
  isValidSettingsRoutePath,
  SETTINGS_PLACE_ANCHORS,
  SETTINGS_PLACE_IDS,
} from '../src/shared/settings-places';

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

test('deep link parser routes tidehand://settings and preserves safe target query params', () => {
  assert.deepEqual(parseTideHandDeepLink('tidehand://settings'), { kind: 'navigate', path: 'settings/overview' });
  assert.deepEqual(parseTideHandDeepLink('tidehand://settings/overview'), {
    kind: 'navigate',
    path: 'settings/overview',
  });
  assert.deepEqual(parseTideHandDeepLink('tidehand://settings/general'), {
    kind: 'navigate',
    path: 'settings/general',
  });
  assert.deepEqual(parseTideHandDeepLink('tidehand://settings/general?target=general.language'), {
    kind: 'navigate',
    path: 'settings/general?target=general.language',
  });
  assert.deepEqual(parseTideHandDeepLink('tidehand://settings/models/runtimes?target=runtimes.list'), {
    kind: 'navigate',
    path: 'settings/models/runtimes?target=runtimes.list',
  });
  assert.deepEqual(parseTideHandDeepLink('tidehand://settings/general?target=../../etc/passwd&action=evil'), {
    kind: 'navigate',
    path: 'settings/general',
  });
});

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTsFiles(full));
    else if (full.endsWith('.ts') || full.endsWith('.tsx')) out.push(full);
  }
  return out;
}

test('every registered settings search anchorId has a matching data-setting-target in renderer DOM', () => {
  const staticTargets = new Set<string>();
  const dynamicPrefixes = new Set<string>();
  for (const file of walkTsFiles(join(process.cwd(), 'src/renderer'))) {
    const source = readFileSync(file, 'utf8');
    for (const m of source.matchAll(/data-setting-target="([^"]+)"/g)) {
      if (m[1]) staticTargets.add(m[1]);
    }
    for (const m of source.matchAll(/data-setting-target=\{`([^`$]+)\$\{/g)) {
      if (m[1]) dynamicPrefixes.add(m[1]);
    }
  }

  const missing: string[] = [];
  for (const entry of SETTINGS_SEARCH_ENTRIES) {
    if (!entry.anchorId) continue;
    const covered =
      staticTargets.has(entry.anchorId) || [...dynamicPrefixes].some((prefix) => entry.anchorId!.startsWith(prefix));
    if (!covered) missing.push(`${entry.id} -> ${entry.anchorId}`);
  }
  assert.deepEqual(missing, []);
});

test('shared SETTINGS_PLACE_ANCHORS stays bidirectionally synced with SETTINGS_SEARCH_ENTRIES', () => {
  const byPlace = new Map<string, Set<string>>();
  for (const entry of SETTINGS_SEARCH_ENTRIES) {
    if (!entry.anchorId) continue;
    let set = byPlace.get(entry.placeId);
    if (!set) {
      set = new Set();
      byPlace.set(entry.placeId, set);
    }
    set.add(entry.anchorId);
  }

  for (const placeId of SETTINGS_PLACE_IDS) {
    const sharedAnchors = new Set(SETTINGS_PLACE_ANCHORS[placeId] ?? []);
    const searchAnchors = byPlace.get(placeId) ?? new Set<string>();
    assert.deepEqual(
      [...sharedAnchors].sort(),
      [...searchAnchors].sort(),
      `Anchor mismatch between shared SETTINGS_PLACE_ANCHORS and renderer search catalog for place "${placeId}"`,
    );
  }

  const valid = buildSettingsRoutePath('appearance', { target: 'appearance.reduceMotion' });
  assert.equal(valid.targetAccepted, true);
  assert.equal(valid.path, 'settings/appearance?target=appearance.reduceMotion');

  const crossPage = buildSettingsRoutePath('general', { target: 'appearance.reduceMotion' });
  assert.equal(crossPage.targetAccepted, false);
  assert.equal(crossPage.path, 'settings/general');
});
