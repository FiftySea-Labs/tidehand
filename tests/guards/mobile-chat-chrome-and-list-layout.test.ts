import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const root = process.cwd();

test('Mobile BOT and Group chat chrome bind floatingHeader, composerDock, scrim, and native gradient stops', () => {
  const scrimSrc = readFileSync(resolve(root, 'apps/mobile/src/components/MobileChatTopScrim.tsx'), 'utf8');
  const botStylesSrc = readFileSync(resolve(root, 'apps/mobile/src/features/bots/botChatScreenStyles.ts'), 'utf8');
  const groupStylesSrc = readFileSync(
    resolve(root, 'apps/mobile/src/components/group-chat/groupChatScreenStyles.ts'),
    'utf8',
  );
  const navPillSrc = readFileSync(resolve(root, 'apps/mobile/src/components/MobileChatNavPill.tsx'), 'utf8');
  const botScreenSrc = readFileSync(resolve(root, 'apps/mobile/src/features/bots/EmbeddedBotChatView.tsx'), 'utf8');
  const groupScreenSrc = readFileSync(
    resolve(root, 'apps/mobile/src/features/groups/EmbeddedGroupChatView.tsx'),
    'utf8',
  );
  const groupListSrc = readFileSync(
    resolve(root, 'apps/mobile/src/components/group-chat/GroupChatMessageList.tsx'),
    'utf8',
  );
  const groupHeaderSrc = readFileSync(
    resolve(root, 'apps/mobile/src/components/group-chat/GroupChatFloatingHeader.tsx'),
    'utf8',
  );
  const glassSwiftSrc = readFileSync(
    resolve(root, 'apps/mobile/modules/tidehand-glass/ios/TideHandGlassModule.swift'),
    'utf8',
  );

  assert.match(scrimSrc, /zIndex:\s*MOBILE_CHAT_CHROME_Z\.topScrim/);
  assert.match(botStylesSrc, /zIndex:\s*MOBILE_CHAT_CHROME_Z\.floatingHeader/);
  assert.match(botStylesSrc, /zIndex:\s*MOBILE_CHAT_CHROME_Z\.composerDock/);
  assert.doesNotMatch(botStylesSrc, /topHeaderScrim:/);
  assert.match(groupStylesSrc, /zIndex:\s*MOBILE_CHAT_CHROME_Z\.floatingHeader/);
  assert.match(groupStylesSrc, /zIndex:\s*MOBILE_CHAT_CHROME_Z\.composerDock/);
  assert.match(navPillSrc, /zIndex:\s*MOBILE_CHAT_CHROME_Z\.navPill/);
  assert.match(botScreenSrc, /<MobileChatTopScrim\s+height=\{resolveMobileChatTopScrimHeight\(topChromeHeight\)\}/);
  assert.match(groupHeaderSrc, /<MobileChatTopScrim\s+height=\{resolveMobileChatTopScrimHeight\(topChromeHeight\)\}/);
  assert.match(
    `${groupScreenSrc}\n${groupListSrc}`,
    /progressViewOffset=\{resolveMobileChatTopScrimHeight\(topChromeHeight\)\}/,
  );
  assert.match(glassSwiftSrc, /gradientLayer\.locations = \[0\.0, 0\.58, 0\.84, 1\.0\]/);
  assert.match(glassSwiftSrc, /withAlphaComponent\(0\.98\)/);
  assert.match(glassSwiftSrc, /withAlphaComponent\(0\.86\)/);
  assert.match(glassSwiftSrc, /withAlphaComponent\(0\.36\)/);
});

