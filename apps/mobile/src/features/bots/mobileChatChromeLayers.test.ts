import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MOBILE_CHAT_CHROME_Z,
  MOBILE_CHAT_TOP_SCRIM_EXTRA_HEIGHT,
  resolveMobileChatTopScrimHeight,
} from './mobileChatChromeLayers';

test('MOBILE_CHAT_CHROME_Z keeps topScrim < floatingHeader < composerDock < scrollToBottom < navPill', () => {
  assert.ok(MOBILE_CHAT_CHROME_Z.topScrim > 0);
  assert.ok(MOBILE_CHAT_CHROME_Z.floatingHeader > MOBILE_CHAT_CHROME_Z.topScrim);
  assert.ok(MOBILE_CHAT_CHROME_Z.composerDock > MOBILE_CHAT_CHROME_Z.floatingHeader);
  assert.ok(MOBILE_CHAT_CHROME_Z.scrollToBottom > MOBILE_CHAT_CHROME_Z.composerDock);
  assert.ok(MOBILE_CHAT_CHROME_Z.navPill > MOBILE_CHAT_CHROME_Z.scrollToBottom);
  assert.equal(MOBILE_CHAT_TOP_SCRIM_EXTRA_HEIGHT, 18);
});

test('resolveMobileChatTopScrimHeight adds smooth fade clearance and clamps invalid heights', () => {
  assert.equal(resolveMobileChatTopScrimHeight(104), 122);
  assert.equal(resolveMobileChatTopScrimHeight(0), 18);
  assert.equal(resolveMobileChatTopScrimHeight(-10), 18);
});
