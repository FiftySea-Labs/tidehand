import assert from 'node:assert/strict';
import test from 'node:test';
import { avatarFrameDelay, AVATAR_SETTLED_AGE, AVATAR_START_DELAY_MS, resolveAvatarTransitionAge } from './motion';

test('idle rows never schedule frames, focused idle avatars blink, and active pokes step at 40ms', () => {
  assert.equal(avatarFrameDelay('idle', 0, false), undefined);
  assert.equal(avatarFrameDelay('idle', AVATAR_SETTLED_AGE, false), undefined);
  assert.ok(avatarFrameDelay('idle', AVATAR_SETTLED_AGE, true));
  assert.equal(avatarFrameDelay('idle', AVATAR_SETTLED_AGE, true, 0.12), 40);
  assert.equal(avatarFrameDelay('idle', AVATAR_SETTLED_AGE, false, 0.12), 40);
  assert.equal(avatarFrameDelay('idle', AVATAR_SETTLED_AGE, false, 0.9), undefined);
  assert.equal(avatarFrameDelay('offline', 0, true), undefined);
  assert.equal(avatarFrameDelay('offline', 0, true, 0.1), undefined);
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

test('one-shot entrance transitions are deferred while off-screen instead of swallowed, and settled mounts do not replay', () => {
  // Already settled on mount: no replay.
  assert.deepEqual(resolveAvatarTransitionAge('done', 'done', true), {
    age: AVATAR_SETTLED_AGE,
    nextLastVisibleState: 'done',
  });

  // Transition happens while row is briefly off-screen: keep previous visible state armed.
  const whileHidden = resolveAvatarTransitionAge('working', 'waiting', false);
  assert.deepEqual(whileHidden, {
    age: AVATAR_SETTLED_AGE,
    nextLastVisibleState: 'working',
  });

  // Once row becomes visible, entrance animation plays from age 0 and disarms.
  const onceVisible = resolveAvatarTransitionAge(whileHidden.nextLastVisibleState, 'waiting', true);
  assert.deepEqual(onceVisible, {
    age: 0,
    nextLastVisibleState: 'waiting',
  });

  // Returning to idle clears armed state without replaying anything.
  assert.deepEqual(resolveAvatarTransitionAge('working', 'idle', false), {
    age: AVATAR_SETTLED_AGE,
    nextLastVisibleState: 'idle',
  });
});
