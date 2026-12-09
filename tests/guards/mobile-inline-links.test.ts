import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const ROOT = resolve(import.meta.dirname, '../..');

test('RichMessageContent opens external inline links via Linking.openURL rather than expo-web-browser', () => {
  const src = readFileSync(resolve(ROOT, 'apps/mobile/src/components/RichMessageContent.tsx'), 'utf8');
  assert.match(src, /openMobileExternalLink\(/);
  assert.match(src, /Linking\.openURL\(url\)/);
  assert.doesNotMatch(src, /expo-web-browser/);
  assert.doesNotMatch(src, /openBrowserAsync/);
});
