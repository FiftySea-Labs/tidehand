import assert from 'node:assert/strict';
import test from 'node:test';
import { REMOTE_CAPABILITY_ACTIONS, REMOTE_READ_ACTIONS, REMOTE_WRITE_ACTIONS } from '@tidehand/remote-protocol';
import { createRemoteAclEnforcer, RPC_ACL_POLICIES } from './acl';
import { buildFailClosedPolicy } from './acl/types';
import { GATEWAY_NATIVE_ACTION_HANDLERS } from './gateway-handlers';

test('RPC_ACL_POLICIES covers 100% of allowlisted remote actions with zero drift', () => {
  const allowlisted = new Set<string>([
    ...REMOTE_READ_ACTIONS,
    ...REMOTE_WRITE_ACTIONS,
    ...Object.keys(REMOTE_CAPABILITY_ACTIONS),
  ]);

  const missingFromAcl = [...allowlisted].filter((action) => !Object.hasOwn(RPC_ACL_POLICIES, action));
  assert.deepEqual(
    missingFromAcl,
    [],
    `Allowlisted remote actions missing explicit ACL policy entries: ${missingFromAcl.join(', ')}`,
  );

  const staleInAcl = Object.keys(RPC_ACL_POLICIES).filter((action) => !allowlisted.has(action));
  assert.deepEqual(
    staleInAcl,
    [],
    `ACL policy entries not present in remote allowlist (stale or unregistered): ${staleInAcl.join(', ')}`,
  );
});

test('GATEWAY_NATIVE_ACTION_HANDLERS only registers allowlisted remote actions', () => {
  const allowlisted = new Set<string>([
    ...REMOTE_READ_ACTIONS,
    ...REMOTE_WRITE_ACTIONS,
    ...Object.keys(REMOTE_CAPABILITY_ACTIONS),
  ]);

  const unregistered = [...GATEWAY_NATIVE_ACTION_HANDLERS.keys()].filter((action) => !allowlisted.has(action));
  assert.deepEqual(
    unregistered,
    [],
    `Gateway native handlers not present in remote allowlist: ${unregistered.join(', ')}`,
  );
  assert.ok(GATEWAY_NATIVE_ACTION_HANDLERS.size >= 30);
});

test('ACL enforcer fails closed on prototype keys (toString, constructor, __proto__)', () => {
  const store = {
    get: () => undefined,
    put: () => {},
    remove: () => {},
    list: () => [],
    transaction: <T>(fn: () => T) => fn(),
  } as unknown as Parameters<typeof createRemoteAclEnforcer>[0];
  const enforcer = createRemoteAclEnforcer(store);
  const viewer = buildFailClosedPolicy('member:viewer-1');

  for (const protoKey of ['toString', 'constructor', '__proto__', 'valueOf']) {
    const decision = enforcer.authorizeRpc(viewer, protoKey, {});
    assert.deepEqual(decision, { allowed: false, code: 'ACL_FORBIDDEN', details: { action: protoKey } });
    assert.deepEqual(enforcer.filterRpcResult(viewer, protoKey, {}, { ok: true }), { ok: true });
  }
});
