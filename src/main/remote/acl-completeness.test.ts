import assert from 'node:assert/strict';
import test from 'node:test';
import { REMOTE_CAPABILITY_ACTIONS, REMOTE_READ_ACTIONS, REMOTE_WRITE_ACTIONS } from '@tidehand/remote-protocol';
import { RPC_ACL_POLICIES } from './acl';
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
