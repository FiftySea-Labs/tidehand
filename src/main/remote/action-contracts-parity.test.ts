import assert from 'node:assert/strict';
import test from 'node:test';
import {
  REMOTE_ACTION_CONTRACTS,
  REMOTE_CAPABILITY_ACTIONS,
  REMOTE_READ_ACTIONS,
  REMOTE_WRITE_ACTIONS,
  verifyRemoteActionAclCompleteness,
} from '@tidehand/remote-protocol';
import { defineTypedHandler, type PreparedRunMetadata, type Store } from '../../shared/host';
import { RPC_ACL_POLICIES } from './acl/rpc-policies';

test('REMOTE_ACTION_CONTRACTS stays in 1:1 lockstep with remote allowlists', () => {
  const expected = new Set<string>([
    ...REMOTE_READ_ACTIONS,
    ...REMOTE_WRITE_ACTIONS,
    ...Object.keys(REMOTE_CAPABILITY_ACTIONS),
  ]);
  const actual = new Set(Object.keys(REMOTE_ACTION_CONTRACTS));

  assert.equal(actual.size, expected.size);
  for (const action of expected) {
    const contract = REMOTE_ACTION_CONTRACTS[action];
    assert.ok(contract, `Missing contract for allowlisted action: ${action}`);
    assert.equal(contract.action, action);
  }
  for (const [action, meta] of Object.entries(REMOTE_CAPABILITY_ACTIONS)) {
    const contract = REMOTE_ACTION_CONTRACTS[action];
    assert.equal(contract?.access, 'remote_capability');
    assert.equal(contract?.capability, meta.capability);
    assert.equal(contract?.kind, meta.kind);
  }
});

test('every remote-allowlisted action has an explicit host RPC ACL policy entry', () => {
  const report = verifyRemoteActionAclCompleteness(Object.keys(RPC_ACL_POLICIES));
  assert.ok(report.totalRemoteActions > 50);
  assert.deepEqual(
    report.missingAclPolicies,
    [],
    `Remote actions missing ACL policy: ${report.missingAclPolicies.join(', ')}`,
  );
  assert.equal(report.ok, true);
});

test('defineTypedHandler, PreparedRunMetadata, and StoreTableRecordMap overloads enforce compile-time contracts', async () => {
  const handler = defineTypedHandler<{ botId: string }, { ok: true; botId: string }>((input) => ({
    ok: true,
    botId: input.botId,
  }));
  const res = (await handler({ botId: 'bot-1' })) as { ok: true; botId: string };
  assert.deepEqual(res, { ok: true, botId: 'bot-1' });

  const meta: PreparedRunMetadata = {
    sessionId: 'sess-1',
    compactionId: 'cmp-1',
    warmCacheReuse: true,
    customPluginTag: 'ok',
  };
  assert.equal(meta.compactionId, 'cmp-1');

  // Compile-time inference check on Store typed table overloads.
  const storeStub: Pick<Store, 'get' | 'list'> = {
    get: () => undefined,
    list: () => [],
  };
  const maybeRun = storeStub.get('runs', 'run-1');
  const rules = storeStub.list('approval_rules');
  assert.equal(maybeRun, undefined);
  assert.deepEqual(rules, []);
});
