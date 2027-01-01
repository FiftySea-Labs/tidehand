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
  assert.doesNotMatch(inlineSrc, /ListHeaderComponent/);
  assert.match(dockSrc, /keyboardShouldPersistTaps="handled"/);
  assert.match(dockSrc, /chat\.modelPicker\.clearDefault/);
  assert.match(filterSrc, /keyboardShouldPersistTaps="handled"/);
});
