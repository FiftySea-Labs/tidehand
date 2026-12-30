import assert from 'node:assert/strict';
import test from 'node:test';
import { createProjectUnlocks } from './projectUnlocks';

test('project unlock and deferred actions are fenced to the foreground host, account, ACL and project', () => {
  const locks = createProjectUnlocks();
  const host = { hostId: 'a', principalId: 'owner', aclVersion: 1 };
  const other = { ...host, hostId: 'b' };
  assert.equal(locks.has(host, 'p'), false);
  const delayed = locks.capture(host, 'p');
  locks.clear();
  assert.equal(delayed.unlock(host), false);
  assert.equal(locks.capture(host, 'p').unlock(other), false);
  assert.equal(locks.capture(host, 'p').unlock(host), true);
  assert.equal(locks.has(host, 'p'), true);
  assert.equal(locks.has(host, 'different'), false);
  for (const current of [other, null, { ...host, principalId: 'guest' }, { ...host, aclVersion: 2 }]) {
    assert.equal(locks.has(current, 'p'), false);
    assert.equal(locks.capture(host, 'p').current(current), false);
  }
  const confirmation = locks.capture(host, 'p');
  locks.clear();
  assert.equal(locks.has(host, 'p'), false);
  assert.ok(locks.capture(host, 'p').unlock(host));
  assert.equal(confirmation.current(host), false);
  const attachment = locks.capture(host, 'p');
  locks.lock(host, 'p');
  assert.equal(attachment.current(host), false);
  assert.equal(locks.has(host, 'p'), false);
});
