import assert from 'node:assert/strict';
import test from 'node:test';
import { reorderOrderedRefs, reorderPinnedRefs, resolveDropPlacement } from './sidebar-reorder';

test('resolveDropPlacement splits target row cleanly at vertical midpoint', () => {
  assert.equal(resolveDropPlacement(109, { top: 100, height: 40 }), 'before');
  assert.equal(resolveDropPlacement(119.9, { top: 100, height: 40 }), 'before');
  assert.equal(resolveDropPlacement(120, { top: 100, height: 40 }), 'after');
  assert.equal(resolveDropPlacement(135, { top: 100, height: 40 }), 'after');
});

test('reorderPinnedRefs supports dragging first pinned item to the last position and skips no-ops', () => {
  const pins = [
    { kind: 'bot' as const, id: 'b1' },
    { kind: 'bot' as const, id: 'b2' },
  ];

  // Dragging A below B ("after") moves A to the end.
  assert.deepEqual(reorderPinnedRefs(pins, { kind: 'bot', id: 'b1' }, { kind: 'bot', id: 'b2' }, 'after'), [
    { kind: 'bot', id: 'b2' },
    { kind: 'bot', id: 'b1' },
  ]);

  // Dragging A above B ("before") yields the exact same order -> null no-op.
  assert.equal(reorderPinnedRefs(pins, { kind: 'bot', id: 'b1' }, { kind: 'bot', id: 'b2' }, 'before'), null);

  // Dragging an item onto itself -> null no-op.
  assert.equal(reorderPinnedRefs(pins, { kind: 'bot', id: 'b1' }, { kind: 'bot', id: 'b1' }, 'after'), null);
});

test('reorderPinnedRefs preserves other-tab pins and Needs Attention pins untouched', () => {
  const mixedPins = [
    { kind: 'bot' as const, id: 'b1' },
    { kind: 'flow' as const, id: 'f1' },
    { kind: 'bot' as const, id: 'b-attn' },
    { kind: 'group' as const, id: 'g1' },
    { kind: 'flow' as const, id: 'f2' },
  ];

  // Reorder BOTs/Group Chats: move b1 after g1 -> f1, b-attn, f2 remain intact.
  assert.deepEqual(reorderPinnedRefs(mixedPins, { kind: 'bot', id: 'b1' }, { kind: 'group', id: 'g1' }, 'after'), [
    { kind: 'flow', id: 'f1' },
    { kind: 'bot', id: 'b-attn' },
    { kind: 'group', id: 'g1' },
    { kind: 'bot', id: 'b1' },
    { kind: 'flow', id: 'f2' },
  ]);

  // Reorder Flows: move f2 before f1 -> BOT and Group pins remain untouched.
  assert.deepEqual(reorderPinnedRefs(mixedPins, { kind: 'flow', id: 'f2' }, { kind: 'flow', id: 'f1' }, 'before'), [
    { kind: 'bot', id: 'b1' },
    { kind: 'flow', id: 'f2' },
    { kind: 'flow', id: 'f1' },
    { kind: 'bot', id: 'b-attn' },
    { kind: 'group', id: 'g1' },
  ]);
});

test('reorderOrderedRefs handles before/after placement for regular items including last slot', () => {
  const ordered = [
    { kind: 'bot' as const, id: 'b1' },
    { kind: 'bot' as const, id: 'b2' },
    { kind: 'group' as const, id: 'g1' },
  ];

  assert.deepEqual(reorderOrderedRefs(ordered, { kind: 'bot', id: 'b1' }, { kind: 'group', id: 'g1' }, 'after'), [
    { kind: 'bot', id: 'b2' },
    { kind: 'group', id: 'g1' },
    { kind: 'bot', id: 'b1' },
  ]);

  assert.deepEqual(reorderOrderedRefs(ordered, { kind: 'group', id: 'g1' }, { kind: 'bot', id: 'b1' }, 'before'), [
    { kind: 'group', id: 'g1' },
    { kind: 'bot', id: 'b1' },
    { kind: 'bot', id: 'b2' },
  ]);
});
