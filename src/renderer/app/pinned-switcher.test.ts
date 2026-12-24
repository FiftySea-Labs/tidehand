import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeDesktopNavigationTarget } from './navigation';
import {
  handlePinnedDigitShortcut,
  parsePinnedDigitShortcutIndex,
  resolvePinnedSwitcherTargets,
} from './pinned-switcher';

test('resolvePinnedSwitcherTargets returns up to 9 ordered active pinned entities matching sidebar domain', () => {
  const targets = resolvePinnedSwitcherTargets({
    kind: 'bots',
    pinOrder: [
      { kind: 'bot', id: 'b2' },
      { kind: 'group', id: 'g1' },
      { kind: 'bot', id: 'archived-bot' },
      { kind: 'flow', id: 'f1' },
      { kind: 'bot', id: 'b1' },
    ],
    pinnedKeys: new Set(['bot:b2', 'group:g1', 'bot:archived-bot', 'flow:f1', 'bot:b1']),
    botIds: new Set(['b1', 'b2']),
    groupChatIds: new Set(['g1']),
    flowIds: new Set(['f1']),
  });

  assert.deepEqual(targets, [
    { kind: 'bot', id: 'b2', route: 'bots/b2' },
    { kind: 'group', id: 'g1', route: 'groups/g1' },
    { kind: 'bot', id: 'b1', route: 'bots/b1' },
  ]);

  const flowTargets = resolvePinnedSwitcherTargets({
    kind: 'flows',
    pinOrder: [
      { kind: 'bot', id: 'b2' },
      { kind: 'flow', id: 'f2' },
      { kind: 'flow', id: 'f1' },
    ],
    pinnedKeys: new Set(['bot:b2', 'flow:f2', 'flow:f1']),
    botIds: new Set(['b2']),
    groupChatIds: new Set(),
    flowIds: new Set(['f1', 'f2']),
  });
  assert.deepEqual(flowTargets, [
    { kind: 'flow', id: 'f2', route: 'flows/f2' },
    { kind: 'flow', id: 'f1', route: 'flows/f1' },
  ]);
});

test('resolvePinnedSwitcherTargets excludes archived group chats so Cmd+1..9 indices match visible sidebar items', () => {
  const targets = resolvePinnedSwitcherTargets({
    kind: 'bots',
    pinOrder: [
      { kind: 'bot', id: 'b1' },
      { kind: 'group', id: 'g-archived' },
      { kind: 'group', id: 'g-live' },
    ],
    pinnedKeys: new Set(['bot:b1', 'group:g-archived', 'group:g-live']),
    botIds: [{ id: 'b1', archived: false }],
    groupChatIds: [
      { id: 'g-archived', archived: true },
      { id: 'g-live', archived: false },
    ],
    flowIds: [],
  });

  assert.deepEqual(targets, [
    { kind: 'bot', id: 'b1', route: 'bots/b1' },
    { kind: 'group', id: 'g-live', route: 'groups/g-live' },
  ]);
});

test('Cmd+1..9 / Ctrl+1..9 switcher respects editable inputs, modifiers, and navigates to target index', () => {
  const targets = [
    { kind: 'bot' as const, id: 'b1', route: 'bots/b1' },
    { kind: 'group' as const, id: 'g2', route: 'groups/g2' },
  ];

  assert.equal(
    parsePinnedDigitShortcutIndex({
      key: '1',
      code: 'Digit1',
      metaKey: true,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      isComposing: false,
      target: { tagName: 'DIV' } as unknown as EventTarget,
    }),
    0,
  );
  assert.equal(
    parsePinnedDigitShortcutIndex({
      key: '2',
      code: 'Digit2',
      metaKey: false,
      ctrlKey: true,
      altKey: false,
      shiftKey: false,
      isComposing: false,
      target: null,
    }),
    1,
  );

  // Blocked inside editable text inputs, contentEditable, or IME composition
  for (const blockedTarget of [
    { tagName: 'INPUT' },
    { tagName: 'TEXTAREA' },
    { tagName: 'SELECT' },
    { tagName: 'DIV', isContentEditable: true },
    { tagName: 'DIV', closest: (sel: string) => (sel.includes('.cm-content') ? {} : null) },
  ]) {
    assert.equal(
      parsePinnedDigitShortcutIndex({
        key: '1',
        code: 'Digit1',
        metaKey: true,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        isComposing: false,
        target: blockedTarget as unknown as EventTarget,
      }),
      -1,
    );
  }

  // Blocked when Shift/Alt or Digit0 or composing
  assert.equal(
    parsePinnedDigitShortcutIndex({
      key: '1',
      code: 'Digit1',
      metaKey: true,
      ctrlKey: false,
      altKey: true,
      shiftKey: false,
      isComposing: false,
      target: null,
    }),
    -1,
  );
  assert.equal(
    parsePinnedDigitShortcutIndex({
      key: '0',
      code: 'Digit0',
      metaKey: true,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      isComposing: false,
      target: null,
    }),
    -1,
  );

  const navigated: string[] = [];
  let prevented = false;
  const handled = handlePinnedDigitShortcut(
    {
      key: '2',
      code: 'Digit2',
      metaKey: true,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      isComposing: false,
      target: { tagName: 'MAIN' } as unknown as EventTarget,
      preventDefault: () => {
        prevented = true;
      },
    } as unknown as KeyboardEvent,
    targets,
    (route) => navigated.push(route),
  );
  assert.equal(handled, true);
  assert.equal(prevented, true);
  assert.deepEqual(navigated, ['groups/g2']);
});

test('normalizeDesktopNavigationTarget accepts safe project file routes and rejects traversal', () => {
  assert.equal(
    normalizeDesktopNavigationTarget('projects/proj-1?file=notes%2Fdaily.md'),
    'projects/proj-1?file=notes%2Fdaily.md',
  );
  assert.equal(normalizeDesktopNavigationTarget('projects/proj-1?file=..%2Fsecret.md'), undefined);
  assert.equal(normalizeDesktopNavigationTarget('projects/proj-1?file=%2Fetc%2Fpasswd'), undefined);
  assert.equal(normalizeDesktopNavigationTarget('projects/proj-1?file=C%3A%5Cwin.ini'), undefined);
});
