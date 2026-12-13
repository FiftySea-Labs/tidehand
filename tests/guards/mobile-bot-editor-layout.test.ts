import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const root = process.cwd();

test('Mobile BotEditorModal keeps Hero Avatar at top, sticky Save in header, and zero nested AvatarPickerSheet', () => {
  const modalSrc = readFileSync(resolve(root, 'apps/mobile/src/components/BotEditorModal.tsx'), 'utf8');
  const formSrc = readFileSync(resolve(root, 'apps/mobile/src/components/bot-editor/BotEditorFormView.tsx'), 'utf8');

  assert.match(modalSrc, /<AdaptiveSheetModal\b/);
  assert.match(modalSrc, /<AvatarPickerContent\b/);
  assert.doesNotMatch(modalSrc, /<AvatarPickerSheet\b/);

  assert.match(modalSrc, /testID="botEditor\.submitButton"/);
  assert.doesNotMatch(formSrc, /testID="botEditor\.submitButton"/);

  const avatarIdx = formSrc.indexOf('testID="botEditor.avatarButton"');
  const nameIdx = formSrc.indexOf('testID="botEditor.nameInput"');
  const roleIdx = formSrc.indexOf('testID="botEditor.roleInput"');
  assert.ok(avatarIdx > 0 && nameIdx > avatarIdx && roleIdx > nameIdx);

  assert.match(formSrc, /keyboardShouldPersistTaps="handled"/);
  assert.match(formSrc, /keyboardDismissMode="interactive"/);
  assert.match(formSrc, /maxHeight:\s*132/);
});
