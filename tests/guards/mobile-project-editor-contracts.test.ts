import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  ALL_TIDEHAND_KEY_COMMANDS,
  type TideHandKeyCommandId,
} from '../../apps/mobile/src/features/keyboard/keyCommands';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

test('mobile project editor hardware key commands align across TS, iOS Swift, and Android Kotlin with safe Escape & modal scope handling', () => {
  const requiredEditorCommands: TideHandKeyCommandId[] = [
    'saveDoc',
    'toggleEditMode',
    'closeDocTab',
    'historyBack',
    'historyForward',
    'findInDoc',
    'formatBold',
    'formatItalic',
    'formatInlineCode',
    'aiInlineEdit',
    'quoteInChat',
  ];
  const declaredNames = new Set(ALL_TIDEHAND_KEY_COMMANDS);
  for (const cmd of requiredEditorCommands) {
    assert.ok(declaredNames.has(cmd), `Expected ALL_TIDEHAND_KEY_COMMANDS to declare ${cmd}`);
  }

  const iosSwiftPath = path.join(
    REPO_ROOT,
    'apps/mobile/modules/tidehand-key-commands/ios/TideHandKeyCommandsModule.swift',
  );
  const androidKtPath = path.join(
    REPO_ROOT,
    'apps/mobile/modules/tidehand-key-commands/android/src/main/java/com/fiftysea/tidehand/mobile/keycommands/TideHandKeyCommandsModule.kt',
  );
  const iosSrc = fs.readFileSync(iosSwiftPath, 'utf8');
  const androidSrc = fs.readFileSync(androidKtPath, 'utf8');
  for (const cmd of requiredEditorCommands) {
    assert.ok(iosSrc.includes(`"${cmd}"`), `iOS TideHandKeyCommandsModule.swift missing "${cmd}"`);
    assert.ok(androidSrc.includes(`"${cmd}"`), `Android TideHandKeyCommandsModule.kt missing "${cmd}"`);
  }

  const shortcutsHookSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'apps/mobile/src/features/projects/useProjectScreenKeyboardShortcuts.ts'),
    'utf8',
  );
  assert.ok(shortcutsHookSrc.includes("'closeDocTab'"));
  assert.ok(!shortcutsHookSrc.includes("'escape'"), 'Unmodified Escape must never close the active document');

  const mdEditorSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'apps/mobile/src/features/projects/editor/MobileMarkdownEditor.tsx'),
    'utf8',
  );
  assert.ok(
    mdEditorSrc.includes('const shortcutsActive = props.isMarkdown;'),
    'MobileMarkdownEditor must not pass non-reactive hasActiveModalKeyScope() into useKeyCommand enabled flag',
  );

  const sheetsSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'apps/mobile/src/features/projects/MobileProjectSheets.tsx'),
    'utf8',
  );
  assert.ok(
    sheetsSrc.includes(
      'props.entryMenuTarget && props.canCreateInDir && (props.isOwner || !props.entryMenuTarget.aiReadOnly)',
    ) ||
      sheetsSrc.includes('props.canCreateInDir &&\n            (props.isOwner || !props.entryMenuTarget.aiReadOnly)'),
    'MobileProjectSheets must gate Rename/Move/Delete on props.canCreateInDir so view_only & offline users cannot see write actions',
  );
});
