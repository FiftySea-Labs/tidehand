import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { deriveTurnNavEntries } from '@tidehand/composer-kit';
import { parseRichBlocks } from './features/bots/botChatStore';
import { createInitialBottomScrollTracker } from './features/bots/initialScrollBottom';
import {
  computeJumpToHeadingViewOffset,
  computeJumpToRowViewOffset,
  computeMobileChatNavState,
  extractRichBlockOutline,
  isMobileNavSnapshotEqual,
  MOBILE_NAV_HEADING_BREATHING,
  MOBILE_NAV_PILL_GAP,
  MOBILE_NAV_PILL_HEIGHT,
  resolveHeadingOffsetInRow,
  type MobileNavMessageMeta,
} from './features/bots/mobileChatNavigationModel';
import {
  __resetKeyCommandsForTest,
  dispatchKeyCommand,
  isTideHandKeyCommandId,
  subscribeKeyCommand,
} from './features/keyboard/keyCommands';

const mobileRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

test('Mobile Nav (H4 Parity): parseRichBlocks parses H1-H4 and extractRichBlockOutline maps exact blockIndex', () => {
  const md = [
    '# Overview',
    'Intro paragraph.',
    '```ts',
    '#### Not a heading inside fence',
    '```',
    '> ## Not a heading inside quote',
    '## Architecture ##',
    '#### Deep Dive `v2`',
    '#### Deep Dive `v2`',
  ].join('\n');

  const blocks = parseRichBlocks(md);
  const headings = blocks.filter((b) => b.kind === 'heading');
  assert.equal(headings.length, 4);
  assert.equal(headings[0]?.kind === 'heading' && headings[0].level, 1);
  assert.equal(headings[1]?.kind === 'heading' && headings[1].level, 2);
  assert.equal(headings[1]?.kind === 'heading' && headings[1].text, 'Architecture');
  assert.equal(headings[2]?.kind === 'heading' && headings[2].level, 4);

  const outline = extractRichBlockOutline(blocks);
  assert.equal(outline.length, 4);
  assert.deepEqual(
    outline.map((e) => ({ level: e.level, depth: e.depth, text: e.text })),
    [
      { level: 1, depth: 0, text: 'Overview' },
      { level: 2, depth: 1, text: 'Architecture' },
      { level: 4, depth: 2, text: 'Deep Dive v2' },
      { level: 4, depth: 2, text: 'Deep Dive v2' },
    ],
  );
  // Duplicate headings retain distinct rendered blockIndex values.
  assert.notEqual(outline[2]?.blockIndex, outline[3]?.blockIndex);
  assert.equal(blocks[outline[2]!.blockIndex!]?.kind, 'heading');
  assert.equal(blocks[outline[3]!.blockIndex!]?.kind, 'heading');
});

