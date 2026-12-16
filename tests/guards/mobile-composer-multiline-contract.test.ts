import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const REPO_ROOT = resolve(__dirname, '../..');

test('Android TideHandComposerPasteModule isolates Fabric layout and both mobile composers keep a single TextInput mount', () => {
  const ktSrc = readFileSync(
    resolve(
      REPO_ROOT,
      'apps/mobile/modules/tidehand-composer-paste/android/src/main/java/com/fiftysea/tidehand/mobile/composerpaste/TideHandComposerPasteModule.kt',
    ),
    'utf8',
  );
  assert.match(ktSrc, /override fun onMeasure\(/);
  assert.match(ktSrc, /setMeasuredDimension\(/);
  assert.match(ktSrc, /override fun onViewRemoved\(/);
  assert.doesNotMatch(ktSrc, /super\.onLayout\(/);

  for (const rel of [
    'apps/mobile/src/features/bots/BotChatFloatingComposerBody.tsx',
    'apps/mobile/src/components/group-chat/GroupChatFloatingComposer.tsx',
  ]) {
    const src = readFileSync(resolve(REPO_ROOT, rel), 'utf8');
    assert.equal((src.match(/<\/TextInput>/g) ?? []).length, 1, `${rel} must mount exactly one TextInput JSX element`);
    assert.match(src, /scrollEnabled=\{composerLayout\.scrollEnabled\}/);
    assert.match(src, /submitBehavior="newline"/);
    assert.match(src, /maxFontSizeMultiplier=\{composerLayout\.maxFontSizeMultiplier\}/);
    assert.match(src, /interactive=\{composerLayout\.glassInteractive\}/);
  }
});
