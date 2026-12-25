import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const ROOT = resolve(import.meta.dirname, '../..');

test('RichMessageContent opens external inline links via Linking.openURL rather than expo-web-browser', () => {
  const inlineSrc = readFileSync(
    resolve(ROOT, 'apps/mobile/src/components/rich-content/InlineMarkdownText.tsx'),
    'utf8',
  );
  const richSrc = readFileSync(resolve(ROOT, 'apps/mobile/src/components/RichMessageContent.tsx'), 'utf8');
  assert.match(inlineSrc, /openMobileExternalLink\(/);
  assert.match(inlineSrc, /Linking\.openURL\(url\)/);
  assert.doesNotMatch(inlineSrc, /expo-web-browser/);
  assert.doesNotMatch(inlineSrc, /openBrowserAsync/);
  assert.doesNotMatch(richSrc, /expo-web-browser/);
  assert.doesNotMatch(richSrc, /openBrowserAsync/);
});
