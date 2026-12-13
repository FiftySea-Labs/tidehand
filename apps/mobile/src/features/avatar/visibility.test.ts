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

test('unmounting clears stale off-screen markers and prunes unbounded unsubscribed keys', () => {
  const viewport = createAvatarViewport({ maxCachedKeys: 3 });

  // Off-screen attention row unmounts (e.g. list empties or row is re-promoted); remounting starts visible.
  const promoted = viewport.row('attention:bot:alpha');
  const unsubPromoted = promoted.subscribe(() => {});
  viewport.onViewableItemsChanged({ changed: [{ key: 'attention:bot:alpha', isViewable: false }] });
  assert.equal(promoted.visible(), false);
  unsubPromoted();
  assert.equal(viewport.row('attention:bot:alpha').visible(), true);

  // Subscribed active row stays pinned while unsubscribed idle/header keys are evicted past the budget.
  const active = viewport.row('bot:active');
  const unsubActive = active.subscribe(() => {});
  viewport.onViewableItemsChanged({ changed: [{ key: 'bot:active', isViewable: false }] });
  const idleFirst = viewport.row('bot:idle-1');
  viewport.onViewableItemsChanged({ changed: [{ key: 'bot:idle-1', isViewable: false }] });
  viewport.row('bot:idle-2');
  viewport.row('bot:idle-3');
  viewport.row('bot:idle-4');

  assert.equal(viewport.row('bot:active'), active);
  assert.equal(active.visible(), false);
  assert.notEqual(viewport.row('bot:idle-1'), idleFirst);
  assert.equal(viewport.row('bot:idle-1').visible(), true);

  unsubActive();
});