test('MobilePinnedDock stays frameless on Phone and Phone/iPad roster rows use co-aligned two-row layout without trailing chevrons', () => {
  const dockSrc = readFileSync(resolve(root, 'apps/mobile/src/components/MobilePinnedDock.tsx'), 'utf8');
  const rowsSrc = readFileSync(resolve(root, 'apps/mobile/src/components/MobileRosterRows.tsx'), 'utf8');
  const tabletSrc = readFileSync(resolve(root, 'apps/mobile/src/components/TabletBotsMasterPane.tsx'), 'utf8');

  assert.match(dockSrc, /const tileCutoutBase = theme\.colors\.background;/);
  assert.match(
    dockSrc,
    /const pressedTileBg = theme\.scheme === 'dark' \? theme\.colors\.raised : theme\.colors\.selected;/,
  );
  assert.doesNotMatch(dockSrc, /backgroundColor:\s*theme\.colors\.surface/);
  assert.doesNotMatch(rowsSrc, /trailingColumn/);
  assert.doesNotMatch(tabletSrc, /rowTrailingColumn/);
  assert.match(rowsSrc, /styles\.subtitleLine/);
  assert.match(tabletSrc, /styles\.rowSubLine/);

  const botRowSection = rowsSrc.slice(
    rowsSrc.indexOf('export const PhoneBotRosterRow'),
    rowsSrc.indexOf('export const PhoneFlowListRow'),
  );
  assert.ok(botRowSection.length > 0);
  assert.doesNotMatch(botRowSection, /name="chevronRight"/);
});

test('Mobile BOT and Group chat screens wire shared scroll-to-bottom controller, keyboard guard, and Android-safe button', () => {
  const botScreenSrc = readFileSync(resolve(root, 'apps/mobile/src/features/bots/EmbeddedBotChatView.tsx'), 'utf8');
  const botNavSrc = readFileSync(
    resolve(root, 'apps/mobile/src/features/bots/useEmbeddedBotChatNavigation.ts'),
    'utf8',
  );
  const botCombinedSrc = `${botScreenSrc}\n${botNavSrc}`;
  const groupScreenSrc = readFileSync(
    resolve(root, 'apps/mobile/src/features/groups/EmbeddedGroupChatView.tsx'),
    'utf8',
  );
  const buttonSrc = readFileSync(resolve(root, 'apps/mobile/src/components/MobileScrollToBottomButton.tsx'), 'utf8');

  assert.match(botCombinedSrc, /useMobileScrollToBottom\(/);
  assert.match(botCombinedSrc, /<MobileScrollToBottomButton/);
  assert.match(botCombinedSrc, /scrollToBottom\.onScrollBeginDrag\(\)/);
  assert.match(botCombinedSrc, /scrollToBottom\.onContentSizeChange\(width, height\)/);
  assert.match(botCombinedSrc, /scrollToBottomRef\.current\?\.onKeyboardOpenFollow\(\)/);
  assert.match(botCombinedSrc, /onUserSend:\s*handleUserSend/);
  assert.match(botCombinedSrc, /scrollToBottom\.onUserSend\(\)/);

  assert.match(groupScreenSrc, /useMobileScrollToBottom\(/);
  assert.match(groupScreenSrc, /<MobileScrollToBottomButton/);
  assert.match(groupScreenSrc, /scrollToBottom\.onScrollBeginDrag\(\)/);
  assert.match(groupScreenSrc, /scrollToBottom\.onContentSizeChange\(width, height\)/);
  assert.match(groupScreenSrc, /scrollToBottomRef\.current\?\.onKeyboardOpenFollow\(\)/);
  assert.match(groupScreenSrc, /scrollToBottomRef\.current\?\.onUserSend\(\)/);
  assert.match(groupScreenSrc, /Boolean\(artifactPreview\)/);

  assert.match(buttonSrc, /zIndex:\s*MOBILE_CHAT_CHROME_Z\.scrollToBottom/);
  assert.match(buttonSrc, /alignItems:\s*'flex-end'/);
  assert.match(buttonSrc, /<LiquidGlassSurface/);
  assert.match(buttonSrc, /<KeyboardStickyView/);
  assert.match(buttonSrc, /useMobileSpeechTtsStore/);
  assert.match(buttonSrc, /name="arrowDown"/);
  assert.match(buttonSrc, /elevation:\s*5/);
  assert.match(buttonSrc, /const TOUCH_TARGET_SIZE = BUTTON_SIZE \+ TOUCH_PADDING \* 2/);
});
