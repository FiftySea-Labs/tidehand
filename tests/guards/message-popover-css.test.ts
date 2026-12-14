import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

/**
 * Static CSS guard preventing regressions of the Electron 45 / Blink SIGTRAP
 * renderer crash triggered when `.is-menu-open` toggles `content-visibility`
 * from `visible` back to `auto` on an ancestor of the clicked message body
 * during `pointerdown`.
 */
test('message popover CSS never toggles content-visibility on .is-menu-open or overrides portal positioning', () => {
  const transcriptCss = readFileSync(join(process.cwd(), 'src/renderer/features/bots/styles/transcript.css'), 'utf8');
  assert.ok(
    !transcriptCss.includes('content-visibility: visible'),
    'transcript.css must not toggle content-visibility: visible on .is-menu-open (triggers Blink SIGTRAP crash during pointerdown)',
  );

  const shareCss = readFileSync(join(process.cwd(), 'src/renderer/shared/execution/conversation-share.css'), 'utf8');
  const shareMenuRule = shareCss.match(/\.action-popover\.msg-share-menu\s*\{[^}]*\}/u)?.[0] ?? '';
  assert.ok(shareMenuRule.length > 0, 'Expected .action-popover.msg-share-menu rule');
  assert.ok(
    !/position\s*:\s*absolute/u.test(shareMenuRule),
    '.action-popover.msg-share-menu must not set position: absolute because it renders inside AnchoredMenuPortal',
  );

  const moreMenuRule = transcriptCss.match(/\.action-popover\.msg-more-menu\s*\{[^}]*\}/u)?.[0] ?? '';
  assert.ok(moreMenuRule.length > 0, 'Expected .action-popover.msg-more-menu rule');
  assert.ok(
    !/position\s*:\s*absolute/u.test(moreMenuRule),
    '.action-popover.msg-more-menu must not set position: absolute because it renders inside AnchoredMenuPortal',
  );
});
