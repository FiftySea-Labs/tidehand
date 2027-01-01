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

test('desktop and mobile project editor & share QA regressions remain guarded', () => {
  // F-1: Breadcrumb leaf icon must never be crushed by button.project-file-path span flex-shrink
  const navCss = fs.readFileSync(
    path.join(REPO_ROOT, 'src/renderer/features/projects/styles/project-navigation.css'),
    'utf8',
  );
  assert.ok(
    navCss.includes('button.project-file-path span:not(.icon)') &&
      navCss.includes('button.project-file-path .icon') &&
      !navCss.includes('min-width: min(88px, 100%)'),
    'project-navigation.css must exclude .icon from shrinking and avoid min-width: min(88px, 100%) clipping short filenames',
  );

  // F-2: Active dirty tab must not overlap close button with dirty dot
  const workbenchCss = fs.readFileSync(
    path.join(REPO_ROOT, 'src/renderer/features/projects/projects-workbench.css'),
    'utf8',
  );
  assert.ok(
    workbenchCss.includes('.project-doc-tab.is-active:not(.is-dirty) .project-doc-tab-close'),
    'projects-workbench.css must scope active tab close opacity with :not(.is-dirty)',
  );

  // F-5: Live Preview multiline TextInput tracks onContentSizeChange so iOS Fabric never clips newly wrapped lines
  const livePreviewSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'apps/mobile/src/features/projects/editor/MobileLivePreviewBlocks.tsx'),
    'utf8',
  );
  assert.ok(livePreviewSrc.includes('onContentSizeChange'), 'MobileLivePreviewBlocks must handle onContentSizeChange');

  // F-6: iPad quoteDoc uses semantic atSign (not undo-like reply arrow), dock labels are localized, focus collar shows basename
  const headerSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'apps/mobile/src/features/projects/navigation/MobileProjectBreadcrumbHeader.tsx'),
    'utf8',
  );
  assert.ok(
    headerSrc.includes('name="atSign"'),
    'MobileProjectBreadcrumbHeader quoteDoc button must use semantic atSign icon',
  );
  const dockSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'apps/mobile/src/features/projects/editor/MobileEditorFormattingDock.tsx'),
    'utf8',
  );
  assert.ok(
    dockSrc.includes("t('mobile.projects.fmtBold')") && dockSrc.includes("t('mobile.projects.fmtUndo')"),
    'MobileEditorFormattingDock must localize formatting and undo/redo accessibility labels',
  );
  const detailHeaderSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'apps/mobile/src/features/projects/MobileProjectDetailHeader.tsx'),
    'utf8',
  );
  assert.ok(
    detailHeaderSrc.includes("activeFocusRelPath.replace(/\\/+$/, '').split('/').pop()"),
    'MobileProjectDetailHeader readingFocus collar must show compact filename',
  );

  // F-4 & F-7: Cross-device reading sync copy consistency & shareTitle spacing
  const zhDesktopProjects = fs.readFileSync(
    path.join(REPO_ROOT, 'packages/i18n/src/catalogs/zh-CN/desktop/projects.ts'),
    'utf8',
  );
  const zhMobileProjects = fs.readFileSync(
    path.join(REPO_ROOT, 'packages/i18n/src/catalogs/zh-CN/mobile/projects.ts'),
    'utf8',
  );
  const zhMobileWorkspace = fs.readFileSync(
    path.join(REPO_ROOT, 'packages/i18n/src/catalogs/zh-CN/mobile/workspace.ts'),
    'utf8',
  );
  assert.ok(!zhDesktopProjects.includes('阅读接力') && !zhDesktopProjects.includes('清除接力'));
  assert.ok(!zhMobileProjects.includes('清除接力') && !zhMobileProjects.includes('关闭接力'));
  assert.ok(zhMobileWorkspace.includes("'mobile.workspace.shareTitle': '分享到搭把手'"));
});
