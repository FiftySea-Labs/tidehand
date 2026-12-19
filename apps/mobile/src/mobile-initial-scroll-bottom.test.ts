import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createInitialBottomScrollTracker } from './features/bots/initialScrollBottom';

const mobileRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

test('mobile initial bottom tracker fires on async 0 -> N hydration and settles during measurement window', () => {
  const tracker = createInitialBottomScrollTracker(400);

  // Mount before session resolves.
  assert.equal(tracker.onMessagesChange(undefined, 0, 1000), false);

  // Session resolves before messages arrive.
  assert.equal(tracker.onMessagesChange('bot-1:sess-1', 0, 1010), false);
  assert.equal(tracker.isSettling(1010), true);

  // Messages arrive asynchronously: trigger immediate bottom jump.
  assert.equal(tracker.onMessagesChange('bot-1:sess-1', 25, 1050), true);
  assert.equal(tracker.isSettling(1200), true);

  // Variable-height items finish measuring inside the settle window.
  assert.equal(tracker.onContentSizeChange(25, 1250), true);

  // Subsequent updates after settle window do not force jump again.
  assert.equal(tracker.onContentSizeChange(25, 1500), false);
  assert.equal(tracker.isSettling(1500), false);
  assert.equal(tracker.onMessagesChange('bot-1:sess-1', 26, 1520), false);
});

test('mobile initial bottom tracker yields immediately on user drag and loadOlder, and resets on session switch', () => {
  const tracker = createInitialBottomScrollTracker(400);

  assert.equal(tracker.onMessagesChange('bot-1:sess-1', 20, 2000), true);
  assert.equal(tracker.isSettling(2100), true);

  // User starts dragging upward: immediately stop settling.
  tracker.onUserDrag();
  assert.equal(tracker.isSettling(2120), false);
  assert.equal(tracker.onContentSizeChange(20, 2120), false);

  // Switching to another session resets user drag and pending initial scroll.
  assert.equal(tracker.onMessagesChange('bot-1:sess-2', 0, 2200), false);
  assert.equal(tracker.onMessagesChange('bot-1:sess-2', 14, 2250), true);

  // Loading older history cancels remaining settle window so position is preserved.
  tracker.onLoadOlder();
  assert.equal(tracker.isSettling(2300), false);
  assert.equal(tracker.onContentSizeChange(34, 2300), false);
});

test('mobile BOT and group chat screens wire initialScrollIndex and initial bottom scroll callbacks', () => {
  const streamSrc = readFileSync(join(mobileRoot, 'src/components/BotChatStreamView.tsx'), 'utf8');
  const botScreenSrc = [
    'src/features/bots/EmbeddedBotChatView.tsx',
    'src/features/bots/useEmbeddedBotChatNavigation.ts',
  ]
    .map((rel) => readFileSync(join(mobileRoot, rel), 'utf8'))
    .join('\n');
  const groupScreenSrc = readFileSync(join(mobileRoot, 'src/features/groups/EmbeddedGroupChatView.tsx'), 'utf8');

  assert.match(streamSrc, /initialScrollIndex=\{props\.initialScrollIndex\}/);
  assert.match(streamSrc, /onScrollBeginDrag=\{props\.onScrollBeginDrag\}/);
  assert.match(streamSrc, /onContentSizeChange=\{props\.onContentSizeChange\}/);

  assert.match(botScreenSrc, /createInitialBottomScrollTracker/);
  assert.match(botScreenSrc, /initialScrollIndex=\{messages\.length > 0 \? messages\.length - 1 : undefined\}/);
  assert.match(botScreenSrc, /scrollToEnd\(\{ animated: false \}\)/);

  assert.match(groupScreenSrc, /createInitialBottomScrollTracker/);
  assert.match(groupScreenSrc, /initialScrollIndex=\{messages\.length > 0 \? messages\.length - 1 : undefined\}/);
  assert.match(groupScreenSrc, /scrollToEnd\(\{ animated: false \}\)/);
});
