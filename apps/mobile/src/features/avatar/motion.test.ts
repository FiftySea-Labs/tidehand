import assert from 'node:assert/strict';
import test from 'node:test';
import { avatarFrameDelay, AVATAR_SETTLED_AGE, AVATAR_START_DELAY_MS } from './motion';

test('idle rows never schedule frames and focused idle avatars can blink', () => {
  assert.equal(avatarFrameDelay('idle', 0, false), undefined);
  assert.equal(avatarFrameDelay('idle', AVATAR_SETTLED_AGE, false), undefined);
  assert.ok(avatarFrameDelay('idle', AVATAR_SETTLED_AGE, true));
  assert.equal(avatarFrameDelay('offline', 0, true), undefined);
});

test('decisions and results settle once while active poses keep moving', () => {
  assert.equal(AVATAR_START_DELAY_MS, 250);
  for (const hero of [false, true]) {
    for (const state of ['waiting', 'done', 'error'] as const) {
      assert.ok(avatarFrameDelay(state, 0, hero));
      assert.equal(avatarFrameDelay(state, AVATAR_SETTLED_AGE, hero), undefined);
    }
    for (const state of ['working', 'thinking'] as const) {
      assert.ok(avatarFrameDelay(state, AVATAR_SETTLED_AGE, hero));
    }
  }
});
