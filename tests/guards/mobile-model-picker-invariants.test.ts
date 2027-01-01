import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const PICKER_DIR = path.resolve(process.cwd(), 'apps/mobile/src/components/model-picker');

test('Mobile Model Picker keeps single-tap keyboard persistence and isolates reset actions outside FlatList', () => {
  const inlineSrc = fs.readFileSync(path.join(PICKER_DIR, 'InlineModelPickerContent.tsx'), 'utf8');
  const dockSrc = fs.readFileSync(path.join(PICKER_DIR, 'ModelPickerCurrentDock.tsx'), 'utf8');
  const filterSrc = fs.readFileSync(path.join(PICKER_DIR, 'ModelPickerFilterBar.tsx'), 'utf8');

  assert.match(inlineSrc, /keyboardShouldPersistTaps="handled"/);
  assert.match(inlineSrc, /keyboardDismissMode="on-drag"/);
  assert.match(inlineSrc, /onScrollBeginDrag=/);
  assert.match(inlineSrc, /useKeyboardHeight/);
  assert.match(inlineSrc, /lastCommittedHostPrefsRef/);
  assert.doesNotMatch(inlineSrc, /ListHeaderComponent/);
  assert.match(dockSrc, /keyboardShouldPersistTaps="handled"/);
  assert.match(dockSrc, /chat\.modelPicker\.clearDefault/);
  assert.match(filterSrc, /keyboardShouldPersistTaps="handled"/);
});

test('Mobile host revocation and host removal both wipe local model picker fallback prefs', () => {
  const poolSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'apps/mobile/src/context/remote-app/useMultiHostPool.ts'),
    'utf8',
  );
  const lifecycleSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'apps/mobile/src/context/remote-app/useHostLifecycleActions.ts'),
    'utf8',
  );
  const navSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'apps/mobile/src/features/bots/useEmbeddedBotChatNavigation.ts'),
    'utf8',
  );

  assert.match(poolSrc, /removeLocalModelPickerPrefsForHost\(revokedHostId\)/);
  assert.match(lifecycleSrc, /removeLocalModelPickerPrefsForHost\(hostId\)/);
  assert.doesNotMatch(navSrc, /listModels\(\{\s*forceRefresh:\s*true\s*\}\)/);
});