test('Mobile Nav (Layer 1): contextual outline pill visibility, section tracking, folding, and keyboard suppression', () => {
  const longMd = [
    '## 1. Context',
    'Section one body.',
    '## 2. Design',
    'Section two body.',
    '### 2.1 Details',
    'Section two-one body.',
  ].join('\n');
  const blocks = parseRichBlocks(longMd);
  const outline = extractRichBlockOutline(blocks);
  assert.equal(outline.length, 3);

  const messages: MobileNavMessageMeta[] = [
    { id: 'u1', index: 0, role: 'user', outline: [], estimatedHeight: 80 },
    { id: 'a1', index: 1, role: 'assistant', outline, estimatedHeight: 1600 },
  ];
  const turns = deriveTurnNavEntries([
    { id: 'u1', role: 'user', text: 'Write architecture report', createdAt: 1_000 },
    { id: 'a1', role: 'assistant', text: longMd, createdAt: 2_000 },
  ]);

  const rowHeights = new Map<string, number>([
    ['u1', 80],
    ['a1', 1600],
  ]);
  const contentTopOffsets = new Map<string, number>([['a1', 28]]);
  const headingOffsets = new Map<string, Map<number, number>>([
    [
      'a1',
      new Map<number, number>([
        [outline[0]!.blockIndex!, 0],
        [outline[1]!.blockIndex!, 460],
        [outline[2]!.blockIndex!, 980],
      ]),
    ],
  ]);

  const baseInput = {
    messages,
    turns,
    rowHeights,
    contentTopOffsets,
    headingOffsets,
    foldedMessageIds: new Set<string>(),
    viewportHeight: 844,
    contentHeight: 1920,
    topChromeHeight: 104,
    topPadding: 116,
    bottomClearance: 108,
    listHeaderHeight: 0,
    turnPillAwake: false,
    keyboardVisible: false,
  };

  // At very top: reply top is still below header -> hidden.
  const atTop = computeMobileChatNavState({ ...baseInput, scrollY: 0 });
  assert.equal(atTop.pillMode, 'hidden');

  // Scrolled into section 1 (a1 top = 116 + 80 = 196; bandTop = scrollY + 104).
  const inSec1 = computeMobileChatNavState({ ...baseInput, scrollY: 200 });
  assert.equal(inSec1.pillMode, 'reply-outline');
  assert.equal(inSec1.activeMessageId, 'a1');
  assert.equal(inSec1.activeSectionIndex, 0);

  // Scrolled into section 2 (heading 2 abs top = 196 + 28 + 460 = 684).
  const inSec2 = computeMobileChatNavState({ ...baseInput, scrollY: 600 });
  assert.equal(inSec2.pillMode, 'reply-outline');
  assert.equal(inSec2.activeSectionIndex, 1);

  // Scrolled into section 3 while still away from bottom -> visible in section 3.
  const inSec3AwayFromBottom = computeMobileChatNavState({
    ...baseInput,
    contentHeight: 2300,
    scrollY: 1120,
  });
  assert.equal(inSec3AwayFromBottom.pillMode, 'reply-outline');
  assert.equal(inSec3AwayFromBottom.activeSectionIndex, 2);

  // Scrolled to the very bottom -> floating capsule hides so it never covers final lines,
  // while preserving activeOutline / activeSectionIndex for keyboard & menu actions.
  const atReplyBottom = computeMobileChatNavState({ ...baseInput, scrollY: 1120 });
  assert.equal(atReplyBottom.pillMode, 'hidden');
  assert.equal(atReplyBottom.activeMessageId, 'a1');
  assert.equal(atReplyBottom.activeOutline.length, 3);
  assert.equal(atReplyBottom.activeSectionIndex, 2);

  // Folding the assistant reply hides the capsule immediately.
  const folded = computeMobileChatNavState({
    ...baseInput,
    scrollY: 600,
    foldedMessageIds: new Set(['a1']),
  });
  assert.equal(folded.pillMode, 'hidden');

  // Soft keyboard open hides the floating capsule while preserving activeTurnIndex and activeOutline
  // so Shift+Cmd+O can still open the Outline tab on iPad with a hardware keyboard attached.
  const keyboardOpen = computeMobileChatNavState({
    ...baseInput,
    scrollY: 600,
    keyboardVisible: true,
  });
  assert.equal(keyboardOpen.pillMode, 'hidden');
  assert.equal(keyboardOpen.activeTurnIndex, 0);
  assert.equal(keyboardOpen.activeMessageId, 'a1');
  assert.equal(keyboardOpen.activeOutline.length, 3);
  assert.equal(keyboardOpen.activeSectionIndex, 1);

  // Optimistic jump lock overrides active section cleanly until expiry.
  const locked = computeMobileChatNavState({
    ...baseInput,
    scrollY: 200,
    jumpLock: { kind: 'section', messageId: 'a1', sectionIndex: 2, expiresAt: 5_000 },
    nowMs: 4_000,
  });
  assert.equal(locked.activeSectionIndex, 2);
  assert.equal(isMobileNavSnapshotEqual(inSec1, locked), false);
});

