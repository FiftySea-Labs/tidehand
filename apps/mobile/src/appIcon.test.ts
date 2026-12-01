import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  filterCompiledIcons,
  fromNativeAppIconName,
  MOBILE_APP_ICON_CATALOG,
  MOBILE_APP_ICON_IDS,
  normalizeMobileAppIconId,
  toNativeAppIconName,
} from './features/appearance/appIconCatalog';

const mobileRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(mobileRoot, '..', '..');

test('mobile app icon catalog matches design/manifest.json appIcons exactly', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, 'design/manifest.json'), 'utf8')) as {
    appIcons: Array<{ id: string }>;
  };
  assert.deepEqual(
    [...MOBILE_APP_ICON_IDS],
    manifest.appIcons.map((entry) => entry.id),
  );
  assert.equal(MOBILE_APP_ICON_CATALOG.length, 7);
});

test('iOS and Android native icon name mapping round-trips and falls back safely', () => {
  assert.equal(toNativeAppIconName('default', 'ios'), null);
  assert.equal(toNativeAppIconName('copper', 'ios'), 'AppIcon-copper');
  assert.equal(fromNativeAppIconName(null, 'ios'), 'default');
  assert.equal(fromNativeAppIconName('AppIcon-glass', 'ios'), 'glass');
  assert.equal(fromNativeAppIconName('AppIcon-unknown', 'ios'), 'default');

  assert.equal(toNativeAppIconName('default', 'android'), 'default');
  assert.equal(toNativeAppIconName('blueprint', 'android'), 'blueprint');
  assert.equal(fromNativeAppIconName('abyssal', 'android'), 'abyssal');
  assert.equal(normalizeMobileAppIconId('does-not-exist'), 'default');
});

test('filterCompiledIcons limits displayed choices to icons compiled into the installed binary', () => {
  const iosSubset = filterCompiledIcons(['AppIcon-porcelain', 'AppIcon-copper'], 'ios');
  assert.deepEqual(
    iosSubset.map((item) => item.id),
    ['default', 'porcelain', 'copper'],
  );

  const androidSubset = filterCompiledIcons(['default', 'abyssal', 'blueprint'], 'android');
  assert.deepEqual(
    androidSubset.map((item) => item.id),
    ['default', 'abyssal', 'blueprint'],
  );
});

test('fingerprint.config.cjs tracks tidehand-app-icon native sources and alternate icon assets', () => {
  const raw = fs.readFileSync(path.join(mobileRoot, 'fingerprint.config.cjs'), 'utf8');
  assert.match(raw, /modules\/tidehand-app-icon\/ios/);
  assert.match(raw, /modules\/tidehand-app-icon\/android/);
  assert.match(raw, /modules\/tidehand-app-icon\/expo-module\.config\.json/);
  assert.match(raw, /assets\/icons\/alternates/);
});
