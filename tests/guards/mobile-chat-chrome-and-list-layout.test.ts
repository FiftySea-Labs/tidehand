import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const root = process.cwd();

test('Mobile BOT and Group chat chrome bind floatingHeader above topScrim and below navPill', () => {
  const scrimSrc = readFileSync(resolve(root, 'apps/mobile/src/components/MobileChatTopScrim.tsx'), 'utf8');
  const botStylesSrc = readFileSync(resolve(root, 'apps/mobile/src/features/bots/botChatScreenStyles.ts'), 'utf8');
  const groupStylesSrc = readFileSync(
    resolve(root, 'apps/mobile/src/components/group-chat/groupChatScreenStyles.ts'),
    'utf8',
  );
  const navPillSrc = readFileSync(resolve(root, 'apps/mobile/src/components/MobileChatNavPill.tsx'), 'utf8');
  const botScreenSrc = readFileSync(resolve(root, 'apps/mobile/app/bots/[botId]/index.tsx'), 'utf8');
  const groupScreenSrc = readFileSync(resolve(root, 'apps/mobile/app/groups/[groupId]/index.tsx'), 'utf8');

  assert.match(scrimSrc, /zIndex:\s*MOBILE_CHAT_CHROME_Z\.topScrim/);
  assert.match(botStylesSrc, /zIndex:\s*MOBILE_CHAT_CHROME_Z\.floatingHeader/);
  assert.doesNotMatch(botStylesSrc, /topHeaderScrim:/);
  assert.match(groupStylesSrc, /zIndex:\s*MOBILE_CHAT_CHROME_Z\.floatingHeader/);
  assert.match(navPillSrc, /zIndex:\s*MOBILE_CHAT_CHROME_Z\.navPill/);
  assert.match(botScreenSrc, /<MobileChatTopScrim\s+height=\{resolveMobileChatTopScrimHeight\(topChromeHeight\)\}/);
  assert.match(groupScreenSrc, /<MobileChatTopScrim\s+height=\{resolveMobileChatTopScrimHeight\(topChromeHeight\)\}/);
});

test('MobilePinnedDock stays frameless on Phone and Phone/iPad roster rows use co-aligned two-row layout', () => {
  const dockSrc = readFileSync(resolve(root, 'apps/mobile/src/components/MobilePinnedDock.tsx'), 'utf8');
  const rowsSrc = readFileSync(resolve(root, 'apps/mobile/src/components/MobileRosterRows.tsx'), 'utf8');
  const tabletSrc = readFileSync(resolve(root, 'apps/mobile/src/components/TabletBotsMasterPane.tsx'), 'utf8');

  assert.match(dockSrc, /const tileCutoutBase = theme\.colors\.background;/);
  assert.doesNotMatch(dockSrc, /backgroundColor:\s*theme\.colors\.surface/);
  assert.doesNotMatch(rowsSrc, /trailingColumn/);
  assert.doesNotMatch(tabletSrc, /rowTrailingColumn/);
  assert.match(rowsSrc, /styles\.subtitleLine/);
  assert.match(tabletSrc, /styles\.rowSubLine/);
});