test('Mobile Nav (Layer 2): turn pill appears on >=4 turns when scrolling history and auto-hides on idle or bottom', () => {
  const rawMsgs = Array.from({ length: 5 }, (_, idx) => [
    { id: `u${idx + 1}`, role: 'user' as const, text: `Question ${idx + 1}`, createdAt: (idx + 1) * 10_000 },
    {
      id: `a${idx + 1}`,
      role: 'assistant' as const,
      text: `Short answer ${idx + 1}`,
      createdAt: (idx + 1) * 10_000 + 1000,
    },
  ]).flat();

  const messages: MobileNavMessageMeta[] = rawMsgs.map((m, index) => ({
    id: m.id,
    index,
    role: m.role,
    outline: [],
    estimatedHeight: 160,
  }));
  const turns = deriveTurnNavEntries(rawMsgs);
  assert.equal(turns.length, 5);

  const rowHeights = new Map(messages.map((m) => [m.id, 160]));
  const base = {
    messages,
    turns,
    rowHeights,
    contentTopOffsets: new Map<string, number>(),
    headingOffsets: new Map<string, ReadonlyMap<number, number>>(),
    foldedMessageIds: new Set<string>(),
    viewportHeight: 844,
    contentHeight: 1850,
    topChromeHeight: 104,
    topPadding: 116,
    bottomClearance: 108,
    listHeaderHeight: 0,
    keyboardVisible: false,
  };

  // Scrolling up in history while awake -> shows turn-index pill with accurate active turn.
  const awakeMid = computeMobileChatNavState({ ...base, scrollY: 420, turnPillAwake: true });
  assert.equal(awakeMid.pillMode, 'turn-index');
  assert.equal(awakeMid.canShowTurns, true);
  assert.equal(awakeMid.totalTurns, 5);
  assert.ok(awakeMid.activeTurnIndex >= 1 && awakeMid.activeTurnIndex <= 3);

  // Idle timer elapsed -> turn-index pill fades out.
  const idleMid = computeMobileChatNavState({ ...base, scrollY: 420, turnPillAwake: false });
  assert.equal(idleMid.pillMode, 'hidden');

  // Resting at bottom of chat -> hidden even if awake.
  const atBottom = computeMobileChatNavState({ ...base, scrollY: 980, turnPillAwake: true });
  assert.equal(atBottom.pillMode, 'hidden');
});

test('Mobile Nav (Jump Math & InitialScrollGuard): viewOffset math and cancelling initial bottom settlement', () => {
  const topChrome = 104;
  assert.equal(computeJumpToRowViewOffset(topChrome), topChrome + 12);

  const desiredTop = topChrome + MOBILE_NAV_PILL_GAP + MOBILE_NAV_PILL_HEIGHT + MOBILE_NAV_HEADING_BREATHING;
  assert.equal(computeJumpToHeadingViewOffset(topChrome, 500), desiredTop - 500);

  const outline = extractRichBlockOutline(parseRichBlocks('## First\nBody\n## Second\nBody'));
  const measured = resolveHeadingOffsetInRow({
    messageId: 'a1',
    outline,
    sectionIndex: 1,
    rowHeight: 1200,
    contentTopOffsets: new Map([['a1', 30]]),
    headingOffsets: new Map([['a1', new Map([[outline[1]!.blockIndex!, 420]])]]),
  });
  assert.deepEqual(measured, { offset: 450, measured: true });

  const fallback = resolveHeadingOffsetInRow({
    messageId: 'a1',
    outline,
    sectionIndex: 1,
    rowHeight: 1200,
    contentTopOffsets: new Map([['a1', 30]]),
    headingOffsets: new Map(),
  });
  assert.equal(fallback.measured, false);
  assert.equal(fallback.offset, 630);

  // CommonMark 0-3 leading spaces on ATX headings are parsed consistently with composer-kit.
  const indentedOutline = extractRichBlockOutline(
    parseRichBlocks('  ## Indented First\nBody\n   ### Indented `Second` $O(n)$\nMore'),
  );
  assert.deepEqual(
    indentedOutline.map(({ level, depth, text }) => ({ level, depth, text })),
    [
      { level: 2, depth: 0, text: 'Indented First' },
      { level: 3, depth: 1, text: 'Indented Second O(n)' },
    ],
  );

  // Navigation cancels initial bottom settlement so LegendList does not yank back down.
  const tracker = createInitialBottomScrollTracker();
  assert.equal(tracker.onMessagesChange('bot1:s1', 12, 1_000), true);
  assert.equal(tracker.isSettling(1_100), true);
  tracker.onUserDrag();
  assert.equal(tracker.isSettling(1_100), false);
  assert.equal(tracker.onContentSizeChange(12, 1_100), false);
});

