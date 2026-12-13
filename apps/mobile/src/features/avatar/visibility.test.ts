import assert from 'node:assert/strict';
import test from 'node:test';
import { createAvatarViewport } from './visibility';

test('unreported rows default to visible, pause when scrolled off-screen, and resume on return', () => {
  const viewport = createAvatarViewport();
  const handle = viewport.row('bot:alpha');
  let notifications = 0;
  const unsub = handle.subscribe(() => {
    notifications += 1;
  });

  // Freshly mounted / unscrolled / newly promoted rows must not stall in an invisible state.
  assert.equal(handle.visible(), true);
  assert.equal(viewport.row('bot:alpha'), handle, 'row handle identity must remain stable while subscribed');

  viewport.onViewableItemsChanged({ changed: [{ key: 'bot:alpha', isViewable: false }] });
  assert.equal(handle.visible(), false);
  assert.equal(notifications, 1);

  // Redundant updates must not fire spurious notifications.
  viewport.onViewableItemsChanged({ changed: [{ key: 'bot:alpha', isViewable: false }] });
  assert.equal(notifications, 1);

  viewport.onViewableItemsChanged({
    changed: [],
    viewableItems: [{ key: 'bot:alpha', isViewable: true }],
  });
  assert.equal(handle.visible(), true);
  assert.equal(notifications, 2);

  unsub();
});