test('Mobile Nav (Integration & Hardware Keys): keyboard commands, screens, and theme-token guardrails are wired', () => {
  __resetKeyCommandsForTest();
  assert.equal(isTideHandKeyCommandId('prevTurn'), true);
  assert.equal(isTideHandKeyCommandId('nextTurn'), true);
  assert.equal(isTideHandKeyCommandId('toggleOutline'), true);

  const fired: string[] = [];
  const u1 = subscribeKeyCommand('prevTurn', () => {
    fired.push('prevTurn');
    return true;
  });
  const u2 = subscribeKeyCommand('nextTurn', () => {
    fired.push('nextTurn');
    return true;
  });
  const u3 = subscribeKeyCommand('toggleOutline', () => {
    fired.push('toggleOutline');
    return true;
  });
  assert.equal(dispatchKeyCommand('prevTurn'), true);
  assert.equal(dispatchKeyCommand('nextTurn'), true);
  assert.equal(dispatchKeyCommand('toggleOutline'), true);
  assert.deepEqual(fired, ['prevTurn', 'nextTurn', 'toggleOutline']);
  u1();
  u2();
  u3();

  const swiftSrc = fs.readFileSync(
    path.join(mobileRoot, 'modules/tidehand-key-commands/ios/TideHandKeyCommandsModule.swift'),
    'utf8',
  );
  assert.ok(swiftSrc.includes('"prevTurn"'));
  assert.ok(swiftSrc.includes('"nextTurn"'));
  assert.ok(swiftSrc.includes('"toggleOutline"'));
  assert.ok(swiftSrc.includes('spec.modifiers.contains(.command)'));
  assert.ok(swiftSrc.includes('Self.findActiveTextInput(in: hostWindow) != nil'));

  const kotlinSrc = fs.readFileSync(
    path.join(
      mobileRoot,
      'modules/tidehand-key-commands/android/src/main/java/com/fiftysea/tidehand/mobile/keycommands/TideHandKeyCommandsModule.kt',
    ),
    'utf8',
  );
  assert.ok(kotlinSrc.includes('"prevTurn"'));
  assert.ok(kotlinSrc.includes('"nextTurn"'));
  assert.ok(kotlinSrc.includes('"toggleOutline"'));
  assert.ok(kotlinSrc.includes('attachedWindow?.currentFocus is EditText'));

  const botScreen = ['src/features/bots/EmbeddedBotChatView.tsx', 'src/features/bots/useEmbeddedBotChatNavigation.ts']
    .map((rel) => fs.readFileSync(path.join(mobileRoot, rel), 'utf8'))
    .join('\n');
  assert.ok(botScreen.includes('useMobileChatNavigation'));
  assert.ok(botScreen.includes('<MobileChatNavPill'));
  assert.ok(botScreen.includes('<ChatNavigationSheet'));
  assert.ok(botScreen.includes("'toggleOutline'"));
  assert.ok(botScreen.includes('chatNav.onScroll(ev, { wake: false })'));
  assert.ok(botScreen.includes('isFocused && !anyModalOpen && !composerFocused'));

  const groupScreen = [
    'src/features/groups/EmbeddedGroupChatView.tsx',
    'src/features/groups/useGroupChatKeyCommands.ts',
  ]
    .map((rel) => fs.readFileSync(path.join(mobileRoot, rel), 'utf8'))
    .join('\n');
  assert.ok(groupScreen.includes('useMobileChatNavigation'));
  assert.ok(groupScreen.includes('<MobileChatNavPill'));
  assert.ok(groupScreen.includes('<ChatNavigationSheet'));
  assert.ok(groupScreen.includes("'toggleOutline'"));
  assert.ok(groupScreen.includes('chatNav.onScroll(e, { wake: false })'));
  assert.ok(groupScreen.includes('isFocused && !anyModalOpen && !composerFocused'));

  const navModelSrc = fs.readFileSync(path.join(mobileRoot, 'src/features/bots/mobileChatNavigationModel.ts'), 'utf8');
  assert.ok(navModelSrc.includes('stripInlineMarkdownForOutline'));

  // Theme token discipline: zero raw hex color literals in new navigation components.
  for (const rel of ['src/components/MobileChatNavPill.tsx', 'src/components/ChatNavigationSheet.tsx']) {
    const src = fs.readFileSync(path.join(mobileRoot, rel), 'utf8');
    assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(src), false, `Raw hex literal found in ${rel}`);
  }
});
